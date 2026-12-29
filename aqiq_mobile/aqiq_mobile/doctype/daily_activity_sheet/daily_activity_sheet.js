const DA = "aqiq_mobile.daily_activity.";
frappe.ui.form.on("Daily Activity Sheet", {
	setup(frm) {
		frm.set_query("activity", "items", () => ({ query: DA + "activity_query", filters: { department: frm.doc.department || "" } }));
	},
	refresh(frm) {
		frm.toggle_display("results", false); // shown as bars on screen, as a table in print
		frm.trigger("draw");
		if (frm.doc.docstatus !== 0) return;
		// staff fill in their own sheet; HR may choose someone else
		frm.set_df_property("employee", "read_only", frappe.user.has_role(["HR Manager", "System Manager"]) ? 0 : 1);
		if (frm.is_new() && !frm.doc.employee) {
			frappe.call(DA + "my_employee").then((r) => {
				const me = r.message || {};
				if (me.today && !frm.doc.amended_from) {
					frappe.show_alert({ message: __("Today's sheet is already started, so here it is."), indicator: "blue" });
					frappe.set_route("Form", "Daily Activity Sheet", me.today);
				} else if (me.employee) frm.set_value("employee", me.employee);
				else frm.set_intro(__("Your user isn't linked to an employee yet. Ask HR to set it."), "orange");
			});
		} else frm.trigger("preview");
	},
	employee(frm) { frm.trigger("preview"); },
	activity_date(frm) { frm.trigger("preview"); },
	preview(frm) {
		if (frm.doc.docstatus !== 0 || !frm.doc.employee || !frm.doc.activity_date) { frm.trigger("draw"); return; }
		clearTimeout(frm.da_timer);
		frm.da_timer = setTimeout(() => {
			const items = (frm.doc.items || []).filter((d) => d.activity).map((d) => ({ activity: d.activity, quantity: d.quantity }));
			frappe.call({ method: DA + "preview", args: { employee: frm.doc.employee, date: frm.doc.activity_date, items, sheet: frm.is_new() ? "" : frm.doc.name } })
				.then((r) => { frm.da_live = r.message || []; frm.trigger("draw"); });
		}, 300);
	},
	draw(frm) {
		const rows = frm.doc.docstatus === 0 ? frm.da_live || frm.doc.results || [] : frm.doc.results || [];
		const num = (v) => format_number(v, null, Number.isInteger(flt(v)) ? 0 : 2);
		frm.fields_dict.progress.$wrapper.html(rows.length ? rows.map((r) => {
			const p = Math.round(flt(r.achieved)), c = p >= 100 ? "green" : p >= 50 ? "orange" : "red";
			return `<div style="margin-bottom:14px"><div style="display:flex;justify-content:space-between;gap:12px;margin-bottom:5px"><span><b>${frappe.utils.escape_html(r.activity)}</b> <span class="text-muted">${r.per === "Month" ? __("this month") : __("today")}</span></span><span>${num(r.done)} ${__("of")} ${num(r.target)} &nbsp;<b style="color:var(--${c}-600)">${p}%</b></span></div>
				<div style="height:8px;border-radius:5px;background:var(--gray-200);overflow:hidden"><div style="height:100%;width:${Math.min(100, p)}%;background:var(--${c}-500)"></div></div></div>`;
		}).join("") : `<p class="text-muted">${__("No targets are set for you.")}</p>`);
	},
});
frappe.ui.form.on("Daily Activity Item", {
	activity(frm, cdt, cdn) {
		const row = locals[cdt][cdn];
		if (!row.activity) return;
		frappe.db.get_value("Staff Activity", row.activity, "unit").then((r) => {
			if (r.message && r.message.unit === "Amount" && flt(row.quantity) === 1) frappe.model.set_value(cdt, cdn, "quantity", 0); // an amount must be typed
			frm.trigger("preview");
		});
	},
	quantity(frm) { frm.trigger("preview"); },
	items_remove(frm) { frm.trigger("preview"); },
});
