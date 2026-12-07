"""Per rep and day: what was sold, returned and ordered, and what money the rep received,
split into cash (to hand over) and transfers (already in a bank or wallet account).

Problems = operations from the device that are not in ERPNext yet (Conflict/Failed in Mandoob
Sync Log): settle only after they are fixed, or the cash count will not match.
"""

import frappe
from frappe import _
from frappe.utils import flt


def execute(filters=None):
	f = frappe._dict(filters or {})
	rows = {}
	mop_type = dict(frappe.get_all("Mode of Payment", fields=["name", "type"], as_list=True))

	def row(user, date):
		key = (user, str(date))
		if key not in rows:
			rows[key] = frappe._dict(
				user=user, date=date, invoices=0, sales=0.0, returns=0.0, credit=0.0, cash=0.0,
				transfers=0.0, orders=0, order_total=0.0, visits=0, no_sale=0, problems=0,
			)
		return rows[key]

	cond = {"docstatus": 1, "mandoob_user": f.user or ("is", "set")}
	dated = {**cond, "posting_date": ("between", [f.from_date, f.to_date])}

	for si in frappe.get_all("Sales Invoice", filters=dated, fields=["mandoob_user", "posting_date", "grand_total", "is_return"]):
		r = row(si.mandoob_user, si.posting_date)
		if si.is_return:
			r.returns += -flt(si.grand_total)
		else:
			r.invoices += 1
			r.sales += flt(si.grand_total)

	for pe in frappe.get_all("Payment Entry", filters=dated, fields=["mandoob_user", "posting_date", "paid_amount", "mode_of_payment"]):
		r = row(pe.mandoob_user, pe.posting_date)
		if mop_type.get(pe.mode_of_payment) == "Cash":
			r.cash += flt(pe.paid_amount)
		else:
			r.transfers += flt(pe.paid_amount)

	for so in frappe.get_all(
		"Sales Order", filters={**cond, "transaction_date": ("between", [f.from_date, f.to_date])},
		fields=["mandoob_user", "transaction_date", "grand_total"],
	):
		r = row(so.mandoob_user, so.transaction_date)
		r.orders += 1
		r.order_total += flt(so.grand_total)

	span = ("between", [f"{f.from_date} 00:00:00", f"{f.to_date} 23:59:59"])
	vcond = {"visit_time": span, **({"user": f.user} if f.user else {})}
	for v in frappe.get_all("Mandoob Visit", filters=vcond, fields=["user", "visit_time", "outcome"]):
		r = row(v.user, v.visit_time.date())
		r.visits += 1
		if v.outcome in ("No Sale", "Closed"):
			r.no_sale += 1

	lcond = {"status": ("in", ["Conflict", "Failed"]), "client_time": span, **({"user": f.user} if f.user else {})}
	for log in frappe.get_all("Mandoob Sync Log", filters=lcond, fields=["user", "client_time"]):
		row(log.user, log.client_time.date()).problems += 1

	data = []
	for r in sorted(rows.values(), key=lambda x: (str(x.date), x.user)):
		r.credit = r.sales - r.returns - r.cash - r.transfers
		data.append(r)

	cur = lambda fn, label, w=120: {"fieldname": fn, "label": label, "fieldtype": "Currency", "width": w}  # noqa: E731
	columns = [
		{"fieldname": "date", "label": _("Date"), "fieldtype": "Date", "width": 100},
		{"fieldname": "user", "label": _("Sales Rep"), "fieldtype": "Link", "options": "User", "width": 180},
		{"fieldname": "invoices", "label": _("Invoices"), "fieldtype": "Int", "width": 70},
		cur("sales", _("Sales")),
		cur("returns", _("Returns")),
		cur("cash", _("Cash to Hand Over"), 140),
		cur("transfers", _("Transfers Received"), 140),
		cur("credit", _("Net Credit")),
		{"fieldname": "orders", "label": _("Orders"), "fieldtype": "Int", "width": 70},
		cur("order_total", _("Orders Total")),
		{"fieldname": "visits", "label": _("Visits"), "fieldtype": "Int", "width": 70},
		{"fieldname": "no_sale", "label": _("No Sale"), "fieldtype": "Int", "width": 80},
		{"fieldname": "problems", "label": _("Sync Problems"), "fieldtype": "Int", "width": 110},
	]
	return columns, data
