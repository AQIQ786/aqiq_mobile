"""Point of sale. A POS sale is a paid Sales Invoice, posted at once by the cashier.

It follows the POS Profile set up in ERPNext: warehouse, price list, taxes, payment methods,
who may use it, and whether prices can be changed. The cashier needs ERPNext's right to submit
Sales Invoices.
"""

import re

import frappe
from frappe import _
from frappe.utils import cint, flt, get_fullname, nowdate

from aqiq_mobile.api import _company, _parse
from aqiq_mobile.bio import guard as _guard
from aqiq_mobile.selling import clean_rows, set_default_taxes, stock_on_hand

MPESA_CODE = re.compile(r"^[A-Z0-9]{10}$")


def profiles(user=None):
	user = user or frappe.session.user
	out = []
	for name in frappe.get_all("POS Profile", filters={"disabled": 0, "company": _company()}, pluck="name", order_by="name asc"):
		users = frappe.get_all("POS Profile User", filters={"parent": name, "parenttype": "POS Profile"}, pluck="user")
		if not users or user in users:
			out.append(name)
	return out


def allowed():
	return bool(frappe.has_permission("Sales Invoice", "create") and frappe.has_permission("Sales Invoice", "submit"))


def _profile(name):
	if not allowed():
		frappe.throw(_("Your ERPNext role can't post sales invoices, which the till needs."), frappe.PermissionError)
	if name not in profiles():
		frappe.throw(_("You are not set up on this till."), frappe.PermissionError)
	return frappe.get_cached_doc("POS Profile", name)


def is_mpesa(mode):
	return "mpesa" in re.sub(r"[^a-z]", "", (mode or "").lower())


def _modes(profile):
	out = []
	for p in profile.payments:
		mop = frappe.get_cached_value("Mode of Payment", p.mode_of_payment, ["type", "enabled"], as_dict=True)
		if mop and mop.enabled:
			kind = "mpesa" if is_mpesa(p.mode_of_payment) else "cash" if mop.type == "Cash" else "bank"
			out.append({"mode": p.mode_of_payment, "kind": kind, "default": cint(p.default)})
	return out


@frappe.whitelist()
def setup(profile=None):
	_guard()
	names = profiles() if allowed() else []
	if not names:
		return {"profiles": [], "allowed": allowed()}
	pos = _profile(profile if profile in names else names[0])
	filters = {"is_sales_item": 1, "disabled": 0, "has_variants": 0}
	groups = [g.item_group for g in pos.item_groups]
	if groups:
		every = set(groups)
		for g in groups:
			every.update(frappe.db.get_descendants("Item Group", g))
		filters["item_group"] = ["in", list(every)]
	items = frappe.get_list("Item", filters=filters, fields=["name", "item_name", "item_group", "stock_uom", "is_stock_item", "image"], order_by="item_name asc", limit_page_length=3000)
	price_list = pos.selling_price_list or frappe.db.get_single_value("Selling Settings", "selling_price_list")
	prices = dict(frappe.get_all("Item Price", filters={"price_list": price_list, "selling": 1}, fields=["item_code", "price_list_rate"], as_list=True))
	stock = stock_on_hand([i.name for i in items if i.is_stock_item], [pos.warehouse])
	codes = {}
	for b in frappe.get_all("Item Barcode", fields=["parent", "barcode"], limit_page_length=0):
		codes.setdefault(b.parent, []).append(b.barcode)
	for i in items:
		i["rate"] = flt(prices.get(i.name))
		i["stock"] = stock.get(i.name, 0) if i.is_stock_item else None
		i["barcodes"] = codes.get(i.name, [])
	from aqiq_mobile import mpesa

	return {
		"allowed": True, "profiles": names, "profile": pos.name, "customer": pos.customer, "currency": pos.currency, "warehouse": pos.warehouse,
		"items": items, "modes": _modes(pos), "allow_rate_change": cint(pos.allow_rate_change), "allow_discount": cint(pos.allow_discount_change),
		"update_stock": cint(pos.update_stock), "stk": mpesa.enabled(), "print_format": pos.print_format,
		"customers": frappe.get_list("Customer", filters={"disabled": 0}, fields=["name", "customer_name", "mobile_no"], order_by="customer_name asc", limit_page_length=2000),
	}


def _build(pos, d):
	"""An unsaved POS invoice with ERPNext's own prices, pricing rules and taxes."""
	rows = clean_rows(d.get("items"))
	doc = frappe.new_doc("Sales Invoice")
	doc.update({"company": pos.company, "is_pos": 1, "pos_profile": pos.name, "customer": d.customer or pos.customer, "posting_date": nowdate(), "due_date": nowdate()})
	if not doc.customer:
		frappe.throw(_("Choose a customer, or set a default customer on the POS Profile."))
	for r in rows:
		doc.append("items", {"item_code": r["item_code"], "qty": flt(r["qty"]), "warehouse": pos.warehouse})
	doc.run_method("set_missing_values")
	for row, r in zip(doc.items, rows):
		if r.get("rate") in (None, ""):
			continue
		rate = flt(r["rate"])
		if abs(rate - flt(row.rate)) < 0.005:
			continue
		if rate < 0 or not cint(pos.allow_rate_change):
			frappe.throw(_("Prices can't be changed on this till."))
		row.rate = rate
		row.price_list_rate = row.price_list_rate or rate
		row.discount_percentage = 0
		row.discount_amount = max(0, flt(row.price_list_rate) - rate)
	discount = flt(d.discount)
	if discount:
		if discount < 0 or not cint(pos.allow_discount_change):
			frappe.throw(_("Discounts are not allowed on this till."))
		doc.apply_discount_on = pos.apply_discount_on or "Grand Total"
		doc.discount_amount = discount
	set_default_taxes(doc)
	doc.set("payment_schedule", [])
	doc.run_method("calculate_taxes_and_totals")
	return doc


def _hhmm(value):
	return str(value or "").split(".")[0].rjust(8, "0")[:5]


def _total(doc):
	return flt(doc.rounded_total or doc.grand_total, 2)


@frappe.whitelist(methods=["POST"])
def quote(data):
	"""Exact total before payment."""
	_guard()
	d = _parse(data)
	doc = _build(_profile(d.profile), d)
	return {"net_total": flt(doc.net_total), "taxes": flt(doc.total_taxes_and_charges), "discount": flt(doc.discount_amount), "total": _total(doc), "currency": doc.currency,
		"rates": [flt(i.rate) for i in doc.items]}


def _reference_used(ref):
	return (
		frappe.db.exists("Sales Invoice Payment", {"reference_no": ref, "docstatus": 1, "parenttype": "Sales Invoice"})
		or frappe.db.exists("Payment Entry", {"reference_no": ref, "docstatus": ["<", 2]})
	)


def _payments(pos, d, total):
	"""Check the money before posting. Returns (rows, change)."""
	from aqiq_mobile import mpesa

	modes = {m["mode"]: m["kind"] for m in _modes(pos)}
	rows, cash, other, seen = [], 0.0, 0.0, set()
	for p in d.get("payments") or []:
		p = frappe._dict(p)
		amount = flt(p.amount, 2)
		if amount <= 0:
			continue
		kind = modes.get(p.mode)
		if not kind:
			frappe.throw(_("{0} isn't a payment method on this till.").format(p.mode))
		ref = (p.reference or "").strip().upper()
		request = None
		if kind == "mpesa" and p.request:
			request = mpesa.take_paid(p.request, amount)
			ref = request.receipt or request.checkout_request_id
		elif kind == "mpesa":
			if not MPESA_CODE.match(ref):
				frappe.throw(_("Enter the 10-character M-PESA code from the customer's message."))
		elif kind == "bank" and not ref:
			frappe.throw(_("Enter the approval or reference number for {0}.").format(p.mode))
		if ref and (ref in seen or _reference_used(ref)):
			frappe.throw(_("Reference {0} has already been used for another payment.").format(ref))
		seen.add(ref)
		if kind == "cash":
			cash += amount
		else:
			other += amount
		rows.append({"mode_of_payment": p.mode, "amount": amount, "reference_no": ref or None, "_request": request})
	if other - total > 0.005:
		frappe.throw(_("The M-PESA, card or bank amount is more than the total."))
	if cash + other - total < -0.005:
		frappe.throw(_("The payment is short by {0}.").format(f"{total - cash - other:,.2f}"))
	return rows, round(cash + other - total, 2)


@frappe.whitelist(methods=["POST"])
def sell(data):
	"""Post the sale. client_id makes a repeated tap or a retry after a lost connection safe."""
	_guard()
	d = _parse(data)
	client_id = re.sub(r"[^A-Za-z0-9-]", "", str(d.client_id or ""))[:64]
	if len(client_id) < 8:
		frappe.throw(_("Missing sale reference. Reload the app and try again."))
	pos = _profile(d.profile)
	# the row lock makes two identical requests wait for each other
	frappe.db.get_value("POS Profile", pos.name, "name", for_update=True)
	done = frappe.db.get_value("Sales Invoice", {"aqiq_pulse_sale_id": client_id, "owner": frappe.session.user}, "name", for_update=True)
	if done:
		return receipt_data(done)

	doc = _build(pos, d)
	total = _total(doc)
	if total <= 0:
		frappe.throw(_("The total must be more than zero."))
	rows, change = _payments(pos, d, total)
	doc.set("payments", [])
	for r in rows:
		doc.append("payments", {k: v for k, v in r.items() if not k.startswith("_")})
	doc.run_method("set_account_for_mode_of_payment")
	doc.change_amount = change
	doc.aqiq_pulse_sale_id = client_id
	doc.run_method("calculate_taxes_and_totals")
	doc.insert()
	doc.submit()
	for r in rows:
		if r["_request"]:
			r["_request"].db_set("sales_invoice", doc.name)
	return receipt_data(doc.name)


def receipt_data(name):
	doc = frappe.get_doc("Sales Invoice", name)
	company = frappe.get_cached_doc("Company", doc.company)
	return {
		"name": doc.name, "company": doc.company, "tax_id": company.tax_id or "", "phone": company.phone_no or "", "customer": doc.customer_name, "customer_id": doc.customer,
		"date": str(doc.posting_date), "time": _hhmm(doc.posting_time), "cashier": get_fullname(doc.owner), "currency": doc.currency,
		"items": [{"item": i.item_name, "qty": flt(i.qty), "rate": flt(i.rate), "amount": flt(i.amount)} for i in doc.items],
		"net_total": flt(doc.net_total), "discount": flt(doc.discount_amount), "taxes": [{"label": t.description, "amount": flt(t.tax_amount_after_discount_amount)} for t in doc.taxes if flt(t.tax_amount)],
		"total": _total(doc), "change": flt(doc.change_amount), "payments": [{"mode": p.mode_of_payment, "amount": flt(p.amount), "reference": p.reference_no} for p in doc.payments if flt(p.amount)],
		"print_format": frappe.db.get_value("POS Profile", doc.pos_profile, "print_format") if doc.pos_profile else None,
		"mobile": frappe.db.get_value("Customer", doc.customer, "mobile_no") or "",
	}


@frappe.whitelist()
def receipt(name):
	_guard()
	doc = frappe.get_doc("Sales Invoice", name)
	doc.check_permission("read")
	return receipt_data(name)


@frappe.whitelist()
def today(profile):
	"""This cashier's sales today, and the takings by payment method."""
	_guard()
	pos = _profile(profile)
	sales = frappe.get_all(
		"Sales Invoice", filters={"is_pos": 1, "docstatus": 1, "pos_profile": pos.name, "owner": frappe.session.user, "posting_date": nowdate()},
		fields=["name", "customer_name", "grand_total", "rounded_total", "change_amount", "posting_time", "currency"], order_by="creation desc", limit_page_length=0,
	)
	takings = {}
	if sales:
		for p in frappe.get_all("Sales Invoice Payment", filters={"parent": ["in", [s.name for s in sales]], "parenttype": "Sales Invoice"}, fields=["mode_of_payment", "amount", "type", "parent"], limit_page_length=0):
			takings[p.mode_of_payment] = takings.get(p.mode_of_payment, 0) + flt(p.amount)
		change = sum(flt(s.change_amount) for s in sales)
		cash = next((m["mode"] for m in _modes(pos) if m["kind"] == "cash" and m["mode"] in takings), None)
		if change and cash:
			takings[cash] -= change
	return {
		"currency": pos.currency, "count": len(sales), "total": sum(flt(s.rounded_total or s.grand_total) for s in sales),
		"takings": [{"mode": k, "amount": v} for k, v in takings.items() if v],
		"sales": [{"name": s.name, "customer": s.customer_name, "total": flt(s.rounded_total or s.grand_total), "time": _hhmm(s.posting_time)} for s in sales[:100]],
	}
