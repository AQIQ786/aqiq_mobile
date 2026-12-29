import frappe

AI_ROLE = "Jawhar AI User"


def after_install():
	ensure_roles()
	ensure_fields()
	ensure_push_keys()
	ensure_activities()
	ensure_chat()


def after_migrate():
	ensure_roles()
	ensure_fields()
	ensure_push_keys()
	ensure_activities()
	ensure_chat()


def ensure_chat():
	"""Team chat groups, when Raven is installed. A problem here must never stop an update."""
	from aqiq_mobile import chat

	try:
		frappe.db.savepoint("aqiq_chat")
		chat.setup_groups()
	except Exception:
		frappe.db.rollback(save_point="aqiq_chat")
		frappe.log_error(title="Aqiq Pulse: chat groups not made")


def ensure_activities():
	from aqiq_mobile import daily_activity

	daily_activity.seed_activities()


def ensure_push_keys():
	from aqiq_mobile import webpush

	webpush.ensure_keys()


def ensure_roles():
	"""Create the role that grants access to the Jawhar AI assistant."""
	if not frappe.db.exists("Role", AI_ROLE):
		frappe.get_doc(
			{
				"doctype": "Role",
				"role_name": AI_ROLE,
				"desk_access": 1,
				"description": "Can use Jawhar, the AI assistant in Aqiq Pulse. "
				"Jawhar still follows the user's other ERPNext permissions.",
			}
		).insert(ignore_permissions=True)
		frappe.db.commit()


def ensure_fields():
	"""Two hidden fields on Sales Invoice: make the delivery note on approval, and a safe-retry number for POS."""
	from frappe.custom.doctype.custom_field.custom_field import create_custom_fields

	common = {"insert_after": "remarks", "hidden": 1, "read_only": 1, "no_copy": 1, "print_hide": 1, "report_hide": 1}
	create_custom_fields(
		{
			"Sales Invoice": [
				{"fieldname": "aqiq_pulse_deliver", "fieldtype": "Check", "label": "Aqiq Pulse: deliver on approval", **common},
				{"fieldname": "aqiq_pulse_sale_id", "fieldtype": "Data", "label": "Aqiq Pulse: sale ID", "unique": 1, **common},
			]
		},
		update=True,
	)


def before_uninstall():
	for f in ("aqiq_pulse_deliver", "aqiq_pulse_sale_id"):
		frappe.delete_doc_if_exists("Custom Field", f"Sales Invoice-{f}", force=1)
