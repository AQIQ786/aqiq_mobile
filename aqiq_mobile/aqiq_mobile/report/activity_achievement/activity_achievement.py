from aqiq_mobile.daily_activity import achievement_report


def execute(filters=None):
	return achievement_report(filters or {})
