# Copyright (c) 2026, Jamil Bailony

import frappe
from frappe import _
from frappe.model.document import Document


class MandoobProfile(Document):
	def validate(self):
		for field in ("warehouse", "source_warehouse"):
			wh = self.get(field)
			if wh and frappe.db.get_value("Warehouse", wh, "company") != self.company:
				frappe.throw(_("Warehouse {0} does not belong to company {1}").format(wh, self.company))
		if self.warehouse and self.warehouse == self.source_warehouse:
			frappe.throw(_("Load From Warehouse must differ from the Van Warehouse"))
		other = frappe.db.get_value(
			"Mandoob Profile", {"warehouse": self.warehouse, "enabled": 1, "name": ("!=", self.name)}, "name"
		)
		if other and self.enabled:
			frappe.throw(_("Van Warehouse {0} is already used by {1}").format(self.warehouse, other))
