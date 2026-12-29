"""Baraza: team chat inside Aqiq Pulse. Raven keeps the messages, groups and access rules; this module is
the phone's door to them, so the same conversations show on Raven's own screen on a computer.

Everything here does nothing, quietly, on a site without Raven.
"""

import base64
import json
import mimetypes
from html import unescape

import frappe
from frappe import _
from frappe.utils import cint, get_datetime, get_fullname, strip_html

from aqiq_mobile.bio import guard as _guard

ROLE = "Raven User"
CHANNEL, MEMBER, MESSAGE = "Raven Channel", "Raven Channel Member", "Raven Message"
STORE = "aqiq_chat_groups"
SHAREABLE = ("Customer", "Lead", "Quotation", "Sales Order", "Sales Invoice", "Delivery Note", "Purchase Invoice", "Payment Entry")
MAX_FILE = 10 * 1024 * 1024
MAX_TEXT = 5000


def installed():
	return "raven" in frappe.get_installed_apps()


def allowed(user=None):
	return installed() and ROLE in frappe.get_roles(user)


def title():
	return frappe.conf.get("aqiq_chat_name") or "Baraza"


def _enter(touch=True):
	if touch:
		_guard()
	else:
		from aqiq_mobile import session

		session.check(touch=False)
	if not allowed():
		frappe.throw(_("Team chat isn't switched on for you yet. Ask your administrator."), frappe.PermissionError)


def _channel(channel):
	"""The channel, if this person is a member of it."""
	doc = frappe.db.get_value(
		CHANNEL, channel, ["name", "channel_name", "is_direct_message", "is_self_message", "is_thread", "is_archived", "dm_user_1", "dm_user_2", "channel_description"], as_dict=True
	)
	if not doc or doc.is_thread or not frappe.db.exists(MEMBER, {"channel_id": channel, "user_id": frappe.session.user}):
		frappe.throw(_("You're not in this conversation."), frappe.PermissionError)
	return doc


def _people(users):
	return {
		u.name: u for u in frappe.get_all("Raven User", filters={"name": ["in", list(users) or [""]]}, fields=["name", "full_name", "user_image", "enabled"])
	}


def _group_title(name):
	text = (name or "").replace("-", " ").strip()
	return text[:1].upper() + text[1:]


def _plain(html):
	"""Raven keeps messages as HTML. The phone shows plain text, with line breaks kept."""
	if not html:
		return ""
	for tag in ("</p>", "<br>", "<br/>", "<br />", "</li>", "</div>"):
		html = html.replace(tag, "\n" + tag)
	return unescape(strip_html(html)).replace("\xa0", " ").strip()  # the phone escapes it again when showing it


# --------------------------------------------------------------------------- reading
def _unread():
	from raven.api.raven_message import get_unread_count_for_channels

	return {r["name"]: cint(r["unread_count"]) for r in get_unread_count_for_channels()}


def waiting():
	"""(how many unread, who from): names only, for the badge and the card on Home. Never fails the caller."""
	try:
		counts = _unread() if allowed() else {}
		if not counts:
			return 0, []
		me, names = frappe.session.user, []
		for c in frappe.get_all(CHANNEL, filters={"name": ["in", list(counts)]}, fields=["channel_name", "is_direct_message", "dm_user_1", "dm_user_2"], order_by="last_message_timestamp desc", limit=2):
			names.append(get_fullname(c.dm_user_2 if c.dm_user_1 == me else c.dm_user_1).split(" ")[0] if c.is_direct_message else _group_title(c.channel_name))
		return sum(counts.values()), names
	except Exception:
		return 0, []


@frappe.whitelist()
def inbox():
	"""Every conversation this person is in, newest first, then colleagues they haven't written to yet."""
	_enter(touch=False)
	me = frappe.session.user
	mine = frappe.get_all(MEMBER, filters={"user_id": me}, pluck="channel_id")
	rows = frappe.get_all(
		CHANNEL, filters={"name": ["in", mine or [""]], "is_archived": 0, "is_thread": 0, "is_self_message": 0},
		fields=["name", "channel_name", "is_direct_message", "dm_user_1", "dm_user_2", "last_message_timestamp", "last_message_details"], limit_page_length=0,
	)
	everyone = {
		u.name: u for u in frappe.get_all("Raven User", filters={"enabled": 1, "type": "User"}, fields=["name", "user", "full_name", "user_image"], limit_page_length=0)
		if u.user not in ("Administrator", "Guest")
	}
	active = set(frappe.get_all("User", filters={"name": ["in", [u.user for u in everyone.values()] or [""]], "enabled": 1}, pluck="name"))
	jobs = dict(frappe.get_all("Employee", filters={"user_id": ["in", list(active) or [""]], "status": "Active"}, fields=["user_id", "designation"], as_list=True))
	unread, talks, met = _unread(), [], {me}
	for r in rows:
		peer = None
		if r.is_direct_message:
			peer = r.dm_user_2 if r.dm_user_1 == me else r.dm_user_1
			met.add(peer)
		who = everyone.get(peer)
		if peer and not r.last_message_timestamp and who:
			met.discard(peer)  # opened once but nothing was ever said: list the person instead
			continue
		last = {}
		try:
			last = json.loads(r.last_message_details or "{}") or {}
		except ValueError:
			pass
		kind = last.get("message_type")
		text = {"Image": _("Photo"), "Voice": _("Voice note"), "Poll": _("Poll"), "Location": _("Location"), "Contact": _("Contact")}.get(kind) or _plain(last.get("content"))[:90]
		owner = last.get("owner")
		if text and not r.is_direct_message and owner:
			text = f"{_('You') if owner == me else (get_fullname(owner) or '').split(' ')[0]}: {text}"
		elif text and owner == me:
			text = f"{_('You')}: {text}"
		talks.append({
			"id": r.name, "title": (who.full_name if who else get_fullname(peer)) if peer else _group_title(r.channel_name), "group": not peer,
			"image": who.user_image if who else None, "last": text, "when": str(r.last_message_timestamp or ""), "unread": unread.get(r.name, 0),
		})
	talks.sort(key=lambda t: t["when"], reverse=True)
	people = [{"user": u.user, "title": u.full_name, "image": u.user_image, "job": jobs.get(u.user) or ""} for u in everyone.values() if u.user in active and u.user not in met]
	people.sort(key=lambda p: (p["title"] or "").lower())
	return {"talks": talks, "people": people, "unread": sum(t["unread"] for t in talks)}


@frappe.whitelist()
def messages(channel, before=None, seen=1):
	"""The latest messages of a conversation, or the ones before a given message. Oldest first."""
	_enter(touch=False)
	ch = _channel(channel)
	filters = {"channel_id": channel}
	if before:
		at = frappe.db.get_value(MESSAGE, {"name": before, "channel_id": channel}, "creation")
		if not at:
			return {"rows": [], "more": False}
		filters["creation"] = ["<", at]
	size = 40
	rows = frappe.get_all(
		MESSAGE, filters=filters, order_by="creation desc, name desc", limit=size + 1,
		fields=["name", "owner", "creation", "text", "content", "message_type", "file", "is_reply", "replied_message_details", "link_doctype", "link_document", "is_edited", "is_bot_message", "bot", "is_thread"],
	)
	more, rows = len(rows) > size, rows[:size][::-1]
	me = frappe.session.user
	names = _people({r.bot if r.is_bot_message and r.bot else r.owner for r in rows})
	out = []
	for r in rows:
		by = r.bot if r.is_bot_message and r.bot else r.owner
		who = names.get(by)
		quote = None
		if r.is_reply and r.replied_message_details:
			try:
				q = json.loads(r.replied_message_details)
				quote = {"who": _("You") if q.get("owner") == me else get_fullname(q.get("owner")), "text": _plain(q.get("content") or q.get("text"))[:120] or _(q.get("message_type") or "")}
			except ValueError:
				pass
		text = _plain(r.text) if r.text else (r.content or "" if r.message_type in ("System", "Contact") else "")
		out.append({
			"id": r.name, "mine": by == me, "who": who.full_name if who else get_fullname(by), "at": str(r.creation), "type": r.message_type, "text": text,
			"file": r.file, "file_name": (r.file or "").split("/")[-1].split("?")[0] if r.file else None, "quote": quote, "edited": cint(r.is_edited), "thread": cint(r.is_thread),
			"doc": {"doctype": r.link_doctype, "name": r.link_document} if r.link_doctype and r.link_document else None,
		})
	if cint(seen) and not before and rows:
		_mark_seen(channel, rows[-1].creation)
	peer = None
	if ch.is_direct_message:
		peer = ch.dm_user_2 if ch.dm_user_1 == me else ch.dm_user_1
	return {
		"rows": out, "more": more, "group": not peer, "title": get_fullname(peer) if peer else _group_title(ch.channel_name), "archived": cint(ch.is_archived),
		"members": frappe.db.count(MEMBER, {"channel_id": channel, "user_id": ["!=", "Administrator"]}),
	}


def _mark_seen(channel, upto):
	"""Move this person's read mark forward, only when there is something new, so a refresh writes nothing."""
	last = frappe.db.get_value(MEMBER, {"channel_id": channel, "user_id": frappe.session.user}, "last_visit")
	if last and get_datetime(last) >= get_datetime(upto):
		return
	from raven.utils import track_channel_visit

	track_channel_visit(channel_id=channel, last_visit=upto, publish_event_for_user=True)
	frappe.db.commit()  # a GET: nothing else would save it


@frappe.whitelist()
def members(channel):
	_enter()
	_channel(channel)
	rows = frappe.get_all(MEMBER, filters={"channel_id": channel}, fields=["user_id", "is_admin"], limit_page_length=0)
	who = _people({r.user_id for r in rows})
	return sorted(
		({"user": r.user_id, "title": who[r.user_id].full_name if r.user_id in who else get_fullname(r.user_id), "me": r.user_id == frappe.session.user} for r in rows if r.user_id != "Administrator"),
		key=lambda r: (r["title"] or "").lower(),
	)


# --------------------------------------------------------------------------- writing
@frappe.whitelist(methods=["POST"])
def start(user):
	"""Open the one-to-one conversation with a colleague, making it if this is the first time."""
	_enter()
	if user == frappe.session.user or not allowed(user) or not cint(frappe.db.get_value("User", user, "enabled")):
		frappe.throw(_("This person can't be reached on team chat."))
	from raven.api.raven_channel import create_direct_message_channel

	return {"id": create_direct_message_channel(user)}


def _new(channel, kind="Text", text="", reply_to=None):
	ch = _channel(channel)
	if ch.is_archived:
		frappe.throw(_("This conversation is closed."))
	text = (text or "").strip()
	if len(text) > MAX_TEXT:
		frappe.throw(_("That message is too long. Please send it in parts."))
	doc = frappe.new_doc(MESSAGE)
	doc.channel_id, doc.message_type = channel, kind
	if text:
		doc.text = "".join(f"<p>{frappe.utils.escape_html(line) or '<br>'}</p>" for line in text.split("\n"))
	if reply_to and frappe.db.get_value(MESSAGE, reply_to, "channel_id") == channel:
		doc.is_reply, doc.linked_message = 1, reply_to
	return doc


@frappe.whitelist(methods=["POST"])
def send(channel, text, reply_to=None):
	_enter()
	if not (text or "").strip():
		frappe.throw(_("Write a message first."))
	return {"id": _new(channel, "Text", text, reply_to).insert().name}


@frappe.whitelist(methods=["POST"])
def send_file(channel, file_name, file_data, text=None, reply_to=None):
	"""A photo or a file, with an optional line of text. The file is private: only the conversation's members can open it."""
	_enter()
	raw = file_data.split(",", 1)[1] if "," in (file_data or "")[:100] else file_data
	try:
		content = base64.b64decode(raw or "", validate=True)
	except ValueError:
		frappe.throw(_("The file couldn't be read. Please try again."))
	if not content:
		frappe.throw(_("The file is empty."))
	if len(content) > MAX_FILE:
		frappe.throw(_("The file is too large (max 10 MB)."))
	file_name = (file_name or "photo.jpg").replace("/", "-").replace("\\", "-")[-120:]
	photo = (mimetypes.guess_type(file_name)[0] or "") in ("image/jpeg", "image/png", "image/webp", "image/gif")
	doc = _new(channel, "File", text, reply_to)
	if not doc.text:
		doc.content = file_name
	doc.insert()
	f = frappe.get_doc({
		"doctype": "File", "file_name": file_name, "attached_to_doctype": MESSAGE, "attached_to_name": doc.name, "attached_to_field": "file", "is_private": 1, "content": content,
	}).insert()
	doc.reload()
	doc.file = f.file_url
	if photo:
		doc.message_type = "Image"
		size = _image_size(content)
		if size:
			w, h = size
			scale = min(1, 480 / w, 384 / h)
			doc.image_width, doc.image_height, doc.thumbnail_width, doc.thumbnail_height = str(w), str(h), str(int(w * scale)), str(int(h * scale))
	doc.save()
	return {"id": doc.name}


def _image_size(content):
	import io

	from PIL import Image

	try:
		return Image.open(io.BytesIO(content)).size
	except Exception:
		return None


@frappe.whitelist(methods=["POST"])
def share(channel, doctype, name, text=None):
	"""Send a document to a conversation. Others see its number, and can open it only if their own role allows it."""
	_enter()
	if doctype not in SHAREABLE:
		frappe.throw(_("This can't be shared to team chat."))
	frappe.get_doc(doctype, name).check_permission("read")
	doc = _new(channel, "Text", text or f"{_(doctype)} {name}")
	doc.link_doctype, doc.link_document = doctype, name
	return {"id": doc.insert().name}


@frappe.whitelist(methods=["POST"])
def remove(message):
	"""Delete one's own message, for everyone."""
	_enter()
	if frappe.db.get_value(MESSAGE, message, "owner") != frappe.session.user:
		frappe.throw(_("You can delete only your own messages."), frappe.PermissionError)
	frappe.delete_doc(MESSAGE, message)
	return {"ok": 1}


# --------------------------------------------------------------------------- phone alerts
def on_message(doc, method=None):
	"""doc_events hook. Works for messages from the phone and from the computer."""
	f = frappe.flags
	if doc.message_type == "System" or doc.flags.get("send_silently") or f.in_install or f.in_migrate or f.in_patch or f.in_import:
		return
	try:
		frappe.enqueue("aqiq_mobile.chat.alert", queue="short", enqueue_after_commit=True, message=doc.name)
	except Exception:
		frappe.log_error(title="Aqiq Pulse: chat alert not queued")


def alert(message):
	"""Tell the other members' phones who wrote and where. Never what was said."""
	from aqiq_mobile import webpush

	m = frappe.db.get_value(MESSAGE, message, ["owner", "channel_id", "is_bot_message", "bot"], as_dict=True)
	ch = m and frappe.db.get_value(CHANNEL, m.channel_id, ["channel_name", "is_direct_message", "is_thread", "is_archived"], as_dict=True)
	if not ch or ch.is_thread or ch.is_archived:
		return
	who = frappe.db.get_value("Raven User", m.bot, "full_name") if m.is_bot_message and m.bot else get_fullname(m.owner)
	muted = frappe.get_meta(MEMBER).has_field("muted")
	filters = {"channel_id": m.channel_id, "allow_notifications": 1, "user_id": ["!=", m.owner], **({"muted": 0} if muted else {})}
	for user in frappe.get_all(MEMBER, filters=filters, pluck="user_id"):
		if allowed(user):
			body = _("Sent you a message") if ch.is_direct_message else _("New message in {0}").format(_group_title(ch.channel_name))
			webpush.send(user, who, body, f"/m#/chat/{m.channel_id}", f"chat-{m.channel_id}")


# --------------------------------------------------------------------------- groups made from the employee list
def _store(value=None):
	if value is None:
		return json.loads(frappe.db.get_default(STORE) or "{}")
	frappe.db.set_default(STORE, json.dumps(value))


def _staff():
	rows = frappe.get_all("Employee", filters={"status": "Active", "user_id": ["is", "set"]}, fields=["name", "user_id", "department"], limit_page_length=0)
	on = set(frappe.get_all("User", filters={"name": ["in", [r.user_id for r in rows] or [""]], "enabled": 1, "user_type": "System User"}, pluck="name"))
	return [r for r in rows if r.user_id in on]


def _join(channel, workspace, user, admin=False):
	if not frappe.db.exists("Raven User", {"user": user}):
		return
	if not frappe.db.exists("Raven Workspace Member", {"workspace": workspace, "user": user}):
		frappe.get_doc({"doctype": "Raven Workspace Member", "workspace": workspace, "user": user}).insert(ignore_permissions=True)
	if not frappe.db.exists(MEMBER, {"channel_id": channel, "user_id": user}):
		m = frappe.get_doc({"doctype": MEMBER, "channel_id": channel, "user_id": user, "is_admin": cint(admin)})
		m.flags.ignore_system_message = True
		m.insert(ignore_permissions=True)


def _leave(channel, user):
	for name in frappe.get_all(MEMBER, filters={"channel_id": channel, "user_id": user}, pluck="name"):
		frappe.delete_doc(MEMBER, name, ignore_permissions=True, force=True)


def _group(store, key, label, about, workspace):
	"""The channel for a group, made the first time only. One that was archived or deleted is left that way."""
	if key in store["groups"]:
		ch = store["groups"][key]
		return ch if frappe.db.get_value(CHANNEL, ch, "is_archived") == 0 else None
	taken = frappe.db.get_value(CHANNEL, {"workspace": workspace, "channel_name": label.strip().lower().replace(" ", "-")})
	if not taken:
		doc = frappe.get_doc({"doctype": CHANNEL, "channel_name": label, "type": "Private", "workspace": workspace, "channel_description": about})
		taken = doc.insert(ignore_permissions=True).name
	store["groups"][key] = taken
	return taken


def setup_groups():
	"""One group with every employee, and one per department that has at least two. Safe to run again."""
	if not installed() or not frappe.db.exists("Role", ROLE) or cint(frappe.conf.get("aqiq_chat_manual_groups")):
		return
	staff = _staff()
	if not staff:
		return
	me = frappe.session.user
	try:
		frappe.set_user("Administrator")
		store = _store()
		store.setdefault("groups", {})
		given = set(store.setdefault("given", []))
		from raven.api.raven_users import add_users_to_raven

		# access is given once: if an administrator takes the role away later, it stays away
		for user in sorted({r.user_id for r in staff} - given):
			if ROLE not in frappe.get_roles(user):
				add_users_to_raven([user])
			given.add(user)
		store["given"] = sorted(given)
		if not store.get("workspace") or not frappe.db.exists("Raven Workspace", store["workspace"]):
			name = frappe.db.get_single_value("Global Defaults", "default_company") or "Team"
			if not frappe.db.exists("Raven Workspace", name):
				frappe.get_doc({"doctype": "Raven Workspace", "workspace_name": name, "type": "Private"}).insert(ignore_permissions=True)
			store["workspace"] = name
		ws = store["workspace"]
		heads = {u for u in frappe.get_all("Has Role", filters={"role": "System Manager", "parenttype": "User"}, pluck="parent")}
		everyone = _group(store, "everyone", "Everyone", "All employees", ws)
		by_dept = {}
		for r in staff:
			if ROLE not in frappe.get_roles(r.user_id):
				continue
			if everyone:
				_join(everyone, ws, r.user_id, r.user_id in heads)
			if r.department:
				by_dept.setdefault(r.department, []).append(r.user_id)
		for dept, users in by_dept.items():
			if len(users) < 2 and f"dept:{dept}" not in store["groups"]:
				continue
			label = frappe.db.get_value("Department", dept, "department_name") or dept
			ch = _group(store, f"dept:{dept}", label, f"Everyone in {label}", ws)
			for user in users if ch else []:
				_join(ch, ws, user, user in heads)
		_store(store)
	finally:
		frappe.set_user(me)


def on_employee(doc, method=None):
	"""New staff join their groups, movers change department group, leavers are taken out."""
	f = frappe.flags
	if f.in_install or f.in_migrate or f.in_patch or f.in_import or not installed():
		return
	before = doc.get_doc_before_save()
	if before and all(before.get(k) == doc.get(k) for k in ("status", "user_id", "department")):
		return
	try:
		frappe.enqueue(
			"aqiq_mobile.chat.sync_employee", queue="short", enqueue_after_commit=True, status=doc.status, user=doc.user_id, department=doc.department,
			old_user=before.user_id if before else None, old_department=before.department if before else None,
		)
	except Exception:
		frappe.log_error(title="Aqiq Pulse: chat groups not updated")


def sync_employee(status, user, department, old_user=None, old_department=None):
	me = frappe.session.user
	try:
		frappe.set_user("Administrator")
		groups = _store().get("groups", {})
		gone = {old_user} if old_user and old_user != user else set()
		if status != "Active" and user:
			gone.add(user)
		for u in gone:
			if frappe.db.exists("Employee", {"user_id": u, "status": "Active"}):
				continue
			for ch in groups.values():
				_leave(ch, u)
		if user and user not in gone and old_department and old_department != department and f"dept:{old_department}" in groups:
			_leave(groups[f"dept:{old_department}"], user)
		setup_groups()
	except Exception:
		frappe.log_error(title="Aqiq Pulse: chat groups not updated")
	finally:
		frappe.set_user(me)
