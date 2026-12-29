"""Approval alerts.

  * a document starts waiting for approval  -> everyone who can approve it, except whoever sent it
  * it is approved, sent back or rejected   -> the person who raised it, unless they did it themselves
  * it is no longer waiting                 -> the approvers' alerts for it are removed

It works for changes made in the app and on the ERPNext desk: every active workflow, and draft
quotations, orders, invoices and delivery notes. Alerts are ERPNext notifications, so they also
show under the bell on the desk. The work happens in the background and can never block a save.
"""

import hashlib

import frappe
from frappe.utils import cint, flt, fmt_money, get_fullname, now_datetime, pretty_date

from aqiq_mobile import webpush
from aqiq_mobile.bio import guard as _guard

ASK = "Needs your approval"
LOG = "Notification Log"


def _workflows():
	"""{doctype: state field} for active workflows, cached for the request."""
	if not hasattr(frappe.local, "aqiq_workflows"):
		frappe.local.aqiq_workflows = {
			w.document_type: w.workflow_state_field
			for w in frappe.get_all("Workflow", filters={"is_active": 1}, fields=["document_type", "workflow_state_field"])
		}
	return frappe.local.aqiq_workflows


def on_update(doc, method=None):
	"""doc_events hook for every document: leaves at once unless this one can wait for approval."""
	flags = frappe.flags
	if flags.in_install or flags.in_migrate or flags.in_patch or flags.in_import or flags.in_uninstall:
		return
	try:
		if doc.meta.istable or doc.meta.issingle:
			return
		from aqiq_mobile.selling import SALES_DOCS

		field = _workflows().get(doc.doctype)
		if not field and doc.doctype not in SALES_DOCS:
			return
		before = doc.get_doc_before_save()
		if before and before.docstatus == doc.docstatus and (not field or before.get(field) == doc.get(field)):
			return
		frappe.enqueue(
			"aqiq_mobile.alerts.process", queue="short", enqueue_after_commit=True, doctype=doc.doctype, name=doc.name,
			actor=frappe.session.user, is_new=not before, from_app=bool(flags.aqiq_app),
		)
	except Exception:
		frappe.log_error(title="Aqiq Pulse: alert not queued")


def _candidates(doc, workflow):
	from aqiq_mobile.api import is_resubmit
	from aqiq_mobile.selling import MANAGER_ROLES

	if workflow:
		state = doc.get(workflow.workflow_state_field)
		roles = {t.allowed for t in workflow.transitions if t.state == state and not is_resubmit(t.action)}
	else:
		roles = MANAGER_ROLES if doc.docstatus == 0 else set()
	if not roles:
		return []
	users = set(frappe.get_all("Has Role", filters={"role": ["in", list(roles)], "parenttype": "User"}, pluck="parent"))
	return frappe.get_all(
		"User", filters={"name": ["in", list(users - {"Administrator", "Guest"}) or [""]], "enabled": 1, "user_type": "System User"}, pluck="name"
	)


def _approvers(doc, workflow):
	"""People who would see this document in their Approvals list right now."""
	from aqiq_mobile.api import is_resubmit, pending_actions

	me, out = frappe.session.user, []
	try:
		for user in _candidates(doc, workflow):
			frappe.set_user(user)
			try:
				if any(not is_resubmit(a) for a in pending_actions(doc)):
					out.append(user)
			except frappe.PermissionError:
				frappe.clear_messages()
	finally:
		frappe.set_user(me)
	return out


def process(doctype, name, actor, is_new=False, from_app=False):
	from frappe.model.workflow import get_workflow_name

	if not frappe.db.exists(doctype, name):
		return
	doc = frappe.get_doc(doctype, name)
	wf_name = get_workflow_name(doctype)
	workflow = frappe.get_cached_doc("Workflow", wf_name) if wf_name else None
	waiting = _approvers(doc, workflow) if doc.docstatus < 2 else []

	# nobody keeps an alert for something they can no longer act on
	for log in frappe.get_all(LOG, filters={"document_type": doctype, "document_name": name, "subject": ["like", ASK + "%"]}, fields=["name", "for_user"]):
		if log.for_user not in waiting or log.for_user == actor:
			frappe.delete_doc(LOG, log.name, ignore_permissions=True, force=True)

	party = doc.get("supplier_name") or doc.get("customer_name") or doc.get("employee_name") or doc.get("party_name") or doc.get("title") or ""
	amount = flt(doc.get("rounded_total") or doc.get("grand_total") or doc.get("total_debit") or doc.get("paid_amount") or doc.get("advance_amount"))
	detail = " · ".join(x for x in [party if party != name else "", fmt_money(amount, currency=doc.get("currency")) if amount else ""] if x)

	# someone on the desk who can submit their own sales document isn't asking for approval
	if workflow or from_app or not frappe.has_permission(doctype, "submit", user=doc.owner):
		for user in waiting:
			if user == actor or frappe.db.exists(LOG, {"document_type": doctype, "document_name": name, "for_user": user, "read": 0, "subject": ["like", ASK + "%"]}):
				continue
			_notify(user, actor, doc, f"{ASK}: {doctype} {name}", detail, f"From {get_fullname(doc.owner)}")

	if not waiting and not is_new and doc.owner not in (actor, "Administrator", "Guest") and cint(frappe.db.get_value("User", doc.owner, "enabled")):
		state = (doc.get(workflow.workflow_state_field) if workflow else None) or ("Approved" if doc.docstatus == 1 else "Cancelled" if doc.docstatus == 2 else doc.get("status"))
		_notify(doc.owner, actor, doc, f"{state}: {doctype} {name}", detail, f"By {get_fullname(actor)}")
	frappe.db.commit()


def _notify(user, actor, doc, subject, detail, who):
	log = frappe.new_doc(LOG)
	log.update({"for_user": user, "from_user": actor, "type": "Alert", "document_type": doc.doctype, "document_name": doc.name,
		"subject": subject, "email_content": " · ".join(x for x in [detail, who] if x)})
	log.insert(ignore_permissions=True)
	# the lock screen shows no customer or supplier names and no amounts
	webpush.send(user, subject.split(":")[0], f"{doc.doctype} {doc.name}. {who}.", f"/m#/approval/{frappe.utils.quoted(doc.doctype)}/{frappe.utils.quoted(doc.name)}",
		f"{doc.doctype}:{doc.name}", _unread(user))


def _unread(user=None):
	return frappe.db.count(LOG, {"for_user": user or frappe.session.user, "read": 0})


# --------------------------------------------------------------------------- for the app


@frappe.whitelist()
def poll():
	"""Cheap check while the app is open. Doesn't count as activity, so it never holds a session open."""
	from aqiq_mobile import session

	session.check(touch=False)
	last = frappe.get_all(LOG, filters={"for_user": frappe.session.user, "read": 0}, fields=["name", "subject"], order_by="creation desc", limit=1)
	from aqiq_mobile import chat

	count, who = chat.waiting()
	return {"unread": _unread(), "chat": count, "chat_from": who, "latest": {"name": last[0].name, "subject": frappe.utils.strip_html(last[0].subject or "")} if last else None}


@frappe.whitelist()
def inbox():
	_guard()
	rows = frappe.get_all(
		LOG, filters={"for_user": frappe.session.user}, order_by="creation desc", limit=60,
		fields=["name", "subject", "email_content", "read", "creation", "document_type", "document_name"],
	)
	for r in rows:
		r["subject"] = frappe.utils.strip_html(r.subject or "")
		r["detail"] = frappe.utils.strip_html(r.pop("email_content") or "")[:200]
		r["when"] = pretty_date(r.creation)
		r["creation"] = str(r.creation)
	return {"rows": rows, "push_key": webpush.public_key()}


@frappe.whitelist(methods=["POST"])
def mark_read(name=None):
	"""One alert, or all of mine."""
	_guard()
	filters = {"for_user": frappe.session.user, "read": 0}
	if name:
		filters["name"] = name
	for n in frappe.get_all(LOG, filters=filters, pluck="name"):
		frappe.db.set_value(LOG, n, "read", 1, update_modified=False)
	return {"unread": _unread()}


@frappe.whitelist(methods=["POST"])
def subscribe(endpoint, p256dh, auth):
	"""Switch alerts on for this phone. A shared phone always belongs to whoever signed in last."""
	_guard()
	if not webpush.allowed_endpoint(endpoint) or len(endpoint) > 1000:
		frappe.throw("This browser's notification service isn't supported.")
	if len(webpush.unb64(p256dh)) != 65 or len(webpush.unb64(auth)) != 16:
		frappe.throw("Invalid notification keys.")
	key = hashlib.sha256(endpoint.encode()).hexdigest()
	name = frappe.db.get_value(webpush.DEVICE, {"endpoint_key": key}, "name")
	doc = frappe.get_doc(webpush.DEVICE, name) if name else frappe.new_doc(webpush.DEVICE)
	doc.update({"user": frappe.session.user, "endpoint": endpoint, "endpoint_key": key, "p256dh": p256dh, "auth": auth, "last_seen": now_datetime(),
		"phone": (frappe.get_request_header("User-Agent") or "")[:140]})
	doc.save(ignore_permissions=True)
	return {"ok": True}


@frappe.whitelist(methods=["POST"])
def unsubscribe(endpoint):
	_guard()
	key = hashlib.sha256(endpoint.encode()).hexdigest()
	for n in frappe.get_all(webpush.DEVICE, filters={"endpoint_key": key, "user": frappe.session.user}, pluck="name"):
		frappe.delete_doc(webpush.DEVICE, n, ignore_permissions=True, force=True)
	return {"ok": True}


@frappe.whitelist(methods=["POST"])
def test():
	"""Send this user a test alert."""
	_guard()
	frappe.enqueue("aqiq_mobile.webpush.send", queue="short", user=frappe.session.user, title="Aqiq Pulse", body="Alerts are working on this phone.", url="/m#/alerts", tag="test", count=_unread())
	return {"ok": True}
