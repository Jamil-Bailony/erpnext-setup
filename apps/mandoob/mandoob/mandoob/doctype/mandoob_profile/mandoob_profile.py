# Copyright (c) 2026, Jamil Bailony

import frappe
from frappe import _
from frappe.model.document import Document
from frappe.utils import flt


class MandoobProfile(Document):
	def validate(self):
		self.set_type_rules()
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

		if not 0 <= flt(self.commission_rate) <= 100:
			frappe.throw(_("Commission % must be between 0 and 100"))
		if self.handover_account and frappe.db.get_value("Account", self.handover_account, "company") != self.company:
			frappe.throw(_("Account {0} does not belong to company {1}").format(self.handover_account, self.company))
		self.set_sales_person()
		self.warn_shared_cash_account()

	def set_type_rules(self):
		"""The rep type decides what is possible; the checkboxes refine it."""
		if self.rep_type == "Order Taking":
			self.allow_van_sales = self.allow_delivery = self.allow_stock_requests = 0
			self.allow_orders = 1
		elif self.rep_type == "Delivery":
			self.allow_delivery = 1
		if not (self.allow_van_sales and self.allow_orders):
			self.allow_sell_without_stock = 0

	def set_sales_person(self):
		"""Every rep is a Sales Person (ERPNext's sales and commission reports use it)."""
		name = self.full_name or frappe.utils.get_fullname(self.user)
		if not self.sales_person:
			existing = frappe.db.get_value("Sales Person", {"sales_person_name": name})
			if existing:
				self.sales_person = existing
			else:
				sp = frappe.new_doc("Sales Person")
				sp.update(
					{
						"sales_person_name": name,
						"parent_sales_person": self.sales_team or frappe.db.get_value("Sales Person", {"is_group": 1, "parent_sales_person": ("in", ["", None])}),
						"is_group": 0,
						"enabled": 1,
						"commission_rate": flt(self.commission_rate),
					}
				)
				sp.insert(ignore_permissions=True)
				self.sales_person = sp.name
		sp = frappe.db.get_value("Sales Person", self.sales_person, ["commission_rate", "parent_sales_person"], as_dict=True)
		updates = {}
		if flt(sp.commission_rate) != flt(self.commission_rate):
			updates["commission_rate"] = flt(self.commission_rate)
		if self.sales_team and sp.parent_sales_person != self.sales_team:
			updates["parent_sales_person"] = self.sales_team
		if updates:
			doc = frappe.get_doc("Sales Person", self.sales_person)
			doc.update(updates)
			doc.save(ignore_permissions=True)

	def warn_shared_cash_account(self):
		from mandoob.sync import cash_account

		try:
			account = cash_account(self)
		except Exception:
			return
		if account == frappe.get_cached_value("Company", self.company, "default_cash_account"):
			frappe.msgprint(
				_("This rep's cash goes to the company's main cash account {0}. Give him his own cash account in Money, so you can see what he holds.").format(account),
				indicator="orange",
				alert=True,
			)
