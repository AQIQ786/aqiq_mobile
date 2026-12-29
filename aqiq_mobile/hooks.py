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

# Tile on the ERPNext home screen, so staff can fill in the day's sheet without the phone app
add_to_apps_screen = [
	{
		"name": "aqiq_mobile",
		"logo": "/assets/aqiq_mobile/icons/daily-activity.svg",
		"title": "Daily Activity",
		"route": "/desk/daily-activity-sheet",
		"has_permission": "aqiq_mobile.daily_activity.show_tile",
	}
]

# Creates the "Jawhar AI User" role and two hidden Sales Invoice fields
after_install = "aqiq_mobile.setup.after_install"
after_migrate = "aqiq_mobile.setup.after_migrate"

# banking-style session expiry: remember when each login session was created
on_session_creation = "aqiq_mobile.session.on_session_creation"

# approval alerts to approvers, and the result to whoever raised the document
doc_events = {
	"*": {"on_update": "aqiq_mobile.alerts.on_update"},
	# team chat: phone alerts for new messages, and groups that follow the employee list
	"Raven Message": {"after_insert": "aqiq_mobile.chat.on_message"},
	"Employee": {"on_update": "aqiq_mobile.chat.on_employee"},
}

# visits under Connections on the Lead and Customer pages
override_doctype_dashboards = {
	"Lead": ["aqiq_mobile.dashboards.lead"],
	"Customer": ["aqiq_mobile.dashboards.customer"],
}

# daily activity sheets: people see their own, managers also their team's
permission_query_conditions = {"Daily Activity Sheet": "aqiq_mobile.daily_activity.query_conditions"}
has_permission = {"Daily Activity Sheet": "aqiq_mobile.daily_activity.has_permission"}

before_uninstall = "aqiq_mobile.setup.before_uninstall"
