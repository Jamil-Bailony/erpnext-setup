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
