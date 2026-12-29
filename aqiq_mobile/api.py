"""Server API for the Aqiq mobile app (/m).

Every method runs as the logged-in user, so ERPNext's own role permissions
decide what each person can see and do. The app creates DRAFTS; posting happens
through the normal workflow or when a manager approves. The one exception is a
POS sale (pos.py), which the cashier posts at once.
"""

import base64
import json

import re

import frappe
from frappe import _

from aqiq_mobile.bio import guard as _guard
from frappe.utils import (
	add_days,
	cint,
	flt,
	get_first_day,
	get_fullname,
	getdate,
	now_datetime,
	nowdate,
)

APPROVER_ROLES = {"System Manager", "Purchase Manager", "Accounts Manager"}
DIRECTOR_ROLES = {"System Manager", "Accounts Manager"}
EXPENSE_ROLES = {"Purchase User", "Purchase Manager", "Accounts User", "Accounts Manager", "System Manager"}
SALES_ROLES = {"Sales User", "Sales Manager", "Accounts User", "Accounts Manager", "System Manager"}

MAX_UPLOAD_BYTES = 8 * 1024 * 1024


# --------------------------------------------------------------------------- helpers


def _roles():
	return set(frappe.get_roles())


def _require(roles):
	if frappe.session.user == "Guest":
		frappe.throw(_("Please log in"), frappe.AuthenticationError)
	if not (_roles() & set(roles)):
		frappe.throw(_("You do not have access to this section"), frappe.PermissionError)


def _company():
	company = frappe.defaults.get_user_default("Company") or frappe.db.get_single_value(
		"Global Defaults", "default_company"
	)
	if not company:
		companies = frappe.get_all("Company", pluck="name", limit=1)
		company = companies[0] if companies else None
	return company


def _currency(company=None):
	return frappe.get_cached_value("Company", company or _company(), "default_currency")


def _employee(user=None):
	return frappe.db.get_value(
		"Employee",
		{"user_id": user or frappe.session.user, "status": "Active"},
		["name", "employee_name", "department", "designation", "company", "leave_approver"],
		as_dict=True,
	)


def _require_employee():
	emp = _employee()
	if not emp:
		frappe.throw(_("Your user is not linked to an active Employee record. Ask HR to link it."))
	return emp


def _parse(data):
	if isinstance(data, str):
		data = json.loads(data or "{}")
	return frappe._dict(data or {})


def _attach(doctype, name, file_name, file_data, ignore_permissions=False):
	"""Attach a base64 (or data-URL) file to a document as a private file."""
	if not file_data:
		return None
	if "," in file_data[:100]:
		file_data = file_data.split(",", 1)[1]
	content = base64.b64decode(file_data)
	if len(content) > MAX_UPLOAD_BYTES:
		frappe.throw(_("The attachment is too large (max 8 MB)."))
	f = frappe.get_doc(
		{
			"doctype": "File",
			"file_name": file_name or "receipt.jpg",
			"attached_to_doctype": doctype,
			"attached_to_name": name,
			"is_private": 1,
			"content": content,
		}
	)
	f.save(ignore_permissions=ignore_permissions)
	return f.file_url


def _set_if_field(doc, fieldname, value):
	if doc.meta.has_field(fieldname):
		doc.set(fieldname, value)


def _cash_accounts(company):
	return frappe.get_list(
		"Account",
		filters={
			"company": company,
			"account_type": ["in", ["Bank", "Cash"]],
			"is_group": 0,
			"disabled": 0,
		},
		fields=["name", "account_name", "account_type", "account_currency"],
		order_by="account_name asc",
		limit_page_length=100,
	)


# --------------------------------------------------------------------------- boot


def _bio_status():
	from aqiq_mobile import bio

	try:
		return bio.status()
	except Exception:
		return {"required": False, "unlocked": True, "devices": [], "policy": False, "idle_minutes": 10}


@frappe.whitelist()
def boot():
	from aqiq_mobile import chat, crm, pos, selling, session

	session.check()  # fresh sign-in + idle / max-age limits
	user = frappe.session.user
	roles = _roles()
	company = _company()
	emp = _employee()
	return {
		"session": session.info(),
		"user": user,
		"full_name": get_fullname(user),
		"user_image": frappe.db.get_value("User", user, "user_image"),
		"company": company,
		"currency": _currency(company),
		"employee": emp,
		"today": nowdate(),
		"ai": {
			# shown only to users granted the Jawhar AI User role (System Managers always)
			"enabled": bool(frappe.conf.get("anthropic_api_key")) and bool(roles & {"Jawhar AI User", "System Manager"}),
			"allowed": bool(roles & {"Jawhar AI User", "System Manager"}),
			"name": "Jawhar",
			"setup": "System Manager" in roles and not frappe.conf.get("anthropic_api_key"),
		},
		"bio": _bio_status(),
		"can": {
			"dashboard": bool(roles & DIRECTOR_ROLES),
			"approve": bool(roles & (APPROVER_ROLES | selling.MANAGER_ROLES)),
			"expenses": bool(roles & EXPENSE_ROLES),
			"sales": bool(roles & SALES_ROLES),
			"hr": bool(emp),
			"crm": bool(roles & SALES_ROLES) and frappe.has_permission("Lead", "read"),
			"team": bool(roles & crm.TEAM_ROLES),
			"dues": bool(roles & SALES_ROLES) and bool(frappe.has_permission("Sales Invoice", "read")),
			"quote": bool(roles & SALES_ROLES) and bool(frappe.has_permission("Quotation", "create")),
			"order": bool(roles & SALES_ROLES) and bool(frappe.has_permission("Sales Order", "create")),
			"receipt": bool(roles & SALES_ROLES) and bool(frappe.has_permission("Payment Entry", "create")),
			"invoice": bool(roles & SALES_ROLES) and frappe.has_permission("Sales Invoice", "create"),
			"delivery": bool(roles & SALES_ROLES) and frappe.has_permission("Delivery Note", "create"),
			"pos": pos.allowed(),
			"chat": chat.allowed(),
		},
		"chat_name": chat.title(),
	}


# --------------------------------------------------------------------------- directors' dashboard


@frappe.whitelist()
def dashboard():
	_guard()
	_require(DIRECTOR_ROLES)
	from erpnext.accounts.utils import get_balance_on

	company = _company()
	today = getdate(nowdate())
	month_start = get_first_day(today)

	def revenue(frm, to):
		return flt(
			frappe.db.sql(
				"""select sum(base_net_total) from `tabSales Invoice`
				where docstatus=1 and company=%s and posting_date between %s and %s""",
				(company, frm, to),
			)[0][0]
		)

	def expenses(frm, to):
		return flt(
			frappe.db.sql(
				"""select sum(gle.debit - gle.credit) from `tabGL Entry` gle
				inner join `tabAccount` acc on acc.name = gle.account
				where gle.is_cancelled=0 and gle.company=%s and acc.root_type='Expense'
				and gle.posting_date between %s and %s""",
				(company, frm, to),
			)[0][0]
		)

	def balance(account, in_account_currency=True):
		try:
			return flt(
				get_balance_on(
					account=account, date=today, company=company, in_account_currency=in_account_currency
				)
			)
		except Exception:
			return 0.0

	accounts = []
	total_cash = 0.0
	for a in _cash_accounts(company):
		bal = balance(a.name)
		base = balance(a.name, in_account_currency=False)
		total_cash += base
		accounts.append(
			{
				"account": a.name,
				"label": a.account_name,
				"type": a.account_type,
				"currency": a.account_currency,
				"balance": bal,
				"base_balance": base,
			}
		)
	accounts.sort(key=lambda r: -abs(r["base_balance"]))

	vat_owed = 0.0
	for acc in frappe.get_all(
		"Account",
		filters={"company": company, "account_type": "Tax", "root_type": "Liability", "is_group": 0},
		pluck="name",
	):
		vat_owed += -balance(acc, in_account_currency=False)

	receivable = flt(
		frappe.db.sql(
			"""select sum(outstanding_amount * conversion_rate) from `tabSales Invoice`
			where docstatus=1 and company=%s and outstanding_amount > 0""",
			(company,),
		)[0][0]
	)
	unbilled = flt(
		frappe.db.sql(
			"""select sum(base_grand_total * (100 - per_billed) / 100) from `tabSales Order`
			where docstatus=1 and company=%s and status not in ('Closed', 'Completed')
			and per_billed < 100""",
			(company,),
		)[0][0]
	)

	return {
		"currency": _currency(company),
		"as_of": str(now_datetime())[:16],
		"today": {"revenue": revenue(today, today), "expenses": expenses(today, today)},
		"month": {
			"label": today.strftime("%B %Y"),
			"revenue": revenue(month_start, today),
			"expenses": expenses(month_start, today),
		},
		"cash_total": total_cash,
		"accounts": accounts,
		"vat_owed": vat_owed,
		"receivable": receivable,
		"unbilled_orders": unbilled,
		"pending_approvals": len(_pending(limit=50)),
	}


# --------------------------------------------------------------------------- approvals


def is_resubmit(action):
	"""Sending a document for approval, as opposed to deciding on it."""
	return bool(re.match(r"\s*(re-?)?(submit|send|request)\b", action or "", re.I))


def _cancels(workflow, transition):
	return any(s.state == transition.next_state and str(s.doc_status) == "2" for s in workflow.states)


def pending_actions(doc):
	"""What the current user is being asked to decide on this document. Being allowed to cancel
	something already approved is not a pending approval. A document sent back waits for whoever
	raised it, not for everyone who could resubmit it."""
	from frappe.model.workflow import get_transitions, get_workflow_name

	from aqiq_mobile import selling

	name = get_workflow_name(doc.doctype)
	if not name:
		return ["Approve"] if doc.doctype in selling.SALES_DOCS and doc.docstatus == 0 and selling.can_approve(doc.doctype) else []
	workflow = frappe.get_cached_doc("Workflow", name)
	actions = list(dict.fromkeys(t.action for t in get_transitions(doc, workflow) if t.action and not _cancels(workflow, t)))
	if actions and all(is_resubmit(a) for a in actions) and doc.owner != frappe.session.user:
		return []
	return actions


def _summary(doc, state_field, actions):
	amount = doc.get("grand_total") or doc.get("total_debit") or doc.get("paid_amount") or doc.get(
		"advance_amount"
	)
	title = (
		doc.get("supplier_name")
		or doc.get("customer_name")
		or doc.get("party_name")
		or doc.get("employee_name")
		or doc.get("title")
		or doc.name
	)
	items = []
	for row in (doc.get("items") or [])[:6]:
		items.append(
			{
				"item": row.get("item_name") or row.get("item_code"),
				"description": frappe.utils.strip_html(row.get("description") or "")[:140],
				"qty": row.get("qty"),
				"amount": row.get("amount"),
			}
		)
	files = frappe.get_all(
		"File",
		filters={"attached_to_doctype": doc.doctype, "attached_to_name": doc.name},
		fields=["file_name", "file_url"],
		limit=5,
	)
	return {
		"doctype": doc.doctype,
		"name": doc.name,
		"title": title,
		"amount": flt(amount),
		"currency": doc.get("currency") or _currency(),
		"date": str(doc.get("posting_date") or doc.get("transaction_date") or doc.creation)[:10],
		"state": doc.get(state_field),
		"owner": get_fullname(doc.owner),
		"remarks": frappe.utils.strip_html(doc.get("remarks") or doc.get("user_remark") or "")[:400],
		"items": items,
		"files": files,
		"actions": actions,
	}


def _pending(limit=100):
	roles = _roles()
	out = []
	for wf in frappe.get_all(
		"Workflow", filters={"is_active": 1}, fields=["name", "document_type", "workflow_state_field"]
	):
		wfdoc = frappe.get_cached_doc("Workflow", wf.name)
		states = sorted({t.state for t in wfdoc.transitions if t.allowed in roles and not _cancels(wfdoc, t)})
		if not states:
			continue
		try:
			names = frappe.get_list(
				wf.document_type,
				filters={wf.workflow_state_field: ["in", states], "docstatus": ["<", 2]},
				pluck="name",
				order_by="modified desc",
				limit_page_length=limit,
			)
		except frappe.PermissionError:
			continue
		for name in names:
			doc = frappe.get_doc(wf.document_type, name)
			try:
				actions = pending_actions(doc)
			except Exception:
				continue
			if actions:
				row = _summary(doc, wf.workflow_state_field, actions)
				row["mine"] = all(is_resubmit(a) for a in actions)
				out.append(row)
	from aqiq_mobile import selling

	out.extend(selling.pending_drafts())  # draft quotations, orders, invoices and delivery notes for a manager
	return out


@frappe.whitelist()
def approvals():
	_guard()
	return _pending()


@frappe.whitelist()
def approval(doctype, name):
	"""One document, opened from the list or from an alert, with whatever I can still do to it."""
	_guard()
	from frappe.model.workflow import get_workflow_name

	from aqiq_mobile import selling

	workflow = get_workflow_name(doctype)
	if not workflow and doctype not in (*selling.SALES_DOCS, "Purchase Invoice", "Payment Entry"):
		frappe.throw(_("This can't be opened here."))
	doc = frappe.get_doc(doctype, name)
	doc.check_permission("read")
	field = frappe.db.get_value("Workflow", workflow, "workflow_state_field") if workflow else "status"
	row = _summary(doc, field, pending_actions(doc))
	if not workflow:
		row["state"] = _("Draft") if doc.docstatus == 0 else _("Approved") if doc.docstatus == 1 else _("Cancelled")
	return row


@frappe.whitelist()
def today():
	"""What Home reminds a person about: a visit left open, or no check-in yet on a working day."""
	_guard()
	from frappe.utils import getdate

	user, out = frappe.session.user, {"visit": None, "checked_in": None}
	from aqiq_mobile import chat

	out["chat_from"] = chat.waiting()[1]
	out["visit"] = frappe.db.get_value("Aqiq Pulse Visit", {"user": user, "check_out": ["is", "not set"]}, "party_name")
	emp = _employee()
	if emp:
		from aqiq_mobile.daily_activity import _working_days

		row = frappe.db.get_value("Employee", emp.name, ["name", "company", "holiday_list", "date_of_joining"], as_dict=True)
		day = getdate(nowdate())
		if _working_days(row, day, day):
			out["checked_in"] = bool(frappe.db.exists("Employee Checkin", {"employee": emp.name, "time": [">=", f"{day} 00:00:00"]}))
	return out


@frappe.whitelist(methods=["POST"])
def apply_action(doctype, name, action):
	_guard()
	from frappe.model.workflow import apply_workflow, get_workflow_name

	from aqiq_mobile import selling

	if doctype in selling.SALES_DOCS and not selling.has_workflow(doctype):
		if action != "Approve":
			frappe.throw(_("Invalid action"))
		return selling.approve_draft(doctype, name)
	doc = frappe.get_doc(doctype, name)
	doc = apply_workflow(doc, action)
	state_field = frappe.db.get_value("Workflow", get_workflow_name(doctype), "workflow_state_field")
	return {"name": doc.name, "state": doc.get(state_field), "docstatus": doc.docstatus}


# --------------------------------------------------------------------------- expenses


@frappe.whitelist()
def expense_options():
	_guard()
	_require(EXPENSE_ROLES)
	company = _company()
	items = frappe.get_list(
		"Item",
		filters={"is_purchase_item": 1, "is_stock_item": 0, "disabled": 0},
		fields=["name", "item_name"],
		order_by="item_name asc",
		limit_page_length=300,
	)
	suppliers = frappe.get_list(
		"Supplier",
		filters={"disabled": 0},
		fields=["name", "supplier_name"],
		order_by="supplier_name asc",
		limit_page_length=1000,
	)
	return {
		"items": items,
		"suppliers": suppliers,
		"accounts": _cash_accounts(company),
		"currency": _currency(company),
	}


@frappe.whitelist()
def my_expenses():
	_guard()
	_require(EXPENSE_ROLES)
	return frappe.get_list(
		"Purchase Invoice",
		filters={"owner": frappe.session.user},
		fields=[
			"name",
			"supplier_name",
			"grand_total",
			"currency",
			"posting_date",
			"status",
			"docstatus",
			"workflow_state" if frappe.get_meta("Purchase Invoice").has_field("workflow_state") else "status as workflow_state",
		],
		order_by="creation desc",
		limit_page_length=30,
	)


@frappe.whitelist(methods=["POST"])
def create_expense(data):
	_guard()
	"""Create a DRAFT Purchase Invoice from the phone (photo of receipt attached)."""
	_require(EXPENSE_ROLES)
	d = _parse(data)
	if not d.supplier or not d.item_code or flt(d.amount) <= 0:
		frappe.throw(_("Supplier, item and amount are required."))

	company = _company()
	posting_date = d.posting_date or nowdate()
	doc = frappe.new_doc("Purchase Invoice")
	doc.update(
		{
			"company": company,
			"supplier": d.supplier,
			"posting_date": posting_date,
			"set_posting_time": 1,
			"due_date": posting_date,
			"bill_no": d.bill_no or None,
			"bill_date": posting_date if d.bill_no else None,
			"remarks": d.description or None,
		}
	)
	doc.append(
		"items",
		{
			"item_code": d.item_code,
			"qty": 1,
			"rate": flt(d.amount),
			"description": d.description or None,
		},
	)
	doc.run_method("set_missing_values")
	if cint(d.vat_inclusive):
		for tax in doc.get("taxes") or []:
			if tax.charge_type == "On Net Total":
				tax.included_in_print_rate = 1
	doc.run_method("calculate_taxes_and_totals")
	doc.insert()

	if d.paid_from:
		doc.is_paid = 1
		doc.cash_bank_account = d.paid_from
		doc.paid_amount = doc.rounded_total or doc.grand_total
		doc.save()

	_attach("Purchase Invoice", doc.name, d.file_name, d.file_data)
	return {
		"name": doc.name,
		"grand_total": doc.grand_total,
		"currency": doc.currency,
		"state": doc.get("workflow_state") or doc.status,
	}


# --------------------------------------------------------------------------- HR self-service


@frappe.whitelist()
def hr_home():
	_guard()
	emp = _require_employee()
	today = nowdate()
	last = frappe.get_all(
		"Employee Checkin",
		filters={"employee": emp.name},
		fields=["log_type", "time"],
		order_by="time desc",
		limit=1,
	)
	today_logs = frappe.get_all(
		"Employee Checkin",
		filters={"employee": emp.name, "time": [">=", today]},
		fields=["log_type", "time"],
		order_by="time asc",
	)

	balances = []
	try:
		from hrms.hr.doctype.leave_application.leave_application import get_leave_details

		details = get_leave_details(emp.name, today) or {}
		for leave_type, row in (details.get("leave_allocation") or {}).items():
			balances.append(
				{
					"leave_type": leave_type,
					"total": flt(row.get("total_leaves")),
					"taken": flt(row.get("leaves_taken")),
					"pending": flt(row.get("leaves_pending_approval")),
					"remaining": flt(row.get("remaining_leaves")),
				}
			)
	except Exception:
		frappe.log_error(title="aqiq_mobile: leave balance")

	leave_types = frappe.get_all("Leave Type", pluck="name", order_by="name asc")
	leaves = frappe.get_list(
		"Leave Application",
		filters={"employee": emp.name},
		fields=["name", "leave_type", "from_date", "to_date", "total_leave_days", "status", "docstatus"],
		order_by="from_date desc",
		limit_page_length=10,
	)
	slips = frappe.get_list(
		"Salary Slip",
		filters={"employee": emp.name, "docstatus": 1},
		fields=["name", "start_date", "end_date", "gross_pay", "net_pay", "currency"],
		order_by="start_date desc",
		limit_page_length=12,
	)
	advances = frappe.get_list(
		"Employee Advance",
		filters={"employee": emp.name},
		fields=["name", "posting_date", "advance_amount", "paid_amount", "status", "purpose", "currency"],
		order_by="posting_date desc",
		limit_page_length=10,
	)
	slip_format = frappe.db.get_value(
		"Property Setter",
		{"doc_type": "Salary Slip", "property": "default_print_format"},
		"value",
	)
	return {
		"employee": emp,
		"last_log": last[0] if last else None,
		"today_logs": today_logs,
		"balances": balances,
		"leave_types": leave_types,
		"leaves": leaves,
		"salary_slips": slips,
		"slip_format": slip_format,
		"advances": advances,
		"currency": _currency(emp.company),
	}


@frappe.whitelist(methods=["POST"])
def checkin(log_type, latitude=None, longitude=None):
	_guard()
	emp = _require_employee()
	if log_type not in ("IN", "OUT"):
		frappe.throw(_("Invalid log type"))
	doc = frappe.new_doc("Employee Checkin")
	doc.employee = emp.name
	doc.log_type = log_type
	doc.time = now_datetime()
	doc.device_id = "Aqiq Pulse"
	if latitude and longitude:
		_set_if_field(doc, "latitude", flt(latitude))
		_set_if_field(doc, "longitude", flt(longitude))
	doc.insert()
	return {"name": doc.name, "log_type": doc.log_type, "time": str(doc.time)}


@frappe.whitelist(methods=["POST"])
def apply_leave(data):
	_guard()
	emp = _require_employee()
	d = _parse(data)
	if not (d.leave_type and d.from_date and d.to_date):
		frappe.throw(_("Leave type and dates are required."))
	if getdate(d.to_date) < getdate(d.from_date):
		frappe.throw(_("'To' date cannot be before 'From' date."))
	doc = frappe.new_doc("Leave Application")
	doc.update(
		{
			"employee": emp.name,
			"leave_type": d.leave_type,
			"from_date": d.from_date,
			"to_date": d.to_date,
			"half_day": cint(d.half_day),
			"half_day_date": d.from_date if cint(d.half_day) else None,
			"description": d.reason,
			"posting_date": nowdate(),
			"company": emp.company,
			"status": "Open",
		}
	)
	if emp.leave_approver:
		doc.leave_approver = emp.leave_approver
	doc.insert()
	return {"name": doc.name, "total_leave_days": doc.get("total_leave_days")}


@frappe.whitelist(methods=["POST"])
def request_advance(amount, purpose):
	_guard()
	emp = _require_employee()
	if flt(amount) <= 0 or not purpose:
		frappe.throw(_("Amount and purpose are required."))
	company = emp.company or _company()
	doc = frappe.new_doc("Employee Advance")
	doc.update(
		{
			"employee": emp.name,
			"posting_date": nowdate(),
			"company": company,
			"currency": _currency(company),
			"exchange_rate": 1,
			"purpose": purpose,
			"advance_amount": flt(amount),
			"advance_account": frappe.get_cached_value("Company", company, "default_employee_advance_account"),
			"repay_unclaimed_amount_from_salary": 1,
		}
	)
	doc.insert()
	return {"name": doc.name}


# --------------------------------------------------------------------------- sales


@frappe.whitelist()
def sales_home():
	_guard()
	_require(SALES_ROLES)
	customers = frappe.get_list(
		"Customer",
		filters={"disabled": 0},
		fields=["name", "customer_name", "default_currency"],
		order_by="customer_name asc",
		limit_page_length=1000,
	)
	outstanding = {
		r.customer: flt(r.amount)
		for r in frappe.db.sql(
			"""select customer, sum(outstanding_amount) amount from `tabSales Invoice`
			where docstatus=1 and outstanding_amount > 0 group by customer""",
			as_dict=True,
		)
	}
	for c in customers:
		c["outstanding"] = outstanding.get(c.name, 0)
	recent = []
	for dt in ("Quotation", "Sales Order"):
		if not frappe.has_permission(dt, "read"):
			continue
		party_field = "party_name" if dt == "Quotation" else "customer"
		for r in frappe.get_list(
			dt,
			fields=["name", f"{party_field} as party", "grand_total", "currency", "transaction_date", "status", "docstatus"],
			order_by="creation desc",
			limit_page_length=8,
		):
			r["doctype"] = dt
			recent.append(r)
	recent.sort(key=lambda r: str(r.get("transaction_date")), reverse=True)
	return {"customers": customers, "recent": recent[:12]}


def _list_if_allowed(doctype, **kw):
	"""get_list, but empty instead of an error when the user has no access to that list."""
	return frappe.get_list(doctype, **kw) if frappe.has_permission(doctype, "read") else []


@frappe.whitelist()
def sales_options():
	_guard()
	_require(SALES_ROLES)
	company = _company()
	items = _list_if_allowed(
		"Item",
		filters={"is_sales_item": 1, "disabled": 0},
		fields=["name", "item_name", "stock_uom"],
		order_by="item_name asc",
		limit_page_length=500,
	)
	price_list = frappe.db.get_single_value("Selling Settings", "selling_price_list") or "Standard Selling"
	prices = {
		p.item_code: flt(p.price_list_rate)
		for p in frappe.get_all(
			"Item Price",
			filters={"price_list": price_list, "selling": 1},
			fields=["item_code", "price_list_rate"],
		)
	}
	for i in items:
		i["rate"] = prices.get(i.name, 0)
	return {
		"items": items,
		"accounts": _cash_accounts(company),
		"currency": _currency(company),
		"default_account": frappe.get_cached_value("Company", company, "default_bank_account"),
	}


@frappe.whitelist()
def customer_detail(customer):
	_guard()
	_require(SALES_ROLES)
	c = frappe.get_doc("Customer", customer)
	c.check_permission("read")
	fields = ["name", "posting_date", "due_date", "grand_total", "outstanding_amount", "currency"]
	base = {"customer": customer, "docstatus": 1}
	invoices = _list_if_allowed("Sales Invoice", filters=base, fields=fields, order_by="posting_date desc", limit_page_length=20)
	# Older unpaid invoices must still be there to receive money against.
	seen = {i.name for i in invoices}
	invoices += [
		i
		for i in _list_if_allowed(
			"Sales Invoice",
			filters={**base, "outstanding_amount": [">", 0]},
			fields=fields,
			order_by="posting_date desc",
			limit_page_length=200,
		)
		if i.name not in seen
	]
	payments = _list_if_allowed(
		"Payment Entry",
		filters={"party_type": "Customer", "party": customer, "docstatus": ["<", 2]},
		fields=["name", "posting_date", "paid_amount", "paid_to_account_currency as currency", "reference_no", "docstatus", "unallocated_amount"],
		order_by="posting_date desc",
		limit_page_length=10,
	)
	orders = _list_if_allowed(
		"Sales Order",
		filters={"customer": customer, "docstatus": ["<", 2]},
		fields=["name", "transaction_date", "grand_total", "per_billed", "status", "currency"],
		order_by="transaction_date desc",
		limit_page_length=10,
	)
	return {
		"name": c.name,
		"customer_name": c.customer_name,
		"tax_id": c.tax_id,
		"currency": c.default_currency or _currency(),
		"outstanding": sum(flt(i.outstanding_amount) for i in invoices),
		"unallocated": sum(flt(p.unallocated_amount) for p in payments if p.docstatus == 1),
		"invoices": invoices,
		"payments": payments,
		"orders": orders,
	}


@frappe.whitelist(methods=["POST"])
def create_sales_doc(data):
	_guard()
	"""Create a DRAFT Quotation or Sales Order."""
	_require(SALES_ROLES)
	d = _parse(data)
	if d.doctype not in ("Quotation", "Sales Order"):
		frappe.throw(_("Invalid document type"))
	rows = [r for r in (d.get("items") or []) if r.get("item_code") and flt(r.get("qty")) > 0]
	if not d.customer or not rows:
		frappe.throw(_("Customer and at least one item are required."))

	today = nowdate()
	doc = frappe.new_doc(d.doctype)
	doc.company = _company()
	doc.transaction_date = today
	if d.doctype == "Quotation":
		doc.quotation_to = "Customer"
		doc.party_name = d.customer
		doc.valid_till = add_days(today, 30)
	else:
		doc.customer = d.customer
		doc.delivery_date = d.delivery_date or today
	for r in rows:
		row = {"item_code": r["item_code"], "qty": flt(r["qty"])}
		if d.doctype == "Sales Order":
			row["delivery_date"] = d.delivery_date or today
		doc.append("items", row)
	doc.run_method("set_missing_values")
	for row, r in zip(doc.items, rows):
		if flt(r.get("rate")) > 0:
			row.rate = flt(r["rate"])
			row.price_list_rate = row.price_list_rate or flt(r["rate"])
	if d.notes:
		doc.terms = d.notes
	doc.run_method("calculate_taxes_and_totals")
	doc.insert()
	return {"name": doc.name, "grand_total": doc.grand_total, "currency": doc.currency}


@frappe.whitelist(methods=["POST"])
def record_payment(data):
	_guard()
	"""Create a DRAFT customer receipt (Payment Entry, Receive)."""
	_require(SALES_ROLES)
	from erpnext.accounts.party import get_party_account

	d = _parse(data)
	amount = flt(d.amount)
	if not d.customer or amount <= 0 or not d.paid_to:
		frappe.throw(_("Customer, amount and the account received into are required."))

	company = _company()
	party_account = get_party_account("Customer", d.customer, company)
	party_currency = frappe.get_cached_value("Account", party_account, "account_currency")
	to_currency = frappe.get_cached_value("Account", d.paid_to, "account_currency")
	if party_currency != to_currency:
		frappe.throw(
			_("Receipts in {0} into a {1} account must be entered in ERPNext (exchange rate needed).").format(
				party_currency, to_currency
			)
		)

	doc = frappe.new_doc("Payment Entry")
	doc.update(
		{
			"payment_type": "Receive",
			"company": company,
			"posting_date": d.posting_date or nowdate(),
			"party_type": "Customer",
			"party": d.customer,
			"paid_from": party_account,
			"paid_to": d.paid_to,
			"paid_amount": amount,
			"received_amount": amount,
			"source_exchange_rate": 1,
			"target_exchange_rate": 1,
			"reference_no": d.reference_no or None,
			"reference_date": d.reference_date or d.posting_date or nowdate(),
			"mode_of_payment": d.mode_of_payment or None,
		}
	)
	if d.invoice:
		inv = frappe.db.get_value(
			"Sales Invoice",
			d.invoice,
			["name", "customer", "grand_total", "outstanding_amount", "due_date"],
			as_dict=True,
		)
		if inv and inv.customer == d.customer and flt(inv.outstanding_amount) > 0:
			doc.append(
				"references",
				{
					"reference_doctype": "Sales Invoice",
					"reference_name": inv.name,
					"total_amount": inv.grand_total,
					"outstanding_amount": inv.outstanding_amount,
					"allocated_amount": min(amount, flt(inv.outstanding_amount)),
					"due_date": inv.due_date,
				},
			)
	if d.remarks:
		_set_if_field(doc, "custom_remarks", 1)
		doc.remarks = d.remarks
	doc.setup_party_account_field()  # ERPNext 16 reads party_account in set_missing_values
	doc.run_method("set_missing_values")
	doc.insert()
	if d.file_data:
		_attach("Payment Entry", doc.name, d.file_name, d.file_data)
	return {"name": doc.name, "unallocated_amount": doc.unallocated_amount}


# --------------------------------------------------------------------------- PWA service worker


@frappe.whitelist(allow_guest=True, methods=["GET"])
def service_worker():
	"""Serve the service worker from a path that may control /m."""
	from werkzeug.wrappers import Response

	with open(frappe.get_app_path("aqiq_mobile", "public", "js", "sw.js")) as f:
		js = f.read()
	resp = Response(js, mimetype="application/javascript")
	resp.headers["Service-Worker-Allowed"] = "/"
	resp.headers["Cache-Control"] = "no-cache"
	return resp
