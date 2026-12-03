"""The van sales app shell (/mandoob). Data comes from mandoob.api.v1; see public/pwa/app.js."""

import frappe

from mandoob.pwa import asset_version

no_cache = 1


def get_context(context):
	if frappe.session.user == "Guest":
		frappe.local.flags.redirect_location = "/login?redirect-to=/mandoob"
		raise frappe.Redirect
	context.no_cache = 1
	context.version = asset_version()
	context.title = "مندوب"
	return context
