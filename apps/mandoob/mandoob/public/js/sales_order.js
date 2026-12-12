// Warehouse buttons on orders taken in the rep app (Mandoob).
frappe.ui.form.on("Sales Order", {
	refresh(frm) {
		const d = frm.doc;
		if (d.docstatus !== 1 || !d.mandoob_user || ["Closed", "Completed", "Cancelled"].includes(d.status)) return;
		const group = __("Rep Delivery");
		if (!d.mandoob_stage || d.mandoob_stage === "New") {
			frm.add_custom_button(__("Start Preparing"), () =>
				frappe.xcall("mandoob.api.desk.set_order_stage", { sales_order: d.name, stage: "Preparing" }).then(() => frm.reload_doc()), group);
		}
		frm.add_custom_button(__("Load into Delivery Van"), () => {
			const again = d.mandoob_stage === "Loaded" ? `<p><b>${__("This order was loaded before.")}</b></p>` : "";
			frappe.confirm(`${again}${__("Move what is left of this order into the van of {0}?", [d.mandoob_delivery_user || "?"])}`, () =>
				frappe.xcall("mandoob.api.desk.load_order_to_van", { sales_order: d.name }).then((se) => {
					frappe.show_alert({ message: __("Loaded: {0}", [se]), indicator: "green" });
					frm.reload_doc();
				}));
		}, group);
		if (d.mandoob_stage) {
			const colors = { New: "blue", Preparing: "orange", Loaded: "green" };
			frm.dashboard.add_indicator(__("Delivery Stage") + ": " + __(d.mandoob_stage), colors[d.mandoob_stage] || "grey");
		}
	},
});
