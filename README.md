# SmartLead

A simple Google Sheets → WhatsApp lead sender. Log in, connect multiple sheets and WhatsApp accounts, then choose a sending account and recipients for each sheet. Leads go to one selected person or group at a time in order, then repeat.

## WhatsApp ad lead follow-ups

Open **Follow-ups → Create follow-up** to configure the linked WhatsApp account that receives Meta/Instagram ad enquiries. Multiple flows can share one account. For each flow, paste the unique **Ad automatic message to match** that WhatsApp sends from your business to the client for that ad. Add a fallback project name and choose when to share the lead. For **After all questions are answered**, write a greeting and ordered questions. Before selecting recipients, choose the WhatsApp account that shares leads and notifications. Its contacts and groups supply the recipient list. Then set leads per turn and executive/owner notification recipients. `{name}`, `{project}`, and `{phone}` are supported in greeting/question text. The contact's WhatsApp display name supplies the lead name.

The receiving account gets Meta ad enquiries and sends all customer greetings, questions, polls, reminders and completion replies. The sharing account sends lead details and executive/owner notifications. These can be the same account or different linked accounts: for example, receive and follow up on the number ending 2705, then share from the number ending 2994. Both must be connected to activate a flow. Existing flows default to their receiving account for sharing, and existing conversations retain their saved sending account when a flow is edited.

Choose **Immediately when the lead arrives** to share the new lead's name, project, and phone without asking questions or sending customer messages. The setup skips the Questions step. Choose **After all questions are answered** to require a greeting and at least one question, then share the lead details plus every question and answer. Long summaries are split into ordered messages without dropping answers. Recipients rotate using the same consecutive lead counts as sheets. Executive and owner confirmations follow successful lead sharing. Existing conversations keep the setup they started with; edits apply to new leads.

With **After all questions are answered**, choose **Text answer** or **Multiple choice** for each question. Multiple-choice questions use native single-answer WhatsApp polls with 2–12 ordered options (up to 100 characters per option and 255 characters in the question). The lead taps one option; the first valid answer is saved as its label, then the next question is sent. Leads can also type the option's exact label or its number. Invalid replies ask them to choose an offered option. Votes on an earlier question cannot answer a later one or rewrite a saved answer. Poll context is encrypted in the outbox so replies can still be decoded after a worker restart. If template variables make a poll question longer than WhatsApp's limit, the full question is sent before a short poll prompt.

New setups are saved **paused**. Select **Activate follow-up** when ready. With **Test mode off** (the default), a new lead starts only the active flow whose saved automatic message matches the live business message or WhatsApp's explicit automatic-greeting field. Matching preserves wording, case, punctuation and emoji while ignoring extra whitespace and line breaks. Unmatched leads receive no follow-up; ad metadata alone cannot start a flow. Existing setups need their automatic message configured before enrolling new leads. Turn **Test mode on** on a flow's card to test real greetings, questions, sharing, and notifications using new incoming direct messages. Keep only one active flow in Test mode per account; ambiguous test messages are ignored. Turning Test mode off restores message matching; conversations already running keep their questions and flow. Neither mode scans chat history or starts a questionnaire in a group. Ad titles, explicit project text, configured mappings, and readable creative text provide project evidence; the configured fallback remains when the project is unclear. This uses the account linked in the WhatsApp tab and does not require a separate Cloud API connection.

**Ad enquiries** shows the actual image/thumbnail, available referral details, text read from the creative, and the evidence used to identify the enquiry purpose. A clickable card that opens inside WhatsApp does not need an external web link: embedded JPEG/PNG thumbnails are supported. The local OCR engine reads English and Hindi without a vision API key. It does not infer projects from pictures with no readable text, and unclear results are marked unidentified. Previously saved ad mappings continue to take precedence over provider titles/descriptions and recognised image text. Only bounded image files from Meta image hosts are fetched automatically; referral landing pages are not crawled.

Ad metadata is encrypted and retained for up to 30 days, independently of questionnaire state, so future ad cards remain visible while follow-ups or Test mode are off. A separate bounded OCR process keeps image recognition out of the reply queue. Already-delivered metadata supplied by WhatsApp may enrich a matching enquiry; it never replays old chats or starts replies. Older creatives that were never supplied or saved cannot be reconstructed. Late creative details do not resend previously shared leads or change their recipients.

In flows that collect answers, the greeting is followed by the first question. Each subsequent question waits for the preceding answer and confirmed question submission. Media-only replies request a text answer without skipping the question. **Incoming leads** shows the collected answers, sharing state, original ad details, and message activity. Pause a lead to hand it over manually. `STOP` and other supported opt-outs stop automation and cannot be resumed automatically. Completed contacts can start another ad enquiry after 24 hours. In Test mode, a completed test can start again from a new message after all its outgoing messages have been submitted or cancelled. Opted-out contacts stay excluded in both modes.

Reminders are optional and off by default. They are bounded to two per question and stop after an answer, opt-out, pause, or 24 hours without a customer message. Outgoing work is durable and shares the existing send pacing. Duplicate events do not create duplicate leads or sends. Uncertain submissions stop for review: check WhatsApp, then explicitly confirm **Sent** or **Not sent** before retrying. No demo/customer messages are sent merely by deploying this feature.

Use **Delete follow-up** on a flow card to remove the flow and its recorded leads, or **Delete lead** in Incoming leads to remove a single recorded conversation. Confirm the deletion to remove its message history and cancel pending sends. Messages already sent in WhatsApp remain there. If a send is currently being submitted, wait for it to finish before deleting. Deletion preserves opt-outs, so removing a record cannot restart messages to someone who has asked to stop.

Follow-up data uses separate `WhatsAppFollowup*` tables/collections, not Google Sheet lead records. Startup creates the required storage and indexes idempotently, preserving existing sheets, accounts, encryption keys, and sessions. MongoDB and the SQLite demo are both supported.

## Bulk messaging

Open **Bulk messaging** and choose a connected WhatsApp account. Paste phone numbers or upload a CSV, review the valid numbers, then write your message and optionally attach a file. Duplicate numbers and the sending account's own number are excluded. Numbers without a country code use India; use `+` and a country code for international numbers. CSVs can have `phone` and optional `name` columns. Campaigns support up to 1,000 individual recipients and a file up to 5 MB. Supported attachments are JPG, PNG, WebP, MP4, PDF, TXT, CSV, DOCX, XLSX and PPTX. Text allows 4,000 characters, or 1,024 with an attachment.

Review the account, recipients, exact message and attachment, confirm recipient consent, then start sending. Drafts do not send. The first message can start immediately; after each submission attempt, the worker independently draws a random delay from 60 to 120 seconds before the next recipient on that account. The saved schedule survives restarts and pause/resume. Only one campaign can run per account. Closing the page does not stop the background worker. A disconnected account waits for reconnection.

Campaigns show progress, next-send time and individual results. **Submitted** means WhatsApp accepted the send; it does not confirm delivery or reading. Pause, resume or cancel a campaign, export its results, and explicitly retry known failures. A message already being submitted may still finish after pausing or cancelling. An uncertain submission stops the campaign for review: check WhatsApp and confirm **Sent** or **Not sent** before continuing, so the app does not automatically duplicate an uncertain message. Supported opt-out replies such as `STOP` exclude that number from future bulk campaigns on the same sending account. Message and attachment contents are encrypted in the database; campaigns use separate `WhatsAppBulk*` storage from sheets and follow-ups.

**Delete campaign** is available on each campaign card and in its details. For a running campaign, confirm **Pause and delete campaign** to stop queued sending before deletion. If a message is already being submitted, wait for its result; uncertain messages need their outcome reviewed first. Deleting removes the saved campaign, attachment and results. Messages already sent remain in WhatsApp, and deletion preserves account pacing and opt-outs.

## Separate organisations

Use **Create an account** on the login page (or `/register`) for each organisation. Enter your name, organisation name, mobile number, and a four-digit PIN. Indian mobile numbers need no country code. Each registration opens an empty workspace with its own WhatsApp connection, Google Sheets, contacts, recipients, leads, credentials, settings, and job history. Administrators can access only their own organisation. Users added through the team API belong to the inviting administrator's organisation; use registration for an independent organisation.

Phone numbers are normalized before lookup and stored uniquely; PINs use salted scrypt hashes. Phone login allows five failed attempts per 15 minutes per number, including alternative formatting of that number. A successful login resets the failure count. Existing authenticator verification still applies. Signed-in owners can use **Login & PIN** to link a phone number or change their PIN after verifying their current credential.

For existing email accounts, select **Use an existing email account** on the login page until a phone number is linked; linked accounts sign in with phone and PIN. If the administrator has forgotten the old email, run recovery on the hosting server after deploying this version and running `npm run db:setup`: set private environment variables `ADMIN_PHONE` and `ADMIN_PIN`, then run `npm run admin:phone`. This links the single active administrator to the phone without creating a new organisation or changing its leads and connections. If there are multiple administrators, use `npm run admin:phone -- --list`, then `npm run admin:phone -- --user USER_ID`. Recovery revokes existing sessions and reset links; it preserves authenticator settings. The command requires server/database access and never prints the PIN. Keep the recovery variables private and remove `ADMIN_PIN` after use. A local private recovery file can be loaded with `node --env-file=.env.admin-phone --import tsx scripts/admin-phone.ts`; private environment files are excluded from deployment archives.

On managed Hostinger hosting with a fixed `npm run build` command, set `ADMIN_PHONE_SETUP=true`, `ADMIN_PHONE` to your mobile number, and `ADMIN_PIN` to your four-digit PIN in the website's **Environment variables**, then redeploy. At production server startup, the app updates its MongoDB indexes and links the existing administrator in the same database used for sign-in. No terminal or build-command change is needed. In **Runtime logs**, look for `admin_phone_setup` with `status: complete`. If there are multiple active administrators, the runtime log lists account IDs and names; set `ADMIN_USER_ID` to select the intended administrator and restart. A transaction records completion for that phone, so later restarts preserve PIN changes and sessions even if the variables remain set. Remove `ADMIN_PHONE_SETUP` and `ADMIN_PIN` after success. Setup preserves authenticator verification, and its log reports whether it remains enabled. Missing settings, an ambiguous account, or a database failure produces an `admin_phone_setup_failed` runtime log; the existing app continues to start and setup can be retried after correcting the environment. This setup does not run during builds or development and does not create a replacement organisation.

SmartLead now uses MongoDB by default. This installation starts with an empty `smartlead` database; previous SQLite files remain untouched and are not imported. Create new organisation accounts and connect their sheets and WhatsApp separately. The old SQLite organisation upgrade is available only for explicitly configured legacy demo installations.

You and your friend sign in with different email addresses and connect your own WhatsApp and sheets. On one browser, sign out before changing accounts; separate browser profiles can stay signed in simultaneously. For access from another computer, both users need a reachable hosted installation (see Production installation); `127.0.0.1` only works on the computer running SmartLead.

The server-level Google service account remains available to the original organisation only. New connections use a private Apps Script web app for each spreadsheet; no Google OAuth client configuration is needed for this flow. Existing Google API connections continue to work.

## Run locally with MongoDB

Node.js **22.18 or newer** is required. Configure MongoDB using the steps below before the first start. Use Create an account to register your organisation; the empty database has no pre-created demo login.

Double-click **Start SmartLead.cmd**. It starts both the built application and automatic sending in the background, waits until they are ready, and opens **http://127.0.0.1:3000/login**. They keep running after the launcher closes. Run the launcher again after restarting Windows; opening it again while the app is running reuses the existing processes. Logs are in `data/smartlead-server.log`, `data/smartlead-server.error.log`, `data/smartlead-worker.log`, and `data/smartlead-worker.error.log`.

1. Log in. The dashboard links to **Connect Sheets**, **Connect WhatsApp**, and **Bulk messaging**. Ad lead automation is available under **Follow-ups** in the navigation.
2. Open **Connect WhatsApp** → **Connect WhatsApp** and scan the QR shown in SmartLead. Use **Add WhatsApp account** to name and link additional accounts, then select an account card to connect or log out of that account. Each account keeps its own saved login, contacts, and groups. The default socket connection runs without Chromium or a desktop window. After linking, you can close the dashboard; the background worker keeps sending.
3. Open **Connect Sheets**, paste the link and choose **Continue**. Copy the generated Apps Script code into the spreadsheet’s **Extensions → Apps Script** editor and save it.
4. Deploy it as a **Web app**, **Execute as: Me**, **Who has access: Anyone**. Authorize the script in Google, paste the deployment’s **/exec** URL into SmartLead, then select **Check connection**. After read and write access is confirmed, choose the tab and name/phone columns. The sheet can stay private.
5. Select recipients from your linked WhatsApp account in delivery order and enter **Leads / turn** beside each selected person (1–1000). With counts **2, 1**, the first person receives leads 1–2, the second receives lead 3, then the cycle repeats. If someone is missing, add their phone number. Choose **Next: executive notifications** and optionally enter the executive's WhatsApp number for `New lead (Lead Name) shared to (Recipient Name).` Choose **Next: your notifications** and optionally enter your number for `New lead (Lead Name, Phone Number) shared to (Recipient Name) and executive also updated.` Notifications follow the lead submission and sheet update; yours waits for the executive notification to be accepted. If executive notifications are disabled, your message omits the executive confirmation. Each notification number must be separate from the lead recipients; leave either blank to disable that notification. **Save & start sending** starts the queue. A new conversation starts on the first message to a registered WhatsApp number.

After entering a sheet's project name, choose whether to **Send feedback link**. The switch defaults to **On**. Change it anytime from that sheet's card or **Edit project**; the saved choice applies immediately to new and queued lead messages. **Off** removes the feedback prompt and link. Previously sent messages and their feedback links remain valid.

After connecting a sheet, select **WhatsApp account for this sheet** before choosing recipients. Contacts, groups, leads, and sent notifications use that account. Each sheet shows its saved sending account; use **Change account** to choose another and configure its recipients. Changing accounts clears the choices in the dialog. Saving stores the new account and recipients immediately; a lead already being processed finishes with its original settings before the new selection starts. A disconnected account holds its sheet's leads until it reconnects; another account is never substituted automatically. **Test lead flow** also lets you choose an account when several are available. Existing account sessions and sheet assignments are preserved; no database migration is required.

**Delete sheet** removes the connection immediately, including its queued work, even while automation is running. Pausing first is not required. WhatsApp or Google requests already submitted may still finish; the remaining processing stops after deletion.

To try sending before connecting a sheet, choose **Test lead flow**. Select recipients, enter the executive's number, then your number, and choose **Send test lead**. Each recipient gets one clearly marked sample lead, followed by the executive notification and your confirmation. The dialog shows each message's progress. Only linked WhatsApp is required; test messages do not create sheet connections, leads, or feedback records.

Existing unsent rows are sent when you start. Public sheets check for new rows every **five seconds**, including existing connections previously configured for one minute. Authenticated Google Sheets API connections retain their configured polling interval. Sending runs sequentially in the background; recipient counts, cycle position and source IDs persist across restarts. Existing selections default to one lead per person. Each recipient save or explicit Resume reads the current sheet and restarts the selected sequence from its first row whose Sent Status is not Sent, including previously sent leads whose marker you cleared. Rows still marked Sent are skipped. Deliveries in progress finish first; uncertain sends and confirmed sends awaiting sheet updates remain protected against duplicates. You can edit recipients or pause a sheet from its card.

The lead recipient picker and both notification pickers show contacts before groups, with **All**, **Contacts**, and **Groups** filters and counts. They prefer names saved on the linked phone when WhatsApp supplies them. Profile updates cannot replace a saved name, and names waiting for private-ID/phone mappings are retained across restarts. Contact synchronization starts after connecting; if WhatsApp has not finished sharing its address book, existing choices remain available and the picker explains how to finish syncing. **Refresh contacts and groups** retries synchronization without editing your phone contacts. Contacts without a synchronized saved name use their profile name or number. Popups stay centered on desktop and mobile and scroll when their contents exceed the available height.

Simple sheet connections keep unprocessed leads temporarily in MongoDB. Rows already marked **Sent** remain in Google Sheets and are not copied back into the lead database. The marker ignores capitalization and surrounding spaces. The sender verifies the current source before submission and also checks confirmed database send history, so delayed sheet writeback, reimporting, reordering or reassignment cannot queue another notification for that lead. Competing sends for the same lead share a database claim. If the current source cannot be verified, the send waits for retry. Imported Sent rows keep their existing **Shared To** when feedback is saved; they are not recorded as new WhatsApp submissions. To resend intentionally, clear Sent Status or change it to an unsent value in the sheet, then save recipients again or Resume the sheet. The fresh scan authorizes a new send cycle; the sheet retains its current feedback, while completed processing history is removed. Clearing the marker alone does not authorize a resend.

MongoDB stores the lead's mapped details, original questions and answers, source identity, project, recipient assignments, message status/history and feedback/remarks. The original Google Sheet retains its source data and receives four application output columns: **Sent Status**, **Shared To**, **Feedback** and **Remark**. These sheet updates retry independently after their data is saved in the database.

Sheet downloads, sending, and writeback run independently, so a slow import or feedback update cannot hold up ready messages. Each assigned lead becomes eligible for sending before the remaining batch is assigned. Sending starts immediately when work is ready; a minimum 250 ms interval applies between fast send attempts, without an added sleep when a provider request already takes longer. Unchanged polls skip per-lead database work and repeated message rebuilding. Browserless connections keep a 15-second heartbeat, pre-check selected recipients, cache successful number checks, and release disconnected-send retry delays after reconnecting. Paused sheets remain paused.

For Meta ads, these timings start **after the lead becomes visible in Google Sheets**. The Meta-to-sheet integration and Google export visibility can add their own delay. A direct Meta lead webhook is needed for event-driven delivery; a sheet link alone provides polling, not a guaranteed immediate notification. The displayed interval is a check frequency, not a delivery-time guarantee.

Every new message starts with “Hello, You got a new lead” and the configured **Project – project name**, followed by name, phone, city, compact question labels and the private feedback link. Details use one line each without blank spacer lines. Name, phone, city, project and answers use WhatsApp bold formatting. Purpose, budget, purchase planning and site-visit questions use short labels; answers retain their original spelling, underscores and currency characters. Enter the project when connecting a sheet, or choose **Edit project** on an existing sheet card. Project edits apply to new and queued messages while keeping source cells and sent-message history unchanged. After WhatsApp accepts a send, the worker finds **Sent Status** and **Shared To** by heading, adds either missing heading after the last used column, and writes **Sent** plus the recipient's name on that lead's original row. Queued, rejected, cancelled, and uncertain sends remain unmarked. Only successful recipients in the current send cycle appear in Shared To. An intentional resend records the newly selected recipient after acceptance; completed database receipts are removed after sheet confirmation. The existing lead status remains separate from this sending status.

Employees open the short private feedback link without an administrator login, select a lead status and enter a remark. The eight choices are No Answer, Switch Off, Interested, Not Interested, Details Sent (Cold Client), Followup (Hot Client), Site Visit Scheduled, and Invalid no. The four output headings are **Sent Status**, **Shared To**, **Feedback** and **Remark**. Apps Script keeps existing output columns in place and appends only missing headings. **Feedback** holds the selected lead status; **Remark** holds the submitted text. Both are committed temporarily to the database with a durable sync job before the submit response is sent. The completed feedback and lead processing records are removed after the source sheet confirms the update. Google Sheets updates after the response, with automatic retries if the connection fails. The mobile feedback page confirms the save immediately and checks sheet progress in the background. Existing source cells and manual edits are preserved. The previous `lead_status` source column is retained; an old free-text `Feedback` column is renamed `Remark` during the upgrade. Apps Script and existing Sheets API connections verify the saved fields before reporting success. Sheet update failures retry separately and never resend a WhatsApp message. Connecting Apps Script on an existing sheet queues confirmed successful sends and saved feedback for repair.

Managed Node runners can reserve standard input for their own socket. SmartLead handles the resulting `open EEXIST` stdin getter before loading Puppeteer, so importing the browser library does not fail. Other input errors remain visible. Runtime sheet-editor failures include a stage and sanitized stack frames in the application log.

To fill delivery columns for existing successful sends without sending any messages, run `npm run sheets:backfill-delivery -- --sheet SHEET_ID`. Add `--write` to apply and verify those sheet updates immediately. Only records with confirmed successful submission are used.

The message follows this format:

```text
Hello

You got a new lead from Sheet Name

Here's what we know:

Q.1 - What is your approximate budget?
Ans.- The answer from this row

Name: Customer name
Phone: Customer phone
City: Customer city

Submit Feedback
Private link for this lead

Thank you!
```

Lead 1 goes to selected person 1, lead 2 to person 2, and so on before repeating. Recipient selections save immediately without waiting for a sheet read, a message submission, or a sheet update. If a lead is already being processed, it finishes with its original settings; the saved selection then rechecks Sent Status in the background and begins at the first unsent row. The sheet card shows the saved selection and any reason its application is waiting. A newer save replaces the earlier pending selection. Pausing preserves the selection and prevents its pending restart from re-enabling sending; deletion cancels it. Saving the same recipients also rescans the sheet, so clearing a prior Sent marker and saving starts an intentional resend. Prior submitted-message history is retained. Sheet cards show submitted, queued, and failed counts. On reconnect, SmartLead checks uncertain attempts against existing outgoing messages using the exact recipient, body, and attempt time. A unique match repairs the record without sending another message; unmatched or ambiguous attempts remain held.

Link-based imports use a mapped Lead ID when present. Otherwise they identify each lead by its normalized phone number plus lead date, when available. Reordering rows or editing a customer's name does not resend that lead. Repeated rows with the same phone and date are imported once; use distinct Lead IDs or dates when separate leads share a phone number. Authorizing an existing public connection preserves these identities, recipients, sending history and rotation. API writeback attaches row metadata to follow moved rows; deleted source leads and external edits to managed output cells stop writeback for review.

The sheet cards show pending updates and their latest error separately from imports and WhatsApp delivery. Select **Connect Apps Script** on an existing sheet card to install the connector without replacing its lead identities, recipients, sending history or rotation. Select **Reconnect Apps Script** to replace a deployment or connection key. Saved feedback stays in SmartLead while a connection is repaired.

Production sheet updates use Apps Script or an existing authorized Sheets API connection and run without Chromium. The older anonymous browser editor remains available for local development only. Default socket WhatsApp builds skip browser downloads; explicitly selected browser WhatsApp modes still prepare Chromium.

## Connect a sheet with Apps Script

1. Paste the spreadsheet link in **Connect sheet**, enter the **Project name** to show in WhatsApp, then click **Continue**.
2. Copy the generated code. Open that spreadsheet and choose **Extensions → Apps Script**. Replace Code.gs with the code and save.
3. Choose **Deploy → New deployment**, select **Web app**, set **Execute as: Me** and **Who has access: Anyone**, then authorize and deploy.
4. Copy the **Web app URL** ending in **/exec**. Paste it in SmartLead and select **Check connection**.
5. SmartLead checks the spreadsheet identity and verifies read/write permission by adding and removing temporary developer metadata. It does not modify source cells during this check.
6. After confirmation, select the tab and mapped name/phone columns and connect. SmartLead prepares the four managed output columns, checks protection over their cells, and verifies an actual heading write before storing the connection. Existing output columns stay in place; missing headings are appended after the last used column. Customer rows stay unchanged. Choose recipients to start a new connection. Existing connections retain their recipients and sending history.

Saving code alone does not publish a callable endpoint. Use the deployed /exec URL, not the script editor address or /dev test URL. If code changes, publish a new deployment version before checking again. A Google Workspace policy that prevents Anyone access must be resolved with its administrator before this connector can be called by the hosting server. See [Google’s Apps Script deployment guide](https://developers.google.com/apps-script/guides/web).

To repair an existing deployment, choose **Reconnect Apps Script**, copy the latest code, and save it in Code.gs. In Google choose **Deploy → Manage deployments → Edit (pencil) → Version: New version → Deploy**. The existing connection key and deployment URL are retained. Check and save the connection again, then select **Update sheet now** to retry saved output updates. Feedback saves attempt their sheet update immediately; pending work remains durable if Google is unavailable. New updates run ahead of older failures, duplicate writes for one lead are coalesced, and contact downloads run separately from sheet writes. A protected output cell reports the protection problem rather than staying indefinitely marked as waiting.

The web app executes under the Google account that deployed it. The script is restricted to its configured spreadsheet and requires its private connection key for every data request. The key is included in the generated code and stored encrypted in SmartLead. It is sent in the POST body, never in a URL or forwarded to another host. Keep the code private. Only the four managed output fields can be written; source cells and conflicting external edits are preserved. Rows are always checked by unique source identity; developer metadata adds a row guard when Google supports it. Literal text writes prevent remarks from becoming formulas. Deployment checks expire after 24 hours if setup is not completed; a connected script keeps working until access, its key or deployment changes.

Existing Google OAuth/service-account connections remain supported through the legacy API. They are separate from this default Apps Script flow.

## Feedback links: local testing and Hostinger

For testing clickable links in WhatsApp on this PC, leave `APP_URL=http://127.0.0.1:3000` and `PUBLIC_FEEDBACK_URL` empty in `.env`, then open **Enable Local Feedback.cmd** once (or run the command below):

```powershell
npm run feedback:local-clickable
```

Windows requests administrator access to add only `127.0.0.1 smartlead.example.com` to its hosts file, with a backup in `data/backups/`. This reserved example hostname points to this PC only. WhatsApp's link detector recognizes `http://smartlead.example.com:3000/f/...`; it ignores raw loopback IP addresses, `localhost`, and reserved `.test` names. The setup enables local feedback and refreshes queued messages with compact links while keeping previously shared links valid. Previously delivered messages keep their old addresses. Restart the application and worker after upgrading the code.

Open new feedback links in WhatsApp Web on the PC running SmartLead. This local mapping cannot open the PC's form from a phone or another computer. Keep the application and worker running with **Start SmartLead.cmd**. No hosting, DNS provider or tunnel is needed for this test. For browser-only tests with the raw loopback address, `npm run feedback:local` permits local feedback without adding a hostname.

With QR-based WhatsApp, messages include **Submit Feedback** followed by the complete clickable URL on its own line. WhatsApp Web does not support hiding a URL behind arbitrary text. Anyone holding a lead's private link can view that lead and submit feedback until the link expires or the assignment changes.

When deploying to Hostinger, point your domain to the hosted server, enable HTTPS, and set `APP_URL=https://your-domain` in the server's `.env`. Restart the web application and worker. Feedback links then use that domain directly, ahead of any previous relay configuration; Cloudflare is not required. Follow Production installation below for the persistent application, database and worker. Keep `PUBLIC_FEEDBACK_URL` empty when the feedback form shares the application's domain.

`npm run feedback:refresh-links` updates queued messages to the configured address without sending anything. Older queued links are shortened; existing delivered links remain valid until their original expiry or revocation. Previously delivered WhatsApp messages keep their original links. Unsent messages also refresh their links before sending. Without the explicit local test setting, new sends require a public HTTPS feedback address.

For source development, use `npm run dev` and keep that terminal open. Rebuild with `npm run build` before starting an updated production build with the launcher.

Run `npm run worker` in a second terminal when developing; the Windows launcher starts it automatically. The WhatsApp browser saves its login in a dedicated profile under `data/whatsapp-web/`, separate from your everyday browsing profile. Background mode is the default (`WHATSAPP_LOGIN_MODE=background`); it creates no desktop window. Restarting the worker reconnects to that browser and profile instead of creating another linked device. The sending SDK attaches only after you sign in on the original site. The phone must approve device linking; SmartLead cannot override a WhatsApp account restriction.

If **Connect WhatsApp** reports that the connection service is offline, check `/api/health` for `workerRunning: true`. The production Next.js startup hook starts the worker even when Hostinger runs the generated standalone `server.js` directly. Production `npm start` also supervises a dedicated worker and automatically opts the web server out of starting a duplicate. Connection requests fail visibly while the worker is offline. Runtime logs and `workerDiagnostic` in the health response identify database failures, missing Chromium, missing browser libraries, and hosting process limits without printing credentials.

Local sending still needs the computer, internet, and background worker running. Closing browser windows is supported; shutting down the computer stops local sending. A later Hostinger VPS deployment can run the same worker and background browser without your local computer, using the persistent `browser-runtime` volume for its profile. Link the account once on the server; Windows browser profiles are not copied to Linux. Set `WHATSAPP_LOGIN_MODE=native` only if you explicitly want the earlier visible desktop login mode.

## Database setup

MongoDB uses databases and collections rather than folders. SmartLead creates its own **smartlead** database on your existing server, containing collections such as `organizations`, `users`, `sheets`, `senders`, `leads`, `feedback`, `jobs`, and `settings`. Other databases are not accessed or changed. A URI that names another database is still redirected to `MONGODB_DATABASE=smartlead`; its authentication database is preserved. Alternative project database names must start with `smartlead_`.

1. Copy `.env.example` to `.env`. Set `MONGODB_URI` to your existing connection string, `MONGODB_DATABASE=smartlead`, `DATABASE_PROVIDER=mongodb`, and `DEMO_MODE=false`. Keep `.env` private and ignored by Git.
2. Set random secrets. Generate `SESSION_SECRET` with `node -e "console.log(require('crypto').randomBytes(48).toString('base64url'))"` and `ENCRYPTION_KEY` with `node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"`. Preserve your existing secrets when upgrading.
3. Allow the application server's IP in Atlas Network Access and give the database user read/write access to `smartlead`. MongoDB must support transactions through a replica set; Atlas supplies this.
4. Run:

```powershell
$env:PUPPETEER_SKIP_DOWNLOAD = 'true'
npm ci
npm run db:setup
npm run build
```

Then open **Start SmartLead.cmd**, choose **Create an account**, and connect your organisation's WhatsApp and sheets. Setup creates collections, indexes, and a project marker; it does not seed users or import old data. Re-running setup preserves SmartLead records and restores required indexes. It refuses an occupied database without the SmartLead project marker. Do not use `prisma db push` or `prisma migrate` for MongoDB: `db:setup` maintains partial unique indexes that allow multiple unlinked employees and messages without provider IDs.

MongoDB permanently stores organisations, users, login sessions, sheet/WhatsApp connections, credentials, recipients and connection settings. Live lead data uses MongoDB only as a durable temporary processing queue. After a confirmed source-sheet update and any sent notification, SmartLead removes the completed lead, assignments, message bodies, feedback, follow-ups, lead audit records and related jobs. Pending, failed, uncertain or unverified operations stay queued to prevent lost feedback and duplicate sends. Credentials and SDK RemoteAuth backups are encrypted with `ENCRYPTION_KEY`; backups use the `whatsapp_archives.files` and `whatsapp_archives.chunks` GridFS collections. Background/native Chromium profiles, temporary SDK files, build output, and runtime logs still need worker filesystem storage. Keep the browser profile volume and encryption key when restoring or moving the server.

For the optional fictional SQLite demo in a separate checkout, set `DATABASE_PROVIDER=sqlite` and `DEMO_MODE=true`, then run `npm run demo:setup`. This legacy mode uses `DEMO_DATABASE_URL` and demo-only phone `9876543210` and PIN `2468`. `DEMO_MODE` controls demo providers and fixtures; it does not select the database. Do not run demo setup on the MongoDB installation.

## Production installation

The hosted installation runs the website, WhatsApp connection, sheet polling, automatic sending, and feedback form on Hostinger. It needs no running local PC, local browser, tunnel or Windows launcher. Your phone is needed to approve WhatsApp linking. MongoDB can remain on your existing Atlas cluster. Install and deploy the generated Apps Script for each spreadsheet.

**Managed hosting without a VPS:** use `WHATSAPP_LOGIN_MODE=socket` (the default). This uses the Baileys WhatsApp connection to provide QR login and sending directly from Node.js without Chromium. The QR connection was verified on this Hostinger account independently of the application. Accounts must be linked once through this transport; existing browser profiles cannot be converted. Credentials and Signal keys are encrypted in MongoDB and restored after a worker restart. Preserve `ENCRYPTION_KEY`. Contacts arrive during WhatsApp synchronization; missing recipients can be added by phone number.

The worker keeps the linked account connected independently of dashboard visits and automatically recovers interrupted socket sessions using their saved credentials. A stalled login retries after 60 seconds. **Log out of WhatsApp** stays available while connecting or waiting for a QR scan; it cancels older attempts and removes that account's authentication keys, browser profiles, encrypted session backups, cached contacts/groups, old QR and linked phone details before allowing a new login. Other organisations and your SmartLead login, sheets and leads are preserved. Reconnect requests a fresh QR without waiting for old contacts to load, and connection updates appear promptly without reloading sheet summaries. The QR still depends on WhatsApp and network response time. If the worker is offline, logout is saved and completes when the service restarts. Keep the hosting worker running for continuous connection and delivery.

The socket worker fetches WhatsApp's current web version instead of relying on the messaging library's bundled version, which WhatsApp can reject with status 405 before issuing a QR. The lookup is bounded and cached; a 405 forces a refresh, and lookup/rejection errors are shown on the connection screen. To check the actual network handshake without touching existing accounts, run `node scripts/diagnose-whatsapp-socket.mjs --latest-version`. After building, `node scripts/smoke-socket.mjs` exercises real QR generation, worker restart, full logout and fresh QR login through the standalone application using an isolated temporary SQLite database. Neither check links a WhatsApp account or sends messages, and neither prints QR contents or credentials.

After scanning, the worker saves the SDK's first 812 encryption keys in one atomic encrypted MongoDB batch instead of making 812 sequential database requests. A bounded cache serves committed keys without repeated downloads. Existing linked identities and stored keys remain compatible. The screen shows **QR scanned. Finishing WhatsApp login…** until WhatsApp reports the connection ready and authentication is saved. Setup recovery measures time without meaningful progress, and server logs report safe phase names without logging credentials or QR contents.

Google Sheets imports, recipient rotation, sending, delivery updates and feedback run without a local PC. New sheet connections use Apps Script. Socket WhatsApp login and sheet updates need no hosted browser. Existing public connections keep importing until their Apps Script is connected.

### Managed Hostinger Node.js deployment

1. Deploy this source with Node.js **22.18 or newer**, application type **Next.js**, build command **`npm run build`**, output directory **`.next`**, and the default entry file (**none**). Hostinger publishes the generated standalone server. The Next.js server hook starts the worker inside that server process; `npm start` is not required in Hostinger's managed runtime. The build traces the compiled worker and Prisma clients into the standalone package and copies static assets for serving. Explicit browser WhatsApp modes also include downloaded Chromium. A static HTML export cannot run this application.
2. In the website's Environment variables, keep its existing `MONGODB_URI`, `MONGODB_DATABASE=smartlead`, `SESSION_SECRET`, and `ENCRYPTION_KEY`. Set `DATABASE_PROVIDER=mongodb`, `DEMO_MODE=false`, `APP_URL` to the exact public HTTPS origin, and **`WHATSAPP_LOGIN_MODE=socket`**. Keep `PUBLIC_FEEDBACK_URL` empty for feedback on the same domain. Local `.env` and `.env.worker` files are not uploaded and do not change the host's configuration.
3. On Hostinger's `hbuilds` deployment layout, the embedded worker automatically uses the domain's `smartlead-data` directory outside replaceable versions. Optionally set `SMARTLEAD_DATA_DIR` to another writable **persistent directory on the server**. Leave the individual WhatsApp directory overrides empty unless explicitly using persistent locations. Retain this directory and the same encryption key when redeploying.
4. Allow the hosting server's outgoing IP in Atlas. On an existing installation, keep its database and keys. On a new installation, run `npm run db:setup` once to initialize SmartLead collections and indexes; this does not seed users or import local data.
5. Socket WhatsApp login needs outbound HTTPS and WebSocket access. New sheet connections need outbound HTTPS to script.google.com and script.googleusercontent.com. Each spreadsheet owner installs, authorizes and deploys its generated connector; Google OAuth client variables are unnecessary for Apps Script.
6. Apply the environment settings and redeploy. Runtime logs should show `hosted_worker_starting`, followed by `SmartLead worker started`. Check `https://your-domain/api/health` for `status: ok`, `database: mongodb`, **`workerManager: nextjs`**, and **`workerRunning: true`**. If startup fails, `workerDiagnostic` reports the safe reason. Then connect WhatsApp and scan the live QR on the hosted page.

The embedded worker automatically retries failures with a bounded delay, without stopping the website or disconnecting its shared database. A database lease allows one active worker across web instances; overlapping deployments wait for the previous worker to release ownership. The worker restores saved connections after acquiring its lease. Socket login and authorized sheet updates do not launch Chromium. Development and build processes never start production automation. `SMARTLEAD_EXTERNAL_WORKER=true` opts out when a separate service manages the worker; `npm start`, `npm run start:web`, Docker, and the Windows launcher set this automatically where appropriate. Hostinger must keep the server process running and restart it after server reboots.

If managed hosting cannot start Chromium, the runtime log reports `BROWSER_MISSING`, `BROWSER_SYSTEM_LIBRARIES`, or `BROWSER_HOST_CAPACITY`. Code cannot install missing system libraries without server permissions or bypass account process limits. Use the full Hostinger VPS deployment below for an environment that installs these dependencies and supervises all services. [Hostinger Node.js hosting options](https://www.hostinger.com/support/node-js-hosting-options-at-hostinger/).

### Complete Hostinger VPS deployment

Use a Linux VPS with Docker Engine and the Compose plugin installed. Upload the source, copy `.env.example` to a private server `.env`, and set the production values above. **For an existing website, preserve its database and encryption/session keys** so accounts and encrypted credentials remain usable. Set `SMARTLEAD_DOMAIN=your-domain` and `APP_URL=https://your-domain`, point the domain to the VPS, allow inbound ports 80/443, and allow the VPS outgoing IP in Atlas. Keep `PUBLIC_FEEDBACK_URL` empty.

In the project directory on the VPS, run:

```sh
docker compose -f docker-compose.yml -f docker-compose.hostinger.yml up -d --build
docker compose -f docker-compose.yml -f docker-compose.hostinger.yml ps
docker compose -f docker-compose.yml -f docker-compose.hostinger.yml logs --tail=80 web worker proxy
```

This starts database setup, the website, one worker with system Chromium, and Caddy for automatic HTTPS. Containers restart after crashes or server reboots while Docker is running. The worker's `browser-runtime` volume preserves WhatsApp login profiles across updates, and Caddy's volumes preserve HTTPS certificates. MongoDB remains the durable application database. The website starts with `npm run start:web` because Compose already supervises a separate worker.

Check the public `/api/health` for `workerRunning: true`, then register or sign in and scan WhatsApp's live QR on the hosted page. Linux server profiles are created on the server; Windows profiles are not copied. Updating the source and repeating `up -d --build` preserves volumes. Do not run `down -v` during an update. Back up MongoDB, encryption keys, and the browser volume. No PostgreSQL, Redis, local PC, or Cloudflare tunnel is required.

If an HTTPS reverse proxy already exists, use just `docker compose up -d --build` and forward it to `127.0.0.1:3000`; `deploy/Caddyfile` also works with a host-installed Caddy. Do not bind a second proxy to ports already used by another service.

Without Docker, install Chromium and its system libraries, set `CHROME_PATH` and persistent storage, then run `npm ci`, `npm run db:setup`, `npm run build`, and supervise **`npm start`** as one service. It launches both processes; do not separately start another worker.

For a split deployment that keeps the website on managed Hostinger and the worker on a Hostinger VPS, start the website with **`npm run start:web`**. On the VPS, create a private `.env.worker` with the website's MongoDB settings, secrets, and public `APP_URL`, then run `docker compose -f docker-compose.worker.yml up -d --build`. Its browser volume is persistent and no local PC is involved.

### Temporary lead storage

Live sheet connections use temporary storage by default, without an extra hosting setting. `LEAD_STORAGE_MODE=temporary` makes the policy explicit. `permanent` is an opt-out for legacy installations and isolated regression fixtures; fictional DEMO sheets remain isolated.

- Sent rows stay in Google Sheets and are skipped during import. Only unprocessed or unconfirmed work occupies lead collections.
- After a confirmed sheet update, completed lead data, assignments, message bodies, feedback, follow-ups, lead audit entries and jobs are deleted. A pending or uncertain sent notification delays cleanup until resolved.
- Feedback links keep a small lookup containing connection/source references, encrypted source identity, version/hash guards, and their original expiry. It contains no customer details, message body or feedback text. MongoDB TTL and worker housekeeping remove expired lookups.
- Opening a link reads its lead from Sheets, with a bounded 15-second RAM cache. Submitting feedback first commits a temporary database job with zero Google calls; source verification and the sheet update run after the response. Each successful update clears the temporary data again.
- A bounded RAM-only WhatsApp message cache supports short protocol retries without retaining completed message bodies in the database.
- Connection records retain aggregate sheet totals. Successful per-poll import/write logs are not accumulated. Completed lead-related jobs and successful sheet logs are cleared during housekeeping; recent error logs and non-lead control-job history expire after a day. Existing confirmed records are checked against the source and cleaned gradually, including paused sheets.
- Cleanup never uses a blind age limit for pending feedback, unconfirmed writes or uncertain sends. A sheet outage can temporarily grow the queue; restoration lets it drain and clear. No schema setup, seed or database reset is required on MongoDB redeployment. The worker creates the new lookup indexes before processing jobs.

Check `/api/health` for `storage.leadMode: "temporary"` and `workerRunning: true`.

### Upload package

Run `npm run package:hostinger` in this checkout to create `data/smartlead-hostinger.zip`. The archive contains deployment source and the example environment file. It excludes private `.env` files, local databases, session profiles, generated clients, build output, and installed dependencies. Hostinger builds and generates platform-specific clients from source. Configure production secrets in Hostinger or in the VPS's private `.env`; do not upload the local development `.env`.

### Hostinger registration says Invalid request origin

In the website's Hostinger dashboard, open **Environment variables**, set `APP_URL` to that website's exact public HTTPS address (for example `https://your-site.hostingersite.com`, without `/register`), and click **Apply changes**. Restart or redeploy that same website and wait for the deployment to finish. Changing the local PC's `.env` does not change Hostinger's runtime environment. `APP_URL` also controls secure login cookies and feedback links, so keep it configured even behind a reverse proxy. Never remove origin validation or trust arbitrary forwarded-host headers to bypass a mismatched setting.

Also configure `DATABASE_PROVIDER=mongodb`, `MONGODB_URI`, `MONGODB_DATABASE=smartlead`, `DEMO_MODE=false`, `SESSION_SECRET`, and `ENCRYPTION_KEY` in Hostinger. Keep secret values private; the repository deliberately excludes `.env`. Allow the hosting server's IP in Atlas and run `npm run db:setup` on the host before the first registration.

Enter only the connection-string value in Hostinger's `MONGODB_URI` field, without a `MONGODB_URI=` prefix or surrounding quotes. Some hosting environment loaders pass dotenv quotes literally, which can prevent the application from loading. SmartLead accepts one matching pair of surrounding quotes and trims surrounding whitespace; malformed values still fail safely.

Run `npm run config:check` on the hosting server, or inspect the `smartlead_configuration` entry printed by `npm start`. It lists missing/invalid variable names and the application origin without printing database credentials or keys. Then check `/api/health`: it should return `status: ok` and `database: mongodb`. A database health error must be fixed separately from an origin mismatch. See [Hostinger environment-variable instructions](https://www.hostinger.com/support/how-to-edit-or-add-environment-variables-after-deployment/) and [redeployment instructions](https://www.hostinger.com/support/how-to-redeploy-a-node-js-application/).

If compilation succeeds but registration fails, open the website's **Runtime logs**, rather than deployment/build logs. Refresh `/api/health` to generate a `database_health_error` entry. The health response and runtime log identify common failures with a safe `diagnostic.reason`, including authentication, database permissions, network/DNS/TLS, and a missing or incompatible Prisma engine. Missing-engine diagnostics include the required `engineTarget`; generate that target and include the engine in the runtime package. Prisma initialization errors use `errorCode`, which the diagnostic preserves as `prismaCode`. Raw error messages, database credentials, and filesystem paths are never returned. See [Hostinger runtime-log instructions](https://www.hostinger.com/support/how-to-use-node-js-runtime-logs-at-hostinger/).

If runtime logs report `Error parsing resolv.conf: option ... is not recognized`, Prisma's SRV DNS resolver cannot read the hosting server's resolver configuration. Set Hostinger's `MONGODB_URI` to the cluster's **standard `mongodb://` connection string**, including all replica-set members and the correct `replicaSet`, `authSource`, and `tls=true` options. Keep `MONGODB_DATABASE=smartlead`, apply the environment changes, restart the app, and confirm `/api/health` returns `status: ok`. Obtain the standard connection details from Atlas; changing only the URI prefix is insufficient. Keep credentials private and preserve TLS verification. This workaround leaves the hosting server's shared DNS configuration unchanged. Standard connection strings require updating the seed list if Atlas changes the cluster members; see [MongoDB connection-string formats](https://www.mongodb.com/docs/manual/reference/connection-string/).

## Google Sheets

Enable the Google Sheets API in your Google Cloud project.

**OAuth:** set `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, and `GOOGLE_REDIRECT_URI`. Register the exact callback `https://your-domain/api/integrations/google/callback` in Google Cloud. Open Settings → Integrations → Connect Google account. Refresh tokens are encrypted in the database. The requested `spreadsheets` scope supports arbitrary pasted sheet URLs without Drive listing; only sheets the account can access are available.

**Service account:** base64-encode the service account JSON into `GOOGLE_SERVICE_ACCOUNT_BASE64`. Share each spreadsheet with the service account's `client_email` as **Editor**. Keep the environment secret server-side.

Add a Google Sheet, select a tab, map its source fields, and either map a unique existing Lead ID or explicitly approve adding a SmartLead ID column. Source identity is immutable after connection. Configure a separate connection for another tab. Map output fields to distinct application-managed columns. Automatic column creation requires explicit approval in the connection form.

Imports scan the source and compare fingerprints; unchanged customer data is not rewritten. Stable source IDs and database uniqueness prevent repeated imports. Row metadata anchors output writes to row identity, so a reorder does not turn a saved row number into authorization to write elsewhere. Missing/changed IDs and deleted/ambiguous rows stop writeback. Only mapped managed fields are written; null entries skip unrelated cells and RAW writes avoid formula interpretation.

Externally edited managed cells trigger a conflict instead of being silently overwritten. Compare the source with the pending database update, resolve the managed cell deliberately, then retry writeback from the lead detail screen. During initial metadata attachment, avoid sorting/editing the sheet; detected changes stop synchronization and show a troubleshooting message. Metadata adds no replacement customer information. Large initial imports can take multiple quota-limited retries. Schedule intervals must be at least 60 seconds.

Google Sheets does not provide a compare-and-swap transaction with the application database. Metadata and identity checks prevent row-address mistakes, but editors should avoid modifying application-managed columns while a write is in progress. For live connections, Google Sheets is the lasting lead and feedback record; the database holds unconfirmed updates until they are safely saved.

## WhatsApp

Add internal recipients in Sales Team, then configure each sheet's recipients, accountable-owner strategy, and sender in Lead Distribution. Only selected, active employees can receive customer information. Daily limits and pending-workload capacity are enforced. “Notify everyone” creates one primary owner and multiple notification records; notification-only recipients do not get an editable feedback link.

**Browserless QR login (default):** `WHATSAPP_LOGIN_MODE=socket` uses Baileys directly in the hosted Node.js process. Open **Connect WhatsApp**, scan the QR with your phone, and choose recipients. The encrypted database authentication survives worker restarts. This is an unofficial WhatsApp integration, like the browser provider; provider changes can require adapter updates. Uncertain submissions are held for review and reconciled only against a reserved message identifier, exact recipient, and body, without resending.

**Optional background browser login:** `WHATSAPP_LOGIN_MODE=background` loads the original site's QR. The dedicated browser runs without a visible window and persists its profile in `data/whatsapp-web/`. Browser control binds to loopback only. `WHATSAPP_LOGIN_MODE=native` opts into a visible desktop window with **Open WhatsApp Web**. These modes require a host that can run Chromium.

**Legacy RemoteAuth provider:** `WHATSAPP_LOGIN_MODE=headless` selects the earlier SDK-managed QR login explicitly. RemoteAuth archives are encrypted. Wait at least one minute after initial authentication for the first archive backup before restarting. Both browser modes use the WhatsApp Web adapter after authentication; a submission record does not guarantee delivery or reading.

**Official Meta provider:** add a phone number ID and system-user access token in WhatsApp Connections. Set the API version in `META_GRAPH_VERSION`; configure `META_APP_SECRET` and `META_WEBHOOK_VERIFY_TOKEN`. Register `https://your-domain/api/webhooks/whatsapp` as the callback and subscribe the WABA to message status events.

Each sheet using Meta must name an approved template and approved language. Its body must accept these five text parameters in order: **customer name, customer mobile, project, assigned employee, feedback URL**. Notifications always use a template, including outside any customer-service window. Confirm the template and internal-recipient authorization in your own Meta account. Signed webhooks update sent/delivered/read states monotonically. Secrets are encrypted and omitted from API responses.

Submission timeouts and worker crashes during a possible send are flagged **uncertain** and held for human reconciliation. Confirmed failures have an explicit Retry action. Disconnected-account jobs remain queued and resume after reconnection. The system cannot promise exactly-once delivery when an external provider has accepted a message without returning a reliable response.

## Security and operations

- Salted scrypt password hashing; signed, revocable server sessions in HttpOnly cookies; optional TOTP; SMTP password resets; role checks on every protected API.
- Super administrators manage integrations and users. Managers access assigned sheets and their configured employees. Executives access only active primary assignments. New managers can be created in Settings → Roles & access; create executive logins when adding a team member.
- New feedback links use `/f/` followed by a 22-character random token (128 bits), store only its hash, expire, and are revoked on reassignment. Previously shared signed `/feedback/` links remain supported. A link grants access to one assignment; treat it as a password. Feedback submissions use optimistic versions to prevent concurrent overwrites. Never place feedback URLs in analytics or access logs; reverse proxies should suppress/redact `/f/`, `/feedback/` and `/api/feedback/` paths.
- Durable database outbox, atomic claims, exponential backoff, eight-attempt dead-letter handling, sequential worker send pacing, stale-lock recovery, and privacy-safe application logs. Settings → Automation health exposes pending/dead-letter work.
- Back up the SmartLead MongoDB database, encryption keys, and browser profiles; test restores. Health: `GET /api/health`. Observe worker errors and dead-letter counts. Configure SMTP for real reset email delivery; unconfigured resets return a generic response without pretending to send mail.
- Data retention is deliberate: set `RETENTION_DAYS` (minimum 30), run `npm run retention` to preview, then `npm run retention -- --apply` to redact eligible closed application records. This removes customer/contact text from leads, feedback and message bodies, revokes access, and retains pseudonymous source-identity tombstones to prevent re-import. It does not modify the original spreadsheet; handle its retention separately.
- Use this system only for an authorized sales workflow and authorized internal recipients. There is no customer broadcast, contact scraping, or automatic customer-facing marketing flow.

## Verification

```sh
npm run typecheck
npm test
npm run test:mongodb
npm run build
# With npm run dev running; Windows uses installed Edge by default:
npm run test:e2e
```

The regular suite uses an isolated SQLite fixture for legacy compatibility. `npm run test:mongodb` runs the workflow, organisation-isolation, transaction, uniqueness, and encrypted-archive tests against an isolated local MongoDB replica set; it never uses your Atlas database. Its first run downloads a MongoDB test binary into ignored `data/mongodb-test-binaries/`. Browser tests use the separate fictional demo workspace. Live Google/Meta/phone authentication and Docker deployment still require checks in the target environment.

API details: [docs/API.md](docs/API.md). The schema, migrations, worker and providers are in `prisma/`, `src/worker.ts`, and `src/lib/`. The UI is in `src/components/`.
