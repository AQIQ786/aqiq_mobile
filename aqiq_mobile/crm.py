"""CRM from the phone, on ERPNext's own CRM: Lead → Opportunity → Quotation → Order → Invoice,
plus customer visits stamped with the phone's location.

Location is read only when the user taps Check in or Check out. Nothing is tracked in between.
"""

import math

import frappe
from frappe import _
from frappe.utils import cint, flt, get_fullname, get_datetime, getdate, now_datetime, nowdate, strip_html

from aqiq_mobile.api import SALES_ROLES, _attach, _company, _currency, _parse, _require, _roles
from aqiq_mobile.bio import guard as _guard

VISIT = "Aqiq Pulse Visit"
PLACE = "Aqiq Pulse Place"
TEAM_ROLES = {"Sales Manager", "System Manager", "Accounts Manager"}
OUTCOMES = ["Interested", "Follow up", "Order taken", "Payment collected", "Delivered", "Not available", "Not interested"]
CLOSED_LEAD = ["Converted", "Do Not Contact", "Lost Quotation"]


def distance_m(lat1, lng1, lat2, lng2):
	p1, p2 = math.radians(lat1), math.radians(lat2)
	a = math.sin((p2 - p1) / 2) ** 2 + math.cos(p1) * math.cos(p2) * math.sin(math.radians(lng2 - lng1) / 2) ** 2
	return int(round(6371000 * 2 * math.asin(min(1, math.sqrt(a)))))


def _coords(d):
	try:
		lat, lng = float(d.latitude), float(d.longitude)
	except (TypeError, ValueError):
		frappe.throw(_("Your location is needed for this. Turn on location for this app and try again."))
	if not (-90 <= lat <= 90 and -180 <= lng <= 180) or (lat == 0 and lng == 0):
		frappe.throw(_("The location from the phone isn't valid. Please try again."))
	return lat, lng, flt(d.accuracy)


def _party(party_type, party):
	if party_type not in ("Lead", "Customer"):
		frappe.throw(_("Choose a lead or a customer."))
	doc = frappe.get_doc(party_type, party)
	doc.check_permission("read")
	return doc


def _party_title(doc):
	if doc.doctype == "Customer":
		return doc.customer_name
	return doc.company_name or doc.lead_name or doc.name


def _place(party_type, party):
	return frappe.db.get_value(PLACE, {"party_type": party_type, "party": party}, ["name", "latitude", "longitude"], as_dict=True)


def _save_place(party_type, party, lat, lng, accuracy):
	place = _place(party_type, party)
	doc = frappe.get_doc(PLACE, place.name) if place else frappe.new_doc(PLACE)
	doc.update({"party_type": party_type, "party": party, "latitude": lat, "longitude": lng, "accuracy": accuracy})
	doc.save(ignore_permissions=True)


def _visit_row(v):
	v = frappe._dict(v)
	return {
		"name": v.name, "user": v.user, "user_name": get_fullname(v.user), "party_type": v.party_type, "party": v.party,
		"party_name": v.party_name, "purpose": v.purpose, "status": v.status, "outcome": v.outcome, "notes": v.notes,
		"check_in": str(v.check_in or "")[:16], "check_out": str(v.check_out or "")[:16], "minutes": cint(v.minutes),
		"latitude": v.latitude, "longitude": v.longitude, "accuracy": flt(v.accuracy),
		"distance": cint(v.distance) if cint(v.has_distance) else None, "photo": v.photo,
	}


VISIT_FIELDS = ["name", "user", "party_type", "party", "party_name", "purpose", "status", "outcome", "notes", "check_in",
	"check_out", "minutes", "latitude", "longitude", "accuracy", "distance", "has_distance", "photo"]


def _visits(filters, limit=30):
	return [_visit_row(v) for v in frappe.get_all(VISIT, filters=filters, fields=VISIT_FIELDS, order_by="check_in desc", limit_page_length=limit)]


# --------------------------------------------------------------------------- home and lists


@frappe.whitelist()
def home():
	_guard()
	_require(SALES_ROLES)
	me = frappe.session.user
	company = _company()

	def stage(doctype, filters, amount=None):
		if not frappe.has_permission(doctype, "read"):
			return {"count": 0, "amount": 0}
		rows = frappe.get_list(doctype, filters=filters, fields=["name"] + ([amount] if amount else []), limit_page_length=5000)
		return {"count": len(rows), "amount": sum(flt(r.get(amount)) for r in rows) if amount else 0}

	open_visit = _visits({"user": me, "status": "Open"}, 1)
	tasks = frappe.get_all(
		"ToDo", filters={"allocated_to": me, "status": "Open", "reference_type": ["in", ["Lead", "Customer", "Opportunity"]]},
		fields=["name", "date", "description", "reference_type", "reference_name"], order_by="date asc", limit_page_length=30,
	)
	for t in tasks:
		t["description"] = strip_html(t.description or "")[:200]
		t["date"] = str(t.date or "")
		t["late"] = bool(t.date and getdate(t.date) < getdate(nowdate()))
	out = {
		"currency": _currency(company),
		"stages": [
			["leads", _("Leads"), stage("Lead", {"status": ["not in", CLOSED_LEAD], "disabled": 0})],
			["opportunities", _("Opportunities"), stage("Opportunity", {"status": ["in", ["Open", "Replied"]], "company": company}, "base_opportunity_amount")],
			["quotations", _("Quotations"), stage("Quotation", {"docstatus": 1, "status": ["in", ["Open", "Partially Ordered", "Replied"]], "company": company}, "base_grand_total")],
			["orders", _("Orders"), stage("Sales Order", {"docstatus": 1, "status": ["not in", ["Closed", "Completed", "On Hold"]], "company": company}, "base_grand_total")],
		],
		"open_visit": open_visit[0] if open_visit else None, "tasks": tasks,
		"my_visits": _visits({"user": me, "check_in": [">=", nowdate()]}, 20), "is_manager": bool(_roles() & TEAM_ROLES),
	}
	return out


@frappe.whitelist()
def pipeline(stage):
	"""Open records at one stage of the cycle."""
	_guard()
	_require(SALES_ROLES)
	company = _company()
	spec = {
		"leads": ("Lead", {"status": ["not in", CLOSED_LEAD], "disabled": 0}, ["name", "lead_name", "company_name", "status", "mobile_no", "creation"]),
		"opportunities": ("Opportunity", {"status": ["in", ["Open", "Replied"]], "company": company}, ["name", "customer_name", "title", "party_name", "status", "opportunity_amount as amount", "currency", "expected_closing", "sales_stage"]),
		"quotations": ("Quotation", {"docstatus": ["<", 2], "status": ["in", ["Draft", "Open", "Partially Ordered", "Replied"]], "company": company}, ["name", "customer_name", "party_name", "status", "grand_total as amount", "currency", "valid_till"]),
		"orders": ("Sales Order", {"docstatus": ["<", 2], "status": ["not in", ["Closed", "Completed", "Cancelled"]], "company": company}, ["name", "customer_name", "status", "grand_total as amount", "currency", "delivery_date", "per_billed", "per_delivered"]),
	}.get(stage)
	if not spec:
		frappe.throw(_("Unknown stage"))
	doctype, filters, fields = spec
	rows = frappe.get_list(doctype, filters=filters, fields=fields, order_by="creation desc", limit_page_length=300)
	out = []
	for r in rows:
		title = (r.get("company_name") or r.get("lead_name")) if doctype == "Lead" else (r.get("customer_name") or r.get("title") or r.get("party_name"))
		sub = {"Lead": r.get("lead_name") if r.get("company_name") else r.get("mobile_no"), "Opportunity": r.get("sales_stage")}.get(doctype) or r.name
		out.append({
			"doctype": doctype, "name": r.name, "title": title or r.name, "sub": sub, "status": r.status, "amount": flt(r.get("amount")),
			"currency": r.get("currency"), "date": str(r.get("expected_closing") or r.get("valid_till") or r.get("delivery_date") or r.get("creation") or "")[:10],
		})
	return {"doctype": doctype, "rows": out}


@frappe.whitelist()
def form_options():
	_guard()
	_require(SALES_ROLES)
	names = lambda dt: frappe.get_all(dt, pluck="name", order_by="name asc", limit_page_length=200) if frappe.db.exists("DocType", dt) else []
	groups = lambda dt: frappe.get_all(dt, filters={"is_group": 0}, pluck="name", order_by="name asc", limit_page_length=200)
	return {"sources": names("UTM Source") or names("Lead Source"), "stages": names("Sales Stage"), "territories": groups("Territory"),
		"lost_reasons": names("Opportunity Lost Reason"), "outcomes": OUTCOMES, "currency": _currency()}


# --------------------------------------------------------------------------- leads and opportunities


@frappe.whitelist(methods=["POST"])
def create_lead(data):
	_guard()
	_require(SALES_ROLES)
	d = _parse(data)
	if not (d.lead_name or d.company_name):
		frappe.throw(_("Enter the person's name or the company."))
	doc = frappe.new_doc("Lead")
	doc.update({
		"first_name": d.lead_name or None, "lead_name": d.lead_name or d.company_name, "company_name": d.company_name or None, "mobile_no": d.mobile_no or None,
		"email_id": d.email_id or None, "city": d.city or None, "territory": d.territory or None, "company": _company(),
		"lead_owner": frappe.session.user, "status": "Lead",
	})
	if d.source:
		field = "utm_source" if doc.meta.has_field("utm_source") else "source"
		doc.set(field, d.source)
	if d.notes and doc.meta.has_field("notes"):
		doc.append("notes", {"note": frappe.utils.escape_html(d.notes), "added_by": frappe.session.user, "added_on": now_datetime()})
	doc.insert()
	if d.latitude not in (None, ""):
		_save_place("Lead", doc.name, *_coords(d))
	return {"name": doc.name}


@frappe.whitelist()
def party(party_type, name):
	"""Everything about one lead or customer in the cycle: contact, pin, deals, visits."""
	_guard()
	_require(SALES_ROLES)
	doc = _party(party_type, name)
	opps = frappe.get_list(
		"Opportunity", filters={"opportunity_from": party_type, "party_name": name},
		fields=["name", "status", "opportunity_amount as amount", "currency", "sales_stage", "expected_closing"], order_by="creation desc", limit_page_length=20,
	) if frappe.has_permission("Opportunity", "read") else []
	quotes = frappe.get_list(
		"Quotation", filters={"quotation_to": party_type, "party_name": name, "docstatus": ["<", 2]},
		fields=["name", "status", "grand_total as amount", "currency", "transaction_date"], order_by="creation desc", limit_page_length=20,
	) if frappe.has_permission("Quotation", "read") else []
	place = _place(party_type, name)
	customer = None
	if party_type == "Lead":
		customer = frappe.db.get_value("Customer", {"lead_name": name}, "name")
	visit_filter = {"party_type": party_type, "party": name}
	if not (_roles() & TEAM_ROLES):
		visit_filter["user"] = frappe.session.user
	from aqiq_mobile.dues import phone_for_link

	return {
		"party_type": party_type, "name": name, "title": _party_title(doc), "contact": doc.get("lead_name") if party_type == "Lead" and doc.get("company_name") else "",
		"status": doc.get("status") if party_type == "Lead" else "", "phone": doc.get("mobile_no") or "", "whatsapp": phone_for_link(doc.get("mobile_no")),
		"email": doc.get("email_id") or "", "city": doc.get("city") or "", "territory": doc.get("territory") or "", "customer": customer,
		"notes": [strip_html(n.note or "") for n in (doc.get("notes") or [])][-5:], "place": {"latitude": place.latitude, "longitude": place.longitude} if place else None,
		"opportunities": opps, "quotations": quotes, "visits": _visits(visit_filter, 10),
		"can_convert": party_type == "Lead" and not customer and frappe.has_permission("Customer", "create"),
	}


@frappe.whitelist(methods=["POST"])
def lead_to_customer(name):
	_guard()
	_require(SALES_ROLES)
	from erpnext.crm.doctype.lead.lead import make_customer

	_party("Lead", name)
	existing = frappe.db.get_value("Customer", {"lead_name": name}, "name")
	if existing:
		return {"name": existing}
	doc = make_customer(name)
	if not doc.customer_group:
		doc.customer_group = frappe.db.get_single_value("Selling Settings", "customer_group") or frappe.db.get_value("Customer Group", {"is_group": 0}, "name")
	if not doc.territory:
		doc.territory = frappe.db.get_single_value("Selling Settings", "territory") or frappe.db.get_value("Territory", {"is_group": 0}, "name")
	doc.insert()
	place = _place("Lead", name)
	if place:
		_save_place("Customer", doc.name, place.latitude, place.longitude, 0)
	return {"name": doc.name}


@frappe.whitelist(methods=["POST"])
def create_opportunity(data):
	_guard()
	_require(SALES_ROLES)
	d = _parse(data)
	_party(d.party_type, d.party)
	doc = frappe.new_doc("Opportunity")
	doc.update({
		"opportunity_from": d.party_type, "party_name": d.party, "company": _company(), "currency": _currency(), "transaction_date": nowdate(),
		"opportunity_owner": frappe.session.user, "expected_closing": d.expected_closing or None, "status": "Open",
	})
	if d.sales_stage:
		doc.sales_stage = d.sales_stage
	if d.get("items"):
		from aqiq_mobile.selling import clean_rows

		for r in clean_rows(d.get("items")):
			item = frappe.get_cached_value("Item", r["item_code"], ["item_name", "stock_uom"], as_dict=True)
			doc.append("items", {"item_code": r["item_code"], "item_name": item.item_name, "uom": item.stock_uom, "qty": flt(r["qty"]), "rate": flt(r.get("rate"))})
	if d.notes and doc.meta.has_field("notes"):
		doc.append("notes", {"note": frappe.utils.escape_html(d.notes), "added_by": frappe.session.user, "added_on": now_datetime()})
	doc.run_method("set_missing_values")
	total = sum(flt(i.qty) * flt(i.rate) for i in doc.items)
	doc.opportunity_amount = flt(d.amount) or total
	doc.insert()
	return {"name": doc.name}


@frappe.whitelist()
def opportunity(name):
	_guard()
	_require(SALES_ROLES)
	doc = frappe.get_doc("Opportunity", name)
	doc.check_permission("read")
	return {
		"name": doc.name, "party_type": doc.opportunity_from, "party": doc.party_name, "title": doc.customer_name or doc.title or doc.party_name, "status": doc.status,
		"stage": doc.sales_stage, "amount": flt(doc.opportunity_amount), "currency": doc.currency, "expected_closing": str(doc.expected_closing or ""),
		"owner": get_fullname(doc.opportunity_owner) if doc.opportunity_owner else "", "items": [{"item_code": i.item_code, "item": i.item_name or i.item_code, "qty": flt(i.qty), "rate": flt(i.rate), "amount": flt(i.amount)} for i in doc.items],
		"notes": [strip_html(n.note or "") for n in (doc.get("notes") or [])][-5:],
		"quotations": frappe.get_all("Quotation Item", filters={"prevdoc_docname": name, "docstatus": ["<", 2]}, pluck="parent", distinct=True)
			or frappe.get_all("Quotation", filters={"opportunity": name, "docstatus": ["<", 2]}, pluck="name"),
	}


@frappe.whitelist(methods=["POST"])
def update_opportunity(name, sales_stage=None, lost_reason=None):
	_guard()
	_require(SALES_ROLES)
	doc = frappe.get_doc("Opportunity", name)
	doc.check_permission("write")
	if lost_reason is not None:
		if not frappe.db.exists("Opportunity Lost Reason", "Other"):
			frappe.get_doc({"doctype": "Opportunity Lost Reason", "lost_reason": "Other"}).insert(ignore_permissions=True)
		reason = lost_reason if frappe.db.exists("Opportunity Lost Reason", lost_reason) else "Other"
		doc.declare_enquiry_lost([{"lost_reason": reason}], [], None if reason == lost_reason else lost_reason)
	elif sales_stage:
		doc.sales_stage = sales_stage
		doc.save()
	return {"status": doc.status, "stage": doc.sales_stage}


@frappe.whitelist(methods=["POST"])
def quote_opportunity(name, items):
	"""Draft quotation for an opportunity, with the items and prices agreed."""
	_guard()
	_require(SALES_ROLES)
	from erpnext.crm.doctype.opportunity.opportunity import make_quotation

	from aqiq_mobile.selling import add_items, clean_rows, set_default_taxes

	frappe.get_doc("Opportunity", name).check_permission("read")
	rows = clean_rows(frappe.parse_json(items))
	q = make_quotation(name)
	q.set("items", [])
	add_items(q, rows)
	for i in q.items:
		i.prevdoc_doctype, i.prevdoc_docname = "Opportunity", name
	q.opportunity = name
	q.valid_till = frappe.utils.add_days(nowdate(), 30)
	set_default_taxes(q)
	q.run_method("calculate_taxes_and_totals")
	q.insert()
	return {"doctype": "Quotation", "name": q.name}


# --------------------------------------------------------------------------- visits


@frappe.whitelist(methods=["POST"])
def check_in(data):
	_guard()
	_require(SALES_ROLES)
	d = _parse(data)
	doc = _party(d.party_type, d.party)
	lat, lng, accuracy = _coords(d)
	if frappe.db.exists(VISIT, {"user": frappe.session.user, "status": "Open"}):
		frappe.throw(_("You're still checked in at another visit. Check out there first."))
	place = _place(d.party_type, d.party)
	visit = frappe.new_doc(VISIT)
	visit.update({
		"user": frappe.session.user, "company": _company(), "party_type": d.party_type, "party": d.party, "party_name": _party_title(doc),
		"purpose": (d.purpose or "")[:140], "status": "Open", "check_in": now_datetime(), "latitude": lat, "longitude": lng, "accuracy": accuracy,
	})
	if place:
		visit.has_distance = 1
		visit.distance = distance_m(lat, lng, place.latitude, place.longitude)
	elif cint(d.save_place):
		_save_place(d.party_type, d.party, lat, lng, accuracy)
	visit.insert(ignore_permissions=True)
	return _visit_row(visit.as_dict())


@frappe.whitelist(methods=["POST"])
def check_out(data):
	_guard()
	_require(SALES_ROLES)
	d = _parse(data)
	visit = frappe.get_doc(VISIT, d.name)
	if visit.user != frappe.session.user:
		frappe.throw(_("This isn't your visit."), frappe.PermissionError)
	if visit.status != "Open":
		frappe.throw(_("This visit is already closed."))
	if d.outcome not in OUTCOMES:
		frappe.throw(_("Choose how the visit went."))
	now = now_datetime()
	visit.update({"status": "Completed", "check_out": now, "outcome": d.outcome, "notes": (d.notes or "")[:2000],
		"minutes": int((now - get_datetime(visit.check_in)).total_seconds() // 60)})
	if d.latitude not in (None, ""):
		visit.out_latitude, visit.out_longitude, visit.out_accuracy = _coords(d)
	visit.save(ignore_permissions=True)
	if d.file_data:
		visit.db_set("photo", _attach(VISIT, visit.name, d.file_name, d.file_data, ignore_permissions=True))
	if d.next_follow_up:
		if getdate(d.next_follow_up) < getdate(nowdate()):
			frappe.throw(_("The follow-up date can't be in the past."))
		frappe.get_doc({
			"doctype": "ToDo", "allocated_to": frappe.session.user, "assigned_by": frappe.session.user, "date": d.next_follow_up, "status": "Open", "priority": "Medium",
			"reference_type": visit.party_type, "reference_name": visit.party,
			"description": _("Follow up {0}").format(visit.party_name) + (": " + frappe.utils.escape_html(d.notes[:150]) if d.notes else ""),
		}).insert(ignore_permissions=True)
	return _visit_row(visit.as_dict())


@frappe.whitelist(methods=["POST"])
def close_task(name):
	_guard()
	doc = frappe.get_doc("ToDo", name)
	if doc.allocated_to != frappe.session.user:
		frappe.throw(_("This isn't your follow-up."), frappe.PermissionError)
	doc.status = "Closed"
	doc.save(ignore_permissions=True)
	return {"ok": True}


@frappe.whitelist()
def team_visits(date=None):
	"""Managers: everyone's visits on a day, grouped by person."""
	_guard()
	_require(TEAM_ROLES)
	day = getdate(date or nowdate())
	rows = _visits({"check_in": ["between", [f"{day} 00:00:00", f"{day} 23:59:59"]]}, 500)
	people = {}
	for v in rows:
		p = people.setdefault(v["user"], {"user_name": v["user_name"], "visits": []})
		p["visits"].append(v)
	return {"date": str(day), "people": sorted(people.values(), key=lambda p: -len(p["visits"]))}


@frappe.whitelist(methods=["POST"])
def set_place(data):
	"""Pin this lead or customer at the phone's current location."""
	_guard()
	_require(SALES_ROLES)
	d = _parse(data)
	_party(d.party_type, d.party)
	_save_place(d.party_type, d.party, *_coords(d))
	return {"ok": True}
