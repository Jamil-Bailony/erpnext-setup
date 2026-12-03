frappe.ui.form.on("Mandoob Sync Log", {
	refresh(frm) {
		if (frm.doc.status !== "Synced") {
			frm.dashboard.set_headline_alert(
				__("This operation from the device is not in ERPNext yet. Fix the problem below (for example load the missing stock into the van), then press Retry. The device also retries at every sync."),
				"orange"
			);
			frm.add_custom_button(__("Retry"), () =>
				frm.call("retry").then((r) => {
					frm.reload_doc();
					const s = r.message && r.message.status;
					frappe.show_alert({ message: __("Status: {0}", [__(s)]), indicator: s === "Synced" ? "green" : "red" });
				})
			).addClass("btn-primary");
		}
	},
});
