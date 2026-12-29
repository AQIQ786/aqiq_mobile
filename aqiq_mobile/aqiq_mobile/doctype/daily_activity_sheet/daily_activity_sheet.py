from frappe.model.document import Document

from aqiq_mobile import daily_activity


class DailyActivitySheet(Document):
	def validate(self):
		daily_activity.validate_sheet(self)
