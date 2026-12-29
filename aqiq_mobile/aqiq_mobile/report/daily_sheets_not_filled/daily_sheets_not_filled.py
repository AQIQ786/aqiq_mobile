from aqiq_mobile.daily_activity import missing_report


def execute(filters=None):
	return missing_report(filters or {})
