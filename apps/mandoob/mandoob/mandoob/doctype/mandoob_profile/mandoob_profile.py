# Copyright (c) 2026, Jamil Bailony

import frappe
from frappe import _
from frappe.model.document import Document


class MandoobProfile(Document):
	def validate(self):
		if self.rep_type != "Order Taking" and not self.warehouse:
			frappe.throw(_("Van Warehouse is required for {0}").format(_(self.rep_type)))
		if self.rep_type == "Order Taking" and not self.source_warehouse:
			frappe.throw(_("Main Warehouse is required to take orders"))
		for field in ("warehouse", "source_warehouse", "return_warehouse"):
			wh = self.get(field)
			if wh and frappe.db.get_value("Warehouse", wh, "company") != self.company:
				frappe.throw(_("Warehouse {0} does not belong to company {1}").format(wh, self.company))
		if self.warehouse and self.warehouse == self.source_warehouse:
			frappe.throw(_("Main Warehouse must differ from the Van Warehouse"))
		if self.warehouse and self.enabled:
			other = frappe.db.get_value(
				"Mandoob Profile", {"warehouse": self.warehouse, "enabled": 1, "name": ("!=", self.name)}, "name"
			)
			if other:
				frappe.throw(_("Van Warehouse {0} is already used by {1}").format(self.warehouse, other))
		if not 0 <= (self.max_discount_percent or 0) <= 100:
			frappe.throw(_("Max Discount % must be between 0 and 100"))
		seen = set()
		for row in self.payment_methods:
			if row.mode_of_payment in seen:
				frappe.throw(_("Mode of Payment {0} is listed twice").format(row.mode_of_payment))
			seen.add(row.mode_of_payment)
			if row.account and frappe.db.get_value("Account", row.account, "company") != self.company:
				frappe.throw(_("Account {0} does not belong to company {1}").format(row.account, self.company))
