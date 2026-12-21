import frappe

no_cache = 1


def get_context(context):
	if frappe.session.user == "Guest":
		frappe.local.flags.redirect_location = "/login?redirect-to=/m"
		raise frappe.Redirect

	from aqiq_mobile import __version__

	company = frappe.defaults.get_user_default("Company") or frappe.db.get_single_value(
		"Global Defaults", "default_company"
	)
	context.no_cache = 1
	context.csrf_token = frappe.sessions.get_csrf_token()
	context.app_version = __version__
	context.company_name = company or "ERPNext"
	context.company_logo = (
		frappe.db.get_value("Company", company, "company_logo") if company else None
	) or "/assets/aqiq_mobile/icons/icon-192.png"
	return context
