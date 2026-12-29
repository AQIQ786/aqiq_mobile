"""Daily Activity Sheet: what each person did today, measured against their targets.

Targets are per day or per month and are set for an employee, a designation or a department. The figures on a sheet
are a picture taken when it was saved; the reports always count again from the records.
"""

import json

import frappe
from frappe import _
from frappe.utils import add_days, cint, date_diff, flt, get_first_day, get_last_day, getdate, nowdate

SHEET = "Daily Activity Sheet"
TYPED = "Daily Activity Sheet"
SEE_ALL = {"HR Manager", "HR User", "System Manager"}
FILL_FOR_OTHERS = {"HR Manager", "System Manager"}


# --------------------------------------------------------------------------- who may see what
def employee_of(user=None):
	return frappe.db.get_value("Employee", {"user_id": user or frappe.session.user, "status": "Active"}, "name")


def visible_employees(user=None):
	"""None means everyone. Otherwise the person and everyone who reports to them, at any level."""
	user = user or frappe.session.user
	if user == "Administrator" or SEE_ALL & set(frappe.get_roles(user)):
		return None
	me = employee_of(user)
	if not me:
		return []
	found, level = [me], [me]
	while level:
		level = [e for e in frappe.get_all("Employee", filters={"reports_to": ["in", level]}, pluck="name") if e not in found]
		found += level
	return found


def query_conditions(user=None):
	allowed = visible_employees(user)
	if allowed is None:
		return ""
	if not allowed:
		return "1=0"
	return f"`tab{SHEET}`.employee in ({', '.join(frappe.db.escape(e) for e in allowed)})"


def has_permission(doc, ptype="read", user=None):
	"""People change only their own sheet; a manager can read the team's."""
	user = user or frappe.session.user
	allowed = visible_employees(user)
	if allowed is None or not doc.get("employee"):
		return True
	if doc.employee == employee_of(user):
		return True
	return ptype in ("read", "print", "email", "report", "select", "export") and doc.employee in allowed


# --------------------------------------------------------------------------- targets and achievement
def _load_targets(until):
	parents = frappe.get_all(
		"Activity Target", filters={"disabled": 0, "from_date": ["<=", until]},
		fields=["name", "apply_to", "employee", "designation", "department", "from_date"],
	)
	rows = {}
	if parents:
		for r in frappe.get_all(
			"Activity Target Item", filters={"parent": ["in", [p.name for p in parents]], "parenttype": "Activity Target"},
			fields=["parent", "activity", "per", "target"], order_by="idx",
		):
			rows.setdefault(r.parent, []).append(r)
	for p in parents:
		p["rows"] = rows.get(p.name, [])
	return parents


def _targets_on(emp, date, loaded):
	"""{(activity, per): target}. Employee first, then designation, then department; the newest start date wins."""
	date, out = getdate(date), {}
	for kind in ("Department", "Designation", "Employee"):
		mine = emp.name if kind == "Employee" else emp.get(kind.lower())
		sets = [t for t in loaded if t.apply_to == kind and mine and t.get(kind.lower()) == mine and getdate(t.from_date) <= date]
		if sets:
			for r in max(sets, key=lambda t: getdate(t.from_date))["rows"]:
				out[(r.activity, r.per)] = flt(r.target)
	return out


def _activities():
	return {a.name: a for a in frappe.get_all("Staff Activity", fields=["name", "unit", "source", "disabled"])}


def _done(emp, activity, start, end, exclude=None):
	"""How much of an activity a person did between two dates, from submitted records."""
	start, end = getdate(start), getdate(end)
	if activity.source == TYPED:
		return flt(frappe.db.sql(
			"""select sum(i.quantity) from `tabDaily Activity Item` i join `tabDaily Activity Sheet` s on s.name = i.parent
			where s.docstatus = 1 and s.employee = %s and i.activity = %s and s.activity_date between %s and %s and s.name != %s""",
			(emp.name, activity.name, start, end, exclude or ""),
		)[0][0])
	if not emp.user_id:
		return 0
	times = ["between", [f"{start} 00:00:00", f"{end} 23:59:59"]]
	if activity.source == "Visits checked in on Aqiq Pulse":
		return frappe.db.count("Aqiq Pulse Visit", {"user": emp.user_id, "check_in": times})
	if activity.source == "Leads added":
		return frappe.db.count("Lead", {"owner": emp.user_id, "creation": times})
	if activity.source == "Quotations submitted":
		return frappe.db.count("Quotation", {"owner": emp.user_id, "docstatus": 1, "transaction_date": ["between", [start, end]]})
	if activity.source == "Customer payments received":
		return flt(frappe.db.sql(
			"""select sum(if(p.payment_type = 'Receive', p.base_received_amount, -p.base_paid_amount)) from `tabPayment Entry` p
			join `tabCustomer` c on c.name = p.party where p.docstatus = 1 and p.party_type = 'Customer'
			and p.payment_type in ('Receive', 'Pay') and c.account_manager = %s and p.posting_date between %s and %s""",
			(emp.user_id, start, end),
		)[0][0])
	return 0


def _percent(done, target):
	return flt(done / target * 100, 1) if target else 0


def results_for(employee, date, items, exclude=None):
	"""Each target with what was done: today for daily targets, the month so far for monthly ones."""
	emp = frappe.db.get_value("Employee", employee, ["name", "user_id", "designation", "department"], as_dict=True)
	if not emp:
		return []
	acts, out = _activities(), []
	for (name, per), target in _targets_on(emp, date, _load_targets(date)).items():
		act = acts.get(name)
		if not act or act.disabled:
			continue
		done = _done(emp, act, get_first_day(date) if per == "Month" else date, date, exclude)
		if act.source == TYPED:
			done += sum(flt(i.get("quantity")) for i in items if i.get("activity") == name)
		out.append({"activity": name, "per": per, "target": target, "done": done, "achieved": _percent(done, target), "unit": act.unit})
	return sorted(out, key=lambda r: (r["per"] == "Month", r["activity"]))


# --------------------------------------------------------------------------- the sheet
def validate_sheet(doc):
	mine = employee_of()
	if not doc.employee:
		doc.employee = mine
	if not doc.employee:
		frappe.throw(_("Your user isn't linked to an employee yet. Ask HR to set it."))
	if doc.employee != mine and frappe.session.user != "Administrator" and not FILL_FOR_OTHERS & set(frappe.get_roles()):
		frappe.throw(_("You can fill in only your own sheet."), frappe.PermissionError)
	emp = frappe.db.get_value("Employee", doc.employee, ["employee_name", "department", "designation", "company"], as_dict=True)
	doc.update(emp)
	if doc.is_new() or not doc.filled_by:
		doc.filled_by = frappe.session.user
	if getdate(doc.activity_date) > getdate(nowdate()):
		frappe.throw(_("The date can't be in the future."))
	other = frappe.db.get_value(
		SHEET, {"employee": doc.employee, "activity_date": doc.activity_date, "docstatus": ["<", 2], "name": ["!=", doc.name or ""]}
	)
	if other:
		frappe.throw(_("{0} already has a sheet for {1}: {2}. Open that one instead.").format(doc.employee_name, frappe.format(doc.activity_date, "Date"), frappe.utils.get_link_to_form(SHEET, other)))

	acts = _activities()
	for row in doc.items:
		act = acts.get(row.activity)
		if not act:
			continue  # the link check reports it
		if act.source != TYPED:
			frappe.throw(_("Row {0}: {1} is counted by ERPNext, so it isn't typed here.").format(row.idx, row.activity))
		if act.disabled:
			frappe.throw(_("Row {0}: {1} is no longer in use.").format(row.idx, row.activity))
		row.unit = act.unit
		if flt(row.quantity) <= 0:
			frappe.throw(_("Row {0}: enter the {1} for {2}.").format(row.idx, _("amount") if act.unit == "Amount" else _("quantity"), row.activity))

	doc.set("results", results_for(doc.employee, doc.activity_date, doc.items, doc.name))
	met = sum(1 for r in doc.results if r.achieved >= 100)
	doc.targets_met = _("{0} of {1}").format(met, len(doc.results)) if doc.results else ""


def show_tile():
	"""The home screen tile is for people who can fill in or review sheets."""
	return bool(frappe.has_permission(SHEET, "read") and (employee_of() or SEE_ALL & set(frappe.get_roles())))


@frappe.whitelist()
def my_employee():
	"""The user's employee, and today's sheet if it is already started."""
	me = employee_of()
	return {
		"employee": me,
		"today": frappe.db.get_value(SHEET, {"employee": me, "activity_date": nowdate(), "docstatus": ["<", 2]}) if me else None,
	}


@frappe.whitelist()
def preview(employee, date, items=None, sheet=None):
	allowed = visible_employees()
	if allowed is not None and employee not in allowed:
		frappe.throw(_("Not permitted"), frappe.PermissionError)
	items = json.loads(items) if isinstance(items, str) else items
	return results_for(employee, getdate(date), [i for i in (items or []) if isinstance(i, dict)], sheet)


@frappe.whitelist()
@frappe.validate_and_sanitize_search_inputs
def activity_query(doctype, txt, searchfield, start, page_len, filters):
	"""Activities a person may type: in use, and for everyone or for their department."""
	frappe.has_permission("Staff Activity", "select", throw=True)
	return frappe.db.sql(
		"""select name, unit from `tabStaff Activity` where disabled = 0 and source = %(typed)s and name like %(txt)s
		and (ifnull(department, '') = '' or department = %(dep)s) order by ifnull(department, '') = '', name limit %(n)s offset %(s)s""",
		{"typed": TYPED, "txt": f"%{txt}%", "dep": (filters or {}).get("department") or "", "n": cint(page_len), "s": cint(start)},
	)


# --------------------------------------------------------------------------- reports
def _staff(filters):
	cond = {"status": "Active"}
	allowed = visible_employees()
	if allowed is not None:
		cond["name"] = ["in", allowed or [""]]
	for f in ("department", "employee"):
		if filters.get(f):
			if f == "employee":
				if allowed is not None and filters[f] not in allowed:
					return []
				cond["name"] = filters[f]
			else:
				cond[f] = filters[f]
	return frappe.get_all(
		"Employee", filters=cond, fields=["name", "employee_name", "user_id", "designation", "department", "company", "holiday_list", "date_of_joining", "reports_to"],
		order_by="employee_name", limit_page_length=0,
	)


def _days_off(emp, start, end):
	"""Holidays and full days of approved leave."""
	off = set()
	holidays = emp.holiday_list or frappe.get_cached_value("Company", emp.company, "default_holiday_list")
	if holidays:
		off |= {getdate(d) for d in frappe.get_all("Holiday", filters={"parent": holidays, "holiday_date": ["between", [start, end]]}, pluck="holiday_date")}
	if frappe.db.table_exists("Leave Application"):
		for l in frappe.get_all(
			"Leave Application", filters={"employee": emp.name, "docstatus": 1, "status": "Approved", "from_date": ["<=", end], "to_date": [">=", start]},
			fields=["from_date", "to_date", "half_day", "half_day_date"],
		):
			for i in range(date_diff(l.to_date, l.from_date) + 1):
				day = getdate(add_days(l.from_date, i))
				if not (l.half_day and day == getdate(l.half_day_date or l.from_date)):
					off.add(day)
	return off


def _working_days(emp, start, end):
	start = max(getdate(start), getdate(emp.date_of_joining or start))
	off = _days_off(emp, start, end)
	days = [getdate(add_days(start, i)) for i in range(date_diff(end, start) + 1)]
	return [d for d in days if d not in off]


def achievement_report(filters):
	date, month = getdate(filters.get("date") or nowdate()), filters.get("period") != "Day"
	start = get_first_day(date) if month else date
	end = min(get_last_day(date), getdate(nowdate())) if month else date
	# Employee is plain text here: a Link would make ERPNext drop rows by the reader's own Employee restriction,
	# and _staff() has already decided whom this person may see.
	columns = [
		{"fieldname": "employee", "label": _("Employee"), "fieldtype": "Data", "width": 110},
		{"fieldname": "employee_name", "label": _("Name"), "fieldtype": "Data", "width": 190},
		{"fieldname": "activity", "label": _("Activity"), "fieldtype": "Link", "options": "Staff Activity", "width": 190},
		{"fieldname": "per", "label": _("Target per"), "fieldtype": "Data", "width": 125},
		{"fieldname": "target", "label": _("Target"), "fieldtype": "Float", "precision": 0, "width": 120},
		{"fieldname": "done", "label": _("Done"), "fieldtype": "Float", "precision": 0, "width": 120},
		{"fieldname": "achieved", "label": _("Achieved"), "fieldtype": "Percent", "width": 105},
	]
	if start > getdate(nowdate()):
		return columns, []
	loaded, acts, data = _load_targets(end), _activities(), []
	for emp in _staff(filters):
		total = {}
		for day in _working_days(emp, start, end):
			for (name, per), target in _targets_on(emp, day, loaded).items():
				if per == "Day":
					total[(name, per)] = total.get((name, per), 0) + target
		for (name, per), target in _targets_on(emp, end, loaded).items():
			if per == "Month":
				total[(name, per)] = target
		rows = []
		for (name, per), target in total.items():
			if name in acts:
				done = _done(emp, acts[name], get_first_day(date) if per == "Month" else start, end)
				rows.append({"activity": name, "per": _("Day, added up") if month and per == "Day" else _(per), "target": target, "done": done, "achieved": _percent(done, target)})
		# work done on activities that have no target still counts as work
		with_target = {name for name, _per in total}
		for name, qty in frappe.db.sql(
			"""select i.activity, sum(i.quantity) from `tabDaily Activity Item` i join `tabDaily Activity Sheet` s on s.name = i.parent
			where s.docstatus = 1 and s.employee = %s and s.activity_date between %s and %s group by i.activity""", (emp.name, start, end),
		):
			if name not in with_target:
				rows.append({"activity": name, "per": "", "target": None, "done": qty, "achieved": None})
		rows.sort(key=lambda r: (not r["per"], r["per"] == _("Month"), r["activity"]))
		data += [{"employee": emp.name, "employee_name": emp.employee_name, **r} for r in rows]
	note = _("Submitted sheets only, up to {0}. In a month, daily targets are added up over working days: holidays and approved leave are left out.").format(frappe.format(end, "Date"))
	return columns, data, note


def missing_report(filters):
	start, end = getdate(filters.get("from_date") or nowdate()), min(getdate(filters.get("to_date") or nowdate()), getdate(nowdate()))
	columns = [
		{"fieldname": "activity_date", "label": _("Date"), "fieldtype": "Date", "width": 120},
		{"fieldname": "employee", "label": _("Employee"), "fieldtype": "Data", "width": 120},
		{"fieldname": "employee_name", "label": _("Name"), "fieldtype": "Data", "width": 220},
		{"fieldname": "department", "label": _("Department"), "fieldtype": "Data", "width": 190},
		{"fieldname": "status", "label": _("Status"), "fieldtype": "Data", "width": 190},
		{"fieldname": "sheet", "label": _("Sheet"), "fieldtype": "Link", "options": SHEET, "width": 160},
	]
	if end < start:
		return columns, []
	if date_diff(end, start) > 92:
		frappe.throw(_("Choose at most three months."))
	data = []
	for emp in _staff({"department": filters.get("department")}):
		if cint(filters.get("skip_heads")) and not emp.reports_to:
			continue
		sheets = {getdate(s.activity_date): s for s in frappe.get_all(SHEET, filters={"employee": emp.name, "docstatus": ["<", 2], "activity_date": ["between", [start, end]]}, fields=["name", "activity_date", "docstatus"])}
		for day in _working_days(emp, start, end):
			s = sheets.get(day)
			if not s or s.docstatus == 0:
				data.append({"activity_date": day, "employee": emp.name, "employee_name": emp.employee_name, "department": emp.department, "status": _("Saved, not submitted") if s else _("Not filled in"), "sheet": s.name if s else None})
	data.sort(key=lambda r: (-r["activity_date"].toordinal(), r["employee_name"]))
	return columns, data


# --------------------------------------------------------------------------- first install
def seed_activities():
	"""Three starting activities, once. Deleting or renaming them is respected afterwards."""
	if frappe.db.get_default("aqiq_activities_seeded"):
		return
	if not frappe.db.count("Staff Activity"):
		for name, unit in (("Phone calls", "Number"), ("Emails sent", "Number"), ("Collections", "Amount")):
			frappe.get_doc({"doctype": "Staff Activity", "activity_name": name, "unit": unit, "source": TYPED}).insert(ignore_permissions=True)
	frappe.db.set_default("aqiq_activities_seeded", "1")
