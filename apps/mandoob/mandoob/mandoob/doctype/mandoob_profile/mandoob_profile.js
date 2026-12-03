frappe.ui.form.on("Mandoob Profile", {
	setup(frm) {
		const company = () => ({ filters: { company: frm.doc.company, is_group: 0 } });
		frm.set_query("warehouse", company);
		frm.set_query("source_warehouse", company);
		frm.set_query("cost_center", company);
		frm.set_query("price_list", () => ({ filters: { selling: 1, enabled: 1 } }));
	},
	refresh(frm) {
		if (frm.is_new()) return;
		const transfer = (from, to) =>
			frappe.new_doc("Stock Entry", {
				stock_entry_type: "Material Transfer",
				company: frm.doc.company,
				from_warehouse: from,
				to_warehouse: to,
			});
		frm.add_custom_button(__("Load Van"), () => transfer(frm.doc.source_warehouse, frm.doc.warehouse), __("Van"));
		frm.add_custom_button(__("Unload Van"), () => transfer(frm.doc.warehouse, frm.doc.source_warehouse), __("Van"));
		frm.add_custom_button(__("Van Stock"), () =>
			frappe.set_route("query-report", "Stock Balance", { company: frm.doc.company, warehouse: frm.doc.warehouse }), __("Van"));
		frm.add_custom_button(__("Daily Settlement"), () =>
			frappe.set_route("query-report", "Mandoob Daily Settlement", { user: frm.doc.user }), __("Van"));
		frm.add_custom_button(__("Open Rep App"), () => window.open("/mandoob", "_blank"));
	},
});
