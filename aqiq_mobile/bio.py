"""Fingerprint / Face ID lock for Aqiq Pulse (WebAuthn platform authenticator).

How it works
- A user enrols a phone once: they confirm their ERPNext password, the phone creates a
  key pair inside its secure chip (unlocked only by their fingerprint/face), and the
  server stores the PUBLIC key. Biometric data never leaves the phone.
- To unlock, the server sends a random challenge; the phone signs it after the
  fingerprint/face check; the server verifies the signature with the stored public key.
- Server-side enforcement: once a user has an enrolled phone (or the company policy
  requires it), every Aqiq Pulse API call is refused unless this login session was
  unlocked recently. Idle for longer than the timeout and it must be unlocked again.

Company-wide policy (optional):
    bench --site <site> set-config aqiq_require_biometric 1
    bench --site <site> set-config aqiq_biometric_idle_minutes 10
"""

import base64
import hashlib
import json
import secrets
import time
from urllib.parse import urlparse

import frappe
from frappe import _
from frappe.utils import cint, now_datetime

DOCTYPE = "Aqiq Pulse Device"
CHALLENGE_TTL = 300


class BiometricRequired(frappe.ValidationError):
	http_status_code = 423  # Locked


# --------------------------------------------------------------------------- helpers


def b64u_enc(b):
	return base64.urlsafe_b64encode(b).rstrip(b"=").decode()


def b64u_dec(s):
	s = str(s or "")
	return base64.urlsafe_b64decode(s + "=" * (-len(s) % 4))


def _origin():
	url = frappe.utils.get_url()
	p = urlparse(url)
	return f"{p.scheme}://{p.netloc}", p.hostname


def _sid():
	return frappe.session.sid


def _idle_seconds():
	return max(60, cint(frappe.conf.get("aqiq_biometric_idle_minutes") or 10) * 60)


def policy_required():
	return bool(cint(frappe.conf.get("aqiq_require_biometric")))


def _devices(user=None):
	return frappe.get_all(
		DOCTYPE,
		filters={"user": user or frappe.session.user, "enabled": 1},
		fields=["name", "credential_id", "public_key", "algorithm", "sign_count", "device_name", "last_used", "creation"],
		order_by="creation asc",
	)


def lock_required(user=None):
	return policy_required() or bool(_devices(user))


def is_unlocked():
	ts = frappe.cache.get_value(f"aqiq_bio_ok:{_sid()}")
	return bool(ts) and (time.time() - float(ts)) < _idle_seconds()


def _mark_unlocked():
	frappe.cache.set_value(f"aqiq_bio_ok:{_sid()}", time.time(), expires_in_sec=_idle_seconds() + 60)


def guard():
	"""Call at the start of every Aqiq Pulse API method that returns or changes data."""
	from aqiq_mobile import session

	session.check()  # banking-style expiry (idle / max age / fresh sign-in)
	user = frappe.session.user
	if user == "Guest" or not lock_required(user):
		return
	if not is_unlocked():
		frappe.throw(_("BIOMETRIC_REQUIRED"), BiometricRequired)
	_mark_unlocked()  # sliding idle window


def _new_challenge(kind):
	ch = secrets.token_bytes(32)
	frappe.cache.set_value(f"aqiq_bio_ch:{kind}:{_sid()}", b64u_enc(ch), expires_in_sec=CHALLENGE_TTL)
	return b64u_enc(ch)


def _take_challenge(kind):
	key = f"aqiq_bio_ch:{kind}:{_sid()}"
	ch = frappe.cache.get_value(key)
	frappe.cache.delete_value(key)
	if not ch:
		frappe.throw(_("The request expired. Please try again."))
	return ch


def _check_client_data(client_data_b64, expected_type, expected_challenge):
	raw = b64u_dec(client_data_b64)
	cd = json.loads(raw.decode("utf-8"))
	origin, _host = _origin()
	if cd.get("type") != expected_type:
		frappe.throw(_("Biometric check failed (wrong type)."))
	if cd.get("challenge") != expected_challenge:
		frappe.throw(_("Biometric check failed (challenge mismatch)."))
	if cd.get("origin") != origin:
		frappe.throw(_("Biometric check failed (wrong site)."))
	return raw


def _verify_signature(public_key_b64, alg, data, signature):
	from cryptography.exceptions import InvalidSignature
	from cryptography.hazmat.primitives import hashes, serialization
	from cryptography.hazmat.primitives.asymmetric import ec, padding

	key = serialization.load_der_public_key(b64u_dec(public_key_b64))
	try:
		if cint(alg) == -7:
			key.verify(signature, data, ec.ECDSA(hashes.SHA256()))
		elif cint(alg) == -257:
			key.verify(signature, data, padding.PKCS1v15(), hashes.SHA256())
		else:
			return False
		return True
	except InvalidSignature:
		return False


def _device_label():
	ua = (frappe.get_request_header("User-Agent") or "")[:300]
	for token, label in (("iPhone", "iPhone"), ("iPad", "iPad"), ("Android", "Android phone"), ("Macintosh", "Mac"), ("Windows", "Windows PC")):
		if token in ua:
			return label
	return "Phone"


def _check_assertion(device, a, challenge, user):
	"""Verify a WebAuthn assertion from an enrolled phone; raises on any failure."""
	client_raw = _check_client_data(a.get("clientDataJSON"), "webauthn.get", challenge)
	auth_data = b64u_dec(a.get("authenticatorData"))
	if len(auth_data) < 37:
		frappe.throw(_("Biometric check failed."))
	_origin_url, host = _origin()
	if auth_data[:32] != hashlib.sha256(host.encode()).digest():
		frappe.throw(_("Biometric check failed (wrong site)."))
	flags = auth_data[32]
	if not (flags & 0x01) or not (flags & 0x04):
		frappe.throw(_("Fingerprint / face verification is required."))
	sign_count = int.from_bytes(auth_data[33:37], "big")

	signed = auth_data + hashlib.sha256(client_raw).digest()
	if not _verify_signature(device.public_key, device.algorithm, signed, b64u_dec(a.get("signature"))):
		frappe.throw(_("Biometric check failed (signature)."))
	if sign_count and device.sign_count and sign_count <= cint(device.sign_count):
		frappe.log_error(title="Aqiq Pulse: possible cloned passkey", message=f"{user} {device.name}")
		frappe.throw(_("Biometric check failed. Please enrol this phone again."))
	frappe.db.set_value(DOCTYPE, device.name, {"sign_count": sign_count, "last_used": now_datetime()}, update_modified=False)


# --------------------------------------------------------------------------- endpoints


@frappe.whitelist()
def status():
	user = frappe.session.user
	if user == "Guest":
		frappe.throw(_("Please log in"), frappe.AuthenticationError)
	devices = _devices(user)
	return {
		"required": policy_required() or bool(devices),
		"policy": policy_required(),
		"unlocked": is_unlocked(),
		"idle_minutes": _idle_seconds() // 60,
		"devices": [
			{"name": d.name, "device_name": d.device_name, "last_used": str(d.last_used or ""), "added": str(d.creation)[:10], "credential_id": d.credential_id}
			for d in devices
		],
	}


@frappe.whitelist(methods=["POST"])
def register_options():
	user = frappe.session.user
	if user == "Guest":
		frappe.throw(_("Please log in"), frappe.AuthenticationError)
	_origin_url, host = _origin()
	return {
		"challenge": _new_challenge("reg"),
		"rp": {"id": host, "name": "Aqiq Pulse"},
		"user": {"id": b64u_enc(hashlib.sha256(user.encode()).digest()), "name": user, "displayName": frappe.utils.get_fullname(user)},
		"pubKeyCredParams": [{"type": "public-key", "alg": -7}, {"type": "public-key", "alg": -257}],
		"authenticatorSelection": {"authenticatorAttachment": "platform", "userVerification": "required", "residentKey": "discouraged"},
		"excludeCredentials": [{"type": "public-key", "id": d.credential_id} for d in _devices(user)],
		"timeout": 60000,
		"attestation": "none",
	}


@frappe.whitelist(methods=["POST"])
def register(credential, password):
	"""Enrol this phone. Requires the user's ERPNext password."""
	from frappe.utils.password import check_password

	user = frappe.session.user
	if user == "Guest":
		frappe.throw(_("Please log in"), frappe.AuthenticationError)
	try:
		check_password(user, password)
	except frappe.AuthenticationError:
		frappe.clear_last_message()
		frappe.throw(_("That password is not correct."))

	c = json.loads(credential) if isinstance(credential, str) else credential
	_check_client_data(c.get("clientDataJSON"), "webauthn.create", _take_challenge("reg"))
	if cint(c.get("alg")) not in (-7, -257) or not c.get("publicKey") or not c.get("id"):
		frappe.throw(_("This phone's security key type isn't supported."))
	if frappe.db.exists(DOCTYPE, {"credential_id": c["id"]}):
		frappe.throw(_("This phone is already enrolled."))

	frappe.get_doc(
		{
			"doctype": DOCTYPE,
			"user": user,
			"device_name": (c.get("device_name") or _device_label())[:100],
			"credential_id": c["id"],
			"public_key": c["publicKey"],
			"algorithm": cint(c["alg"]),
			"sign_count": 0,
			"enabled": 1,
			"last_used": now_datetime(),
		}
	).insert(ignore_permissions=True)
	_mark_unlocked()
	return {"ok": True}


@frappe.whitelist(methods=["POST"])
def auth_options():
	user = frappe.session.user
	if user == "Guest":
		frappe.throw(_("Please log in"), frappe.AuthenticationError)
	devices = _devices(user)
	_origin_url, host = _origin()
	return {
		"challenge": _new_challenge("auth"),
		"rpId": host,
		"allowCredentials": [{"type": "public-key", "id": d.credential_id} for d in devices],
		"userVerification": "required",
		"timeout": 60000,
		"enrolled": bool(devices),
	}


@frappe.whitelist(methods=["POST"])
def verify(assertion):
	user = frappe.session.user
	if user == "Guest":
		frappe.throw(_("Please log in"), frappe.AuthenticationError)
	a = json.loads(assertion) if isinstance(assertion, str) else assertion
	device = next((d for d in _devices(user) if d.credential_id == a.get("id")), None)
	if not device:
		frappe.throw(_("This phone isn't enrolled for your account."))

	_check_assertion(device, a, _take_challenge("auth"), user)
	_mark_unlocked()
	return {"ok": True}


@frappe.whitelist(methods=["POST"])
def remove_device(name, password):
	"""Remove one of the user's own enrolled phones (password required)."""
	from frappe.utils.password import check_password

	user = frappe.session.user
	try:
		check_password(user, password)
	except frappe.AuthenticationError:
		frappe.clear_last_message()
		frappe.throw(_("That password is not correct."))
	owner = frappe.db.get_value(DOCTYPE, name, "user")
	if owner != user:
		frappe.throw(_("Not your device."), frappe.PermissionError)
	frappe.delete_doc(DOCTYPE, name, ignore_permissions=True)
	return {"ok": True, "required": lock_required(user)}


# --------------------------------------------------------------------------- sign in with fingerprint
# The sign-in screen offers this on a phone that is already enrolled. The phone remembers
# which account it is enrolled for; the server only signs in after verifying a signature
# made by that phone's secure chip after a fingerprint / face check.

from frappe.rate_limiter import rate_limit  # noqa: E402


def _login_device(user, credential_id):
	if not user or not credential_id:
		return None
	if not frappe.db.get_value("User", user, "enabled"):
		return None
	return next((d for d in _devices(user) if d.credential_id == credential_id), None)


@frappe.whitelist(allow_guest=True, methods=["POST"])
@rate_limit(limit=20, seconds=600)
def login_options(user, credential_id):
	device = _login_device(user, credential_id)
	if not device:
		frappe.throw(_("Fingerprint sign-in isn't set up on this phone. Please use your password."))
	ch = b64u_enc(secrets.token_bytes(32))
	frappe.cache.set_value(f"aqiq_bio_ch:login:{user}:{credential_id}", ch, expires_in_sec=CHALLENGE_TTL)
	_origin_url, host = _origin()
	return {"challenge": ch, "rpId": host, "allowCredentials": [{"type": "public-key", "id": credential_id}],
		"userVerification": "required", "timeout": 60000}


@frappe.whitelist(allow_guest=True, methods=["POST"])
@rate_limit(limit=10, seconds=600)
def login_verify(user, assertion):
	a = json.loads(assertion) if isinstance(assertion, str) else assertion
	device = _login_device(user, a.get("id"))
	if not device:
		frappe.throw(_("Fingerprint sign-in isn't set up on this phone. Please use your password."))
	key = f"aqiq_bio_ch:login:{user}:{a.get('id')}"
	ch = frappe.cache.get_value(key)
	frappe.cache.delete_value(key)
	if not ch:
		frappe.throw(_("The request expired. Please try again."))
	_check_assertion(device, a, ch, user)

	frappe.local.login_manager.login_as(user)
	from aqiq_mobile import session

	session.on_session_creation()
	return {"ok": True}
