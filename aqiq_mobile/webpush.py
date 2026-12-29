"""Phone notifications (Web Push) with no extra packages: Frappe already ships cryptography and PyJWT.

Messages are encrypted for the one phone they are sent to (RFC 8291) and signed with this site's
own key (RFC 8292). The key pair is made on the first migrate and kept in "Aqiq Pulse Push Keys".
"""

import base64
import hashlib
import json
import os
import struct
import time
from urllib.parse import urlparse

import frappe
import jwt
import requests
from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import ec
from cryptography.hazmat.primitives.ciphers.aead import AESGCM
from cryptography.hazmat.primitives.kdf.hkdf import HKDF

KEYS = "Aqiq Pulse Push Keys"
DEVICE = "Aqiq Pulse Push Device"
# the server only ever posts to the browsers' own push services
HOSTS = ("fcm.googleapis.com", "push.services.mozilla.com", "push.apple.com", "notify.windows.com")


def b64(data):
	return base64.urlsafe_b64encode(data).rstrip(b"=").decode()


def unb64(text):
	return base64.urlsafe_b64decode(text + "=" * (-len(text) % 4))


def allowed_endpoint(url):
	try:
		p = urlparse(url)
		return p.scheme == "https" and p.port in (None, 443) and any(p.hostname == h or (p.hostname or "").endswith("." + h) for h in HOSTS)
	except ValueError:
		return False


def _raw(public_key):
	return public_key.public_bytes(serialization.Encoding.X962, serialization.PublicFormat.UncompressedPoint)


def ensure_keys():
	doc = frappe.get_single(KEYS)
	if doc.public_key:
		return
	key = ec.generate_private_key(ec.SECP256R1())
	doc.public_key = b64(_raw(key.public_key()))
	doc.private_key = key.private_bytes(
		serialization.Encoding.PEM, serialization.PrivateFormat.PKCS8, serialization.NoEncryption()
	).decode()
	doc.save(ignore_permissions=True)


def public_key():
	return frappe.db.get_single_value(KEYS, "public_key") or ""


def encrypt(payload, p256dh, auth, sender=None, salt=None):
	"""aes128gcm body for one phone."""
	theirs_raw, secret = unb64(p256dh), unb64(auth)
	theirs = ec.EllipticCurvePublicKey.from_encoded_point(ec.SECP256R1(), theirs_raw)
	sender = sender or ec.generate_private_key(ec.SECP256R1())
	mine_raw, salt = _raw(sender.public_key()), salt or os.urandom(16)
	hkdf = lambda ikm, s, info, n: HKDF(hashes.SHA256(), n, s, info).derive(ikm)
	ikm = hkdf(sender.exchange(ec.ECDH(), theirs), secret, b"WebPush: info\0" + theirs_raw + mine_raw, 32)
	key = hkdf(ikm, salt, b"Content-Encoding: aes128gcm\0", 16)
	nonce = hkdf(ikm, salt, b"Content-Encoding: nonce\0", 12)
	return salt + struct.pack("!IB", 4096, len(mine_raw)) + mine_raw + AESGCM(key).encrypt(nonce, payload + b"\x02", None)


def _authorization(endpoint):
	from frappe.utils.password import get_decrypted_password

	p = urlparse(endpoint)
	token = jwt.encode(
		{"aud": f"{p.scheme}://{p.netloc}", "exp": int(time.time()) + 12 * 3600, "sub": frappe.utils.get_url()},
		get_decrypted_password(KEYS, KEYS, "private_key"), algorithm="ES256",
	)
	return f"vapid t={token}, k={public_key()}"


def send(user, title, body, url, tag, count=None):
	"""Notify every phone this user has switched alerts on for. Never raises."""
	data = json.dumps({"title": title, "body": body, "url": url, "tag": tag, "count": count}).encode()
	for d in frappe.get_all(DEVICE, filters={"user": user}, fields=["name", "endpoint", "p256dh", "auth"]):
		try:
			r = requests.post(
				d.endpoint, data=encrypt(data, d.p256dh, d.auth), timeout=10, allow_redirects=False,
				headers={"Authorization": _authorization(d.endpoint), "Content-Encoding": "aes128gcm", "Content-Type": "application/octet-stream",
					"TTL": "86400", "Urgency": "high", "Topic": b64(hashlib.sha256(tag.encode()).digest())[:32]},
			)
			if r.status_code in (404, 410):  # the app was removed or alerts were switched off on that phone
				frappe.delete_doc(DEVICE, d.name, ignore_permissions=True, force=True)
			elif r.status_code >= 400:
				frappe.log_error(title="Aqiq Pulse: phone alert not accepted", message=f"{r.status_code} {urlparse(d.endpoint).hostname}\n{r.text[:500]}")
		except Exception:
			frappe.log_error(title="Aqiq Pulse: phone alert failed")
