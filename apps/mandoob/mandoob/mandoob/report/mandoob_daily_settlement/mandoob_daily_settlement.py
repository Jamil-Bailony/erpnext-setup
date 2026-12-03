"""Per rep and day: what was sold, how much cash the rep must hand over, what is open.

Cash to hand over = cash received at the sale + collections. Problems = operations from the
device that are not in ERPNext yet (Conflict/Failed in Mandoob Sync Log): settle only after
they are fixed, or the cash count will not match.
"""

import frappe
from frappe import _
from frappe.utils import flt


def execute(filters=None):
	f = frappe._dict(filters or {})
	rows = {}

	def row(user, date):
		key = (user, str(date))
		if key not in rows:
			rows[key] = frappe._dict(
				user=user, date=date, invoices=0, sales=0.0, cash_sales=0.0, credit=0.0,
				collections=0.0, cash_total=0.0, visits=0, no_sale=0, problems=0,
			)
		return rows[key]

	cond = {"docstatus": 1, "mandoob_user": ("is", "set"), "posting_date": ("between", [f.from_date, f.to_date])}
	if f.user:
		cond["mandoob_user"] = f.user

	for si in frappe.get_all("Sales Invoice", filters=cond, fields=["name", "mandoob_user", "posting_date", "grand_total"]):
		r = row(si.mandoob_user, si.posting_date)
		r.invoices += 1
		r.sales += flt(si.grand_total)

	for pe in frappe.get_all(
		"Payment Entry", filters=cond, fields=["name", "mandoob_user", "posting_date", "paid_amount"]
	):
		refs = frappe.get_all(
			"Payment Entry Reference",
			filters={"parent": pe.name, "reference_doctype": "Sales Invoice"},
			fields=["reference_name"],
		)
		# A payment made with the sale has the same receipt as its invoice.
		receipt = frappe.db.get_value("Payment Entry", pe.name, "mandoob_receipt_no")
		at_sale = any(
			frappe.db.get_value("Sales Invoice", ref.reference_name, "mandoob_receipt_no") == receipt for ref in refs
		)
		r = row(pe.mandoob_user, pe.posting_date)
		if at_sale:
			r.cash_sales += flt(pe.paid_amount)
		else:
			r.collections += flt(pe.paid_amount)

	vcond = {"visit_time": ("between", [f"{f.from_date} 00:00:00", f"{f.to_date} 23:59:59"])}
	if f.user:
		vcond["user"] = f.user
	for v in frappe.get_all("Mandoob Visit", filters=vcond, fields=["user", "visit_time", "outcome"]):
		r = row(v.user, v.visit_time.date())
		r.visits += 1
		if v.outcome in ("No Sale", "Closed"):
			r.no_sale += 1

	lcond = {"status": ("in", ["Conflict", "Failed"]), "client_time": ("between", [f"{f.from_date} 00:00:00", f"{f.to_date} 23:59:59"])}
	if f.user:
		lcond["user"] = f.user
	for log in frappe.get_all("Mandoob Sync Log", filters=lcond, fields=["user", "client_time"]):
		row(log.user, log.client_time.date()).problems += 1

	data = []
	for r in sorted(rows.values(), key=lambda x: (str(x.date), x.user)):
		r.credit = r.sales - r.cash_sales
		r.cash_total = r.cash_sales + r.collections
		data.append(r)

	columns = [
		{"fieldname": "date", "label": _("Date"), "fieldtype": "Date", "width": 100},
		{"fieldname": "user", "label": _("Sales Rep"), "fieldtype": "Link", "options": "User", "width": 180},
		{"fieldname": "invoices", "label": _("Invoices"), "fieldtype": "Int", "width": 80},
		{"fieldname": "sales", "label": _("Sales"), "fieldtype": "Currency", "width": 120},
		{"fieldname": "cash_sales", "label": _("Cash at Sale"), "fieldtype": "Currency", "width": 120},
		{"fieldname": "credit", "label": _("Credit Sales"), "fieldtype": "Currency", "width": 120},
		{"fieldname": "collections", "label": _("Collections"), "fieldtype": "Currency", "width": 120},
		{"fieldname": "cash_total", "label": _("Cash to Hand Over"), "fieldtype": "Currency", "width": 140},
		{"fieldname": "visits", "label": _("Visits"), "fieldtype": "Int", "width": 70},
		{"fieldname": "no_sale", "label": _("No Sale"), "fieldtype": "Int", "width": 80},
		{"fieldname": "problems", "label": _("Sync Problems"), "fieldtype": "Int", "width": 110},
	]
	return columns, data
