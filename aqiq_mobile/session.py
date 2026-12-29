"""Banking-style session expiry for Aqiq Pulse.

Every Aqiq Pulse session must start with a fresh sign-in (password, or fingerprint /
Face ID on an enrolled phone) and ends automatically:

- idle (no taps that reach the server) for longer than  aqiq_session_idle_minutes  (default 5)
- older than                                              aqiq_session_max_minutes  (default 60)
- the app is closed, or left in the background for longer than
  aqiq_background_logout_seconds (default 30) — signalled by the phone, see end().
  While the user is taking a receipt photo or reading a payslip or attachment opened from
  the app, aqiq_document_grace_seconds (default 180) applies instead.

The server enforces the idle and maximum limits on every data request, so they hold even
if the phone is tampered with. When a limit is reached the Frappe session is logged out
and the app is answered with HTTP 401 "SESSION_EXPIRED", which sends it to the sign-in
screen.

Change the limits (optional):
    bench --site <site> set-config aqiq_session_idle_minutes 5
    bench --site <site> set-config aqiq_session_max_minutes 60
    bench --site <site> set-config aqiq_background_logout_seconds 30   (0 = at once)
    bench --site <site> set-config aqiq_document_grace_seconds 180
"""

import time

import frappe
from frappe import _
from frappe.utils import cint

FRESH_LOGIN_SECONDS = 300  # a session must reach the app within 5 minutes of signing in


class SessionExpired(frappe.AuthenticationError):
	http_status_code = 401


def _seconds(key, default):
	"""A site setting in seconds. 0 is a valid value, so only a missing one uses the default."""
	value = frappe.conf.get(key)
	return max(0, cint(default if value in (None, "") else value))


def limits():
	return {
		"idle": max(60, cint(frappe.conf.get("aqiq_session_idle_minutes") or 5) * 60),
		"max": max(300, cint(frappe.conf.get("aqiq_session_max_minutes") or 60) * 60),
		"background": _seconds("aqiq_background_logout_seconds", 30),
		"grace": _seconds("aqiq_document_grace_seconds", 180),
	}


def _sid():
	return frappe.session.sid


def _key(sid=None):
	return f"aqiq_app_sess:{sid or _sid()}"


def on_session_creation(login_manager=None):
	"""hooks.on_session_creation — remember when this login session was created."""
	try:
		frappe.cache.set_value(f"aqiq_app_login:{_sid()}", time.time(), expires_in_sec=86400)
	except Exception:
		pass


def _expire(reason):
	try:
		frappe.cache.delete_value(_key())
		frappe.local.login_manager.logout()
	except Exception:
		pass
	frappe.throw(_("SESSION_EXPIRED"), SessionExpired, title=reason)


def check(touch=True):
	"""Call at the start of every Aqiq Pulse request. Starts the app session on the first
	request after a fresh sign-in; afterwards enforces the idle and maximum limits.
	touch=False checks the limits without counting as activity."""
	if frappe.session.user == "Guest":
		frappe.throw(_("SESSION_EXPIRED"), SessionExpired)
	now = time.time()
	lim = limits()
	data = frappe.cache.get_value(_key())
	if not data:
		login_at = frappe.cache.get_value(f"aqiq_app_login:{_sid()}")
		if not login_at or now - float(login_at) > FRESH_LOGIN_SECONDS:
			# an older session (e.g. from the ERPNext desk in the same browser): sign in again
			_expire("Please sign in")
		data = {"start": now, "last": now}
		# the user has just proved who they are, so the fingerprint lock is satisfied too
		from aqiq_mobile import bio

		bio._mark_unlocked()
	elif now - float(data["last"]) > lim["idle"]:
		_expire("Signed out after inactivity")
	elif now - float(data["start"]) > lim["max"]:
		_expire("Session time limit reached")
	frappe.flags.aqiq_app = True
	if not touch and data["last"] != now:
		return
	data["last"] = now
	frappe.cache.set_value(_key(), data, expires_in_sec=lim["max"] + 120)


def info():
	data = frappe.cache.get_value(_key()) or {}
	lim = limits()
	now = time.time()
	return {
		"idle_seconds": lim["idle"],
		"background_seconds": lim["background"],
		"grace_seconds": lim["grace"],
		"max_seconds": lim["max"],
		"expires_in": int(max(0, lim["max"] - (now - float(data.get("start", now))))),
	}


@frappe.whitelist(methods=["POST"])
def ping():
	"""Keep the session alive (user tapped 'Stay signed in')."""
	check()
	return info()


@frappe.whitelist(allow_guest=True, methods=["POST"])
def end():
	"""Sign out now — called by the app when it is closed or has been in the background
	too long (sent with navigator.sendBeacon, carrying the CSRF token in the form)."""
	if frappe.session.user != "Guest":
		try:
			frappe.cache.delete_value(_key())
			frappe.local.login_manager.logout()
		except Exception:
			pass
	return {"ok": True}
