"""Per rep and day: what was sold, returned and ordered, and what money the rep received,
split into cash and transfers (already in a bank or wallet account). Cash left with the rep =
the balance of his cash account at the end of that day (handovers count once the cashier
confirms them). Commission: the
incentives ERPNext computed on the invoices of the rep's Sales Person.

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
				expenses=0.0, refunds=0.0, handed=0.0, cash_left=0.0, commission=0.0, at_shop=0, far=0, no_location=0,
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

	for pe in frappe.get_all("Payment Entry", filters=dated, fields=["mandoob_user", "posting_date", "paid_amount", "mode_of_payment", "payment_type"]):
		r = row(pe.mandoob_user, pe.posting_date)
		if pe.payment_type == "Internal Transfer":
			r.handed += flt(pe.paid_amount)
		elif pe.payment_type == "Pay":
			r.refunds += flt(pe.paid_amount)
		elif mop_type.get(pe.mode_of_payment) == "Cash":
			r.cash += flt(pe.paid_amount)
		else:
			r.transfers += flt(pe.paid_amount)

	for je in frappe.get_all("Journal Entry", filters=dated, fields=["mandoob_user", "posting_date", "total_debit"]):
		row(je.mandoob_user, je.posting_date).expenses += flt(je.total_debit)

	# Commission goes to the rep whose Sales Person is on the invoice (the one who took the order).
	sp_user = dict(frappe.get_all("Mandoob Profile", filters={"sales_person": ("is", "set")}, fields=["sales_person", "user"], as_list=True))
	if sp_user and (not f.user or f.user in sp_user.values()):
		st = frappe.qb.DocType("Sales Team")
		si = frappe.qb.DocType("Sales Invoice")
		q = (
			frappe.qb.from_(st).join(si).on(st.parent == si.name)
			.select(st.sales_person, si.posting_date, frappe.query_builder.functions.Sum(st.incentives))
			.where((st.parenttype == "Sales Invoice") & (si.docstatus == 1) & si.posting_date[f.from_date:f.to_date] & st.sales_person.isin(list(sp_user)))
			.groupby(st.sales_person, si.posting_date)
		)
		for sp, date, amount in q.run():
			if not f.user or sp_user[sp] == f.user:
				row(sp_user[sp], date).commission += flt(amount)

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

	gcond = {"location_check": ("in", ["At Shop", "Far From Shop", "No Location"]), "client_time": span, **({"user": f.user} if f.user else {})}
	key = {"At Shop": "at_shop", "Far From Shop": "far", "No Location": "no_location"}
	for log in frappe.get_all("Mandoob Sync Log", filters=gcond, fields=["user", "client_time", "location_check"]):
		r = row(log.user, log.client_time.date())
		r[key[log.location_check]] += 1

	from mandoob.sync import cash_account

	boxes = {}
	for user in {r.user for r in rows.values()}:
		try:
			boxes[user] = cash_account(frappe.get_doc("Mandoob Profile", user))
		except Exception:
			boxes[user] = None

	data = []
	for r in sorted(rows.values(), key=lambda x: (str(x.date), x.user)):
		r.credit = r.sales - r.returns - r.cash - r.transfers + r.refunds
		if boxes.get(r.user):
			r.cash_left = flt(
				frappe.db.sql(
					"select sum(debit - credit) from `tabGL Entry` where account = %s and posting_date <= %s and is_cancelled = 0",
					(boxes[r.user], r.date),
				)[0][0]
			)
		data.append(r)

	cur = lambda fn, label, w=120: {"fieldname": fn, "label": label, "fieldtype": "Currency", "width": w}  # noqa: E731
	columns = [
		{"fieldname": "date", "label": _("Date"), "fieldtype": "Date", "width": 100},
		{"fieldname": "user", "label": _("Sales Rep"), "fieldtype": "Link", "options": "User", "width": 180},
		{"fieldname": "invoices", "label": _("Invoices"), "fieldtype": "Int", "width": 70},
		cur("sales", _("Sales")),
		cur("returns", _("Returns")),
		cur("cash", _("Cash Received"), 120),
		cur("expenses", _("Expenses")),
		cur("refunds", _("Cash Refunds")),
		cur("handed", _("Handed Over")),
		cur("cash_left", _("Cash with the Rep"), 130),
		cur("transfers", _("Transfers Received"), 140),
		cur("credit", _("Net Credit")),
		{"fieldname": "orders", "label": _("Orders"), "fieldtype": "Int", "width": 70},
		cur("order_total", _("Orders Total")),
		{"fieldname": "visits", "label": _("Visits"), "fieldtype": "Int", "width": 70},
		{"fieldname": "no_sale", "label": _("No Sale"), "fieldtype": "Int", "width": 80},
		{"fieldname": "problems", "label": _("Sync Problems"), "fieldtype": "Int", "width": 110},
		{"fieldname": "at_shop", "label": _("At Shop"), "fieldtype": "Int", "width": 80},
		{"fieldname": "far", "label": _("Far From Shop"), "fieldtype": "Int", "width": 110},
		{"fieldname": "no_location", "label": _("No Location"), "fieldtype": "Int", "width": 90},
		cur("commission", _("Commission")),
	]
	return columns, data
