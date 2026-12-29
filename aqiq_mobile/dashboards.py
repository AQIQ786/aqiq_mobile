"""Show Aqiq Pulse visits under Connections on the Lead and Customer pages in ERPNext."""

from frappe import _

VISIT = "Aqiq Pulse Visit"


def _add_visits(data, doctype):
	data.setdefault("non_standard_fieldnames", {})[VISIT] = "party"
	data.setdefault("dynamic_links", {})["party"] = [doctype, "party_type"]
	groups = data.setdefault("transactions", [])
	if not any(VISIT in g.get("items", []) for g in groups):
		groups.append({"label": _("Visits"), "items": [VISIT]})
	return data


def lead(data):
	return _add_visits(data, "Lead")


def customer(data):
	return _add_visits(data, "Customer")
