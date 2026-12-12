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
	"Journal Entry": _trace_fields("remark"),
	"Material Request": [
		*_trace_fields("terms"),
		{
			"fieldname": "mandoob_kind",
			"fieldtype": "Select",
			"options": "\nLoad\nUnload",
			"label": "Van Request",
			"insert_after": "mandoob_client_id",
			"read_only": 1,
			"no_copy": 1,
			"in_list_view": 1,
			"in_standard_filter": 1,
			"description": "Load: from the warehouse into the rep's van. Unload: back from the van.",
		},
		{
			"fieldname": "mandoob_notes",
			"fieldtype": "Small Text",
			"label": "Rep Notes",
			"insert_after": "mandoob_kind",
			"read_only": 1,
			"no_copy": 1,
		},
	],
	"Sales Order": [
		*_trace_fields("terms"),
		{
			"fieldname": "mandoob_stage",
			"fieldtype": "Select",
			"options": "\nNew\nPreparing\nLoaded",
			"label": "Delivery Stage",
			"insert_after": "mandoob_delivery_user",
			"allow_on_submit": 1,
			"no_copy": 1,
			"in_list_view": 1,
			"in_standard_filter": 1,
			"description": "New: just taken. Preparing: the warehouse is preparing it. Loaded: in the delivery rep's van.",
		},
		{
			"fieldname": "mandoob_notes",
			"fieldtype": "Small Text",
			"label": "Rep Notes",
			"insert_after": "mandoob_stage",
			"allow_on_submit": 1,
			"no_copy": 1,
		},
		{
			"fieldname": "mandoob_delivery_user",
			"fieldtype": "Link",
			"options": "User",
			"label": "Deliver With (Rep)",
			"insert_after": "mandoob_client_id",
			"in_standard_filter": 1,
			"in_list_view": 1,
			"no_copy": 1,
			"allow_on_submit": 1,
			"description": "The delivery rep who sees this order in the van app.",
		},
	],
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
		{
			"fieldname": "mandoob_location_section",
			"fieldtype": "Section Break",
			"label": "Shop Location (Van App)",
			"insert_after": "mandoob_client_id",
			"collapsible": 1,
		},
		{"fieldname": "mandoob_latitude", "fieldtype": "Float", "label": "Latitude", "precision": "6", "insert_after": "mandoob_location_section"},
		{"fieldname": "mandoob_longitude", "fieldtype": "Float", "label": "Longitude", "precision": "6", "insert_after": "mandoob_latitude"},
		{"fieldname": "mandoob_location_column", "fieldtype": "Column Break", "insert_after": "mandoob_longitude"},
		{"fieldname": "mandoob_address", "fieldtype": "Small Text", "label": "Address / Directions", "insert_after": "mandoob_location_column"},
	],
}


def after_install():
	create_custom_fields(CUSTOM_FIELDS, update=True)


def after_migrate():
	create_custom_fields(CUSTOM_FIELDS, update=True)
