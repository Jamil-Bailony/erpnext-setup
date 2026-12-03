frappe.ui.form.on("Mandoob Settings", {
	refresh(frm) {
		frm.add_custom_button(__("Link My Telegram"), () => {
			frappe.prompt(
				{ fieldname: "code", fieldtype: "Data", label: __("Code from the bot (send /start to it)"), reqd: 1 },
				(v) => frappe.call("mandoob.api.v1.link_telegram", { code: v.code }).then((r) => frappe.show_alert({ message: r.message.message, indicator: "green" })),
				__("Link Telegram")
			);
		});
		if (frm.doc.telegram_bot_username) {
			frm.add_custom_button(__("Open Bot"), () => window.open(`https://t.me/${frm.doc.telegram_bot_username}`, "_blank"));
		}
	},
});
