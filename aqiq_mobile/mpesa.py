"""M-PESA prompt to the customer's phone (Safaricom Daraja, "Lipa na M-PESA Online").

Off until all of these are set on the server (never in the app):
    bench --site <site> set-config mpesa_consumer_key "..."
    bench --site <site> set-config mpesa_consumer_secret "..."
    bench --site <site> set-config mpesa_shortcode "..."        store number or paybill
    bench --site <site> set-config mpesa_passkey "..."
Optional:
    mpesa_till          till number, when payments go to a Buy Goods till
    mpesa_environment   "production" (default) or "sandbox"

A payment counts only when Safaricom says so: through its callback to this server, which carries a
secret made for that one request, or by asking Safaricom for the result.
"""

import base64
import json
import math
import secrets

import frappe
import requests
from frappe import _
from frappe.utils import cint, flt, now_datetime

from aqiq_mobile.bio import guard as _guard

REQUEST = "Aqiq Pulse MPESA Request"
KEYS = ("mpesa_consumer_key", "mpesa_consumer_secret", "mpesa_shortcode", "mpesa_passkey")
# result codes that mean "still waiting for the customer"
WAITING = {"4999", "500.001.1001"}


def enabled():
	return all(frappe.conf.get(k) for k in KEYS)


def _url(path):
	host = "sandbox.safaricom.co.ke" if frappe.conf.get("mpesa_environment") == "sandbox" else "api.safaricom.co.ke"
	return f"https://{host}/{path}"


def _token():
	cached = frappe.cache.get_value("aqiq_mpesa_token")
	if cached:
		return cached
	r = requests.get(
		_url("oauth/v1/generate?grant_type=client_credentials"),
		auth=(frappe.conf.mpesa_consumer_key, frappe.conf.mpesa_consumer_secret), timeout=20,
	)
	if r.status_code != 200:
		frappe.log_error(title="Aqiq Pulse M-PESA: sign-in failed", message=f"{r.status_code}\n{r.text[:1000]}")
		frappe.throw(_("M-PESA refused the server's keys. Ask your administrator to check them."))
	token = r.json()["access_token"]
	frappe.cache.set_value("aqiq_mpesa_token", token, expires_in_sec=3000)
	return token


def _signed():
	stamp = now_datetime().strftime("%Y%m%d%H%M%S")
	code = str(frappe.conf.mpesa_shortcode)
	return code, stamp, base64.b64encode(f"{code}{frappe.conf.mpesa_passkey}{stamp}".encode()).decode()


def _post(path, payload):
	try:
		return requests.post(_url(path), json=payload, headers={"Authorization": f"Bearer {_token()}"}, timeout=30)
	except requests.RequestException:
		frappe.throw(_("M-PESA can't be reached right now. Try again, or type the code instead."))


@frappe.whitelist(methods=["POST"])
def prompt(phone, amount, profile):
	"""Ask the customer to approve a payment on their phone."""
	_guard()
	from aqiq_mobile.dues import phone_for_link
	from aqiq_mobile.pos import _profile

	_profile(profile)
	if not enabled():
		frappe.throw(_("M-PESA prompts are not set up yet. Type the M-PESA code instead."))
	number = phone_for_link(phone)
	if len(number) != 12 or not number.startswith("254"):
		frappe.throw(_("Enter a Safaricom number, for example 0712 345 678."))
	amount = flt(amount, 2)
	if amount < 1 or amount != math.floor(amount):
		frappe.throw(_("M-PESA prompts need a whole amount in shillings."))
	code, stamp, password = _signed()
	till = str(frappe.conf.get("mpesa_till") or "")
	doc = frappe.new_doc(REQUEST)
	doc.update({"phone": number, "amount": amount, "status": "Waiting", "user": frappe.session.user, "secret": secrets.token_urlsafe(24)})
	r = _post("mpesa/stkpush/v1/processrequest", {
		"BusinessShortCode": code, "Password": password, "Timestamp": stamp,
		"TransactionType": "CustomerBuyGoodsOnline" if till else "CustomerPayBillOnline", "Amount": int(amount), "PartyA": number, "PartyB": till or code,
		"PhoneNumber": number, "CallBackURL": frappe.utils.get_url(f"/api/method/aqiq_mobile.mpesa.callback?k={doc.secret}"),
		"AccountReference": "Aqiq Pulse", "TransactionDesc": "Purchase",
	})
	body = r.json() if "json" in (r.headers.get("content-type") or "") else {}
	if r.status_code != 200 or str(body.get("ResponseCode")) != "0":
		frappe.log_error(title="Aqiq Pulse M-PESA: prompt refused", message=f"{r.status_code}\n{r.text[:1000]}")
		frappe.throw(_("M-PESA couldn't send the prompt: {0}").format(body.get("errorMessage") or body.get("ResponseDescription") or r.status_code))
	doc.checkout_request_id = body["CheckoutRequestID"]
	doc.insert(ignore_permissions=True)
	return {"request": doc.name}


def _finish(doc, code, message, receipt=None, amount=None):
	if doc.status != "Waiting":
		if receipt and not doc.receipt:
			doc.db_set("receipt", receipt)
		return
	paid = str(code) == "0" and (amount is None or flt(amount) >= flt(doc.amount))
	doc.db_set({"status": "Paid" if paid else "Failed", "result": (message or "")[:140], "receipt": receipt or doc.receipt})


@frappe.whitelist(allow_guest=True, methods=["POST"])
def callback(k=None):
	"""Safaricom's answer. Ignored unless it carries the secret made for that exact request."""
	try:
		cb = json.loads(frappe.request.get_data(as_text=True) or "{}")["Body"]["stkCallback"]
		name = frappe.db.get_value(REQUEST, {"checkout_request_id": str(cb["CheckoutRequestID"])}, "name")
		doc = frappe.get_doc(REQUEST, name) if name else None
	except Exception:
		doc = None
	if doc and k and secrets.compare_digest(str(k), str(doc.secret)):
		meta = {i.get("Name"): i.get("Value") for i in (cb.get("CallbackMetadata") or {}).get("Item", [])}
		_finish(doc, cb.get("ResultCode"), cb.get("ResultDesc"), meta.get("MpesaReceiptNumber"), meta.get("Amount"))
		frappe.db.commit()
	return {"ResultCode": 0, "ResultDesc": "Accepted"}


@frappe.whitelist()
def status(request):
	"""Has the customer paid? Asks Safaricom itself if the callback hasn't arrived after 15 seconds."""
	_guard()
	doc = frappe.get_doc(REQUEST, request)
	if doc.user != frappe.session.user:
		frappe.throw(_("Not your request."), frappe.PermissionError)
	age = (now_datetime() - doc.creation).total_seconds()
	if doc.status == "Waiting" and age > 15 and not frappe.cache.get_value(f"aqiq_mpesa_q:{doc.name}"):
		frappe.cache.set_value(f"aqiq_mpesa_q:{doc.name}", 1, expires_in_sec=8)
		code, stamp, password = _signed()
		r = _post("mpesa/stkpushquery/v1/query", {"BusinessShortCode": code, "Password": password, "Timestamp": stamp, "CheckoutRequestID": doc.checkout_request_id})
		body = r.json() if "json" in (r.headers.get("content-type") or "") else {}
		result = body.get("ResultCode")
		if r.status_code == 200 and result is not None and str(result) not in WAITING:
			_finish(doc, result, body.get("ResultDesc"))
			frappe.db.commit()
	return {"status": doc.status, "result": doc.result, "receipt": doc.receipt}


def take_paid(name, amount):
	"""Use a paid request for one sale only."""
	doc = frappe.get_doc(REQUEST, name, for_update=True)
	if doc.user != frappe.session.user or doc.status != "Paid":
		frappe.throw(_("This M-PESA payment isn't confirmed yet."))
	if doc.sales_invoice:
		frappe.throw(_("This M-PESA payment was already used for {0}.").format(doc.sales_invoice))
	if abs(flt(doc.amount) - flt(amount)) > 0.005:
		frappe.throw(_("The M-PESA payment was for a different amount."))
	return doc
