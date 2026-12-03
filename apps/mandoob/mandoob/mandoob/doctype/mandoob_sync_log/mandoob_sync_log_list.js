frappe.listview_settings["Mandoob Sync Log"] = {
	get_indicator(doc) {
		const colors = { Synced: "green", Conflict: "orange", Failed: "red" };
		return [__(doc.status), colors[doc.status], "status,=," + doc.status];
	},
};
