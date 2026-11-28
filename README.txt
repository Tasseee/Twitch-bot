TWITCH CLAIMER 1.9.0 - SMART AUTOMATION + TWITCH CHAT API
==================================================

WHAT CHANGED IN 1.7.0
- Each Twitch channel appears only ONCE in the main list.
- Account 1 and Account 2 have separate status, channel-point balance and session estimates on that row.
- The Show button opens both account windows for that channel.
- Start/Pause and Remove operate on both accounts for that channel.
- Stream windows are opened one after another, with a short gap after each page loads.
- Live-status and channel-point inspections are serialized through one queue to reduce CPU/network spikes.
- Offline checks use multiple Twitch page markers and still require five confirmations over at least two minutes.
- Offline probes are run sequentially, not by three simultaneous workers.
- When either account confirms a channel is OFFLINE (five confirmations over at least two minutes), both account windows for that channel close together. The status for both account rows is set to OFFLINE.
- A confirmed LIVE status detected by either account is immediately synchronized to both account rows. If the partner window had been closed, it is opened again through the serialized open queue.
- LIVE badges are green and OFFLINE badges are red, with checking/unknown shown in their own colors. The main UI now uses a modern dark violet/cyan dashboard design.
- New channels are opened in BOTH accounts by default.
- Each account has its own persistent Electron session and Twitch cookies.
- When dual-account mode is enabled, existing saved channels are synchronized
  to the other account on startup.
- If a channel already exists on one account, adding it creates only the
  missing account entry instead of making a duplicate.
- A settings window is available from the main screen.
- Balance-verified session point increases are ranked by channel in the top-8 leaderboard, with Account 1 and Account 2 values shown separately.
- Newly detected session-point gains animate from the channel card into the leaderboard.
- System respects reduced-motion preferences when available.


GIVEAWAY MONITOR (1.7.0)
- The main overview includes Giveaway Monitor settings and per-account status.
- Enter the exact Twitch login name for Account 1 and Account 2. Each name must
  match the account currently signed in to that account's separate Twitch window.
- Add participation phrases separated by commas (default: 15m, 100m, !join).
- A phrase is detected when at least the configured number of different chat
  usernames post that exact phrase within 45 seconds (default: 5).
- When detected, the app attempts to post that phrase once in each configured
  account's chat for that channel. It does not repeatedly retry a failed send.
- The option "Bring the stream window forward and show a notice when a giveaway is detected" is available in the dashboard and enabled by default. When the threshold is reached, the stream window whose chat detected the giveaway is restored/shown and a dashboard popup lists the channel, participation word and chatter count. This option is saved with the other Giveaway Monitor settings.

- The overview distinguishes a send attempt from an echo confirmed by the
  configured account name appearing in chat.
- A win alert requires a visible chat message containing the exact configured
  Twitch username and a winner phrase such as "winner", "won", "gewonnen",
  "Gewinner", "congratulations", or "Glückwunsch". This is a best-effort text
  heuristic; channel-specific formats and image/overlay-only announcements
  may not be recognized.
- When a likely win is detected after participation, the app opens that
  channel's stream window using the matching account session and shows a
  dashboard popup with the matched account and participation word.
- The Minecraft message is only prepared as an editable draft and can be
  copied. The app does NOT send that Minecraft message.
- Giveaway monitoring is disabled by default. Configure and save it in the
  overview before enabling. Only use chat participation where the channel's
  rules allow it. Twitch may change its chat page structure at any time.

SETTINGS
- Open new streams in both accounts (enabled by default).
- Sign in to Account 1 and Account 2 separately.
- Enable or disable automatic page reload and choose 15, 20, 30, or 60 minutes.
  Only confirmed OFFLINE pages are reloaded; LIVE pages are skipped.
- Choose the bonus-check interval: 10, 15, or 30 seconds.
- Choose whether the PC should be kept awake while the Claimer is running.

FIRST START
1. Extract this ZIP into a folder.
2. Install Node.js LTS from https://nodejs.org/ if it is not installed.
   During setup, enable the option to add Node.js to PATH.
3. Close old command windows after installation.
4. Double-click START-TWITCH-CLAIMER.bat.
5. The first start downloads Electron using npm/npx; an internet connection
   is required for this download.
6. Open Settings and sign in to Account 1 and Account 2 separately.
7. Leave "Neue Streams in beiden Accounts oeffnen" enabled.
8. Enter a Twitch channel and click Add. One channel row should appear.
   Under it, Account 1 and Account 2 are shown on separate lines.

IMPORTANT ABOUT THE TWO LOGINS
- Account 1 uses the compatibility session "persist:twitch".
- Account 2 uses the separate session "persist:twitch-account-2".
- Sign in to each account in its own login window. Do not assume one login
  automatically signs in the other account.
- In dual-account mode, the account dropdown is only used when dual-account
  mode is switched off.

DATA AND COMPATIBILITY
- Existing Account 1 cookies are preserved.
- Existing saved channels are copied to Account 2 when dual-account mode is on.
- Existing history/statistics remain associated with the account recorded in
  the data file; the program does not rewrite historical points.
- Stream list, settings and statistics are saved in the Electron userData
  folder as twitch-claimer-data.json.

- After every bonus-chest click, the app reads the Twitch channel-points balance
  immediately before the click using repeated stable readings and checks the
  new balance up to seven times after every click attempt. The +50
  claim/statistic is recorded only when two consecutive readings confirm an
  increase of exactly 50 points. Larger combined changes are treated as
  ambiguous and are not split into a chest reward plus estimated extra points.

REAL TWITCH POINTS VERIFICATION
- On the first-ever baseline for an account/channel, the app waits at least
  30 seconds for Twitch's page to finish loading/hydrating, then requires four
  matching readings. Positive changes during the first 10 minutes after this
  initial baseline are absorbed into the starting balance, not counted as new.
- The last confirmed balance and its baseline timestamp are stored in the
  existing local watchState data per account/channel and reused after restarts.
- The confirmed baseline is kept across later LIVE sessions; it is not reset
  whenever the channel goes LIVE again.
- Before clicking a bonus chest, the app confirms that the chest is visible and
  reads a stable current balance from Twitch's visible chat panel. It does not
  click if a stable pre-click balance cannot be read.
- After the click, it checks the balance up to seven times. A 50-point chest is
  counted only after at least two consecutive readings confirm an increase of
  exactly 50. If the observed increase is larger or otherwise ambiguous, the
  balance is updated as the new baseline but no chest or extra points are booked.
- After each five minutes of locally observed LIVE time, the app checks the real
  Twitch balance and requires repeated readings to confirm any change.
- A single balance increase of 300 points or more is never credited
  automatically, regardless of how long the local watch timer has been running.
  It is treated as a corrected starting balance instead. This deliberately
  favors avoiding false gains over recording a very large delayed balance update.
- On startup, old balance-jump records of 300 points or more from previous versions
  are marked unverified and excluded from totals/rankings. The history entries
  remain in the data file for transparency; unrelated history is not deleted.
- Smaller confirmed balance increases outside a chest-click verification are
  logged as observed changes. During a chest-click verification, non-exact or
  combined increases are not assigned to a chest or to watch earnings.
  Redemptions that lower the balance are not counted as points earned.
- Old unverified estimates in the previous watch/streak/claim history are
  preserved in the data file but excluded from current totals and rankings.
- The app's local LIVE-time timer is not Twitch's own watch-time confirmation.
  Twitch decides whether/when it credits points, subscription multipliers,
  active-watching bonuses and Watch Streak rewards. The dashboard only counts
  point changes that it can read from the signed-in Twitch session.
- The viewer balance is read from Twitch's visible chat panel; it is not an
  official Helix balance endpoint. Twitch's page structure can change.

OTHER BEHAVIOUR
- Stream windows are kept minimized/in the taskbar after opening.
- Account statistics are separate per Twitch login. Points shown as collected are only those confirmed by an observed Twitch balance increase; local LIVE-time measurements are shown separately.
- Ads and uncertain player states are not treated as confirmed OFFLINE states.
- One account confirming OFFLINE closes the same channel tab in the other account too. A single OFFLINE signal is not enough; five checks spanning at least two minutes are still required.
- When either account positively detects LIVE, the status is synchronized to the other account and a missing partner window is reopened.
- LIVE pages are not reloaded by the automatic reload feature.
- The displayed watch/streak point totals are estimates, not Twitch's official
  account balance. Twitch controls whether it credits watch time and points.

TROUBLESHOOTING
- If Windows reports that node, npm, or npx cannot be found, reinstall Node.js
  LTS with Add to PATH enabled, then close and reopen the command window.
- If only one account window opens, open Settings and check that dual-account
  mode is enabled. Confirm that you signed in separately to both accounts.
- If a channel status is shown as unknown, Twitch may be showing a loading, ad,
  or player-error state; unknown is intentionally not treated as offline.
- If a Twitch page appears logged out, use the login button for that account.


AUTOMATION PROFILES
- Select Responsive, Balanced, or Energiesparen in Settings.
- Responsive uses faster LIVE-status checks, tighter inspection spacing, more
  frequent helper/watch-time ticks, and quicker Giveaway chat polling.
- Balanced is the default and uses the existing 60-second LIVE check, 1.8-second
  inspection gap, 30-second helper/watch ticks, and 5-second Giveaway polling.
- Energiesparen stretches background checks and chat polling to reduce CPU work.
- These profiles only adjust the background task cadence. The manually selected
  bonus-chest interval (10, 15, or 30 seconds), stored channels, account sessions,
  and Giveaway settings are kept separately and are not overwritten by a profile.

PERFORMANCE / RESOURCE SAVING
- Twitch stream windows use Chromium background throttling while minimized/hidden.
  The main-process checks continue, but Twitch's background page rendering may
  update more slowly than a visible window.
- The bonus chest check defaults to 15 seconds. The selectable intervals are
  10, 15, and 30 seconds; older saved 5-second settings are migrated to 15.
- Giveaway chat capture is polled every 5 seconds; incoming chat rows are still
  collected by a MutationObserver in the Twitch page.
- Live-status checks are spaced at 60 seconds, and the inspection queue waits
  1.8 seconds between stream windows.
- Cookie/player helper checks run every 30 seconds.
- Local watch-time accounting uses a 30-second main-process timer instead of
  10-second timer ticks.
- Unchanged Channel Points readings no longer trigger a full dashboard redraw.
- These changes reduce repeated background work. They do not unload Twitch
  pages: memory use still depends heavily on the number of open stream windows.
  Dual-account mode opens one Twitch page per account for each channel.
- If a giveaway/chat reaction seems too slow or a hidden Twitch page stops
  updating, bring that stream window forward. A real Windows/Twitch measurement
  is still needed to compare CPU/RAM before and after the changes.


VERSION 1.8.1 – PERFORMANCE & DIAGNOSTICS
--------------------------------------------------

GIVEAWAY CHAT / AUTOMATIC PARTICIPATION
- The chat observer tracks both inserted chat rows and text changes in reused
  Twitch DOM rows. It uses row signatures so one message is not counted twice.
- The chat editor is searched for repeatedly for up to about seven seconds after
  Twitch finishes loading, rather than only once immediately after page load.
- Sending attempts are serialized through one shared queue with a 2.5-second
  gap between account/channel attempts.
- The sender first tries Twitch's send button. If that path does not send and the
  text remains in the editor, it uses an Enter-key fallback after focusing the
  Twitch window.
- An empty editor alone is NOT treated as a confirmed chat echo. The participant
  remains in "sent / echo pending" until the configured account and exact phrase
  appear in chat. Early echoes arriving while the state is still "sending" are
  accepted and preserved.
- A previously confirmed chat echo is not downgraded to failed by a later
  window/UI error.
- The queue stops a queued attempt if Giveaway monitoring was disabled before
  that attempt starts. It does not automatically retry uncertain sends, to avoid
  duplicate chat messages.
- Twitch may change chat selectors or send behavior. A live test with the two
  logged-in accounts is still required.

CHANNEL POINTS / BONUS CHESTS
- The last confirmed point balance and the time when its first baseline was
  captured are stored in the existing watchState data, keyed per account and
  channel, and reused after a program restart.
- For a first-ever baseline, the app waits at least 30 seconds after page load
  and requires four matching readings. Positive changes during the first 10
  minutes after that first baseline are absorbed into the baseline, not counted.
- Single jumps of 300 points or more are never automatically credited. They
  update the comparison baseline but are excluded as earnings. The same
  inclusive threshold is used to invalidate suspicious legacy history records.
- A bonus chest is only recorded as +50 after repeated post-click readings show
  an increase of at least 50. Unclear or unusually large changes are not booked.
- The balance is read from Twitch's visible channel-points UI, not from an
  official Helix balance endpoint. Twitch's page structure can change.
- IMPORTANT LIMIT: The initial 10-minute settling phase plus the persistent
  baseline reduce false gains, but a first-ever delayed balance load that
  appears more than 10 minutes later and increases by less than 300 points
  cannot always be distinguished from a genuine gain by visible-page scraping
  alone. The first baseline still needs a real Twitch UI test; DOM-only scraping
  cannot guarantee perfect classification.

DATA SAFETY
- If the local JSON file is unreadable or malformed, startup stops with an error
  instead of continuing with blank defaults and overwriting the user's file.
- Settings fields unknown to this version are preserved during normalization.
- Data writes use a temporary file followed by rename to reduce the risk of a
  partially written JSON file. This is not a substitute for a backup.

SMART AUTOMATION / PERFORMANCE / STATISTICS
- The dashboard includes an Automation Center showing active streams, open
  Twitch windows, queued inspections and queued Giveaway sends.
- The Performance Manager samples Electron application process metrics every
  10 seconds: CPU usage, working-set memory, process count and renderer count.
  These values describe the app's Electron processes, not the whole Windows PC.
- Statistics PRO shows verified point totals for the current month and a
  seven-day daily points chart. Unverified or invalidated history is excluded.
- Notification Center displays important events from the local activity log.
- Native Windows notifications for detected Giveaways and detected wins can
  be switched on/off in Settings. The existing "bring stream forward" Giveaway
  option is respected.

TEST STATUS
- Main source and embedded chat scripts pass static JavaScript syntax checks.
- Balance-delta simulations cover 0→1,300 (not credited), 0→300 (not credited),
  unchanged balance (0), 1,300→1,310 (+10), and a redemption decrease (0 earned).
- No actual Windows/Electron/Twitch login session or live chat send was run in
  this environment. CPU/RAM figures must be measured on the user's PC.

UI / POINT RANKING
- The ranking is based on the verified sessionPoints values for Account 1 + Account 2 per channel.
- Twitch channel balance is still displayed separately and is not used as earned-session ranking.
- Floating point animations trigger only when the app detects a positive session-point increase after initial state load.


VERSION 1.8.1 – PERFORMANCE, DIAGNOSTICS & BACKUP
--------------------------------------------------

- Log-triggered data saves are debounced and written asynchronously through a
  temporary file and atomic rename. A final synchronous flush is reserved for
  application shutdown.
- Dashboard state updates are coalesced to reduce repeated full UI rendering.
- Verified statistics are cached briefly to avoid rescanning large histories for
  every log entry.
- Stream diagnostics summarize LIVE/OFFLINE/unknown channels, readable balances,
  and secured point baselines in the Automation Center.
- The Performance Manager also attempts to map renderer PIDs to stream windows
  and shows the highest measured per-window CPU consumers when Electron exposes
  a matching process ID. Some Twitch windows may share or change renderer PIDs.
- Each account/channel line now displays whether its channel-points baseline
  has been captured, and the stored baseline can be inspected in its tooltip.
- A per-account Baseline button lets the user manually capture a stable visible
  Twitch balance as the new comparison value. It restarts the 10-minute settling
  phase and does not credit the balance as earnings.
- Giveaway statistics show attempted entries, chat-echo confirmations and
  detected wins separately for Account 1 and Account 2.
- A small always-on-top Floating Overlay can be opened from Settings. It shows
  active/LIVE stream counts and pending giveaway sends.
- Settings include manual JSON backup and restore. Restore validates the JSON,
  automatically backs up the current data file, and restarts the app. Backups
  include local history/settings and OS-encrypted Twitch API tokens. Tokens can
  normally only be decrypted under the same OS user profile; Twitch cookies
  and browser login sessions are not exported.
- The current 1.9.0 work is on branch giveaway-dashboard-1-7-0 and is proposed
  in PR #1; it has not been merged into main.

VERSION 1.9.0 – OFFICIAL TWITCH CHAT API
-----------------------------------------

- Giveaway participation can now send messages through Twitch's official
  Send Chat Message endpoint when the corresponding Account 1 / Account 2 API
  login is connected.
- Each account is authorized separately through Twitch OAuth using the
  PKCE-enhanced Authorization Code flow. The app requests only
  user:read:chat and user:write:chat.
- Tokens are encrypted with Electron safeStorage before being saved in the
  local data file. Tokens are never written into source code, logs, or the
  GitHub repository. The Client ID is stored as a normal app setting; no
  Client Secret is required for the PKCE public-client flow.
- Twitch identity is checked after authorization. If a Giveaway Twitch name is
  configured, it must match the connected API login before API sending is used.
- EventSub channel.chat.message subscriptions read chat messages over Twitch's
  WebSocket transport when the account connection and subscription succeed.
  The existing Twitch-page DOM reader remains the per-channel fallback when
  EventSub cannot connect or subscribe.
- A successful API response means Twitch accepted the send request; it does
  not prove that the message was ultimately displayed. The app still waits for
  the account's exact chat echo before marking participation confirmed.
- If an API-connected send fails, the app does not automatically retry through
  the DOM sender, avoiding accidental duplicate messages. Disconnecting an
  API account removes its locally stored encrypted tokens; it does not change
  the separate Twitch browser session.

SETUP FOR THE OFFICIAL CHAT API
-------------------------------
1. Register a Twitch Developer application as a public/PKCE client.
2. Add this exact OAuth Redirect URL to the app:
   http://localhost:41783/twitch-oauth-callback
3. Copy the app's Client ID into the Official Twitch Chat API section of the
   Giveaway Monitor.
4. Click "Mit Twitch verbinden" separately for Account 1 and Account 2, and
   approve the requested chat permissions in Twitch.
5. Make sure each API login matches the corresponding Giveaway Twitch name.
6. Enable Giveaway monitoring. If a connected account's EventSub subscription
   is unavailable for a channel, the app falls back to that stream window's
   Twitch-page chat reader.

IMPORTANT API NOTES
-------------------
- Do not put OAuth access tokens, refresh tokens, or Client Secrets into chat,
  screenshots, source files, or GitHub.
- The redirect URI uses local port 41783. If another app already uses that
  port, close it before connecting Twitch.
- The API login is independent of the browser login. Both must be authorized
  for the intended accounts.
- Twitch controls its chat rate limits, moderation, eligibility and message
  delivery. Use the feature only where the channel's rules allow participation.
- Backups may contain encrypted Twitch API token blobs. Restore them under the
  same OS user profile that encrypted them; otherwise disconnect and reconnect
  each API account from the dashboard.
- Twitch can change API/EventSub behavior. An offline build or static syntax
  check does not replace a live login and chat test.

EVENTSUB RELIABILITY
--------------------
- The client enforces a welcome timeout and a keepalive watchdog. A silent or
  stalled WebSocket is closed so the account can reconnect.
- On Twitch's session_reconnect message, the app opens the supplied reconnect
  URL and keeps the previous socket until the replacement socket welcomes.
  It closes the old socket only after the new Welcome message arrives.
- A failed EventSub subscription for one channel no longer blocks attempts for
  later channels. That channel keeps using the Twitch-window DOM fallback.
- API sending also prepares the matching account's Twitch window so the DOM
  echo fallback is available even when that account had no stream row open.
- EventSub stays disconnected while Giveaway monitoring is disabled. Turning
  the monitor off, disconnecting an API account, or quitting the app closes the
  active socket and any socket being replaced during a reconnect.
- EventSub reads the subscription type from the correct payload field and
  deduplicates recently delivered message IDs to avoid counting redeliveries.
- A pending OAuth callback listener is cancelled when the app exits. Only one
  browser OAuth login can run at a time because the app uses one fixed local
  callback port.
- Expiring access tokens are refreshed only after Twitch rejects validation
  with HTTP 401. Network failures and server errors do not rotate refresh tokens.

STATIC SMOKE TESTS
------------------
- Run `node tests/verify-static.js` from the extracted project folder.
- This checks JavaScript syntax for the main Electron file, dashboard and
  embedded Twitch page scripts, plus static safeguards around OAuth, token
  encryption, EventSub recovery and renderer data exposure.
- Static checks do not prove that Twitch OAuth, EventSub or real chat delivery
  work on a live Windows system.

TEST STATUS FOR 1.9.0
---------------------
- Main Electron source passed a JavaScript syntax check.
- The dashboard script and all eight embedded Twitch-page scripts passed
  separate JavaScript syntax checks.
- No real Twitch OAuth authorization, EventSub WebSocket session, live chat
  send, or Windows safeStorage round-trip was performed in this environment.
- EventSub, OAuth permissions, token refresh, backup/restore and sending must
  still be tested on Windows with the user's own Twitch developer Client ID
  and authorized accounts.
- No actual Windows CPU/RAM benchmark was performed.
