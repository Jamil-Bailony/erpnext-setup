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
}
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
	if not profile.warehouse:
		raise SyncConflict(_("This rep has no van warehouse to sell from"))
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
	if paid > 0:
		_pay_invoice(si, min(paid, flt(si.outstanding_amount)), op, profile, device, d.get("method"), d.get("reference"))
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
	delivery_date = getdate(d.get("delivery_date")) if d.get("delivery_date") else add_days(date, 1)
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
			**_trace(op, profile, device),
		}
	)
	_set_lines(so, items, profile.source_warehouse, profile, {"delivery_date": delivery_date})
	so.set_missing_values()
	_apply_device_prices(so, items, d.get("discount_amount"))
	_check_total(so, d)
	so.insert()
	so.submit()
	if d.get("notes"):
		so.add_comment("Comment", d["notes"])
	return so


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
	if not profile.warehouse:
		raise SyncConflict(_("This rep has no van warehouse to deliver from"))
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
		si.insert()
		si.submit()
		return si

	si = _negative_stock_retry(build)
	if paid > 0:
		_pay_invoice(si, min(paid, flt(si.outstanding_amount)), op, profile, device, d.get("method"), d.get("reference"))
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

	return _negative_stock_retry(build)


def make_payment(op, profile, device):
	"""Money collected from a customer (cash or transfer), allocated to the oldest unpaid
	invoices first."""
	d = op.get("data") or {}
	amount = flt(d.get("amount"))
	if amount <= 0:
		raise SyncConflict(_("Amount must be more than zero"))
	customer = resolve_customer(d)
	mode, account = payment_method(profile, d.get("method"))
	posting_date = getdate(_client_time(op))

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
			"reference_no": d.get("reference") or op.get("receipt_no"),
			"reference_date": posting_date,
			"remarks": d.get("notes") or _("Van collection {0}").format(op.get("receipt_no")),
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


HANDLERS = {
	"Invoice": make_invoice,
	"Order": make_order,
	"Delivery": make_delivery,
	"Return": make_return,
	"Payment": make_payment,
	"Customer": make_customer,
	"Customer Update": update_customer,
	"Visit": make_visit,
}
