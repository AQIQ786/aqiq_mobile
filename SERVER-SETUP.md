# Aqiq Pulse v4.6.0: server setup for the developer

This package updates **Aqiq Pulse** (Frappe app `aqiq_mobile`) from v4.0.1 to **v4.6.0** and adds **Baraza**, the team chat. Baraza needs one more app on the server: **Raven**.

| | |
|---|---|
| Site | `aqiqsolutions.aqiq.net` |
| Installed now (checked 24 Dec 2026) | `aqiq_mobile` 4.0.1 on branch `V16`; Frappe 16.61.0; ERPNext 16.61.0; HRMS 16.60.0. Raven is not installed |
| After this work | `aqiq_mobile` 4.6.0 and `raven` 3.3.x (branch `main`) |
| Earlier versions | Skip them. v4.6.0 contains everything from v4.1.0 to v4.5.0 |

**Do it on the test site first**, then on the live site outside working hours. Run every command from the `frappe-bench` folder as the bench user.

---

## 1. Check before you start

| Need | Check with | Why |
|---|---|---|
| Node **22.12 or newer** | `node -v` | Raven's screens won't build on an older version |
| Yarn | `yarn -v` | Same |
| HTTPS on the site | Open the site in a browser | Phone alerts, location, camera and fingerprint sign-in need it |
| Background workers running | `bench doctor` | Alerts and chat groups are handled by the `short` queue |
| Scheduler on | `bench --site aqiqsolutions.aqiq.net enable-scheduler` | Used by Raven |
| Free disk space | `df -h` | Raven brings several large Python packages (pandas, openai and others). Allow about 2 GB |

The server must be able to reach these addresses on port 443:

| Address | For |
|---|---|
| `fcm.googleapis.com` | Alerts on Android and Chrome |
| `*.push.apple.com` | Alerts on iPhone |
| `*.push.services.mozilla.com`, `*.notify.windows.com` | Alerts on Firefox and Edge |
| `api.anthropic.com` | Jawhar, the AI assistant |
| `api.safaricom.co.ke` | M-PESA prompt, only if it is used |

---

## 2. Back up

```bash
bench --site aqiqsolutions.aqiq.net backup --with-files
cd apps/aqiq_mobile && git rev-parse HEAD && cd ../..     # write this down, it is needed to go back
```

---

## 3. Update Aqiq Pulse

1. Unzip this package.
2. In your working copy of the app's Git repository, on branch `V16`, replace the contents with those of the `aqiq_mobile` folder from the package. Keep your `.git` folder.
3. Commit and push.
4. On the server, pull it:

```bash
cd apps/aqiq_mobile
git remote -v                 # shows the remote's name, usually "upstream"
git pull upstream V16
cd ../..
```

`apps/aqiq_mobile/aqiq_mobile/__init__.py` should now say `4.6.0`.

---

## 4. Install Raven

```bash
bench get-app --branch main https://github.com/frappe/raven
bench --site aqiqsolutions.aqiq.net install-app raven
```

Use branch `main`, the stable one. The default branch, `develop`, is not.

If Raven can't be installed yet, skip this section. Everything except Baraza works without it, and Baraza stays hidden. When you add Raven later, repeat section 5.

---

## 5. Build, migrate and restart

```bash
bench build --app aqiq_mobile
bench --site aqiqsolutions.aqiq.net migrate
bench --site aqiqsolutions.aqiq.net clear-cache
bench restart
```

**`migrate` is required**, and it must run **after** Raven is installed. It:

- creates the new tables (daily activity sheets, activity list, targets, phone alerts)
- creates this site's own signing key for phone alerts
- adds three starting activities: Phone calls, Emails sent, Collections
- gives the **Raven User** role to every active employee who has a User ID
- creates the chat group **Everyone**, and one group for each department with two or more such employees

It doesn't change existing invoices, payments or other records.

---

## 6. Settings

Only the first one is needed for Jawhar. The rest are optional.

```bash
# Jawhar, the AI assistant. Get the key from Khambati, not by email or chat
bench --site aqiqsolutions.aqiq.net set-config anthropic_api_key "THE-KEY"
bench restart
```

| Setting (`set-config NAME VALUE`) | Default | What it does |
|---|---|---|
| `aqiq_ai_model` | `claude-sonnet-5-6` | Claude model used by Jawhar |
| `aqiq_ai_hourly_limit` | `60` | Messages to Jawhar per person per hour |
| `aqiq_chat_name` | `Baraza` | Name of the team chat in the app |
| `aqiq_chat_manual_groups` | off | `1` stops automatic roles and groups. Set it **before** `migrate` if you don't want them |
| `aqiq_session_idle_minutes` | `5` | Signs people out of the app after this long without use |
| `aqiq_session_max_minutes` | `60` | Longest a sign-in lasts |
| `aqiq_require_biometric` | off | `1` makes fingerprint or face unlock compulsory |
| `mpesa_consumer_key`, `mpesa_consumer_secret`, `mpesa_shortcode`, `mpesa_passkey`, `mpesa_till`, `mpesa_environment` | not set | M-PESA prompt at the point of sale. Steps are in `aqiq_mobile/README.md` |

**Keep keys out of Git.** `set-config` stores them in the site's `site_config.json`. Never put them in the app's code.

---

## 7. Check that it worked

On the server:

```bash
bench version                                             # aqiq_mobile 4.6.0 and raven 3.3.x
bench doctor                                              # workers online
curl -sI https://aqiqsolutions.aqiq.net/m | head -1       # 200
curl -s https://aqiqsolutions.aqiq.net/assets/aqiq_mobile/manifest.json | head -5
```

On two phones, signed in as two different employees:

- [ ] The sign-in page shows **v4.6.0** at the bottom
- [ ] The bottom bar has the red jewel (**Menu**) in the middle and **Baraza** at the right
- [ ] Back works on every screen, and so does the phone's own Back
- [ ] Bell > **Turn on alerts** > **Send a test** shows an alert. On iPhone this needs iOS 16.4 or newer, with the app opened from the Home Screen icon
- [ ] A Baraza message from one phone reaches the other, and gives an alert when that app is closed
- [ ] A small expense raised on one phone alerts the approver. Once approved, it leaves the Approvals list and the person who raised it is told
- [ ] Recording a receipt shows the list of customers. Save one as a draft, then delete it in ERPNext

In ERPNext on a computer:

- [ ] **Daily Activity** shows on the home screen
- [ ] A customer's **Connections** tab has **Visits**
- [ ] `/raven` opens, with the **Everyone** group in it

Then open **Error Log** in ERPNext and look for anything starting with "Aqiq Pulse".

---

## 8. After the server work (ERPNext administrator)

1. **Employee records:** each person needs a **User ID** and the **Employee** role. Employee **53** has no User ID yet, so he can't fill in a daily sheet or join Baraza's groups automatically.
2. **Jawhar:** give the **Jawhar AI User** role to the people who may use him.
3. **Daily activities:** add your activities in **Staff Activity**, then the targets in **Activity Target**.
4. **Phones:** everyone closes and reopens the app, taps the bell, then **Turn on alerts**. If the old icon still shows, remove the app from the phone and add it again.

---

## 9. If something goes wrong

| Problem | What to do |
|---|---|
| Phones still show the old version | `bench build --app aqiq_mobile`, `clear-cache`, `bench restart`, then close and reopen the app |
| Baraza doesn't show | Is Raven installed? Did `migrate` run after it? Does the person have the **Raven User** role? |
| Chat groups are missing | `bench --site aqiqsolutions.aqiq.net migrate` again. It is safe to repeat. Then check Error Log for "chat groups not made" |
| Raven fails to build | Check `node -v`. It must be 22.12 or newer |
| No phone alerts | Check `bench doctor`, the addresses in section 1, and Error Log for "phone alert" |
| Jawhar says he isn't set up | Check that `anthropic_api_key` is set on the right site, then `bench restart` |
| Jawhar reports low credit | Credits are managed in Claude Console, under Billing |

**To go back to the version before:**

```bash
cd apps/aqiq_mobile && git checkout <the commit from section 2> && cd ../..
bench build --app aqiq_mobile
bench --site aqiqsolutions.aqiq.net migrate
bench --site aqiqsolutions.aqiq.net clear-cache
bench restart
```

If that doesn't fix it, restore the backup from section 2. **Anything entered in ERPNext after the backup will be lost**, so agree it with Khambati first.

---

## What was and wasn't tested

- **Tested:** the upgrade from v4.0 to v4.6.0, installing Raven 3.3.0 from `main`, and the `migrate` after it, on a separate ERPNext 16 site with sample data. The app was tested on phone-sized screens in Chrome.
- **Not tested:** real phones, delivery of real phone alerts, building Raven's own computer screens (`/raven`), and the live server itself. Please check these with section 7.

More about each feature is in `aqiq_mobile/README.md`.
