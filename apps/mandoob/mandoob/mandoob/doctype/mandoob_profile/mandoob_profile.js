frappe.ui.form.on("Mandoob Profile", {
	setup(frm) {
		const company = () => ({ filters: { company: frm.doc.company, is_group: 0 } });
		["warehouse", "source_warehouse", "return_warehouse", "cost_center"].forEach((f) => frm.set_query(f, company));
		frm.set_query("price_list", () => ({ filters: { selling: 1, enabled: 1 } }));
		frm.set_query("account", "payment_methods", () => ({ filters: { company: frm.doc.company, is_group: 0, account_type: ["in", ["Cash", "Bank"]] } }));
	},
	// Sensible permissions for each kind of rep; the manager can still change them.
	rep_type(frm) {
		const presets = {
			"Van Sales": { allow_van_sales: 1, allow_delivery: 0, allow_orders: 1, allow_stock_requests: 1, hide_van_stock: 0 },
			"Order Taking": { allow_van_sales: 0, allow_delivery: 0, allow_orders: 1, allow_stock_requests: 0, hide_van_stock: 1, warehouse: null },
			Delivery: { allow_van_sales: 0, allow_delivery: 1, allow_orders: 0, allow_sell_without_stock: 0, allow_stock_requests: 1, hide_van_stock: 0 },
		};
		frm.set_value(presets[frm.doc.rep_type] || {});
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
		if (frm.doc.warehouse) {
			frm.add_custom_button(__("Load Van"), () => transfer(frm.doc.source_warehouse, frm.doc.warehouse), __("Van"));
			frm.add_custom_button(__("Unload Van"), () => transfer(frm.doc.warehouse, frm.doc.source_warehouse), __("Van"));
			frm.add_custom_button(__("Van Stock"), () =>
				frappe.set_route("query-report", "Stock Balance", { company: frm.doc.company, warehouse: frm.doc.warehouse }), __("Van"));
		}
		frm.add_custom_button(__("Daily Settlement"), () =>
			frappe.set_route("query-report", "Mandoob Daily Settlement", { user: frm.doc.user }), __("Van"));
		frm.add_custom_button(__("Orders to Deliver"), () =>
			frappe.set_route("List", "Sales Order", { mandoob_delivery_user: frm.doc.user, docstatus: 1, per_delivered: ["<", 100] }), __("Van"));
		frm.add_custom_button(__("Rep Map"), () => {
			frappe.route_options = { user: frm.doc.name, date: frappe.datetime.get_today() };
			frappe.set_route("mandoob-map");
		});
		frm.add_custom_button(__("Open Rep App"), () => window.open("/mandoob", "_blank"));
	},
});
