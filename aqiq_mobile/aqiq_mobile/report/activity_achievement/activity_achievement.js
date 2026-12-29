frappe.query_reports["Activity Achievement"] = {
	filters: [
		{ fieldname: "period", label: __("Show"), fieldtype: "Select", options: ["Day", "Month"], default: "Month", reqd: 1 },
		{ fieldname: "date", label: __("Date (or any day in the month)"), fieldtype: "Date", default: frappe.datetime.get_today(), reqd: 1 },
		{ fieldname: "department", label: __("Department"), fieldtype: "Link", options: "Department" },
		{ fieldname: "employee", label: __("Employee"), fieldtype: "Link", options: "Employee" },
	],
	formatter(value, row, column, data, default_formatter) {
		const out = default_formatter(value, row, column, data);
		if (["target", "done"].includes(column.fieldname) && value != null) return `<div style="text-align:right">${format_number(value, null, Number.isInteger(flt(value)) ? 0 : 2)}</div>`;
		if (column.fieldname !== "achieved" || !data || !data.target) return out;
		const c = value >= 100 ? "green" : value >= 50 ? "orange" : "red";
		return `<b style="color:var(--${c}-600)">${Math.round(value)}%</b>`;
	},
};
