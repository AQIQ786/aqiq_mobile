"""Jawhar — the AI assistant inside Aqiq Pulse.

Messages from the phone go to this server, which calls the Claude API with a set of
ERPNext tools. Every tool runs AS THE LOGGED-IN USER, so the assistant can only see
and do what that user's ERPNext roles allow.

Reading is immediate. Anything that creates or changes a record is NEVER done
directly: the assistant proposes it, the user sees a confirmation card, and only
after "Confirm" is it executed (and even then only as a draft or a workflow action).

Access: only users with the "Jawhar AI User" role (created on install) or System
Managers can use the assistant; it still follows their other ERPNext permissions.

Setup (on the server, never on phones):
    bench --site <site> set-config anthropic_api_key "sk-ant-..."
Optional:
    bench --site <site> set-config aqiq_ai_model "claude-sonnet-5-6"
    bench --site <site> set-config aqiq_ai_hourly_limit 60
"""

import base64
import json
import secrets

import frappe
import requests
from frappe import _
from frappe.utils import cint, flt, get_fullname, get_url, nowdate

from aqiq_mobile import api
from aqiq_mobile.setup import AI_ROLE
from aqiq_mobile.bio import guard as _guard

ASSISTANT_NAME = "Jawhar"
APP_NAME = "Aqiq Pulse"
API_URL = "https://api.anthropic.com/v1/messages"
API_VERSION = "2023-06-01"
DEFAULT_MODEL = "claude-sonnet-5-6"
MAX_TOOL_ROUNDS = 6
MAX_HISTORY = 20
PENDING_TTL = 600  # seconds a confirmation card stays valid
IMAGE_TTL = 900

SEARCHABLE = [
	"Purchase Invoice", "Sales Invoice", "Sales Order", "Quotation", "Payment Entry",
	"Journal Entry", "Customer", "Supplier", "Item", "Employee Checkin",
	"Lead", "Opportunity", "Delivery Note", "Leave Application", "Salary Slip", "Employee Advance", "Expense Claim",
]

# --------------------------------------------------------------------------- tools

READ_TOOLS = [
	{
		"name": "get_customer_dues",
		"description": "What customers owe, aged by due date (current, d30 = 1-30 days late, d60, d90, over = more than 90), with advances held. Without a customer: totals and the customers with the most overdue. With a customer: each open invoice.",
		"input_schema": {"type": "object", "properties": {"customer": {"type": "string", "description": "Exact customer ID, optional"}}},
	},
	{
		"name": "get_business_summary",
		"description": "Directors only. Live figures: cash and bank balance per account, revenue and expenses today and month to date, VAT owed to KRA, money owed by customers, confirmed orders not yet invoiced, approvals pending.",
		"input_schema": {"type": "object", "properties": {}},
	},
	{
		"name": "get_pending_approvals",
		"description": "Documents waiting for this user's workflow action (e.g. purchase invoices to Approve/Review/Reject), with amount, party, who raised it and the available actions.",
		"input_schema": {"type": "object", "properties": {}},
	},
	{
		"name": "search_documents",
		"description": "List ERPNext records the user may read. Use Frappe filter syntax, e.g. {\"docstatus\": 1, \"posting_date\": [\">=\", \"2026-12-01\"]}. Returns at most 50 rows.",
		"input_schema": {
			"type": "object",
			"properties": {
				"doctype": {"type": "string", "enum": SEARCHABLE},
				"filters": {"type": "object", "description": "Frappe filters as a JSON object"},
				"fields": {"type": "array", "items": {"type": "string"}, "description": "Fields to return, e.g. [\"name\",\"supplier\",\"grand_total\",\"posting_date\"]"},
				"order_by": {"type": "string", "description": "e.g. 'posting_date desc'"},
				"limit": {"type": "integer"},
			},
			"required": ["doctype"],
		},
	},
	{
		"name": "get_document",
		"description": "Full details of one record (header and item lines).",
		"input_schema": {
			"type": "object",
			"properties": {"doctype": {"type": "string", "enum": SEARCHABLE}, "name": {"type": "string"}},
			"required": ["doctype", "name"],
		},
	},
	{
		"name": "get_my_hr_summary",
		"description": "The user's own HR details: today's check-ins, leave balances and leave types, leave requests, payslips, salary advances.",
		"input_schema": {"type": "object", "properties": {}},
	},
	{
		"name": "get_customer_summary",
		"description": "One customer's amount owed, invoices, sales orders and payments received.",
		"input_schema": {"type": "object", "properties": {"customer": {"type": "string", "description": "Exact customer ID"}}, "required": ["customer"]},
	},
	{
		"name": "get_options",
		"description": "Valid choices before creating records. kind='expense' gives suppliers, purchase items and paid-from accounts; kind='sales' gives sales items with prices and bank accounts; kind='customers' gives customer IDs.",
		"input_schema": {"type": "object", "properties": {"kind": {"type": "string", "enum": ["expense", "sales", "customers"]}}, "required": ["kind"]},
	},
]

WRITE_TOOLS = [
	{
		"name": "create_expense",
		"description": "Propose a DRAFT purchase invoice for an expense. Use exact supplier/item/account IDs from get_options. If the user sent a receipt photo, read the amount, supplier and reference from it and set attach_photo=true.",
		"input_schema": {
			"type": "object",
			"properties": {
				"supplier": {"type": "string"}, "item_code": {"type": "string"},
				"amount": {"type": "number"}, "description": {"type": "string"},
				"paid_from": {"type": "string", "description": "Bank/cash account ID it was paid from, or empty if unpaid"},
				"posting_date": {"type": "string", "description": "YYYY-MM-DD"},
				"bill_no": {"type": "string", "description": "Receipt, eTIMS or M-PESA reference"},
				"vat_inclusive": {"type": "boolean"},
				"attach_photo": {"type": "boolean"},
			},
			"required": ["supplier", "item_code", "amount"],
		},
	},
	{
		"name": "workflow_action",
		"description": "Propose a workflow action (Approve, Review, Reject, Submit for Approval…) on a document from get_pending_approvals.",
		"input_schema": {
			"type": "object",
			"properties": {"doctype": {"type": "string"}, "name": {"type": "string"}, "action": {"type": "string"}},
			"required": ["doctype", "name", "action"],
		},
	},
	{
		"name": "apply_leave",
		"description": "Propose a leave application for the user.",
		"input_schema": {
			"type": "object",
			"properties": {
				"leave_type": {"type": "string"}, "from_date": {"type": "string"}, "to_date": {"type": "string"},
				"half_day": {"type": "boolean"}, "reason": {"type": "string"},
			},
			"required": ["leave_type", "from_date", "to_date"],
		},
	},
	{
		"name": "request_salary_advance",
		"description": "Propose a salary advance request for the user (draft, recovered from salary).",
		"input_schema": {"type": "object", "properties": {"amount": {"type": "number"}, "purpose": {"type": "string"}}, "required": ["amount", "purpose"]},
	},
	{
		"name": "check_in_out",
		"description": "Propose recording the user's attendance check-in or check-out now.",
		"input_schema": {"type": "object", "properties": {"log_type": {"type": "string", "enum": ["IN", "OUT"]}}, "required": ["log_type"]},
	},
	{
		"name": "create_sales_document",
		"description": "Propose a DRAFT Quotation or Sales Order.",
		"input_schema": {
			"type": "object",
			"properties": {
				"doctype": {"type": "string", "enum": ["Quotation", "Sales Order"]},
				"customer": {"type": "string"},
				"items": {"type": "array", "items": {"type": "object", "properties": {"item_code": {"type": "string"}, "qty": {"type": "number"}, "rate": {"type": "number"}}, "required": ["item_code", "qty"]}},
				"delivery_date": {"type": "string"}, "notes": {"type": "string"},
			},
			"required": ["doctype", "customer", "items"],
		},
	},
	{
		"name": "record_customer_receipt",
		"description": "Propose a DRAFT payment received from a customer (cheque, transfer, M-PESA).",
		"input_schema": {
			"type": "object",
			"properties": {
				"customer": {"type": "string"}, "amount": {"type": "number"},
				"paid_to": {"type": "string", "description": "Bank account ID received into"},
				"reference_no": {"type": "string"}, "posting_date": {"type": "string"},
				"invoice": {"type": "string", "description": "Sales Invoice to match, optional"},
				"remarks": {"type": "string"},
			},
			"required": ["customer", "amount", "paid_to"],
		},
	},
]

WRITE_NAMES = {t["name"] for t in WRITE_TOOLS}


# --------------------------------------------------------------------------- helpers


def _key():
	return frappe.conf.get("anthropic_api_key")


def allowed(user=None):
	"""Only users given the 'Jawhar AI User' role (or System Managers) may use Jawhar."""
	roles = set(frappe.get_roles(user or frappe.session.user))
	return bool(roles & {AI_ROLE, "System Manager"})


def _require_access():
	if frappe.session.user == "Guest":
		frappe.throw(_("Please log in"), frappe.AuthenticationError)
	if not allowed():
		frappe.throw(
			_("You don't have access to {0}. Ask your administrator to give you the '{1}' role.").format(ASSISTANT_NAME, AI_ROLE),
			frappe.PermissionError,
		)


def _short(value, n=12000):
	text = json.dumps(value, default=str)
	return text if len(text) <= n else text[:n] + "…(truncated)"


def _rate_limit():
	limit = cint(frappe.conf.get("aqiq_ai_hourly_limit") or 60)
	key = f"aqiq_ai_rate:{frappe.session.user}:{frappe.utils.now_datetime().strftime('%Y%m%d%H')}"
	count = cint(frappe.cache.get_value(key)) + 1
	frappe.cache.set_value(key, count, expires_in_sec=3700)
	if count > limit:
		frappe.throw(_("You've reached the assistant's limit for this hour. Please try again later."))


def _system_prompt():
	b = api.boot()
	can = b["can"]
	allowed = [k for k, v in can.items() if v]
	return f"""You are {ASSISTANT_NAME}, the AI assistant inside {APP_NAME}, the mobile app of {b['company']} (Kenya) on ERPNext.
You are talking to {b['full_name']} ({b['user']}). Their app sections: {', '.join(allowed) or 'basic'}.
Today is {nowdate()}. Company currency: {b['currency']}. Time zone: Africa/Nairobi.

How you work:
- Use the tools to look things up; never guess figures, names or IDs. If a lookup is refused, say the user doesn't have access.
- Anything that creates or changes a record must go through a write tool. The app then shows the user a confirmation card; nothing happens until they press Confirm. Say "I've prepared…, please confirm" — never claim it is done before confirmation.
- Before a write tool, fetch valid IDs with get_options (suppliers, items, accounts, customers). Pick the closest match and mention it.
- Small cash / M-PESA spends with no registered supplier use "General Supplier". Petty cash payments come from the petty cash account the user names.
- Receipt photos: read the supplier, date, total, VAT and receipt/eTIMS/M-PESA reference carefully. Kenyan receipts usually include 16% VAT in the total.
- Keep replies short and mobile-friendly: a sentence or two, or a few bullet points. Format money like "KES 12,500".
- Reply in the user's language (English, Kiswahili or Arabic).
- You are not a lawyer or tax adviser; for KRA questions give facts and suggest confirming with their accountant."""


def _call_claude(messages, system):
	resp = requests.post(
		API_URL,
		headers={"x-api-key": _key(), "anthropic-version": API_VERSION, "content-type": "application/json"},
		json={
			"model": frappe.conf.get("aqiq_ai_model") or DEFAULT_MODEL,
			"max_tokens": 1500,
			"system": system,
			"tools": READ_TOOLS + WRITE_TOOLS,
			"messages": messages,
		},
		timeout=90,
	)
	if resp.status_code != 200:
		frappe.log_error(title="Aqiq Pulse AI: API error", message=f"{resp.status_code}\n{resp.text[:2000]}")
		if resp.status_code in (401, 403):
			frappe.throw(_("The AI service rejected the API key. Ask your administrator to check it."))
		if resp.status_code == 429:
			frappe.throw(_("The AI service is busy or the spending limit was reached. Please try again shortly."))
		frappe.throw(_("The AI service is unavailable right now. Please try again."))
	return resp.json()


def _run_read(name, args):
	try:
		if name == "get_business_summary":
			return api.dashboard()
		if name == "get_customer_dues":
			from aqiq_mobile import dues

			if args.get("customer"):
				return dues.customer(args["customer"])
			d = dues.summary()
			d["customers"] = d["customers"][:25]
			return d
		if name == "get_pending_approvals":
			return [{k: v for k, v in r.items() if k != "files"} for r in api._pending(limit=30)]
		if name == "search_documents":
			doctype = args.get("doctype")
			if doctype not in SEARCHABLE:
				return {"error": "Not allowed"}
			fields = args.get("fields") or ["name"]
			return frappe.get_list(
				doctype,
				filters=args.get("filters") or {},
				fields=fields,
				order_by=args.get("order_by") or "modified desc",
				limit_page_length=min(cint(args.get("limit") or 20), 50),
			)
		if name == "get_document":
			if args.get("doctype") not in SEARCHABLE:
				return {"error": "Not allowed"}
			doc = frappe.get_doc(args["doctype"], args["name"])
			doc.check_permission("read")
			d = doc.as_dict(no_default_fields=True)
			for key in list(d.keys()):
				if isinstance(d[key], list):
					d[key] = d[key][:25]
			return d
		if name == "get_my_hr_summary":
			return api.hr_home()
		if name == "get_customer_summary":
			return api.customer_detail(args["customer"])
		if name == "get_options":
			kind = args.get("kind")
			if kind == "expense":
				return api.expense_options()
			if kind == "sales":
				return api.sales_options()
			if kind == "customers":
				return frappe.get_list("Customer", filters={"disabled": 0}, fields=["name", "customer_name"], limit_page_length=500)
		return {"error": "Unknown tool"}
	except frappe.PermissionError:
		return {"error": "The user does not have permission for this."}
	except Exception as e:
		frappe.clear_last_message()
		return {"error": str(e)[:300]}


def _money(v):
	return f"KES {flt(v):,.2f}".replace(".00", "")


def _summary(name, a):
	"""Human-readable confirmation card for a proposed change."""
	acct = lambda s: (s or "").split(" - ", 1)[-1].replace(" - ASL", "") if s else "Not paid yet"
	if name == "create_expense":
		return "New expense (draft purchase invoice)", [
			("Supplier", a.get("supplier")), ("For", a.get("item_code")),
			("Amount", _money(a.get("amount")) + (" incl. VAT" if a.get("vat_inclusive", True) else " + VAT")),
			("Paid from", acct(a.get("paid_from"))), ("Date", a.get("posting_date") or nowdate()),
			("Reference", a.get("bill_no") or "—"), ("Description", a.get("description") or "—"),
			("Receipt photo", "Attached" if a.get("attach_photo") else "—"),
		]
	if name == "workflow_action":
		return f"{a.get('action')} {a.get('doctype')}", [("Document", a.get("name")), ("Action", a.get("action"))]
	if name == "apply_leave":
		return "Leave request", [("Type", a.get("leave_type")), ("From", a.get("from_date")), ("To", a.get("to_date")),
			("Half day", "Yes" if a.get("half_day") else "No"), ("Reason", a.get("reason") or "—")]
	if name == "request_salary_advance":
		return "Salary advance request", [("Amount", _money(a.get("amount"))), ("Reason", a.get("purpose"))]
	if name == "check_in_out":
		return f"Check {'in' if a.get('log_type') == 'IN' else 'out'} now", [("Time", frappe.utils.now_datetime().strftime("%H:%M"))]
	if name == "create_sales_document":
		lines = [("Customer", a.get("customer"))]
		for it in a.get("items") or []:
			lines.append((it.get("item_code"), f"{flt(it.get('qty')):g} × {_money(it.get('rate')) if it.get('rate') else 'price list'}"))
		if a.get("notes"):
			lines.append(("Notes", a.get("notes")))
		return f"New {a.get('doctype', 'document').lower()} (draft)", lines
	if name == "record_customer_receipt":
		return "Customer receipt (draft payment entry)", [
			("Customer", a.get("customer")), ("Amount", _money(a.get("amount"))), ("Into", acct(a.get("paid_to"))),
			("Reference", a.get("reference_no") or "—"), ("Against invoice", a.get("invoice") or "Advance"),
			("Remarks", a.get("remarks") or "—")]
	return name, [(k, str(v)) for k, v in a.items()]


def _execute(name, a):
	"""Run a confirmed change. Returns (message, doctype, docname)."""
	if name == "create_expense":
		data = dict(a)
		data.setdefault("vat_inclusive", True)
		if a.get("attach_photo"):
			img = frappe.cache.get_value(f"aqiq_ai_img:{frappe.session.user}")
			if img:
				data["file_name"] = "receipt.jpg"
				data["file_data"] = img
		r = api.create_expense(data)
		return f"Saved draft purchase invoice {r['name']} for {_money(r['grand_total'])} (status: {r['state']}).", "Purchase Invoice", r["name"]
	if name == "workflow_action":
		r = api.apply_action(a["doctype"], a["name"], a["action"])
		return f"{a['name']} is now {r['state']}.", a["doctype"], a["name"]
	if name == "apply_leave":
		r = api.apply_leave(a)
		return f"Leave request {r['name']} sent ({r.get('total_leave_days')} day(s)).", "Leave Application", r["name"]
	if name == "request_salary_advance":
		r = api.request_advance(a["amount"], a["purpose"])
		return f"Salary advance request {r['name']} saved for approval.", "Employee Advance", r["name"]
	if name == "check_in_out":
		r = api.checkin(a["log_type"])
		return f"Checked {'in' if r['log_type'] == 'IN' else 'out'} at {str(r['time'])[11:16]}.", "Employee Checkin", r["name"]
	if name == "create_sales_document":
		r = api.create_sales_doc(a)
		return f"Saved draft {a['doctype']} {r['name']} for {_money(r['grand_total'])} incl. taxes.", a["doctype"], r["name"]
	if name == "record_customer_receipt":
		r = api.record_payment(a)
		return f"Saved draft receipt {r['name']}.", "Payment Entry", r["name"]
	frappe.throw(_("Unknown action"))


def _clean_history(messages):
	out = []
	for m in (messages or [])[-MAX_HISTORY:]:
		role = m.get("role")
		text = str(m.get("content") or "").strip()[:4000]
		if role in ("user", "assistant") and text:
			if out and out[-1]["role"] == role:
				out[-1]["content"] += "\n" + text
			else:
				out.append({"role": role, "content": text})
	while out and out[0]["role"] != "user":
		out.pop(0)
	return out


# --------------------------------------------------------------------------- endpoints


@frappe.whitelist()
def status():
	return {"enabled": bool(_key()), "allowed": allowed(), "name": ASSISTANT_NAME, "app": APP_NAME}


@frappe.whitelist(methods=["POST"])
def chat(messages, image=None):
	_guard()
	_require_access()
	if not _key():
		return {"reply": f"{ASSISTANT_NAME} isn't switched on yet. An administrator needs to add the Claude API key on the server (see the Aqiq Pulse README).", "configured": False}
	_rate_limit()

	if isinstance(messages, str):
		messages = json.loads(messages or "[]")
	convo = _clean_history(messages)
	if not convo:
		frappe.throw(_("Type a message first."))

	if image:
		data = image.split(",", 1)[1] if image.startswith("data:") else image
		media = image[5:image.index(";")] if image.startswith("data:") else "image/jpeg"
		if media not in ("image/jpeg", "image/png", "image/webp", "image/gif"):
			frappe.throw(_("Please send a photo (JPEG or PNG)."))
		if len(data) > 7_000_000:
			frappe.throw(_("That photo is too large."))
		base64.b64decode(data[:100] + "==")  # quick sanity check
		frappe.cache.set_value(f"aqiq_ai_img:{frappe.session.user}", image, expires_in_sec=IMAGE_TTL)
		convo[-1]["content"] = [
			{"type": "image", "source": {"type": "base64", "media_type": media, "data": data}},
			{"type": "text", "text": convo[-1]["content"] or "Here is a receipt."},
		]

	system = _system_prompt()
	texts = []
	for _round in range(MAX_TOOL_ROUNDS):
		res = _call_claude(convo, system)
		blocks = res.get("content") or []
		texts = [b["text"] for b in blocks if b.get("type") == "text" and b.get("text", "").strip()]
		tool_uses = [b for b in blocks if b.get("type") == "tool_use"]
		if res.get("stop_reason") != "tool_use" or not tool_uses:
			return {"reply": "\n\n".join(texts) or "Done.", "configured": True}

		writes = [t for t in tool_uses if t["name"] in WRITE_NAMES]
		if writes:
			t = writes[0]
			token = secrets.token_urlsafe(16)
			frappe.cache.set_value(
				f"aqiq_ai_pending:{token}",
				{"user": frappe.session.user, "tool": t["name"], "input": t.get("input") or {}},
				expires_in_sec=PENDING_TTL,
			)
			title, lines = _summary(t["name"], t.get("input") or {})
			return {
				"reply": "\n\n".join(texts) or "Please confirm:",
				"configured": True,
				"pending": {"token": token, "tool": t["name"], "title": title, "lines": [[k, v] for k, v in lines]},
			}

		convo.append({"role": "assistant", "content": blocks})
		convo.append({
			"role": "user",
			"content": [
				{"type": "tool_result", "tool_use_id": t["id"], "content": _short(_run_read(t["name"], t.get("input") or {}))}
				for t in tool_uses
			],
		})
	return {"reply": "\n\n".join(texts) or "That took too many steps. Could you ask more specifically?", "configured": True}


@frappe.whitelist(methods=["POST"])
def confirm(token, approve=1):
	_guard()
	_require_access()
	key = f"aqiq_ai_pending:{token}"
	pending = frappe.cache.get_value(key)
	if not pending or pending.get("user") != frappe.session.user:
		return {"reply": "That confirmation has expired. Please ask again.", "ok": False}
	frappe.cache.delete_value(key)  # one use only
	if not cint(approve):
		return {"reply": "Cancelled — nothing was changed.", "ok": False}

	msg, doctype, name = _execute(pending["tool"], pending["input"])
	try:
		frappe.get_doc({
			"doctype": "Comment", "comment_type": "Info", "reference_doctype": doctype, "reference_name": name,
			"content": f"Created/updated from {APP_NAME} by {get_fullname(frappe.session.user)} using the {ASSISTANT_NAME} AI assistant.",
		}).insert(ignore_permissions=True)
	except Exception:
		pass
	return {
		"reply": msg,
		"ok": True,
		"doc": {"doctype": doctype, "name": name, "url": get_url(f"/app/{frappe.scrub(doctype).replace('_', '-')}/{name}")},
	}
