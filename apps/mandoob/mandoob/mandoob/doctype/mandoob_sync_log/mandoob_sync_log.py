# Copyright (c) 2026, Jamil Bailony

import frappe
from frappe import _
from frappe.model.document import Document


class MandoobSyncLog(Document):
	@frappe.whitelist()
	def retry(self):
		"""Process the device's operation again, after fixing what blocked it."""
		frappe.only_for(("System Manager", "Sales Manager"))
		if self.status == "Synced":
			frappe.throw(_("Already synced"))
		from mandoob import sync

		sync.retry(self)
		return {"status": self.status, "error": self.error}
