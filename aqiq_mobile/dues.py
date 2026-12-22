"""Customer dues and ageing.

Uses ERPNext's own Accounts Receivable report, so the figures always agree with the desk:
invoices, opening balances, journal entries, credit notes, receipts and advances.
Amounts are in the company's currency and are aged by due date.
"""

import re

import frappe
from frappe import _
from frappe.utils import cint, flt, getdate, nowdate

from aqiq_mobile.api import SALES_ROLES, _company, _currency, _require
from aqiq_mobile.bio import guard as _guard

BUCKETS = ["current", "d30", "d60", "d90", "over"]


def _bucket(due_date, today):
	days = (today - getdate(due_date)).days if due_date else 0
	if days <= 0:
		return "current", 0
	return ("d30" if days <= 30 else "d60" if days <= 60 else "d90" if days <= 90 else "over"), days


def _rows(customer=None):
	from erpnext.accounts.report.accounts_receivable.accounts_receivable import execute

	filters = frappe._dict(
		company=_company(), report_date=nowdate(), ageing_based_on="Due Date", range="30, 60, 90",
		party_type="Customer",
	)
	if customer:
		filters.party = [customer]
	return [r for r in execute(filters)[1] if r and r.get("party") and abs(flt(r.get("outstanding"))) >= 0.01]


def _empty():
	return {**{b: 0.0 for b in BUCKETS}, "advance": 0.0, "due": 0.0, "overdue": 0.0, "net": 0.0}


def _add(total, row, today):
	"""Positive rows are what the customer owes; negative rows are money held for them."""
	amount = flt(row.get("outstanding"))
	bucket, days = _bucket(row.get("due_date") or row.get("posting_date"), today)
	total["net"] += amount
	if amount < 0:
		total["advance"] += -amount
		return "advance", 0
	total[bucket] += amount
	total["due"] += amount
	if days:
		total["overdue"] += amount
	return bucket, days


def phone_for_link(number):
	"""Digits only with country code, as WhatsApp and M-PESA need (Kenya by default)."""
	n = re.sub(r"\D", "", number or "")
	if n.startswith("00"):
		n = n[2:]
	if n.startswith("0") and len(n) == 10:
		n = "254" + n[1:]
	elif len(n) == 9 and n[0] in "71":
		n = "254" + n
	return n


@frappe.whitelist()
def summary():
	_guard()
	_require(SALES_ROLES)
	today = getdate(nowdate())
	total, customers = _empty(), {}
	for r in _rows():
		c = customers.setdefault(r["party"], {**_empty(), "name": r["party"], "days": 0, "invoices": 0})
		_add(total, r, today)
		_b, days = _add(c, r, today)
		c["days"] = max(c["days"], days)
		c["invoices"] += 1 if flt(r.get("outstanding")) > 0 else 0
	if customers:
		names = dict(
			frappe.get_all("Customer", filters={"name": ["in", list(customers)]}, fields=["name", "customer_name"], as_list=True)
		)
		for k, c in customers.items():
			c["customer_name"] = names.get(k) or k
	rows = sorted(customers.values(), key=lambda c: (-c["overdue"], -c["due"]))
	return {"currency": _currency(), "as_of": nowdate(), "total": total, "customers": rows}


@frappe.whitelist()
def customer(name):
	_guard()
	_require(SALES_ROLES)
	doc = frappe.get_doc("Customer", name)
	doc.check_permission("read")
	today = getdate(nowdate())
	total, lines = _empty(), []
	for r in _rows(name):
		bucket, days = _add(total, r, today)
		lines.append(
			{
				"doctype": r.get("voucher_type"), "name": r.get("voucher_no"), "date": str(r.get("posting_date") or ""),
				"due_date": str(r.get("due_date") or ""), "amount": flt(r.get("invoiced")),
				"outstanding": flt(r.get("outstanding")), "bucket": bucket, "days": days,
			}
		)
	lines.sort(key=lambda x: (-x["days"], x["due_date"]))
	limit = frappe.db.get_value(
		"Customer Credit Limit", {"parent": name, "parenttype": "Customer", "company": _company()}, "credit_limit"
	)
	phone = doc.get("mobile_no") or ""
	return {
		"name": doc.name, "customer_name": doc.customer_name, "currency": _currency(), "company": _company(),
		"phone": phone, "whatsapp": phone_for_link(phone), "email": doc.get("email_id") or "",
		"credit_limit": flt(limit), "total": total, "lines": lines, "as_of": nowdate(),
	}


@frappe.whitelist(methods=["POST"])
def log_reminder(name, channel):
	"""Keep a trace on the customer that a payment reminder was prepared, and by whom."""
	_guard()
	_require(SALES_ROLES)
	doc = frappe.get_doc("Customer", name)
	doc.check_permission("read")
	channel = channel if channel in ("WhatsApp", "Email", "SMS", "Share") else "Other"
	doc.add_comment("Comment", _("Payment reminder prepared in Aqiq Pulse ({0})").format(channel))
	return {"ok": True}
