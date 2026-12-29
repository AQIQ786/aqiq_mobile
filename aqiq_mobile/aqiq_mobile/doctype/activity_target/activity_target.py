import frappe
from frappe import _
from frappe.model.document import Document
from frappe.utils import flt


class ActivityTarget(Document):
	def validate(self):
		for field in ("employee", "designation", "department"):
			if field != frappe.scrub(self.apply_to):
				self.set(field, None)
		who = self.get(frappe.scrub(self.apply_to))
		if not who:
			frappe.throw(_("Choose the {0} these targets are for.").format(self.apply_to.lower()))
		self.title = frappe.db.get_value("Employee", who, "employee_name") if self.apply_to == "Employee" else who
		seen = set()
		for row in self.items:
			if flt(row.target) <= 0:
				frappe.throw(_("Row {0}: enter a target above zero.").format(row.idx))
			if (row.activity, row.per) in seen:
				frappe.throw(_("Row {0}: {1} already has a target per {2}.").format(row.idx, row.activity, row.per.lower()))
			seen.add((row.activity, row.per))
		same = frappe.db.get_value(
			"Activity Target",
			{"apply_to": self.apply_to, frappe.scrub(self.apply_to): who, "from_date": self.from_date, "disabled": 0, "name": ["!=", self.name or ""]},
		)
		if same and not self.disabled:
			frappe.throw(_("{0} already sets targets for {1} from this date. Change that one instead.").format(same, self.title))
