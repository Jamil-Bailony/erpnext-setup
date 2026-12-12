"""API for the van sales app (/mandoob). Version 1.

The app calls these with the rep's normal Frappe session. Every call except session_info
needs a registered, active device of that rep. The API version is part of the module path,
so an old app on a device that synced after a server update keeps talking to v1 (fields are
only ever added to v1 responses, never removed or renamed).
"""

import json

import frappe
from frappe import _
from frappe.utils import add_days, cint, flt, now_datetime, nowdate, strip_html
from frappe.utils.nestedset import get_descendants_of

import mandoob
from mandoob import sync

API_VERSION = 1
MAX_OPS_PER_CALL = 50
RECENT_DAYS = 120  # invoices sent to the device for returns and statements
RECENT_PER_CUSTOMER = 6


def get_profile(user: str | None = None):
	user = user or frappe.session.user
	if user == "Guest":
		frappe.throw(_("Please log in"), frappe.AuthenticationError)
	name = frappe.db.get_value("Mandoob Profile", {"user": user, "enabled": 1})
	if not name:
		frappe.throw(_("No active van sales profile for {0}").format(user), frappe.PermissionError)
	return frappe.get_doc("Mandoob Profile", name)


def get_device(device_id: str, profile):
	if not device_id or not frappe.db.exists("Mandoob Device", device_id):
		frappe.throw(_("This device is not registered"), frappe.PermissionError)
	device = frappe.get_doc("Mandoob Device", device_id)
	if device.user != profile.user:
		frappe.throw(_("This device is registered to another user"), frappe.PermissionError)
	if device.status != "Active":
		frappe.throw(_("This device is blocked. Contact your manager."), frappe.PermissionError)
	return device


@frappe.whitelist(methods=["GET"])
def session_info():
	"""Who is logged in, a fresh CSRF token, and whether they have a van profile."""
	user = frappe.session.user
	return {
		"user": user,
		"full_name": frappe.utils.get_fullname(user),
		"csrf_token": frappe.sessions.get_csrf_token(),
		"has_profile": bool(frappe.db.exists("Mandoob Profile", {"user": user, "enabled": 1})),
		"api_version": API_VERSION,
		"app_version": mandoob.__version__,
	}


@frappe.whitelist(methods=["POST"])
def register_device(device_id: str, label: str | None = None, app_version: str | None = None):
	profile = get_profile()
	device_id = (device_id or "").strip()
	if len(device_id) < 16:
		frappe.throw(_("Invalid device id"))
	if frappe.db.exists("Mandoob Device", device_id):
		device = get_device(device_id, profile)
	else:
		count = frappe.db.count("Mandoob Device") + 1
		device = frappe.get_doc(
			{
				"doctype": "Mandoob Device",
				"device_id": device_id,
				"user": profile.user,
				"status": "Active",
				"receipt_prefix": f"M{count:03d}",
				"label": (label or "")[:140],
				"app_version": app_version,
				"registered_on": now_datetime(),
			}
		)
		try:
			device.insert(ignore_permissions=True)
		except Exception:
			# The same device registered twice at the same moment: keep the first one.
			frappe.db.rollback()
			if not frappe.db.exists("Mandoob Device", device_id):
				raise
			device = get_device(device_id, profile)
	return {"device_id": device.name, "receipt_prefix": device.receipt_prefix}


@frappe.whitelist(methods=["GET", "POST"])
def bootstrap(device_id: str):
	"""Everything the app needs to work offline."""
	profile = get_profile()
	device = get_device(device_id, profile)
	company = frappe.get_cached_doc("Company", profile.company)
	currency = company.default_currency
	settings = frappe.get_cached_doc("Mandoob Settings")
	customers = _customers(profile)

	return {
		"api_version": API_VERSION,
		"app_version": mandoob.__version__,
		"server_time": str(now_datetime()),
		"profile": {
			"user": profile.user,
			"full_name": profile.full_name or frappe.utils.get_fullname(profile.user),
			"company": profile.company,
			"rep_type": profile.rep_type or "Van Sales",
			"warehouse": profile.warehouse,
			"source_warehouse": profile.source_warehouse,
			"price_list": profile.price_list,
			"mode_of_payment": profile.mode_of_payment,
			"allow_credit": cint(profile.allow_credit),
			"allow_rate_change": cint(profile.allow_rate_change),
			"allow_orders": cint(profile.allow_orders) or profile.rep_type == "Order Taking",
			"allow_sell_without_stock": cint(profile.allow_sell_without_stock),
			"allow_returns": cint(profile.allow_returns),
			"returns_to_van": bool(profile.warehouse) and (not profile.return_warehouse or profile.return_warehouse == profile.warehouse),
			"show_warehouse_stock": cint(profile.show_warehouse_stock),
			"hide_van_stock": cint(profile.hide_van_stock) or not profile.warehouse,
			"max_discount_percent": flt(profile.max_discount_percent),
			"max_offline_days": cint(settings.max_offline_days) or 7,
			"country_code": (settings.country_code or "963").strip().lstrip("+"),
			"low_stock_qty": flt(settings.low_stock_qty) if settings.low_stock_qty is not None else 5,
			"payment_methods": _payment_methods(profile),
			"route": [{"day": r.day, "customer": r.customer, "notes": r.notes} for r in profile.route],
			"allow_van_sales": cint(profile.allow_van_sales) and bool(profile.warehouse) and profile.rep_type != "Order Taking",
			"allow_delivery": cint(profile.allow_delivery) or profile.rep_type == "Delivery",
			"allow_stock_requests": cint(profile.allow_stock_requests) and bool(profile.warehouse and profile.source_warehouse),
			"allow_expenses": cint(profile.allow_expenses) and bool(settings.expense_types),
			"allow_cash_refund": cint(profile.allow_cash_refund),
			"commission_rate": flt(profile.commission_rate),
			"order_lead_days": cint(settings.order_lead_days) or 1,
			"expense_types": [
				{"expense_type": t.expense_type, "max_amount": flt(t.max_amount), "needs_photo": cint(t.needs_photo)}
				for t in settings.expense_types
			],
			"maps": {
				"tiles": settings.map_tiles_url or "https://tile.openstreetmap.org/{z}/{x}/{y}.png",
				"attribution": settings.map_attribution or "© OpenStreetMap",
				"radius": cint(settings.location_radius) or 150,
				"require_location": cint(settings.require_location),
				"speed_kmh": flt(settings.avg_speed_kmh) or 25,
				"stop_minutes": cint(settings.stop_minutes) if settings.stop_minutes is not None else 10,
			},
		},
		"money": _money(profile),
		"stock_requests": _stock_requests(profile),
		"my_orders": _my_orders(profile) if (cint(profile.allow_orders) or profile.rep_type == "Order Taking") else [],
		"currency": {
			"code": currency,
			"symbol": frappe.db.get_value("Currency", currency, "symbol") or currency,
			"precision": cint(frappe.db.get_default("currency_precision")) or 2,
		},
		"device": {
			"device_id": device.name,
			"receipt_prefix": device.receipt_prefix,
			"last_receipt_seq": cint(device.last_receipt_seq),
		},
		"items": _items(profile),
		"customers": customers,
		"deliveries": _deliveries(profile) if _delivers(profile) else [],
	}


def _delivers(profile):
	return bool(profile.warehouse) and (cint(profile.allow_delivery) or profile.rep_type == "Delivery")


def _money(profile):
	"""Cash the rep holds (his cash account's balance) and handovers not yet confirmed."""
	try:
		account = sync.cash_account(profile)
	except frappe.ValidationError:
		return {"own_cash_box": False, "held": 0, "pending_handovers": []}
	own = account != frappe.get_cached_value("Company", profile.company, "default_cash_account")
	pending = frappe.get_all(
		"Payment Entry",
		filters={"docstatus": 0, "payment_type": "Internal Transfer", "paid_from": account},
		fields=["name", "posting_date", "paid_amount", "mandoob_receipt_no", "mandoob_client_id"],
		order_by="posting_date asc",
	)
	return {
		"own_cash_box": own,
		"held": sync.account_balance(account, profile.company) if own else 0,
		"pending_handovers": [
			{"name": p.name, "date": str(p.posting_date), "amount": flt(p.paid_amount), "receipt_no": p.mandoob_receipt_no, "client_id": p.mandoob_client_id}
			for p in pending
		],
		"can_hand_over": own and sync.handover_account(profile) not in (None, account),
	}


def _stock_requests(profile):
	"""The rep's van load / unload requests: open ones and those of the last week."""
	if not profile.warehouse:
		return []
	mrs = frappe.get_all(
		"Material Request",
		filters={"docstatus": 1, "mandoob_user": profile.user, "mandoob_kind": ("is", "set"), "modified": (">=", add_days(nowdate(), -7))},
		fields=["name", "mandoob_kind", "transaction_date", "schedule_date", "status", "per_ordered", "mandoob_receipt_no", "mandoob_client_id"],
		order_by="creation desc",
		limit=30,
	)
	open_ = frappe.get_all(
		"Material Request",
		filters={"docstatus": 1, "mandoob_user": profile.user, "mandoob_kind": ("is", "set"), "per_ordered": ("<", 100), "status": ("not in", ["Stopped", "Cancelled"])},
		fields=["name", "mandoob_kind", "transaction_date", "schedule_date", "status", "per_ordered", "mandoob_receipt_no", "mandoob_client_id"],
		limit=30,
	)
	rows = {m.name: m for m in [*mrs, *open_]}
	if not rows:
		return []
	lines = {}
	for i in frappe.get_all(
		"Material Request Item",
		filters={"parent": ("in", list(rows))},
		fields=["parent", "item_code", "item_name", "qty", "ordered_qty", "uom"],
		order_by="idx asc",
		limit_page_length=0,
	):
		lines.setdefault(i.parent, []).append(i)
	return [
		{
			"name": m.name,
			"kind": m.mandoob_kind,
			"date": str(m.transaction_date),
			"for_date": str(m.schedule_date),
			"status": m.status,
			"done_pct": flt(m.per_ordered),
			"receipt_no": m.mandoob_receipt_no,
			"client_id": m.mandoob_client_id,
			"items": [
				{"item_code": l.item_code, "item_name": l.item_name, "qty": flt(l.qty), "done": flt(l.ordered_qty), "uom": l.uom}
				for l in lines.get(m.name, [])
			],
		}
		for m in sorted(rows.values(), key=lambda x: x.name, reverse=True)
	]


def _my_orders(profile):
	"""Orders this rep took: open ones and those of the last 30 days, with where they are."""
	fields = ["name", "customer", "customer_name", "transaction_date", "delivery_date", "grand_total", "status", "per_delivered",
		"mandoob_stage", "mandoob_delivery_user", "mandoob_receipt_no", "mandoob_client_id"]
	base = {"docstatus": ("<", 2), "mandoob_user": profile.user, "company": profile.company}
	rows = {
		o.name: o
		for o in [
			*frappe.get_all("Sales Order", filters={**base, "transaction_date": (">=", add_days(nowdate(), -30))}, fields=fields, limit=200),
			*frappe.get_all("Sales Order", filters={**base, "docstatus": 1, "per_delivered": ("<", 100), "status": ("not in", ["Closed", "Completed"])}, fields=fields, limit=200),
		]
	}
	advance = sync.order_advance_left(list(rows))
	names = {u: frappe.utils.get_fullname(u) for u in {o.mandoob_delivery_user for o in rows.values() if o.mandoob_delivery_user}}
	return [
		{
			"name": o.name,
			"customer": o.customer,
			"customer_name": o.customer_name,
			"date": str(o.transaction_date),
			"delivery_date": str(o.delivery_date),
			"total": flt(o.grand_total),
			"status": o.status,
			"delivered_pct": flt(o.per_delivered),
			"stage": o.mandoob_stage,
			"delivery_rep": names.get(o.mandoob_delivery_user),
			"advance_left": flt(advance.get(o.name)),
			"receipt_no": o.mandoob_receipt_no,
			"client_id": o.mandoob_client_id,
		}
		for o in sorted(rows.values(), key=lambda x: (str(x.transaction_date), x.name), reverse=True)
	]


def _payment_methods(profile):
	rows = list(profile.get("payment_methods") or [])
	modes = [r.mode_of_payment for r in rows]
	if profile.mode_of_payment not in modes:
		rows.insert(0, frappe._dict(mode_of_payment=profile.mode_of_payment, label=None, needs_reference=0))
	types = dict(
		frappe.get_all("Mode of Payment", filters={"name": ("in", [r.mode_of_payment for r in rows])}, fields=["name", "type"], as_list=True)
	)
	return [
		{
			"mode_of_payment": r.mode_of_payment,
			"label": r.label or _(r.mode_of_payment),
			"type": "cash" if types.get(r.mode_of_payment) == "Cash" else "transfer",
			"needs_reference": cint(r.needs_reference),
		}
		for r in rows
	]


def _items(profile):
	fields = ["name", "item_name", "stock_uom", "item_group", "image", "is_stock_item", "variant_of", "has_variants", "description", "brand"]
	items = frappe.get_all(
		"Item", filters={"disabled": 0, "is_sales_item": 1}, fields=fields, order_by="item_name asc", limit_page_length=0
	)
	prices = {
		p.item_code: p.price_list_rate
		for p in frappe.get_all(
			"Item Price",
			filters={"price_list": profile.price_list},
			fields=["item_code", "price_list_rate"],
			order_by="valid_from asc",
			limit_page_length=0,
		)
	}

	def bins(warehouse):
		if not warehouse:
			return {}
		return dict(
			frappe.get_all("Bin", filters={"warehouse": warehouse}, fields=["item_code", "actual_qty"], as_list=True, limit_page_length=0)
		)

	van = bins(profile.warehouse)
	main = bins(profile.source_warehouse) if (profile.show_warehouse_stock or profile.rep_type == "Order Taking") else {}
	barcodes, attrs = {}, {}
	for b in frappe.get_all("Item Barcode", fields=["parent", "barcode"], limit_page_length=0):
		barcodes.setdefault(b.parent, []).append(b.barcode)
	for a in frappe.get_all(
		"Item Variant Attribute", filters={"parenttype": "Item"}, fields=["parent", "attribute", "attribute_value"], order_by="idx asc", limit_page_length=0
	):
		if a.attribute_value:
			attrs.setdefault(a.parent, []).append(f"{_(a.attribute)}: {a.attribute_value}")
	out = []
	for i in items:
		row = {
			"item_code": i.name,
			"item_name": i.item_name,
			"uom": i.stock_uom,
			"group": i.item_group,
			"brand": i.brand,
			"image": i.image,
			"description": strip_html(i.description or "")[:400] if i.description and i.description != i.item_name else "",
			"is_stock_item": i.is_stock_item,
			"variant_of": i.variant_of,
			"attributes": attrs.get(i.name, []),
		}
		if i.has_variants:
			row["is_template"] = 1
		else:
			row.update(
				{
					"rate": flt(prices.get(i.name) or prices.get(i.variant_of)),
					"qty": flt(van.get(i.name)),
					"wh_qty": flt(main.get(i.name)) if main else None,
					"barcodes": barcodes.get(i.name, []),
				}
			)
		out.append(row)
	return out


def _customer_names(profile):
	"""Customers sent to the device: the territory (all if none) plus the route."""
	filters = {"disabled": 0}
	if profile.territory:
		filters["territory"] = ("in", [profile.territory, *get_descendants_of("Territory", profile.territory)])
	names = set(frappe.get_all("Customer", filters=filters, pluck="name", limit_page_length=0))
	names |= {r.customer for r in profile.route}
	if _delivers(profile):
		names |= set(
			frappe.get_all(
				"Sales Order",
				filters={"docstatus": 1, "mandoob_delivery_user": profile.user, "per_delivered": ("<", 100), "status": ("not in", ["Closed", "Completed"])},
				pluck="customer",
			)
		)
	return names


def _customers(profile):
	names = list(_customer_names(profile))
	if not names:
		return []
	customers = frappe.get_all(
		"Customer",
		filters={"name": ("in", names)},
		fields=["name", "customer_name", "mobile_no", "territory", "mandoob_client_id", "mandoob_latitude", "mandoob_longitude", "mandoob_address"],
		order_by="customer_name asc",
		limit_page_length=0,
	)
	gl = frappe.qb.DocType("GL Entry")
	balances = dict(
		frappe.qb.from_(gl)
		.select(gl.party, frappe.query_builder.functions.Sum(gl.debit - gl.credit))
		.where((gl.party_type == "Customer") & (gl.company == profile.company) & (gl.is_cancelled == 0) & gl.party.isin(names))
		.groupby(gl.party)
		.run()
	)
	limits = dict(
		frappe.get_all(
			"Customer Credit Limit",
			filters={"company": profile.company, "parenttype": "Customer", "parent": ("in", names)},
			fields=["parent", "credit_limit"],
			as_list=True,
			limit_page_length=0,
		)
	)
	last_pay = {}
	for p in frappe.get_all(
		"Payment Entry",
		filters={"party_type": "Customer", "party": ("in", names), "docstatus": 1, "payment_type": "Receive", "company": profile.company},
		fields=["party", "posting_date", "paid_amount", "mode_of_payment"],
		order_by="posting_date desc, creation desc",
		limit_page_length=0,
	):
		last_pay.setdefault(p.party, {"date": str(p.posting_date), "amount": flt(p.paid_amount), "method": p.mode_of_payment})
	recent = _recent_invoices(profile, names)
	return [
		{
			"name": c.name,
			"customer_name": c.customer_name,
			"mobile": c.mobile_no,
			"territory": c.territory,
			"client_id": c.mandoob_client_id,
			"lat": flt(c.mandoob_latitude) or None,
			"lng": flt(c.mandoob_longitude) or None,
			"address": c.mandoob_address,
			"balance": flt(balances.get(c.name)),
			"credit_limit": flt(limits.get(c.name)),
			"last_payment": last_pay.get(c.name),
			"invoices": recent.get(c.name, []),
		}
		for c in customers
	]


def _recent_invoices(profile, names):
	"""Last invoices per customer with their lines (effective prices and what can still be
	returned), for returns and the customer statement on the device."""
	invs = frappe.get_all(
		"Sales Invoice",
		filters={
			"customer": ("in", names),
			"company": profile.company,
			"docstatus": 1,
			"is_return": 0,
			"posting_date": (">=", add_days(nowdate(), -RECENT_DAYS)),
		},
		fields=["name", "customer", "posting_date", "grand_total", "outstanding_amount", "mandoob_receipt_no", "mandoob_client_id", "discount_amount"],
		order_by="posting_date desc, creation desc",
		limit_page_length=0,
	)
	per = {}
	keep = []
	for inv in invs:
		lst = per.setdefault(inv.customer, [])
		if len(lst) < RECENT_PER_CUSTOMER:
			lst.append(inv)
			keep.append(inv.name)
	if not keep:
		return {}
	lines = {}
	for i in frappe.get_all(
		"Sales Invoice Item",
		filters={"parent": ("in", keep)},
		fields=["name", "parent", "item_code", "item_name", "qty", "rate", "net_rate"],
		order_by="idx asc",
		limit_page_length=0,
	):
		lines.setdefault(i.parent, []).append(i)
	returned = dict(
		frappe.db.sql(
			"""select i.sales_invoice_item, -sum(i.qty) from `tabSales Invoice Item` i
			join `tabSales Invoice` s on s.name = i.parent
			where s.docstatus = 1 and s.is_return = 1 and s.return_against in %s group by i.sales_invoice_item""",
			(tuple(keep),),
		)
	)
	out = {}
	for cust, lst in per.items():
		out[cust] = [
			{
				"name": inv.name,
				"date": str(inv.posting_date),
				"receipt_no": inv.mandoob_receipt_no,
				"client_id": inv.mandoob_client_id,
				"total": flt(inv.grand_total),
				"outstanding": flt(inv.outstanding_amount),
				"items": [
					{
						"si_detail": l.name,
						"item_code": l.item_code,
						"item_name": l.item_name,
						"qty": flt(l.qty),
						"rate": flt(l.rate),
						"net_rate": flt(l.net_rate),
						"returned": flt(returned.get(l.name)),
					}
					for l in lines.get(inv.name, [])
				],
			}
			for inv in lst
		]
	return out


def _deliveries(profile):
	"""Submitted Sales Orders assigned to this delivery rep, with what is left to deliver."""
	orders = frappe.get_all(
		"Sales Order",
		filters={
			"docstatus": 1,
			"company": profile.company,
			"mandoob_delivery_user": profile.user,
			"status": ("not in", ["Closed", "Completed", "On Hold"]),
			"per_delivered": ("<", 100),
		},
		fields=["name", "customer", "customer_name", "transaction_date", "delivery_date", "grand_total", "mandoob_receipt_no", "mandoob_user",
			"mandoob_stage", "mandoob_notes"],
		order_by="delivery_date asc, creation asc",
		limit_page_length=0,
	)
	if not orders:
		return []
	advance = sync.order_advance_left([o.name for o in orders])
	lines = {}
	for i in frappe.get_all(
		"Sales Order Item",
		filters={"parent": ("in", [o.name for o in orders])},
		fields=["name", "parent", "item_code", "item_name", "qty", "delivered_qty", "rate", "net_rate", "uom"],
		order_by="idx asc",
		limit_page_length=0,
	):
		lines.setdefault(i.parent, []).append(i)
	return [
		{
			"name": o.name,
			"customer": o.customer,
			"customer_name": o.customer_name,
			"date": str(o.transaction_date),
			"delivery_date": str(o.delivery_date),
			"total": flt(o.grand_total),
			"receipt_no": o.mandoob_receipt_no,
			"taken_by": frappe.utils.get_fullname(o.mandoob_user) if o.mandoob_user else None,
			"stage": o.mandoob_stage,
			"notes": o.mandoob_notes,
			"advance_left": flt(advance.get(o.name)),
			"items": [
				{
					"so_detail": l.name,
					"item_code": l.item_code,
					"item_name": l.item_name,
					"uom": l.uom,
					"ordered": flt(l.qty),
					"pending": flt(l.qty) - flt(l.delivered_qty),
					"rate": flt(l.rate),
					"net_rate": flt(l.net_rate),
				}
				for l in lines.get(o.name, [])
				if flt(l.qty) - flt(l.delivered_qty) > 0
			],
		}
		for o in orders
	]


@frappe.whitelist(methods=["GET", "POST"])
def customer_statement(device_id: str, customer: str, limit: int = 40):
	"""Ledger of one customer (online only): last movements with a running balance."""
	profile = get_profile()
	get_device(device_id, profile)
	if customer not in _customer_names(profile):
		frappe.throw(_("This customer is not on your route"), frappe.PermissionError)
	gl = frappe.qb.DocType("GL Entry")
	rows = (
		frappe.qb.from_(gl)
		.select(gl.posting_date, gl.voucher_type, gl.voucher_no, frappe.query_builder.functions.Sum(gl.debit).as_("debit"),
				frappe.query_builder.functions.Sum(gl.credit).as_("credit"))
		.where((gl.party_type == "Customer") & (gl.party == customer) & (gl.company == profile.company) & (gl.is_cancelled == 0))
		.groupby(gl.voucher_type, gl.voucher_no, gl.posting_date)
		.orderby(gl.posting_date)
		.orderby(gl.voucher_no)
		.run(as_dict=True)
	)
	balance = 0
	for r in rows:
		balance += flt(r.debit) - flt(r.credit)
		r.balance = balance
	receipts = {}
	for dt in ("Sales Invoice", "Payment Entry"):
		names = [r.voucher_no for r in rows if r.voucher_type == dt]
		if names:
			receipts.update(dict(frappe.get_all(dt, filters={"name": ("in", names)}, fields=["name", "mandoob_receipt_no"], as_list=True)))
	returns = set(frappe.get_all("Sales Invoice", filters={"name": ("in", [r.voucher_no for r in rows] or [""]), "is_return": 1}, pluck="name"))
	return {
		"customer": customer,
		"balance": balance,
		"rows": [
			{
				"date": str(r.posting_date),
				"type": "return" if r.voucher_no in returns else {"Sales Invoice": "invoice", "Payment Entry": "payment"}.get(r.voucher_type, "other"),
				"voucher": r.voucher_no,
				"receipt_no": receipts.get(r.voucher_no),
				"debit": flt(r.debit),
				"credit": flt(r.credit),
				"balance": flt(r.balance),
			}
			for r in rows[-cint(limit):]
		],
	}


@frappe.whitelist(methods=["POST"])
def sync_ops(device_id: str, ops: str, app_version: str | None = None):
	"""Process operations recorded on the device, in order. Safe to resend."""
	profile = get_profile()
	device = get_device(device_id, profile)
	ops = json.loads(ops) if isinstance(ops, str) else ops
	if not isinstance(ops, list):
		frappe.throw(_("ops must be a list"))
	results = [sync.process(op, profile, device) for op in ops[:MAX_OPS_PER_CALL]]
	frappe.db.set_value(
		"Mandoob Device",
		device.name,
		{"last_sync": now_datetime(), "app_version": app_version or device.app_version},
		update_modified=False,
	)
	frappe.db.commit()
	return {"results": results, "server_time": str(now_datetime())}


@frappe.whitelist(methods=["POST"])
def link_telegram(code: str):
	"""Link the Telegram chat that received this code (from /start in the bot) to this user."""
	from mandoob.telegram.bot import link_chat

	return link_chat(code, frappe.session.user)
