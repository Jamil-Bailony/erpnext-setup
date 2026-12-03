"""Install and migrate: custom fields that tie synced documents back to the device and rep."""

from frappe.custom.doctype.custom_field.custom_field import create_custom_fields


def _trace_fields(insert_after):
	return [
		{
			"fieldname": "mandoob_section",
			"fieldtype": "Section Break",
			"label": "Van Sales",
			"insert_after": insert_after,
			"collapsible": 1,
		},
		{
			"fieldname": "mandoob_receipt_no",
			"fieldtype": "Data",
			"label": "Van Receipt No.",
			"insert_after": "mandoob_section",
			"read_only": 1,
			"no_copy": 1,
			"in_standard_filter": 1,
			"search_index": 1,
		},
		{
			"fieldname": "mandoob_user",
			"fieldtype": "Link",
			"options": "User",
			"label": "Sales Rep",
			"insert_after": "mandoob_receipt_no",
			"read_only": 1,
			"no_copy": 1,
			"in_standard_filter": 1,
		},
		{
			"fieldname": "mandoob_column",
			"fieldtype": "Column Break",
			"insert_after": "mandoob_user",
		},
		{
			"fieldname": "mandoob_device",
			"fieldtype": "Link",
			"options": "Mandoob Device",
			"label": "Device",
			"insert_after": "mandoob_column",
			"read_only": 1,
			"no_copy": 1,
		},
		{
			"fieldname": "mandoob_client_id",
			"fieldtype": "Data",
			"label": "Client ID",
			"insert_after": "mandoob_device",
			"read_only": 1,
			"no_copy": 1,
			"hidden": 1,
		},
	]


CUSTOM_FIELDS = {
	"Sales Invoice": _trace_fields("remarks"),
	"Payment Entry": _trace_fields("remarks"),
	"Customer": [
		{
			"fieldname": "mandoob_client_id",
			"fieldtype": "Data",
			"label": "Van App Client ID",
			"insert_after": "customer_name",
			"read_only": 1,
			"no_copy": 1,
			"hidden": 1,
		},
	],
}


def after_install():
	create_custom_fields(CUSTOM_FIELDS, update=True)


def after_migrate():
	create_custom_fields(CUSTOM_FIELDS, update=True)
