app_name = "mandoob"
app_title = "Mandoob"
app_publisher = "Jamil Bailony"
app_description = "Van sales for ERPNext: offline Arabic app for sales reps, sync, settlement, Telegram bot"
app_license = "Proprietary"
required_apps = ["erpnext"]

# Custom fields on Sales Invoice, Payment Entry and Customer (traceability of synced documents).
after_install = "mandoob.setup.after_install"
after_migrate = "mandoob.setup.after_migrate"

# Serves /mandoob-sw.js (the offline app's service worker) from the site root, so it can
# control the /mandoob page. Frappe's www folder does not serve .js files.
page_renderer = ["mandoob.pwa.ServiceWorkerPage"]

scheduler_events = {
	"cron": {
		# Telegram polling (when enabled in Mandoob Settings, mode Polling)
		"* * * * *": ["mandoob.telegram.bot.tick"],
	},
	"hourly": ["mandoob.telegram.bot.send_daily_summaries"],
}

# Desk buttons for the warehouse: prepare / load an order into the delivery rep's van.
doctype_js = {"Sales Order": "public/js/sales_order.js"}

doc_events = {
	"Sales Order": {
		"on_submit": "mandoob.telegram.bot.notify_new_order",
		"on_update_after_submit": "mandoob.telegram.bot.notify_order_change",
	},
	"Mandoob Sync Log": {
		"after_insert": "mandoob.telegram.bot.notify_sync_problem",
		"on_update": "mandoob.telegram.bot.notify_sync_problem",
	},
}
