import frappe

AI_ROLE = "Jawhar AI User"


def after_install():
	ensure_roles()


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
