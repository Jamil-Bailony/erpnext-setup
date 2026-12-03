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
"""

import json
from contextlib import contextmanager

import frappe
from frappe import _
from frappe.utils import cint, flt, get_datetime, getdate, now_datetime, strip_html

OP_TYPES = {"invoice": "Invoice", "payment": "Payment", "customer": "Customer", "visit": "Visit"}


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


def resolve_customer(data: dict) -> str:
	"""Customer by server name, or by the client_id of a customer created on the device."""
	if data.get("customer") and frappe.db.exists("Customer", data["customer"]):
		return data["customer"]
	cid = data.get("customer_client_id")
	if cid:
		name = frappe.db.get_value(
			"Mandoob Sync Log", {"name": cid, "status": "Synced"}, "reference_name"
		) or frappe.db.get_value("Customer", {"mandoob_client_id": cid}, "name")
		if name:
			return name
		raise SyncConflict(_("The new customer of this operation has not synced yet"))
	raise SyncConflict(_("Customer {0} not found").format(data.get("customer")))


def _cash_account(profile):
	from erpnext.accounts.doctype.sales_invoice.sales_invoice import get_bank_cash_account

	account = (get_bank_cash_account(profile.mode_of_payment, profile.company) or {}).get("account")
	if not account:
		raise SyncConflict(
			_("Mode of Payment {0} has no account for company {1}").format(profile.mode_of_payment, profile.company)
		)
	return account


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
		}
	)
	customer.insert()
	return customer


def make_invoice(op, profile, device):
	"""Sales Invoice (stock out of the van) plus a Payment Entry for the cash received.

	Posted at the time on the device. If the van was short at that moment but has the stock
	by the end of that day (the load was entered later than it happened), post at the end of
	that day instead; otherwise it stays a Conflict for the manager."""
	from erpnext.stock.stock_ledger import NegativeStockError

	frappe.db.savepoint("mandoob_si")
	try:
		return _make_invoice(op, profile, device)
	except NegativeStockError:
		frappe.db.rollback(save_point="mandoob_si")
		frappe.clear_messages()
	try:
		return _make_invoice(op, profile, device, end_of_day=True)
	except NegativeStockError as e:
		raise SyncConflict(
			f"{strip_html(str(e))}\n"
			+ _("Load the missing quantity into the van with a date on or before the sale, then press Retry.")
		) from e


def _make_invoice(op, profile, device, end_of_day=False):
	d = op.get("data") or {}
	items = d.get("items") or []
	if not items:
		raise SyncConflict(_("Invoice has no items"))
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
	for row in items:
		si.append(
			"items",
			{
				"item_code": row["item_code"],
				"qty": flt(row["qty"]),
				"warehouse": profile.warehouse,
				"cost_center": profile.cost_center,
			},
		)
	if profile.sales_person:
		si.append("sales_team", {"sales_person": profile.sales_person, "allocated_percentage": 100})
	si.set_missing_values()
	# The device's prices are what the customer saw on the receipt.
	for item, row in zip(si.items, items, strict=True):
		item.rate = flt(row["rate"])
		item.price_list_rate = item.price_list_rate or item.rate
		item.discount_percentage = 0
		item.margin_type = None
	si.taxes_and_charges = None
	si.set("taxes", [])
	si.calculate_taxes_and_totals()

	client_total = flt(d.get("total"))
	if d.get("total") is not None and abs(flt(si.grand_total) - client_total) > 0.01:
		raise SyncConflict(
			_("Total on the device {0} differs from ERPNext {1}").format(client_total, si.grand_total)
		)
	paid = flt(d.get("paid"))
	if paid < flt(si.grand_total) - 0.005 and not profile.allow_credit:
		raise SyncConflict(_("Credit sales are not allowed for this rep"))

	si.insert()
	si.submit()
	if paid > 0:
		_pay_invoice(si, min(paid, flt(si.outstanding_amount)), op, profile, device)
	return si


def _pay_invoice(si, amount, op, profile, device):
	from erpnext.accounts.doctype.payment_entry.payment_entry import get_payment_entry

	pe = get_payment_entry("Sales Invoice", si.name, party_amount=amount)
	pe.update(
		{
			"mode_of_payment": profile.mode_of_payment,
			"paid_to": _cash_account(profile),
			"posting_date": si.posting_date,
			"reference_no": op.get("receipt_no"),
			"reference_date": si.posting_date,
			"paid_amount": amount,
			"received_amount": amount,
			**_trace(op, profile, device),
		}
	)
	pe.references[0].allocated_amount = amount
	pe.setup_party_account_field()
	pe.set_missing_values()
	pe.insert()
	pe.submit()
	return pe


def make_payment(op, profile, device):
	"""Cash collected from a customer, allocated to the oldest unpaid invoices first."""
	d = op.get("data") or {}
	amount = flt(d.get("amount"))
	if amount <= 0:
		raise SyncConflict(_("Amount must be more than zero"))
	customer = resolve_customer(d)
	posting_date = getdate(_client_time(op))

	pe = frappe.new_doc("Payment Entry")
	pe.update(
		{
			"payment_type": "Receive",
			"company": profile.company,
			"party_type": "Customer",
			"party": customer,
			"posting_date": posting_date,
			"mode_of_payment": profile.mode_of_payment,
			"paid_to": _cash_account(profile),
			"paid_amount": amount,
			"received_amount": amount,
			"reference_no": op.get("receipt_no"),
			"reference_date": posting_date,
			"remarks": d.get("notes") or _("Van collection {0}").format(op.get("receipt_no")),
			**_trace(op, profile, device),
		}
	)
	pe.setup_party_account_field()
	pe.set_missing_values()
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
	visit = frappe.new_doc("Mandoob Visit")
	visit.update(
		{
			"customer": resolve_customer(d),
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
	return visit


HANDLERS = {
	"Invoice": make_invoice,
	"Payment": make_payment,
	"Customer": make_customer,
	"Visit": make_visit,
}

