app_name = "aqiq_mobile"
app_title = "Aqiq Pulse"
app_publisher = "Aqiq Solutions Limited"
app_description = "Mobile app for ERPNext: expenses, approvals, staff self-service, sales and directors' dashboard"
app_email = "info@aqiqsolutions.com"
app_license = "MIT"
required_apps = ["frappe", "erpnext"]

# The mobile app is served at /m (aqiq_mobile/www/m.html).
# Desk users get an "Aqiq Pulse (mobile)" link in the user dropdown menu.
standard_navbar_items = [
	{
		"item_label": "Aqiq Pulse (mobile)",
		"item_type": "Route",
		"route": "/m",
		"is_standard": 1,
	},
]

# Creates the "Jawhar AI User" role and two hidden Sales Invoice fields
after_install = "aqiq_mobile.setup.after_install"
after_migrate = "aqiq_mobile.setup.after_migrate"

# banking-style session expiry: remember when each login session was created
on_session_creation = "aqiq_mobile.session.on_session_creation"

before_uninstall = "aqiq_mobile.setup.before_uninstall"
