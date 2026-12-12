"""Turn operations recorded offline on a rep's device into ERPNext documents.

Every operation carries a client_id (a UUID made on the device). The Mandoob Sync Log is
named by it, so sending the same operation twice never creates a second document: a synced
operation just returns its earlier result. Operations are processed in the order the device
recorded them, each in its own transaction.

Result status:
  Synced    the document exists in ERPNext.
  Conflict  ERPNext refused it for a business reason a manager can fix (stock missing in the
            van, credit limit, closed period, totals differ). Fix, then press Retry on the log.
  Failed    an unexpected error (a bug or bad data); the traceback is on the log.

Documents are created as Administrator (reps may be website users without Desk roles); the
rep, device and receipt number are stored on each document (mandoob_* fields).

Operation data (all amounts in company currency, rates already rounded on the device):
  invoice / order  items [{item_code, qty, price, discount (%), rate}], discount_amount, total,
                   invoice: paid, method, reference; order: delivery_date, notes
  delivery         sales_order, items [{so_detail, qty}], total, paid, method, reference
  return           against | against_client_id, items [{item_code, si_detail, qty}], total, reason
  payment          customer, amount, method, reference, notes
  customer         customer_name, mobile, address, lat, lng
  customer_update  customer, mobile, address, lat, lng
  visit            customer, outcome, reason, notes, lat, lng
  route_day        day (Saturday..Friday), customers [{customer | customer_client_id, notes}]
  load_request     items [{item_code, qty}], date, notes      (Material Request: warehouse -> van)
  unload           items [{item_code, qty}], notes            (Material Request: van -> warehouse)
  expense          expense_type, amount, notes, photo (data URL)   (Journal Entry from the rep's cash)
  handover         amount, notes        (draft Payment Entry, Internal Transfer: the cashier submits it)

Money a rep collects in cash goes to his own cash account (the account of his cash method):
that balance is what he holds. Expenses and cash refunds are paid from it; a handover moves it
to the main cash box once the cashier confirms (submits) it.
"""

import json
from contextlib import contextmanager

import frappe
from frappe import _
from frappe.utils import add_days, cint, flt, get_datetime, getdate, now_datetime, strip_html

OP_TYPES = {
	"invoice": "Invoice",
	"order": "Order",
	"delivery": "Delivery",
	"return": "Return",
	"payment": "Payment",
	"customer": "Customer",
	"customer_update": "Customer Update",
	"visit": "Visit",
	"route_day": "Route",
	"load_request": "Load Request",
	"unload": "Unload",
	"expense": "Expense",
	"handover": "Cash Handover",
}
WEEKDAYS = ("Saturday", "Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday")
TOLERANCE = 0.05


class SyncConflict(frappe.ValidationError):
	pass


@contextmanager
def as_service_user():
	"""Run as Administrator, then restore the caller's session untouched (frappe.set_user
	would otherwise replace its data, including the CSRF token)."""
	local = frappe.local
	saved = local.session, local.form_dict, local.user_perms
	local.session = frappe._dict(local.session.copy())
	frappe.set_user("Administrator")
	try:
		yield
	finally:
		local.session, local.form_dict, local.user_perms = saved
		local.role_permissions = {}
		local.cache = {}


def process(op: dict, profile, device) -> dict:
	"""Process one operation from the device; returns its result for the device."""
	client_id = str(op.get("client_id") or "").strip()
	op_type = OP_TYPES.get(op.get("type"))
	if not client_id or not op_type:
		return {"client_id": client_id, "status": "Failed", "error": _("Invalid operation")}

	if frappe.db.exists("Mandoob Sync Log", client_id):
		log = frappe.get_doc("Mandoob Sync Log", client_id)
		if log.status == "Synced":
			return _result(log)
		if log.user != profile.user:
			return {"client_id": client_id, "status": "Failed", "error": _("Operation belongs to another user")}
	else:
		log = frappe.new_doc("Mandoob Sync Log")
		log.client_id = client_id

	log.update(
		{
			"op_type": op_type,
			"user": profile.user,
			"device": device.name,
			"receipt_no": op.get("receipt_no"),
			"client_time": _client_time(op),
			"payload": json.dumps(op, ensure_ascii=False, indent=1),
		}
	)
	_run(log, op, profile, device)
	return _result(log)


def retry(log) -> None:
	"""Process a logged operation again (after a manager fixed the cause)."""
	op = json.loads(log.payload)
	profile = frappe.get_doc("Mandoob Profile", log.user)
	device = frappe.get_doc("Mandoob Device", log.device)
	_run(log, op, profile, device)


def _run(log, op, profile, device):
	log.attempts = cint(log.attempts) + 1
	log.synced_on = now_datetime()
	frappe.db.savepoint("mandoob_op")
	try:
		with as_service_user():
			doc = HANDLERS[log.op_type](op, profile, device)
		log.status, log.error = "Synced", None
		log.reference_doctype, log.reference_name = doc.doctype, doc.name
	except Exception as e:
		frappe.db.rollback(save_point="mandoob_op")
		if isinstance(e, frappe.ValidationError):
			log.status = "Conflict"
			log.error = strip_html(str(e) or frappe.get_traceback())[:2000]
		else:
			log.status = "Failed"
			log.error = frappe.get_traceback()[-4000:]
		frappe.clear_messages()
	_locate(log, op, profile)
	log.flags.ignore_permissions = True
	log.save() if not log.is_new() else log.insert()
	_track_receipt_seq(device, op.get("receipt_no"))
	frappe.db.commit()


def _result(log) -> dict:
	return {
		"client_id": log.client_id,
		"status": log.status,
		"doctype": log.reference_doctype,
		"name": log.reference_name,
		"error": log.error if log.status == "Conflict" else (_("Server error") if log.error else None),
	}


# --- helpers -----------------------------------------------------------------------------------


# --- where the operation happened --------------------------------------------------------------

# Operations done with the customer; others (expenses, load requests, route...) only keep the
# position for the rep's track.
AT_CUSTOMER = {"Invoice", "Order", "Delivery", "Return", "Payment", "Visit"}
WEAK_SIGNAL_M = 300  # GPS accuracy worse than this proves nothing


def distance_m(lat1, lng1, lat2, lng2) -> float:
	"""Great-circle distance in metres."""
	from math import asin, cos, radians, sin, sqrt

	p1, p2 = radians(lat1), radians(lat2)
	a = sin((p2 - p1) / 2) ** 2 + cos(p1) * cos(p2) * sin(radians(lng2 - lng1) / 2) ** 2
	return 2 * 6371000 * asin(sqrt(a))


def _op_customer(log, op):
	d = op.get("data") or {}
	if log.reference_doctype and log.reference_name:
		ref = frappe.db.get_value(
			log.reference_doctype,
			log.reference_name,
			["party_type", "party"] if log.reference_doctype == "Payment Entry" else ["customer"],
			as_dict=True,
		)
		if ref:
			if log.reference_doctype == "Payment Entry":
				return ref.party if ref.party_type == "Customer" else None
			return ref.customer
	if d.get("customer") and frappe.db.exists("Customer", d["customer"]):
		return d["customer"]


def _locate(log, op, profile):
	"""Store the device's position with the operation and compare it with the shop's location.

	geo on the op: {lat, lng, accuracy, time} or {error: denied|unavailable|timeout|insecure}.
	"""
	geo = op.get("geo") or {}
	d = op.get("data") or {}
	lat, lng = flt(geo.get("lat")), flt(geo.get("lng"))
	has_fix = bool(lat or lng)
	log.update(
		{
			"latitude": lat if has_fix else None,
			"longitude": lng if has_fix else None,
			"accuracy": cint(geo.get("accuracy")) if has_fix else None,
			"location_time": _client_time({"client_time": geo.get("time")}) if has_fix and geo.get("time") else None,
			"location_status": None if has_fix else (geo.get("error") or "missing"),
			"customer": None,
			"location_check": None,
			"distance_m": None,
		}
	)
	if log.op_type not in AT_CUSTOMER:
		return
	customer = _op_customer(log, op)
	log.customer = customer
	if d.get("by_phone") or (log.op_type == "Payment" and _is_transfer(profile, d.get("method"))):
		log.location_check = "Remote"
		return
	if not has_fix:
		log.location_check = "No Location"
		return
	shop = frappe.db.get_value("Customer", customer, ["mandoob_latitude", "mandoob_longitude"], as_dict=True) if customer else None
	if not shop or not (shop.mandoob_latitude or shop.mandoob_longitude):
		log.location_check = "Shop Has No Location"
		return
	dist = distance_m(lat, lng, flt(shop.mandoob_latitude), flt(shop.mandoob_longitude))
	log.distance_m = round(dist)
	radius = cint(frappe.db.get_single_value("Mandoob Settings", "location_radius")) or 150
	if dist <= radius:
		log.location_check = "At Shop"
	elif cint(geo.get("accuracy")) > WEAK_SIGNAL_M and dist - cint(geo.get("accuracy")) <= radius:
		log.location_check = "Weak Signal"
	else:
		log.location_check = "Far From Shop"


def _is_transfer(profile, method):
	method = method or profile.mode_of_payment
	return frappe.get_cached_value("Mode of Payment", method, "type") not in ("Cash", None)


def _client_time(op):
	try:
		t = get_datetime(op.get("client_time"))
	except Exception:
		t = None
	now = now_datetime()
	return min(t, now) if t else now


def _posting(op):
	t = _client_time(op)
	return {"set_posting_time": 1, "posting_date": getdate(t), "posting_time": t.strftime("%H:%M:%S")}


def _trace(op, profile, device):
	return {
		"mandoob_receipt_no": op.get("receipt_no"),
		"mandoob_user": profile.user,
		"mandoob_device": device.name,
		"mandoob_client_id": op["client_id"],
	}


def _track_receipt_seq(device, receipt_no):
	"""Remember the highest receipt number per device, so a reinstalled app continues after it."""
	try:
		seq = int(str(receipt_no).rsplit("-", 1)[-1])
	except (TypeError, ValueError):
		return
	if seq > cint(device.last_receipt_seq):
		frappe.db.set_value("Mandoob Device", device.name, "last_receipt_seq", seq, update_modified=False)
		device.last_receipt_seq = seq


def _synced_doc(client_id):
	return frappe.db.get_value("Mandoob Sync Log", {"name": client_id, "status": "Synced"}, "reference_name")


def resolve_customer(data: dict) -> str:
	"""Customer by server name, or by the client_id of a customer created on the device."""
	if data.get("customer") and frappe.db.exists("Customer", data["customer"]):
		return data["customer"]
	cid = data.get("customer_client_id")
	if cid:
		name = _synced_doc(cid) or frappe.db.get_value("Customer", {"mandoob_client_id": cid}, "name")
		if name:
			return name
		raise SyncConflict(_("The new customer of this operation has not synced yet"))
	raise SyncConflict(_("Customer {0} not found").format(data.get("customer")))


def payment_method(profile, method=None):
	"""(mode_of_payment, account) for a method the rep may use; default: the cash mode."""
	from erpnext.accounts.doctype.sales_invoice.sales_invoice import get_bank_cash_account

	method = method or profile.mode_of_payment
	row = next((r for r in profile.get("payment_methods") or [] if r.mode_of_payment == method), None)
	if not row and method != profile.mode_of_payment:
		raise SyncConflict(_("Payment method {0} is not allowed for this rep").format(method))
	account = (row.account if row else None) or (
		get_bank_cash_account(method, profile.company) or {}
	).get("account")
	if not account:
		raise SyncConflict(_("Mode of Payment {0} has no account for company {1}").format(method, profile.company))
	return method, account


def cash_account(profile):
	"""The rep's cash box: the account of his default cash method."""
	return payment_method(profile, profile.mode_of_payment)[1]


def handover_account(profile):
	return profile.handover_account or frappe.get_cached_value("Company", profile.company, "default_cash_account")


def account_balance(account, company):
	return flt(
		frappe.db.sql(
			"select sum(debit - credit) from `tabGL Entry` where account = %s and company = %s and is_cancelled = 0",
			(account, company),
		)[0][0]
	)


def _check_discounts(profile, items, discount_amount):
	max_pct = flt(profile.max_discount_percent)
	for row in items:
		if flt(row.get("discount")) > max_pct + 0.001:
			raise SyncConflict(
				_("Discount {0}% on {1} is above the rep's limit {2}%").format(row.get("discount"), row["item_code"], max_pct)
			)
	if flt(discount_amount):
		gross = sum(flt(r["qty"]) * flt(r["rate"]) for r in items)
		pct = flt(discount_amount) / gross * 100 if gross else 100
		if pct > max_pct + 0.01:
			raise SyncConflict(_("Invoice discount {0}% is above the rep's limit {1}%").format(round(pct, 2), max_pct))


def _set_lines(doc, items, warehouse, profile, extra=None):
	for row in items:
		doc.append(
			"items",
			{
				"item_code": row["item_code"],
				"qty": flt(row["qty"]),
				"warehouse": warehouse,
				"cost_center": profile.cost_center,
				**(extra or {}),
			},
		)
	if profile.sales_person:
		doc.append("sales_team", {"sales_person": profile.sales_person, "allocated_percentage": 100})


def _apply_device_prices(doc, items, discount_amount):
	"""The device's prices and discounts are what the customer saw."""
	for item, row in zip(doc.items, items, strict=True):
		rate = flt(row["rate"])
		item.price_list_rate = flt(row.get("price")) or item.price_list_rate or rate
		item.discount_percentage = flt(row.get("discount"))
		item.rate = rate
		item.margin_type = None
	doc.apply_discount_on = "Net Total"
	doc.additional_discount_percentage = 0
	doc.discount_amount = flt(discount_amount)
	doc.taxes_and_charges = None
	doc.set("taxes", [])
	doc.calculate_taxes_and_totals()


def _check_total(doc, data, label=None):
	if data.get("total") is None:
		return
	device, erp = abs(flt(data["total"])), abs(flt(doc.grand_total))
	if abs(device - erp) > TOLERANCE:
		raise SyncConflict(_("Total on the device {0} differs from ERPNext {1}").format(device, erp))


def _pay_invoice(si, amount, op, profile, device, method=None, reference=None):
	from erpnext.accounts.doctype.payment_entry.payment_entry import get_payment_entry

	mode, account = payment_method(profile, method)
	pe = get_payment_entry("Sales Invoice", si.name, party_amount=amount)
	pe.update(
		{
			"mode_of_payment": mode,
			"paid_to": account,
			"posting_date": si.posting_date,
			"reference_no": reference or op.get("receipt_no"),
			"reference_date": si.posting_date,
			"paid_amount": amount,
			"received_amount": amount,
			**_trace(op, profile, device),
		}
	)
	pe.references[0].allocated_amount = amount
	pe.setup_party_account_field()
	pe.set_missing_values()
	pe.paid_to = account
	pe.insert()
	pe.submit()
	return pe


def _settle(si, paid, op, profile, device, method=None, reference=None):
	"""Money received with an invoice: first for this invoice, the rest for older debts."""
	paid = flt(paid)
	if paid <= 0:
		return
	now = min(paid, flt(si.outstanding_amount))
	if now > 0:
		_pay_invoice(si, now, op, profile, device, method, reference)
	if paid - now > 0.005:
		_collect(si.customer, paid - now, op, profile, device, method, reference, _("Paid with {0}").format(si.name), si.posting_date)


def _negative_stock_retry(build):
	"""Post at the time on the device; if the van was short then but has the stock by the end
	of that day (the load was entered later than it happened), post at the end of that day."""
	from erpnext.stock.stock_ledger import NegativeStockError

	frappe.db.savepoint("mandoob_stock")
	try:
		return build(False)
	except NegativeStockError:
		frappe.db.rollback(save_point="mandoob_stock")
		frappe.clear_messages()
	try:
		return build(True)
	except NegativeStockError as e:
		raise SyncConflict(
			f"{strip_html(str(e))}\n"
			+ _("Load the missing quantity into the van with a date on or before the sale, then press Retry.")
		) from e


# --- handlers ----------------------------------------------------------------------------------


def make_customer(op, profile, device):
	d = op.get("data") or {}
	existing = frappe.db.get_value("Customer", {"mandoob_client_id": op["client_id"]}, "name")
	if existing:
		return frappe.get_doc("Customer", existing)
	name = (d.get("customer_name") or "").strip()
	if not name:
		raise SyncConflict(_("Customer name is required"))
	customer = frappe.new_doc("Customer")
	customer.update(
		{
			"customer_name": name,
			"customer_type": "Individual",
			"customer_group": profile.customer_group
			or frappe.db.get_single_value("Selling Settings", "customer_group")
			or frappe.db.get_value("Customer Group", {"is_group": 0}, "name"),
			"territory": profile.territory
			or frappe.db.get_single_value("Selling Settings", "territory")
			or frappe.db.get_value("Territory", {"is_group": 0}, "name"),
			"mobile_no": (d.get("mobile") or "").strip() or None,
			"mandoob_client_id": op["client_id"],
			"mandoob_address": d.get("address"),
			"mandoob_latitude": flt(d.get("lat")) or None,
			"mandoob_longitude": flt(d.get("lng")) or None,
		}
	)
	customer.insert()
	return customer


def update_customer(op, profile, device):
	d = op.get("data") or {}
	customer = frappe.get_doc("Customer", resolve_customer(d))
	if d.get("lat") and d.get("lng"):
		customer.mandoob_latitude, customer.mandoob_longitude = flt(d["lat"]), flt(d["lng"])
	if d.get("address") is not None:
		customer.mandoob_address = d["address"]
	mobile = (d.get("mobile") or "").strip()
	if mobile and mobile != customer.mobile_no:
		if customer.customer_primary_contact:
			contact = frappe.get_doc("Contact", customer.customer_primary_contact)
			if mobile not in [p.phone for p in contact.phone_nos]:
				for p in contact.phone_nos:
					p.is_primary_mobile_no = 0
				contact.add_phone(mobile, is_primary_mobile_no=1)
				contact.save()
		customer.mobile_no = mobile
	customer.save()
	return customer


def make_invoice(op, profile, device):
	"""Sales Invoice (stock out of the van) plus a Payment Entry for what was paid."""
	d = op.get("data") or {}
	items = d.get("items") or []
	if not items:
		raise SyncConflict(_("Invoice has no items"))
	if not profile.warehouse or not cint(profile.allow_van_sales):
		raise SyncConflict(_("This rep may not sell from a van"))
	_check_discounts(profile, items, d.get("discount_amount"))
	paid = flt(d.get("paid"))

	def build(end_of_day):
		posting = _posting(op)
		if end_of_day:
			posting["posting_time"] = "23:59:59"
		si = frappe.new_doc("Sales Invoice")
		si.update(
			{
				"company": profile.company,
				"customer": resolve_customer(d),
				**posting,
				"selling_price_list": profile.price_list,
				"ignore_pricing_rule": 1,
				"update_stock": 1,
				"set_warehouse": profile.warehouse,
				"cost_center": profile.cost_center,
				"disable_rounded_total": 1,
				"remarks": d.get("notes") or _("Van sale {0}").format(op.get("receipt_no")),
				**_trace(op, profile, device),
			}
		)
		_set_lines(si, items, profile.warehouse, profile)
		si.set_missing_values()
		_apply_device_prices(si, items, d.get("discount_amount"))
		_check_total(si, d)
		if paid < flt(si.grand_total) - 0.005 and not profile.allow_credit:
			raise SyncConflict(_("Credit sales are not allowed for this rep"))
		si.insert()
		si.submit()
		return si

	si = _negative_stock_retry(build)
	_settle(si, paid, op, profile, device, d.get("method"), d.get("reference"))
	return si


def make_order(op, profile, device):
	"""Sales Order for the main warehouse to prepare; a delivery rep delivers it."""
	d = op.get("data") or {}
	items = d.get("items") or []
	if not items:
		raise SyncConflict(_("Order has no items"))
	if not profile.source_warehouse:
		raise SyncConflict(_("This rep has no Main Warehouse for orders"))
	_check_discounts(profile, items, d.get("discount_amount"))
	date = getdate(_client_time(op))
	lead = cint(frappe.get_cached_doc("Mandoob Settings").order_lead_days or 1)
	delivery_date = getdate(d.get("delivery_date")) if d.get("delivery_date") else add_days(date, lead)
	delivery_date = max(delivery_date, date)
	so = frappe.new_doc("Sales Order")
	so.update(
		{
			"company": profile.company,
			"customer": resolve_customer(d),
			"transaction_date": date,
			"delivery_date": delivery_date,
			"selling_price_list": profile.price_list,
			"ignore_pricing_rule": 1,
			"set_warehouse": profile.source_warehouse,
			"disable_rounded_total": 1,
			"mandoob_delivery_user": profile.default_delivery_user,
			"mandoob_stage": "New",
			"mandoob_notes": d.get("notes"),
			**_trace(op, profile, device),
		}
	)
	_set_lines(so, items, profile.source_warehouse, profile, {"delivery_date": delivery_date})
	so.set_missing_values()
	_apply_device_prices(so, items, d.get("discount_amount"))
	_check_total(so, d)
	so.insert()
	so.submit()
	advance = min(flt(d.get("paid")), flt(so.grand_total))
	if advance > 0:
		_pay_order(so, advance, op, profile, device, d.get("method"), d.get("reference"))
	return so


def _pay_order(so, amount, op, profile, device, method=None, reference=None):
	"""An advance on a Sales Order; the delivery invoice uses it up automatically."""
	from erpnext.accounts.doctype.payment_entry.payment_entry import get_payment_entry

	mode, account = payment_method(profile, method)
	pe = get_payment_entry("Sales Order", so.name, party_amount=amount)
	pe.update(
		{
			"mode_of_payment": mode,
			"paid_to": account,
			"posting_date": so.transaction_date,
			"reference_no": reference or op.get("receipt_no"),
			"reference_date": so.transaction_date,
			"paid_amount": amount,
			"received_amount": amount,
			"remarks": _("Advance on order {0}").format(so.name),
			**_trace(op, profile, device),
		}
	)
	pe.references[0].allocated_amount = amount
	pe.setup_party_account_field()
	pe.set_missing_values()
	pe.paid_to = account
	pe.insert()
	pe.submit()
	return pe


def order_advance_left(so_names):
	"""Advance paid on each order and not yet used by its invoices."""
	if not so_names:
		return {}
	return dict(
		frappe.db.sql(
			"""select r.reference_name, sum(r.allocated_amount) from `tabPayment Entry Reference` r
			join `tabPayment Entry` p on p.name = r.parent
			where p.docstatus = 1 and r.reference_doctype = 'Sales Order' and r.reference_name in %s
			group by r.reference_name""",
			(tuple(so_names),),
		)
	)


def make_delivery(op, profile, device):
	"""Deliver (part of) a Sales Order from the delivery rep's van: Sales Invoice with stock,
	plus payment."""
	from erpnext.selling.doctype.sales_order.sales_order import make_sales_invoice

	d = op.get("data") or {}
	so_name = d.get("sales_order")
	if not so_name or not frappe.db.exists("Sales Order", so_name):
		raise SyncConflict(_("Sales Order {0} not found").format(so_name))
	so = frappe.get_doc("Sales Order", so_name)
	if so.docstatus != 1 or so.status in ("Closed", "Completed", "Cancelled"):
		raise SyncConflict(_("Sales Order {0} is {1}").format(so_name, _(so.status)))
	if so.mandoob_delivery_user and so.mandoob_delivery_user != profile.user:
		raise SyncConflict(_("Sales Order {0} is assigned to {1}").format(so_name, so.mandoob_delivery_user))
	if not profile.warehouse or not (cint(profile.allow_delivery) or profile.rep_type == "Delivery"):
		raise SyncConflict(_("This rep may not deliver orders"))
	qty = {r["so_detail"]: flt(r["qty"]) for r in d.get("items") or [] if flt(r.get("qty")) > 0}
	if not qty:
		raise SyncConflict(_("Nothing to deliver"))
	paid = flt(d.get("paid"))

	def build(end_of_day):
		posting = _posting(op)
		if end_of_day:
			posting["posting_time"] = "23:59:59"
		si = make_sales_invoice(so.name)
		si.set("items", [i for i in si.items if i.so_detail in qty])
		for item in si.items:
			pending = flt(frappe.db.get_value("Sales Order Item", item.so_detail, "qty")) - flt(
				frappe.db.get_value("Sales Order Item", item.so_detail, "delivered_qty")
			)
			if qty[item.so_detail] > pending + 0.0001:
				raise SyncConflict(_("Only {0} of {1} left to deliver").format(pending, item.item_code))
			item.qty = qty[item.so_detail]
			item.warehouse = profile.warehouse
		si.update(
			{
				**posting,
				"update_stock": 1,
				"set_warehouse": profile.warehouse,
				"disable_rounded_total": 1,
				"remarks": _("Delivery of {0}").format(so.name),
				**_trace(op, profile, device),
			}
		)
		# The order's header discount, in proportion to what is delivered now.
		si.apply_discount_on = "Net Total"
		si.additional_discount_percentage = 0
		si.discount_amount = 0
		si.calculate_taxes_and_totals()
		so_items = {i.name: i for i in so.items}
		si.discount_amount = sum(
			(flt(so_items[i.so_detail].rate) - flt(so_items[i.so_detail].net_rate)) * flt(i.qty) for i in si.items
		)
		si.calculate_taxes_and_totals()
		_check_total(si, d)
		# Use the advance paid on this order (what the device showed as "advance"). Other credit
		# of the customer stays in his balance.
		si.allocate_advances_automatically = 1
		si.set_advances()
		mine = set(
			frappe.get_all(
				"Payment Entry Reference",
				filters={"reference_doctype": "Sales Order", "reference_name": so.name, "docstatus": 1},
				pluck="parent",
			)
		)
		si.set("advances", [a for a in si.advances if a.reference_type == "Payment Entry" and a.reference_name in mine])
		si.allocate_advances_automatically = 0  # keep this list when the invoice is saved
		si.calculate_taxes_and_totals()
		si.insert()
		si.submit()
		return si

	si = _negative_stock_retry(build)
	_settle(si, paid, op, profile, device, d.get("method"), d.get("reference"))
	return si


def make_return(op, profile, device):
	"""Credit note against an earlier invoice: stock back into the returns warehouse, the
	customer's balance goes down. Prices come from the original invoice, including its
	invoice-level discount in proportion."""
	from erpnext.accounts.doctype.sales_invoice.sales_invoice import make_sales_return

	d = op.get("data") or {}
	original = d.get("against") or (_synced_doc(d["against_client_id"]) if d.get("against_client_id") else None)
	if not original:
		raise SyncConflict(_("The invoice of this return has not synced yet"))
	orig = frappe.get_doc("Sales Invoice", original)
	if orig.docstatus != 1 or orig.is_return:
		raise SyncConflict(_("Invoice {0} cannot take returns").format(original))
	wanted = [r for r in d.get("items") or [] if flt(r.get("qty")) > 0]
	if not wanted:
		raise SyncConflict(_("Nothing to return"))
	warehouse = profile.return_warehouse or profile.warehouse or profile.source_warehouse

	def returned_qty(si_detail):
		return -flt(
			frappe.db.sql(
				"""select sum(i.qty) from `tabSales Invoice Item` i join `tabSales Invoice` s on s.name = i.parent
				where s.docstatus = 1 and s.is_return = 1 and s.return_against = %s and i.sales_invoice_item = %s""",
				(orig.name, si_detail),
			)[0][0]
		)

	def build(end_of_day):
		ret = make_sales_return(orig.name)
		rows = []
		for want in wanted:
			src = next(
				(i for i in ret.items if (want.get("si_detail") and i.sales_invoice_item == want["si_detail"]) or
				 (not want.get("si_detail") and i.item_code == want["item_code"] and i not in rows)),
				None,
			)
			if not src:
				raise SyncConflict(_("{0} was not on invoice {1}").format(want.get("item_code"), orig.name))
			sold = flt(frappe.db.get_value("Sales Invoice Item", src.sales_invoice_item, "qty"))
			left = sold - returned_qty(src.sales_invoice_item)
			if flt(want["qty"]) > left + 0.0001:
				raise SyncConflict(_("Only {0} of {1} can still be returned").format(left, src.item_code))
			src.qty = -flt(want["qty"])
			src.warehouse = warehouse
			rows.append(src)
		ret.set("items", rows)
		posting = _posting(op)
		if end_of_day:
			posting["posting_time"] = "23:59:59"
		ret.update(
			{
				**posting,
				"update_stock": 1,
				"set_warehouse": warehouse,
				"disable_rounded_total": 1,
				"remarks": _("Return: {0}").format(d.get("reason") or "-"),
				**_trace(op, profile, device),
			}
		)
		ret.set("payments", [])
		ret.is_pos = 0
		ret.apply_discount_on = "Net Total"
		ret.additional_discount_percentage = 0
		gross = sum(flt(i.rate) * flt(i.qty) for i in orig.items)
		back = sum(flt(i.rate) * flt(i.qty) for i in rows)  # negative
		ret.discount_amount = flt(orig.discount_amount) * back / gross if gross else 0
		ret.calculate_taxes_and_totals()
		_check_total(ret, d)
		ret.insert()
		ret.submit()
		return ret

	refund = flt(d.get("refund"))
	if refund > 0 and not cint(profile.allow_cash_refund):
		raise SyncConflict(_("This rep may not refund cash"))
	ret = _negative_stock_retry(build)
	if refund > 0:
		_refund(ret, min(refund, -flt(ret.grand_total)), op, profile, device)
	return ret


def _refund(ret, amount, op, profile, device):
	"""Cash paid back to the customer for a return, from the rep's cash box."""
	from erpnext.accounts.doctype.payment_entry.payment_entry import get_payment_entry

	account = cash_account(profile)
	ret.reload()
	pe = get_payment_entry("Sales Invoice", ret.name, party_amount=amount)
	pe.update(
		{
			"mode_of_payment": profile.mode_of_payment,
			"paid_from": account,
			"posting_date": ret.posting_date,
			"reference_no": op.get("receipt_no"),
			"reference_date": ret.posting_date,
			"paid_amount": amount,
			"received_amount": amount,
			"remarks": _("Cash refund for return {0}").format(ret.name),
			**_trace(op, profile, device),
		}
	)
	pe.references[0].allocated_amount = -amount
	pe.setup_party_account_field()
	pe.set_missing_values()
	pe.paid_from = account
	pe.insert()
	pe.submit()
	return pe


def make_payment(op, profile, device):
	"""Money collected from a customer (cash or transfer), allocated to the oldest unpaid
	invoices first."""
	d = op.get("data") or {}
	amount = flt(d.get("amount"))
	if amount <= 0:
		raise SyncConflict(_("Amount must be more than zero"))
	return _collect(
		resolve_customer(d), amount, op, profile, device, d.get("method"), d.get("reference"),
		d.get("notes") or _("Van collection {0}").format(op.get("receipt_no")), getdate(_client_time(op)),
	)


def _collect(customer, amount, op, profile, device, method, reference, remarks, posting_date):
	mode, account = payment_method(profile, method)
	pe = frappe.new_doc("Payment Entry")
	pe.update(
		{
			"payment_type": "Receive",
			"company": profile.company,
			"party_type": "Customer",
			"party": customer,
			"posting_date": posting_date,
			"mode_of_payment": mode,
			"paid_to": account,
			"paid_amount": amount,
			"received_amount": amount,
			"reference_no": reference or op.get("receipt_no"),
			"reference_date": posting_date,
			"remarks": remarks,
			**_trace(op, profile, device),
		}
	)
	pe.setup_party_account_field()
	pe.set_missing_values()
	pe.paid_to = account
	remaining = amount
	for inv in frappe.get_all(
		"Sales Invoice",
		filters={"customer": customer, "company": profile.company, "docstatus": 1, "outstanding_amount": (">", 0)},
		fields=["name", "grand_total", "outstanding_amount", "due_date"],
		order_by="posting_date asc, creation asc",
	):
		if remaining <= 0:
			break
		alloc = min(remaining, flt(inv.outstanding_amount))
		pe.append(
			"references",
			{
				"reference_doctype": "Sales Invoice",
				"reference_name": inv.name,
				"total_amount": inv.grand_total,
				"outstanding_amount": inv.outstanding_amount,
				"due_date": inv.due_date,
				"allocated_amount": alloc,
			},
		)
		remaining -= alloc
	pe.set_amounts()
	pe.insert()
	pe.submit()
	return pe


def make_visit(op, profile, device):
	d = op.get("data") or {}
	customer = resolve_customer(d)
	visit = frappe.new_doc("Mandoob Visit")
	visit.update(
		{
			"customer": customer,
			"outcome": d.get("outcome") or "No Sale",
			"reason": d.get("reason"),
			"notes": d.get("notes"),
			"latitude": flt(d.get("lat")) or None,
			"longitude": flt(d.get("lng")) or None,
			"user": profile.user,
			"visit_time": _client_time(op),
			"client_id": op["client_id"],
			"device": device.name,
		}
	)
	visit.insert()
	# First location recorded for a shop becomes its location.
	if d.get("lat") and d.get("lng") and not frappe.db.get_value("Customer", customer, "mandoob_latitude"):
		frappe.db.set_value(
			"Customer", customer, {"mandoob_latitude": flt(d["lat"]), "mandoob_longitude": flt(d["lng"])}
		)
	return visit


def make_route_day(op, profile, device):
	"""The rep's own list of shops for one weekday (replaces that day)."""
	d = op.get("data") or {}
	day = d.get("day")
	if day not in WEEKDAYS:
		raise SyncConflict(_("Invalid day {0}").format(day))
	doc = frappe.get_doc("Mandoob Profile", profile.name)
	keep = [r for r in doc.route if r.day != day]
	seen = set()
	for row in d.get("customers") or []:
		customer = resolve_customer(row)
		if customer in seen:
			continue
		seen.add(customer)
		keep.append(frappe._dict(day=day, customer=customer, notes=row.get("notes")))
	order = {w: i for i, w in enumerate(WEEKDAYS)}
	keep.sort(key=lambda r: order.get(r.day, 9))
	doc.set("route", [{"day": r.day, "customer": r.customer, "notes": r.notes} for r in keep])
	doc.flags.ignore_permissions = True
	doc.save()
	return doc


def create_stock_request(profile, kind, lines, schedule_date=None, notes=None, trace=None):
	"""Material Request (Material Transfer) between the main warehouse and the rep's van,
	submitted right away so the storekeeper can prepare it: Create > Material Transfer."""
	if not profile.warehouse or not profile.source_warehouse:
		raise SyncConflict(_("This rep needs a Van Warehouse and a Main Warehouse"))
	if not cint(profile.allow_stock_requests):
		raise SyncConflict(_("This rep may not request van loads"))
	lines = [l for l in lines or [] if flt(l.get("qty")) > 0]
	if not lines:
		raise SyncConflict(_("No quantities"))
	src, dst = (profile.source_warehouse, profile.warehouse) if kind == "Load" else (profile.warehouse, profile.return_warehouse or profile.source_warehouse)
	date = getdate(schedule_date) if schedule_date else getdate()
	mr = frappe.new_doc("Material Request")
	mr.update(
		{
			"material_request_type": "Material Transfer",
			"company": profile.company,
			"transaction_date": min(getdate(), date),
			"schedule_date": max(getdate(), date),
			"set_from_warehouse": src,
			"set_warehouse": dst,
			"mandoob_kind": kind,
			**(trace or {"mandoob_user": profile.user}),
		}
	)
	for l in lines:
		mr.append(
			"items",
			{
				"item_code": l["item_code"],
				"qty": flt(l["qty"]),
				"schedule_date": mr.schedule_date,
				"from_warehouse": src,
				"warehouse": dst,
			},
		)
	if notes:
		mr.mandoob_notes = notes
	mr.flags.ignore_permissions = True
	mr.insert()
	mr.submit()
	from mandoob.telegram import bot

	bot.notify_stock_request(mr)
	return mr


def make_load_request(op, profile, device):
	d = op.get("data") or {}
	return create_stock_request(profile, "Load", d.get("items"), d.get("date"), d.get("notes"), _trace(op, profile, device))


def make_unload(op, profile, device):
	d = op.get("data") or {}
	return create_stock_request(profile, "Unload", d.get("items"), None, d.get("notes"), _trace(op, profile, device))


def make_expense(op, profile, device):
	"""An expense the rep paid from his cash (fuel, repairs...): Journal Entry."""
	d = op.get("data") or {}
	if not cint(profile.allow_expenses):
		raise SyncConflict(_("This rep may not record expenses"))
	amount = flt(d.get("amount"))
	if amount <= 0:
		raise SyncConflict(_("Amount must be more than zero"))
	types = frappe.get_cached_doc("Mandoob Settings").get("expense_types") or []
	et = next((t for t in types if t.expense_type == d.get("expense_type")), None)
	if not et:
		raise SyncConflict(_("Unknown expense type {0}").format(d.get("expense_type")))
	if flt(et.max_amount) and amount > flt(et.max_amount):
		raise SyncConflict(_("{0} is above the limit {1} for {2}").format(amount, et.max_amount, et.expense_type))
	if et.needs_photo and not d.get("photo"):
		raise SyncConflict(_("A photo of the receipt is required for {0}").format(et.expense_type))
	posting_date = getdate(_client_time(op))
	remark = f"{et.expense_type}: {d.get('notes') or ''} ({op.get('receipt_no')})"
	je = frappe.new_doc("Journal Entry")
	je.update(
		{
			"voucher_type": "Cash Entry",
			"company": profile.company,
			"posting_date": posting_date,
			"user_remark": remark,
			"cheque_no": op.get("receipt_no"),
			"cheque_date": posting_date,
			**_trace(op, profile, device),
		}
	)
	je.append("accounts", {"account": et.account, "debit_in_account_currency": amount, "cost_center": profile.cost_center})
	je.append("accounts", {"account": cash_account(profile), "credit_in_account_currency": amount, "cost_center": profile.cost_center})
	je.insert()
	je.submit()
	_attach_photo(d.get("photo"), "Journal Entry", je.name, op.get("receipt_no"))
	from mandoob.telegram import bot

	bot.notify_expense(je.name, profile.user, et.expense_type, amount)
	return je


def _attach_photo(data_url, doctype, name, label):
	if not data_url or "," not in str(data_url):
		return
	import base64

	from frappe.utils.file_manager import save_file

	head, b64 = data_url.split(",", 1)
	ext = "png" if "png" in head else "jpg"
	try:
		content = base64.b64decode(b64)
	except Exception:
		return
	if len(content) > 3 * 1024 * 1024:
		return
	save_file(f"{label or 'receipt'}.{ext}", content, doctype, name, is_private=1)


def make_handover(op, profile, device):
	"""The rep hands cash to the main cash box. Draft Payment Entry (Internal Transfer) until
	the cashier counts the money and submits it."""
	d = op.get("data") or {}
	amount = flt(d.get("amount"))
	if amount <= 0:
		raise SyncConflict(_("Amount must be more than zero"))
	src, dst = cash_account(profile), handover_account(profile)
	if not dst or src == dst:
		raise SyncConflict(_("Set 'Hand Cash Over To' on the rep's profile (a cash account other than his own)"))
	pending = flt(
		frappe.db.sql(
			"select sum(paid_amount) from `tabPayment Entry` where docstatus = 0 and payment_type = 'Internal Transfer' and paid_from = %s",
			src,
		)[0][0]
	)
	held = account_balance(src, profile.company) - pending
	if amount > held + TOLERANCE:
		raise SyncConflict(_("The rep holds {0} in cash, less than {1}").format(round(held, 2), amount))
	posting_date = getdate(_client_time(op))
	pe = frappe.new_doc("Payment Entry")
	pe.update(
		{
			"payment_type": "Internal Transfer",
			"company": profile.company,
			"posting_date": posting_date,
			"mode_of_payment": profile.mode_of_payment,
			"paid_from": src,
			"paid_to": dst,
			"paid_amount": amount,
			"received_amount": amount,
			"reference_no": op.get("receipt_no"),
			"reference_date": posting_date,
			"remarks": _("Cash handover from {0}: {1}").format(profile.full_name or profile.user, d.get("notes") or ""),
			**_trace(op, profile, device),
		}
	)
	pe.set_missing_values()
	pe.paid_from, pe.paid_to = src, dst
	pe.insert()
	from mandoob.telegram import bot

	bot.notify_handover(pe.name)
	return pe


HANDLERS = {
	"Invoice": make_invoice,
	"Order": make_order,
	"Delivery": make_delivery,
	"Return": make_return,
	"Payment": make_payment,
	"Customer": make_customer,
	"Customer Update": update_customer,
	"Visit": make_visit,
	"Route": make_route_day,
	"Load Request": make_load_request,
	"Unload": make_unload,
	"Expense": make_expense,
	"Cash Handover": make_handover,
}
