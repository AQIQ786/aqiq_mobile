# Aqiq Pulse

*Aqiq Solutions on the go. Powered by **Jawhar AI**. A product of Aqiq Solutions Limited.*

A phone app for ERPNext (v15/v16), served from your own ERPNext site at **/m**.
It installs on Android and iPhone straight from the browser, with no app store needed.
Each person sees only what their ERPNext roles allow, and what they create is a **draft** until it is approved.
The one exception is a **POS sale**, which the cashier posts at once.

| Section | Who sees it | What they can do |
|---|---|---|
| **Home / Directors' dashboard** | System Manager, Accounts Manager | Cash & bank by account, revenue and expenses (today / month), VAT owed, money owed by customers, orders still to invoice, approvals waiting |
| **Expenses** | Purchase User/Manager, Accounts User/Manager | Snap a receipt → draft Purchase Invoice (supplier, item, amount, VAT-inclusive switch, paid-from account, reference); list of their own expenses with status |
| **Approvals** | Anyone with workflow actions | Every document waiting for *their* action in any active workflow (e.g. Purchase Invoice Approval): see amount, items and attachments, then Approve / Review / Reject |
| **Me (HR self-service)** | Any user linked to an active Employee | Check in / out (with location), leave balances, apply for leave, payslip PDFs, request a salary advance |
| **Sales** | Sales User/Manager, Accounts User/Manager | Customers, quotations, sales orders, invoices, delivery notes and receipts, with a button for the next step on each document. Managers approve in the app |
| **Dues & ageing** | Same as Sales | What each customer owes, aged by due date, with a payment reminder ready for WhatsApp or email. Same figures as ERPNext's Accounts Receivable report |
| **CRM** | Sales User/Manager (rights on Lead) | Lead → Opportunity → Quotation → Order → Invoice on ERPNext's own CRM, follow-ups, and customer visits with location |
| **Team visits** | Sales Manager, Accounts Manager, System Manager | Everyone's visits for a day, with map links and the distance from the customer's saved pin |
| **Point of sale** | Users on a POS Profile who can submit Sales Invoices | Search or scan items, split payments, M-PESA code or phone prompt, receipt to print or send, takings for the day |

## Install (on the ERPNext server)

For the v4.6.0 update with Baraza, follow **SERVER-SETUP.md** in this folder.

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

### Upgrading from an earlier version

Put the new files on the app's Git branch and push, then from the `frappe-bench` folder:

```bash
bench --site aqiqsolutions.aqiq.net backup --with-files
cd apps/aqiq_mobile && git pull upstream V16 && cd ../..
bench build --app aqiq_mobile
bench --site aqiqsolutions.aqiq.net migrate
bench --site aqiqsolutions.aqiq.net clear-cache
bench restart
```

Everyone signs in again once. The sign-in page shows the version number at the bottom.

### Install the app icon on phones
- **Android (Chrome):** open `/m`, then tap **Install** on the banner on Home, or use ⋮ → *Install app*.
- **iPhone (Safari):** open `/m`, tap **Share** → *Add to Home Screen*.

The app then opens full-screen from the home screen with the Aqiq icon.

## Jawhar: the AI assistant

Tap the jewel (**Menu**), then **Ask Jawhar**. Users can **type, speak (microphone), or snap a receipt**, for example:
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

**Switching it on** (this needs an Anthropic API key. Usage is billed in the Claude Console, not on the Claude chat plan. Max, Ultra and Team plans include monthly API credits that can be claimed for it.)
1. Create a key at **platform.claude.com**, and set a monthly spend limit there.
2. On the server:
   ```bash
   bench --site aqiqsolutions.aqiq.net set-config anthropic_api_key "sk-ant-..."
   # optional:
   bench --site aqiqsolutions.aqiq.net set-config aqiq_ai_model "claude-sonnet-5-6"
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
- **Signing in:** once a phone is set up, the sign-in page offers **Sign in with fingerprint / Face ID** instead of the password.
- **When it locks:** after 10 minutes without activity in a session. The session limits below normally sign the user out before that.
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

## Daily activity sheets (ERPNext screens)

| Record | What it is for |
|---|---|
| **Staff Activity** | The list staff choose from. Each is a number (calls, emails) or an amount (collections), for everyone or one department. ERPNext can also count some by itself: visits, leads, quotations, customer payments. |
| **Activity Target** | Targets per day or per month, for an employee, a designation or a department. |
| **Daily Activity Sheet** | One per person per day. Shows the % achieved while it is being filled in, and keeps it when submitted. |

- Staff fill in and see only their own sheet. Managers also read the sheets of everyone below them (*Reports To* on the employee). HR and System Managers see all, and can fill in or cancel one for someone else.
- Each person needs an Employee record with their **User ID**, and the *Employee* role.
- "Customer payments received" credits the customer's **Account Manager**, from submitted Payment Entries.
- Reports: **Activity Achievement** (day or month) and **Daily Sheets Not Filled**. Holidays and approved leave are left out.

## Baraza (team chat)

Chat between staff inside Aqiq Pulse. The free Frappe app **Raven** keeps the messages, groups and access rules, so the same conversations also show at `/raven` on a computer. Without Raven, the app works as before and Baraza doesn't show.

**Switching it on**
```bash
bench get-app --branch main https://github.com/frappe/raven
bench --site aqiqsolutions.aqiq.net install-app raven
bench --site aqiqsolutions.aqiq.net migrate      # makes the groups from the employee list
bench restart
```
- Every active employee with a User ID gets the *Raven User* role and joins **Everyone**. A department with two or more of them gets its own group. Later changes follow the Employee record: new staff join, movers change group, leavers are taken out.
- Taking the *Raven User* role away from someone is respected afterwards. So is archiving a group. To manage groups by hand: `set-config aqiq_chat_manual_groups 1`.
- To rename it: `bench --site <site> set-config aqiq_chat_name "Majlis"`.
- Phone alerts say who wrote and where, never what was said.
- Only members can read a conversation, System Managers included. Anyone with access to the database itself can still read it.
- On the phone: text, photos, files, replies, delete own message, share a document. Voice notes can be played. Polls, threads and making groups are on the computer.

## Alerts

- **Needs your approval:** goes to everyone who can approve the document, except whoever sent it. It disappears once the document is decided.
- **Approved / Under Review / Rejected:** goes to the person who raised the document, unless they decided it themselves.

This covers every document with an active workflow, and draft quotations, orders, invoices and delivery notes, whether the change was made in the app or on the desk. Alerts also show under the bell in ERPNext.

**On the phone:** each person taps the bell, then **Turn on alerts**. Alerts then arrive even when the app is closed. The lock screen shows the document number and who sent it, but no amounts or customer names. iPhone needs iOS 16.4 or later, with the app opened from the Home Screen.

**On the server:** the site must use HTTPS, background workers must be running (`bench doctor`), and the server must be able to reach `fcm.googleapis.com`, `web.push.apple.com` and `updates.push.services.mozilla.com`. The site's signing key is made on migrate and kept in *Aqiq Pulse Push Keys*; if it is deleted, everyone has to turn alerts on again.

## Automatic sign-out (like a banking app)

A user is signed out:
- when the app is closed
- on returning after more than 30 seconds in the background
- after 5 minutes without use, with a 30-second warning
- 60 minutes after signing in

Taking a receipt photo, or opening a payslip or attachment, allows 3 minutes away instead of 30 seconds.
**Open full ERPNext** keeps the user signed in; ERPNext's own session settings then apply there.

The 5- and 60-minute limits are enforced by the server. Change any of them (optional):

| Setting | Default |
|---|---|
| `aqiq_session_idle_minutes` | 5 |
| `aqiq_session_max_minutes` | 60 |
| `aqiq_background_logout_seconds` | 30 (0 = as soon as the app is hidden) |
| `aqiq_document_grace_seconds` | 180 |

```bash
bench --site aqiqsolutions.aqiq.net set-config aqiq_background_logout_seconds 60
```

## Logo files

In `public/icons/`: `aqiq-pulse-mark.svg` and `aqiq-pulse-mark-animated.svg` (the jewel on its own), `aqiq-pulse-animated.svg` (moving jewel), `aqiq-pulse-app-icon.svg` (still), and
`aqiq-pulse-logo.svg` / `aqiq-pulse-logo-animated.svg` (with the name). Phones that ask for less motion get the still jewel.

## Selling, CRM and POS: set up in ERPNext first

**Who can do what** follows ERPNext's roles:

| To do this | The user needs |
|---|---|
| Leads, visits, quotations, orders, delivery notes | **Sales User** |
| Raise invoices | **Accounts User** |
| Approve drafts in the app | **Sales Manager** (quotations, orders), **Accounts Manager** (invoices), **Stock Manager** (delivery notes), or System Manager |
| Use the till | **Accounts User**, and be listed on the POS Profile |

If a workflow is active on a document type, the app follows that workflow instead.

**Invoice + delivery:** when the manager approves the invoice, the linked delivery note is made and submitted. If stock is short, the invoice still stands and the app says why the goods could not go out.

**Till:**
1. Create the **Modes of Payment** (for example *M-PESA* and *Card*), each with its bank account for the company. Any mode with "M-PESA" in its name asks for the M-PESA code.
2. Create a **POS Profile**: company, warehouse, price list, default customer, *Update Stock*, taxes and payment methods. Under *Applicable for Users*, add the cashiers.
3. Give items a selling price, and a barcode if you scan. Camera scanning needs Chrome on Android; on iPhone, type the code or use a Bluetooth scanner.

Each sale is a paid Sales Invoice. The same M-PESA or card reference can't be used twice.

**M-PESA prompt to the customer's phone** stays off until these are set. They come from Safaricom's Daraja portal:
```bash
bench --site aqiqsolutions.aqiq.net set-config mpesa_consumer_key "..."
bench --site aqiqsolutions.aqiq.net set-config mpesa_consumer_secret "..."
bench --site aqiqsolutions.aqiq.net set-config mpesa_shortcode "..."
bench --site aqiqsolutions.aqiq.net set-config mpesa_passkey "..."
bench --site aqiqsolutions.aqiq.net set-config mpesa_till "..."            # only for a Buy Goods till
bench --site aqiqsolutions.aqiq.net set-config mpesa_environment sandbox   # while testing; remove to go live
```

**KRA eTIMS:** the app creates normal ERPNext Sales Invoices. Sending them to eTIMS is done by an eTIMS app on the ERPNext site, not by Aqiq Pulse.

**Location:** read once at check-in and once at check-out, never in between. It is kept in *Aqiq Pulse Visit*. Tell staff that visits are recorded, and why.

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
  crm.py              leads, opportunities, visits with location
  dues.py             customer dues and ageing
  selling.py          invoices, delivery notes, next steps, manager approval
  pos.py, mpesa.py    till, and the M-PESA phone prompt
  session.py          automatic sign-out rules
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

## Changes in 4.6.0
- Baraza has its own logo: people sitting together inside a speech bubble cut like an agate. It is on the bottom bar, the Baraza screens, groups, phone alerts and the "Talk about this" buttons.
- A Baraza card on Home shows how many messages are new and who they are from.
- A short welcome the first time someone opens Baraza.

## Changes in 4.5.0
- **Baraza**, team chat for all employees (needs Raven).
- "Talk about this in Baraza" on invoices, orders, quotations, delivery notes, expenses, receipts and customers.
- Baraza takes the last place on the bottom bar. "Me" is under My work on Home and in the Menu.
- Fixed: the page shrank a little while typing in a form (4.4.0).

## Changes in 4.4.0
- **Back on every screen** except Home. It returns to the screen you came from, never to a form already sent. The phone's own Back button does the same, and closes a pop-up before leaving a screen.
- A half-filled form asks before it is thrown away.
- Expenses, receipts and photos open inside the app. Before, they opened full ERPNext and signed the person out.
- New bottom bar: two-tone icons, a heartbeat line above the current screen, and the jewel in the middle as **Menu**. The Menu lists everything with a short explanation, can be searched (also in Kiswahili, or by customer name) and holds Jawhar, who no longer floats over the screen.
- Home starts with what needs you: approvals, an open visit, no check-in yet.
- A four-step guide the first time, text size (Normal, Large, Largest) and plainer wording. Both are under your initials.
- A slow answer no longer covers the screen you moved to.

## Changes in 4.3.1
- **Daily Activity** tile on the ERPNext home screen, for staff with an employee record and for HR.
- Adding a sheet when today's is already started opens that one.

## Changes in 4.3.0
- Daily activity sheets with targets and % achieved, on the ERPNext screens. The phone app is unchanged.

## Changes in 4.2.1
- Visits show under Connections on the Lead and Customer pages in ERPNext. Sales Users can open only their own; the number shown counts everyone's.

## Changes in 4.2.0
- Home is grouped by category: Sell, Customers and visits, Money and approvals, My work. Each person sees only what they may use.
- Dues, Record receipt, Quotation and Sales order show only to people whose ERPNext role allows them.
- Sales order, Record receipt, Delivery note, Till today and Team visits are now on Home, not only under All features.

## Changes in 4.1.0
- Approvals: approved documents no longer appear in the list or the count
- Alerts: approvers are told when something needs them, and the person who raised it is told the result
- An alert opens the document itself
- Record a receipt and New expense: customers and suppliers now open in a list you can search. Before, they relied on the browser's own suggestions, which many phones don't show.
- People with accounts access but no access to quotations can open Sales and record receipts.
- Fixed: saving a receipt failed on ERPNext 16.
- Record a receipt offers every unpaid invoice of the customer, not only those among the latest 20.

## Changes in 4.0.1
- Module squares are outlined in the dark red of the logo

## Changes in 4.0.0
- CRM cycle with visits stamped with location, follow-ups and a team view
- Customer dues and ageing, with payment reminders
- Invoices and delivery notes from the phone, approved by a manager in the app
- Point of sale with split payments, M-PESA codes and an optional M-PESA phone prompt
- "All features" screen, and a tab bar that fits each person's role
- Fixed: dates between midnight and 3 am used the previous day; "Unpaid" was shown in green

## Changes in 3.0.7
- Home header and profile panel show the Aqiq Pulse logo instead of the company logo

## Changes in 3.0.6
- Inside the app the jewel is shown larger, on its own, without the rounded rectangle (phone icons keep it)
- Jawhar's button no longer covers the Reject button on an approval; his chat matches the new design

## Changes in 3.0.5
- The heartbeat now traces the three peaks of the Aqiq Solutions emblem before it opens into the rising chart

## Changes in 3.0.4
- "Powered by Jawhar AI" and "A product of Aqiq Solutions Limited" on the sign-in page, opening screen and profile panel

## Changes in 3.0.3
- Jewel redrawn as a faceted cut gem; finer pulse line, arrow, points and bars

## Changes in 3.0.2
- The sign-in page welcomes users in Arabic, English, Swahili, French, Spanish, Hindi and Chinese

## Changes in 3.0.1
- New logo: dark red agate jewel, with a heartbeat that turns into a rising business chart
- Receipt photos, payslips and attachments allow 3 minutes away before sign-out
- "Open full ERPNext" no longer signs the user out
- `aqiq_background_logout_seconds` accepts 0
- Jawhar's default model is Claude Sonnet 5.6
