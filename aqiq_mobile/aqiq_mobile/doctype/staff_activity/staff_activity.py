import frappe
from frappe import _
from frappe.model.document import Document

from aqiq_mobile.daily_activity import TYPED


class StaffActivity(Document):
	def validate(self):
		if self.source == "Customer payments received":
			self.unit = "Amount"
		elif self.source != TYPED:
			self.unit = "Number"
		before = self.get_doc_before_save()
		if before and before.unit != self.unit and frappe.db.exists("Daily Activity Item", {"activity": self.name, "docstatus": 1}):
			frappe.throw(_("{0} is already used in submitted sheets, so what it is measured in can't change. Add a new activity instead.").format(self.name))
