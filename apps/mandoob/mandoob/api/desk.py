"""Desk actions for the office and the warehouse (not used by the rep app)."""

import frappe
from frappe import _
from frappe.utils import flt


@frappe.whitelist(methods=["POST"])
def set_order_stage(sales_order: str, stage: str):
	"""Mark an order taken in the app as being prepared (or back to new)."""
	if stage not in ("New", "Preparing"):
		frappe.throw(_("Invalid stage"))
	so = frappe.get_doc("Sales Order", sales_order)
	so.check_permission("write")
	so.mandoob_stage = stage
	so.save()
	return stage


@frappe.whitelist(methods=["POST"])
def load_order_to_van(sales_order: str):
	"""Move what is left to deliver of an order from its warehouse into the delivery rep's van
	(submitted Material Transfer), and mark the order Loaded."""
	so = frappe.get_doc("Sales Order", sales_order)
	so.check_permission("write")
	if so.docstatus != 1:
		frappe.throw(_("Submit the order first"))
	if not so.mandoob_delivery_user:
		frappe.throw(_("Choose the delivery rep (Deliver With) first"))
	van = frappe.db.get_value("Mandoob Profile", {"user": so.mandoob_delivery_user, "enabled": 1}, "warehouse")
	if not van:
		frappe.throw(_("{0} has no van warehouse").format(so.mandoob_delivery_user))
	se = frappe.new_doc("Stock Entry")
	se.update({"stock_entry_type": "Material Transfer", "company": so.company, "to_warehouse": van,
		"remarks": _("Order {0} for {1}").format(so.name, so.customer_name)})
	for i in so.items:
		left = flt(i.qty) - flt(i.delivered_qty)
		if left <= 0 or not frappe.get_cached_value("Item", i.item_code, "is_stock_item"):
			continue
		se.append("items", {"item_code": i.item_code, "qty": left, "uom": i.uom, "conversion_factor": i.conversion_factor,
			"s_warehouse": i.warehouse or so.set_warehouse, "t_warehouse": van})
	if not se.items:
		frappe.throw(_("Nothing left to deliver"))
	se.insert()
	se.submit()
	so.mandoob_stage = "Loaded"
	so.save()
	so.add_comment("Comment", _("Loaded into {0}: {1}").format(van, se.name))
	return se.name


MAP_ROLES = ("System Manager", "Sales Manager", "Accounts Manager", "Stock Manager")


@frappe.whitelist()
def rep_day(user: str, date: str):
	"""A rep's day for the map: every operation with where it happened and its check against
	the shop, the shops involved, and the route he planned for that weekday."""
	from frappe.utils import getdate

	frappe.only_for(MAP_ROLES)
	from mandoob.sync import WEEKDAYS

	day = getdate(date)
	ops = frappe.get_all(
		"Mandoob Sync Log",
		filters={"user": user, "client_time": ("between", [f"{day} 00:00:00", f"{day} 23:59:59"])},
		fields=[
			"name", "op_type", "status", "receipt_no", "client_time", "customer", "latitude", "longitude", "accuracy",
			"location_check", "location_status", "distance_m", "reference_doctype", "reference_name",
		],
		order_by="client_time asc",
	)
	weekday = WEEKDAYS[(day.weekday() + 2) % 7]  # Monday=0 -> index 2 (Saturday first)
	planned = frappe.get_all(
		"Mandoob Route Stop",
		filters={"parent": user, "parenttype": "Mandoob Profile", "day": weekday},
		fields=["customer"],
		order_by="idx asc",
		pluck="customer",
	)
	names = sorted({o.customer for o in ops if o.customer} | set(planned))
	shops = {
		c.name: {"name": c.name, "customer_name": c.customer_name, "lat": c.mandoob_latitude or None, "lng": c.mandoob_longitude or None}
		for c in frappe.get_all(
			"Customer",
			filters={"name": ("in", names or [""])},
			fields=["name", "customer_name", "mandoob_latitude", "mandoob_longitude"],
		)
	}
	for o in ops:
		o.customer_name = shops.get(o.customer, {}).get("customer_name")
	settings = frappe.get_cached_doc("Mandoob Settings")
	return {
		"ops": ops,
		"shops": shops,
		"planned": planned,
		"weekday": weekday,
		"rep_name": frappe.db.get_value("Mandoob Profile", user, "full_name") or user,
		"radius": settings.location_radius or 150,
		"tiles": settings.map_tiles_url or "https://tile.openstreetmap.org/{z}/{x}/{y}.png",
		"attribution": settings.map_attribution or "© OpenStreetMap",
	}


@frappe.whitelist(methods=["POST"])
def set_shop_location(sync_log: str):
	"""Use where an operation happened as the shop's location (the shop had none, or moved),
	and re-check that shop's operations."""
	from mandoob import sync

	frappe.only_for(MAP_ROLES)
	log = frappe.get_doc("Mandoob Sync Log", sync_log)
	if not log.customer or not (log.latitude or log.longitude):
		frappe.throw(_("This operation has no customer or no location"))
	frappe.db.set_value("Customer", log.customer, {"mandoob_latitude": log.latitude, "mandoob_longitude": log.longitude})
	frappe.get_doc("Customer", log.customer).add_comment(
		"Info", _("Shop location set from operation {0} ({1})").format(log.name, log.receipt_no or "")
	)
	recheck = frappe.get_all(
		"Mandoob Sync Log",
		filters={"customer": log.customer, "location_check": ("in", ["Far From Shop", "Shop Has No Location", "Weak Signal", "At Shop"])},
		pluck="name",
	)
	for name in recheck:
		other = frappe.get_doc("Mandoob Sync Log", name)
		op = frappe.parse_json(other.payload)
		profile = frappe.get_doc("Mandoob Profile", other.user)
		sync._locate(other, op, profile)
		other.db_update()
	return len(recheck)
