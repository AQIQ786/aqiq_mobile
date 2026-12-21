
## Session security (banking-style), v3.0

Every Aqiq Pulse session starts with a fresh sign-in (password, or fingerprint / Face ID on a
phone that has been set up) and ends automatically:

| When | What happens |
|---|---|
| App closed / swiped away | Signed out immediately |
| Left in the background longer than 30 s | Signed out; sign in again on return |
| No use for 5 min | 30-second "Still there?" warning, then signed out |
| Session older than 60 min | Signed out |

The server enforces the idle and maximum limits on every request (`aqiq_mobile/session.py`),
so they hold even if the phone is tampered with. An existing ERPNext desk session in the same
browser is not accepted by the app — users must sign in to the app itself.

Change the limits (optional):

    bench --site <site> set-config aqiq_session_idle_minutes 5
    bench --site <site> set-config aqiq_session_max_minutes 60
    bench --site <site> set-config aqiq_background_logout_seconds 30

Fingerprint / Face ID sign-in appears on the sign-in screen of any phone that was set up under
Me → Security. If two-factor authentication is switched on for a user, the password sign-in
hands over to the standard ERPNext login page for the code.
