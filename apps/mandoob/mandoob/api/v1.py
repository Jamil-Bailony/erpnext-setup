"""API for the van sales app (/mandoob). Version 1.

The app calls these with the rep's normal Frappe session. Every call except session_info
needs a registered, active device of that rep. The API version is part of the module path,
so an old app on a device that synced after a server update keeps talking to v1.
"""

import json

import frappe
from frappe import _
from frappe.utils import cint, flt, now_datetime
from frappe.utils.nestedset import get_descendants_of

import mandoob
from mandoob import sync

API_VERSION = 1
MAX_OPS_PER_CALL = 50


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
		device.insert(ignore_permissions=True)
	return {"device_id": device.name, "receipt_prefix": device.receipt_prefix}


@frappe.whitelist(methods=["GET", "POST"])
def bootstrap(device_id: str):
	"""Everything the app needs to work offline: profile, items with van stock and prices,
	customers with balances."""
	profile = get_profile()
	device = get_device(device_id, profile)
	company = frappe.get_cached_doc("Company", profile.company)
	currency = company.default_currency
	settings = frappe.get_cached_doc("Mandoob Settings")

	return {
		"api_version": API_VERSION,
		"app_version": mandoob.__version__,
		"server_time": str(now_datetime()),
		"profile": {
			"user": profile.user,
			"full_name": profile.full_name or frappe.utils.get_fullname(profile.user),
			"company": profile.company,
			"warehouse": profile.warehouse,
			"price_list": profile.price_list,
			"mode_of_payment": profile.mode_of_payment,
			"allow_credit": cint(profile.allow_credit),
			"allow_rate_change": cint(profile.allow_rate_change),
			"max_offline_days": cint(settings.max_offline_days) or 7,
		},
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
		"customers": _customers(profile),
	}


def _items(profile):
	items = frappe.get_all(
		"Item",
		filters={"disabled": 0, "is_sales_item": 1, "has_variants": 0},
		fields=["name", "item_name", "stock_uom", "item_group", "image", "is_stock_item"],
		order_by="item_name asc",
		limit_page_length=0,
	)
	prices = {
		p.item_code: p.price_list_rate
		for p in frappe.get_all(
			"Item Price",
			filters={"price_list": profile.price_list},
			fields=["item_code", "price_list_rate", "uom"],
			order_by="valid_from asc",
			limit_page_length=0,
		)
	}
	stock = dict(
		frappe.get_all(
			"Bin",
			filters={"warehouse": profile.warehouse},
			fields=["item_code", "actual_qty"],
			as_list=True,
			limit_page_length=0,
		)
	)
	barcodes = {}
	for b in frappe.get_all("Item Barcode", fields=["parent", "barcode"], limit_page_length=0):
		barcodes.setdefault(b.parent, []).append(b.barcode)
	return [
		{
			"item_code": i.name,
			"item_name": i.item_name,
			"uom": i.stock_uom,
			"group": i.item_group,
			"image": i.image,
			"is_stock_item": i.is_stock_item,
			"rate": flt(prices.get(i.name)),
			"qty": flt(stock.get(i.name)),
			"barcodes": barcodes.get(i.name, []),
		}
		for i in items
	]


def _customers(profile):
	filters = {"disabled": 0}
	if profile.territory:
		filters["territory"] = ("in", [profile.territory, *get_descendants_of("Territory", profile.territory)])
	customers = frappe.get_all(
		"Customer",
		filters=filters,
		fields=["name", "customer_name", "mobile_no", "territory", "mandoob_client_id"],
		order_by="customer_name asc",
		limit_page_length=0,
	)
	gl = frappe.qb.DocType("GL Entry")
	balances = dict(
		frappe.qb.from_(gl)
		.select(gl.party, frappe.query_builder.functions.Sum(gl.debit - gl.credit))
		.where(
			(gl.party_type == "Customer") & (gl.company == profile.company) & (gl.is_cancelled == 0)
		)
		.groupby(gl.party)
		.run()
	)
	limits = dict(
		frappe.get_all(
			"Customer Credit Limit",
			filters={"company": profile.company, "parenttype": "Customer"},
			fields=["parent", "credit_limit"],
			as_list=True,
			limit_page_length=0,
		)
	)
	return [
		{
			"name": c.name,
			"customer_name": c.customer_name,
			"mobile": c.mobile_no,
			"territory": c.territory,
			"client_id": c.mandoob_client_id,
			"balance": flt(balances.get(c.name)),
			"credit_limit": flt(limits.get(c.name)),
		}
		for c in customers
	]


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
