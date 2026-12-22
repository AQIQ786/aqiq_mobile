"""Sell from the phone: invoice, delivery note, and the steps from one document to the next.

Everything is saved as a DRAFT. A manager approves it (submits it) in the app or on the desk.
"""

import frappe
from frappe import _
from frappe.utils import cint, flt, get_fullname, nowdate, strip_html

from aqiq_mobile.api import SALES_ROLES, _company, _currency, _parse, _require, _roles, _summary
from aqiq_mobile.bio import guard as _guard

MANAGER_ROLES = {"System Manager", "Accounts Manager", "Sales Manager", "Stock Manager"}
SALES_DOCS = ["Quotation", "Sales Order", "Sales Invoice", "Delivery Note"]
DELIVER_FIELD = "aqiq_pulse_deliver"


def has_workflow(doctype):
	return bool(frappe.db.exists("Workflow", {"document_type": doctype, "is_active": 1}))


def can_approve(doctype):
	"""Managers with ERPNext's submit right, and only where no workflow is set up for that document."""
	return bool(_roles() & MANAGER_ROLES) and frappe.has_permission(doctype, "submit") and not has_workflow(doctype)


def pending_drafts(limit=50):
	out = []
	for dt in SALES_DOCS:
		if not can_approve(dt):
			continue
		for name in frappe.get_list(dt, filters={"docstatus": 0}, pluck="name", order_by="creation desc", limit_page_length=limit):
			doc = frappe.get_doc(dt, name)
			row = _summary(doc, "status", ["Approve"])
			row["state"] = _("Draft")
			if doc.get(DELIVER_FIELD):
				row["remarks"] = _("A delivery note will be made for these goods when you approve.")
			out.append(row)
	return out


def approve_draft(doctype, name):
	if doctype not in SALES_DOCS or not can_approve(doctype):
		frappe.throw(_("You are not allowed to approve this document."), frappe.PermissionError)
	doc = frappe.get_doc(doctype, name)
	doc.check_permission("submit")
	if doc.docstatus != 0:
		frappe.throw(_("{0} is no longer a draft.").format(name))
	doc.submit()
	result = {"name": doc.name, "state": _("Approved"), "docstatus": doc.docstatus}
	if doctype == "Sales Invoice" and doc.get(DELIVER_FIELD):
		result.update(_deliver(doc))
	return result


def _deliver(invoice):
	"""Linked delivery note for an approved invoice. The invoice stands even if the goods can't go out yet."""
	from erpnext.accounts.doctype.sales_invoice.sales_invoice import make_delivery_note

	frappe.db.savepoint("aqiq_deliver")
	try:
		dn = make_delivery_note(invoice.name)
		if not dn.get("items"):
			return {}
		dn.insert()
		if frappe.has_permission("Delivery Note", "submit", dn):
			dn.submit()
		return {"delivery_note": dn.name, "delivered": dn.docstatus == 1}
	except Exception as e:
		frappe.db.rollback(save_point="aqiq_deliver")
		frappe.clear_messages()
		return {"delivery_error": strip_html(str(e))[:300] or _("The delivery note could not be made.")}


# --------------------------------------------------------------------------- new documents


def add_items(doc, rows, warehouse=None):
	for r in rows:
		row = {"item_code": r["item_code"], "qty": flt(r["qty"])}
		if warehouse:
			row["warehouse"] = warehouse
		doc.append("items", row)
	doc.run_method("set_missing_values")
	for row, r in zip(doc.items, rows):
		if r.get("rate") not in (None, "") and flt(r["rate"]) >= 0:
			row.rate = flt(r["rate"])
			row.price_list_rate = row.price_list_rate or flt(r["rate"])
			if row.price_list_rate and row.rate <= row.price_list_rate:
				row.discount_percentage = 0
				row.discount_amount = flt(row.price_list_rate) - flt(row.rate)
				row.margin_rate_or_amount = 0


def set_default_taxes(doc):
	from erpnext.controllers.accounts_controller import get_default_taxes_and_charges

	if not doc.get("taxes"):
		taxes = get_default_taxes_and_charges("Sales Taxes and Charges Template", company=doc.company) or {}
		if taxes.get("taxes"):
			doc.taxes_and_charges = taxes.get("taxes_and_charges")
			doc.set("taxes", taxes["taxes"])


def clean_rows(items):
	rows = [r for r in (items or []) if r.get("item_code") and flt(r.get("qty")) > 0]
	if not rows:
		frappe.throw(_("Add at least one item."))
	return rows


@frappe.whitelist()
def options():
	"""Items with price and stock on hand, customers and warehouses for the selling screens."""
	_guard()
	_require(SALES_ROLES)
	company = _company()
	items = frappe.get_list(
		"Item", filters={"is_sales_item": 1, "disabled": 0, "has_variants": 0},
		fields=["name", "item_name", "stock_uom", "is_stock_item", "item_group"], order_by="item_name asc", limit_page_length=2000,
	)
	price_list = frappe.db.get_single_value("Selling Settings", "selling_price_list") or "Standard Selling"
	prices = dict(
		frappe.get_all("Item Price", filters={"price_list": price_list, "selling": 1}, fields=["item_code", "price_list_rate"], as_list=True)
	)
	warehouses = frappe.get_list(
		"Warehouse", filters={"company": company, "is_group": 0, "disabled": 0}, pluck="name", order_by="name asc", limit_page_length=200
	) if frappe.has_permission("Warehouse", "read") else []
	stock = stock_on_hand([i.name for i in items if i.is_stock_item], warehouses)
	for i in items:
		i["rate"] = flt(prices.get(i.name))
		i["stock"] = stock.get(i.name, 0) if i.is_stock_item else None
	customers = frappe.get_list(
		"Customer", filters={"disabled": 0}, fields=["name", "customer_name"], order_by="customer_name asc", limit_page_length=2000
	)
	return {
		"items": items, "customers": customers, "warehouses": warehouses, "currency": _currency(company),
		"default_warehouse": _default_warehouse(company, warehouses),
		"can": {
			"invoice": frappe.has_permission("Sales Invoice", "create"),
			"delivery": frappe.has_permission("Delivery Note", "create"),
		},
	}


def _default_warehouse(company, warehouses):
	"""The setting lives in different places in ERPNext 15 and 16; fall back to the main store."""
	found = None
	if frappe.get_meta("Company").has_field("default_warehouse"):
		found = frappe.db.get_value("Company", company, "default_warehouse")
	if not found and frappe.get_meta("Stock Settings").has_field("default_warehouse"):
		found = frappe.db.get_single_value("Stock Settings", "default_warehouse")
	if found in warehouses:
		return found
	return next((w for w in warehouses if w.startswith("Stores")), warehouses[0] if warehouses else None)


def stock_on_hand(items, warehouses):
	if not items or not warehouses:
		return {}
	out = {}
	for b in frappe.get_all(
		"Bin", filters={"item_code": ["in", items], "warehouse": ["in", warehouses]}, fields=["item_code", "actual_qty"], limit_page_length=0
	):
		out[b.item_code] = out.get(b.item_code, 0) + flt(b.actual_qty)
	return out


@frappe.whitelist(methods=["POST"])
def create(data):
	"""kind: invoice | invoice_delivery | delivery"""
	_guard()
	_require(SALES_ROLES)
	d = _parse(data)
	if d.kind not in ("invoice", "invoice_delivery", "delivery") or not d.customer:
		frappe.throw(_("Choose the customer and what to create."))
	rows = clean_rows(d.get("items"))
	doc = frappe.new_doc("Delivery Note" if d.kind == "delivery" else "Sales Invoice")
	doc.company = _company()
	doc.customer = d.customer
	doc.posting_date = nowdate()
	if d.warehouse and d.kind != "invoice":
		doc.set_warehouse = d.warehouse
	add_items(doc, rows, d.warehouse if d.kind != "invoice" else None)
	set_default_taxes(doc)
	if d.po_no:
		doc.po_no = d.po_no
	if doc.doctype == "Sales Invoice":
		if d.due_date:
			doc.payment_terms_template = None
			doc.set("payment_schedule", [])
			doc.due_date = d.due_date
		if d.kind == "invoice_delivery":
			doc.set(DELIVER_FIELD, 1)
	if d.notes:
		doc.remarks = d.notes
	doc.run_method("calculate_taxes_and_totals")
	doc.insert()
	return {"doctype": doc.doctype, "name": doc.name, "grand_total": doc.rounded_total or doc.grand_total, "currency": doc.currency}


# --------------------------------------------------------------------------- one document and its next steps


def _next_steps(doc):
	"""What can be made from this document now: [doctype, label]."""
	if doc.docstatus != 1:
		return []
	out = []
	may = lambda dt: frappe.has_permission(dt, "create")
	if doc.doctype == "Quotation" and doc.status in ("Open", "Partially Ordered", "Replied") and may("Sales Order"):
		out.append(["Sales Order", _("Make sales order")])
	if doc.doctype == "Sales Order" and doc.status not in ("Closed", "On Hold", "Completed"):
		if flt(doc.per_billed) < 100 and may("Sales Invoice"):
			out.append(["Sales Invoice", _("Make invoice")])
		if flt(doc.per_delivered) < 100 and may("Delivery Note"):
			out.append(["Delivery Note", _("Make delivery note")])
	if doc.doctype == "Sales Invoice" and not cint(doc.update_stock) and not cint(doc.is_return) and may("Delivery Note"):
		if any(flt(i.delivered_qty) < flt(i.qty) and not i.delivery_note and not i.sales_order for i in doc.items):
			out.append(["Delivery Note", _("Make delivery note")])
	if doc.doctype == "Delivery Note" and flt(doc.per_billed) < 100 and not cint(doc.is_return) and may("Sales Invoice"):
		if not any(i.against_sales_invoice for i in doc.items):
			out.append(["Sales Invoice", _("Make invoice")])
	return out


@frappe.whitelist()
def document(doctype, name):
	_guard()
	_require(SALES_ROLES)
	if doctype not in SALES_DOCS:
		frappe.throw(_("Invalid document type"))
	doc = frappe.get_doc(doctype, name)
	doc.check_permission("read")
	customer = doc.get("customer") or doc.get("party_name")
	return {
		"doctype": doctype, "name": name, "customer": customer, "is_lead": doc.get("quotation_to") == "Lead",
		"customer_name": doc.get("customer_name") or customer, "currency": doc.currency, "docstatus": doc.docstatus,
		"status": _("Draft") if doc.docstatus == 0 else doc.status,
		"date": str(doc.get("posting_date") or doc.get("transaction_date")), "due_date": str(doc.get("due_date") or doc.get("valid_till") or doc.get("delivery_date") or ""),
		"owner": get_fullname(doc.owner), "net_total": flt(doc.net_total), "taxes": flt(doc.total_taxes_and_charges),
		"grand_total": flt(doc.get("rounded_total") or doc.grand_total), "outstanding": flt(doc.get("outstanding_amount")),
		"is_pos": cint(doc.get("is_pos")), "deliver": cint(doc.get(DELIVER_FIELD)),
		"items": [{"item": i.item_name or i.item_code, "qty": flt(i.qty), "uom": i.uom, "rate": flt(i.rate), "amount": flt(i.amount)} for i in doc.items],
		"payments": [{"mode": p.mode_of_payment, "amount": flt(p.amount), "reference": p.get("reference_no")} for p in (doc.get("payments") or []) if flt(p.amount)],
		"next": _next_steps(doc), "can_approve": doc.docstatus == 0 and can_approve(doctype),
	}


@frappe.whitelist(methods=["POST"])
def make_next(doctype, name, target):
	"""Draft the next document in the chain with ERPNext's own mapping."""
	_guard()
	_require(SALES_ROLES)
	doc = frappe.get_doc(doctype, name)
	doc.check_permission("read")
	if target not in [t for t, _label in _next_steps(doc)]:
		frappe.throw(_("That step isn't available for {0}.").format(name))
	paths = {
		("Quotation", "Sales Order"): "erpnext.selling.doctype.quotation.quotation.make_sales_order",
		("Sales Order", "Sales Invoice"): "erpnext.selling.doctype.sales_order.sales_order.make_sales_invoice",
		("Sales Order", "Delivery Note"): "erpnext.selling.doctype.sales_order.sales_order.make_delivery_note",
		("Sales Invoice", "Delivery Note"): "erpnext.accounts.doctype.sales_invoice.sales_invoice.make_delivery_note",
		("Delivery Note", "Sales Invoice"): "erpnext.stock.doctype.delivery_note.delivery_note.make_sales_invoice",
	}
	new = frappe.get_attr(paths[(doctype, target)])(name)
	if target == "Sales Order":
		new.delivery_date = new.get("delivery_date") or nowdate()
		for i in new.items:
			i.delivery_date = i.get("delivery_date") or new.delivery_date
	new.insert()
	return {"doctype": new.doctype, "name": new.name}


@frappe.whitelist(methods=["POST"])
def approve(doctype, name):
	_guard()
	_require(SALES_ROLES | MANAGER_ROLES)
	return approve_draft(doctype, name)
