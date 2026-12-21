# Aqiq Pulse

*Aqiq Solutions on the go, with **Jawhar**, the built-in AI assistant.*

A phone app for ERPNext (v15/v16), served from your own ERPNext site at **/m**.
It installs on Android and iPhone straight from the browser, with no app store needed.
Each person sees only what their ERPNext roles allow, and **everything they create is a draft**.
Nothing posts to the books without going through your normal approval.

| Section | Who sees it | What they can do |
|---|---|---|
| **Home / Directors' dashboard** | System Manager, Accounts Manager | Cash & bank by account, revenue and expenses (today / month), VAT owed, money owed by customers, orders still to invoice, approvals waiting |
| **Expenses** | Purchase User/Manager, Accounts User/Manager | Snap a receipt → draft Purchase Invoice (supplier, item, amount, VAT-inclusive switch, paid-from account, reference); list of their own expenses with status |
| **Approvals** | Anyone with workflow actions | Every document waiting for *their* action in any active workflow (e.g. Purchase Invoice Approval): see amount, items and attachments, then Approve / Review / Reject |
| **Me (HR self-service)** | Any user linked to an active Employee | Check in / out (with location), leave balances, apply for leave, payslip PDFs, request a salary advance |
| **Sales** | Sales User/Manager, Accounts User/Manager | Customer list with amounts owed, customer page (invoices, orders, payments), new Quotation / Sales Order (draft), record a receipt with a photo of the cheque (draft Payment Entry, optionally matched to an invoice) |

## Install (on the ERPNext server)

Run these from the `frappe-bench` folder:

```bash
bench get-app /path/to/aqiq_mobile          # or a git URL once you push it
bench --site aqiqsolutions.aqiq.net install-app aqiq_mobile
bench build --app aqiq_mobile
bench --site aqiqsolutions.aqiq.net migrate      # creates the Aqiq Pulse Device table and Jawhar role
bench --site aqiqsolutions.aqiq.net clear-cache
bench restart        # or: sudo supervisorctl restart all
```

Open **https://aqiqsolutions.aqiq.net/m** on a phone and log in with your normal ERPNext user.
An **Aqiq Pulse (mobile)** link also appears in the user menu in ERPNext desk.

Try it on a test site first if you have one.

### Install the app icon on phones
- **Android (Chrome):** open `/m`, then tap **Install** on the banner on Home, or use ⋮ → *Install app*.
- **iPhone (Safari):** open `/m`, tap **Share** → *Add to Home Screen*.

The app then opens full-screen from the home screen with the Aqiq icon.

## Jawhar: the AI assistant

The glowing button at the bottom right opens **Jawhar**. Users can **type, speak (microphone), or snap a receipt**, for example:
- "How much cash do we have?"
- "What's waiting for my approval?"
- "Record KES 650 transport paid from petty cash"
- "Approve the Donut Factory invoice"
- "Apply for leave on 23–24 December"
- "Who owes us money?"

**Who can use it**

Access is by role. Installing the app creates the role **Jawhar AI User**.
- Users with **Jawhar AI User** see the Jawhar button and can use it.
- **System Managers** always have access, so they can set it up and support others.
- Everyone else doesn't see the button, and the server refuses their messages.

To give someone access, open **User** in ERPNext, go to **Roles**, tick **Jawhar AI User** and save. To take access away, untick it. It takes effect the next time they open the app.

The role only decides who can *talk to* Jawhar. What Jawhar can then show or do is still limited by that user's other roles. For example, a Jawhar user without Accounts Manager can't see the directors' figures, and one without Purchase Manager can't approve.

**How it stays safe**
- Jawhar runs on your ERPNext server and calls Claude (Anthropic). Every look-up and action runs **as the logged-in user**, so it sees only what their roles allow.
- **Nothing is created or changed until the user taps Confirm** on a summary card. Even then, documents are drafts or go through the normal workflow.
- Every confirmed action leaves a comment on the document: "Created/updated from Aqiq Pulse by … using the Jawhar AI assistant".
- The API key is stored only on the server. There's a per-user hourly limit, 60 messages by default.

**Switching it on** (this needs an Anthropic API key. It's pay-as-you-go and separate from any Claude.ai subscription.)
1. Create a key at **console.anthropic.com**, and set a monthly spend limit there.
2. On the server:
   ```bash
   bench --site aqiqsolutions.aqiq.net set-config anthropic_api_key "sk-ant-..."
   # optional:
   bench --site aqiqsolutions.aqiq.net set-config aqiq_ai_model "claude-sonnet-5-5"
   bench --site aqiqsolutions.aqiq.net set-config aqiq_ai_hourly_limit 60
   bench restart
   ```
Until a key is set, only System Managers see the button. It then shows these setup steps instead of answering.
After the key is set, give the **Jawhar AI User** role to each person who should use it.

Voice input uses the phone's own speech recognition, which works best in Chrome on Android. Receipt photos are read by Claude and attached to the draft invoice when the user confirms.

## Fingerprint / Face ID lock

Each user can lock Aqiq Pulse with their phone's fingerprint or face unlock. It uses the phone's built-in passkey standard (WebAuthn).

- **To turn it on:** tap the profile picture, then **Turn on for this phone**, and confirm the ERPNext password once.
- **What's stored:** the phone creates a key inside its secure chip. The server stores only the **public** key, in the *Aqiq Pulse Device* list. Fingerprints and face data never leave the phone.
- **When it asks:**
  - every time the app opens
  - after 5 minutes in the background
  - after 10 minutes without activity (this is enforced by the server)
- **It's enforced on the server.** Every Aqiq Pulse request, Jawhar included, is refused (HTTP 423 "Locked") until the phone has proved, with a fresh cryptographic signature, that the owner's finger or face was checked. Bypassing the lock screen doesn't give access to data.
- **Other protections:**
  - Each unlock uses a new one-time challenge, so old unlocks can't be replayed.
  - Tampered signatures and unknown devices are rejected.
  - A cloned key is detected and logged.
- **Removing a phone:** use the profile panel, which asks for the password. A System Manager can also disable or delete any entry under **Aqiq Pulse Device** in ERPNext. Do this for lost phones.

**Company-wide policy (optional).** Make biometric unlock compulsory for every Aqiq Pulse user, and change the idle time:
```bash
bench --site aqiqsolutions.aqiq.net set-config aqiq_require_biometric 1
bench --site aqiqsolutions.aqiq.net set-config aqiq_biometric_idle_minutes 10
```
With the policy on, each user must set up their phone the first time they open the app.

Works on Android (Chrome) and iPhone (Safari on iOS 16 or later). Older phones that don't support it can't use the app while the policy is on.

The biometric lock protects the app on the phone. The ERPNext login itself still uses the password, plus two-factor login (OTP) if you switch it on in System Settings.

## Before rolling out: check these settings
1. **Link users to employees.** For staff self-service, each user needs an **Employee** record with *User ID* set to their login. Leave approvers are taken from the Employee record.
2. **Check roles.**
   - Staff who raise expenses need **Purchase User**.
   - Approvers need **Purchase Manager** or **System Manager**. This matches the Purchase Invoice Approval workflow.
   - Sales staff need **Sales User**.
   - Directors need **Accounts Manager** or **System Manager** to see the dashboard.
3. **Check-in permission.** The *Employee* role must be allowed to create **Employee Checkin**. It is by default in Frappe HR. Check this if you've customised permissions.
4. **Payslips.** These show once salary slips are **submitted**. Draft slips are hidden.

## Customers
Customers already have ERPNext's built-in portal at `/me`, where they can see their invoices, orders and statements, and pay online if a payment gateway is set up. That portal is a better fit than this staff app. It works for customers once they have a portal user with the **Customer** role linked to their customer record.

## Putting it in the Play Store and App Store (later)
The app is a standard installable web app (PWA). It has a manifest, icons and a service worker. So it can be wrapped without rewriting:

1. Go to **pwabuilder.com** and enter `https://aqiqsolutions.aqiq.net/m`.
2. **Android:** generate the *Google Play* package (a Trusted Web Activity). Upload it with a Google Play developer account, which costs USD 25 once. Add the generated `assetlinks.json` to your site at `/.well-known/assetlinks.json` so the app opens without a browser bar.
3. **iPhone:** generate the *iOS* package. Build it in Xcode on a Mac and submit it with an Apple developer account, which costs USD 99 a year. Apple expects store apps to offer more than a website. The camera receipts, check-in with location and push notifications help with that.

## Files
```
aqiq_mobile/
  api.py              server API (all whitelisted, permission-checked, drafts only)
  ai.py               Jawhar AI assistant (Claude API + ERPNext tools, confirm-before-change)
  bio.py              fingerprint / Face ID lock (WebAuthn, server-verified, server-enforced)
  aqiq_mobile/doctype/aqiq_pulse_device/   enrolled phones (public keys only)
  www/m.html, m.py    the /m page (login redirect, CSRF token)
  public/js/mobile.js the app (plain JavaScript, no build step)
  public/css/mobile.css
  public/js/sw.js     service worker (fast start + offline message; data is always live)
  public/manifest.json, public/icons/
```

## Uninstall
```bash
bench --site aqiqsolutions.aqiq.net uninstall-app aqiq_mobile
bench remove-app aqiq_mobile
```
