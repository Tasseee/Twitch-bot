// Twitch Claimer 1.9.0 - Nebula Dashboard fuer zwei Accounts
// Start: npx electron twitch-claimer-v2.js

const { app, BrowserWindow, ipcMain, shell, powerSaveBlocker, clipboard, dialog, Notification, safeStorage } = require('electron');
const fs = require('fs');
const path = require('path');
const http = require('http');
const https = require('https');
const crypto = require('crypto');

// ====== EINSTELLUNGEN ======
const POINTS = 50;        // Punkte pro abgeholter Truhe (für die Statistik)
const DEFAULT_CHECK_SECONDS = 15; // Energiesparender Standard: Bonus-Truhe alle 15 Sekunden prüfen
const LIVE_STATUS_INTERVAL_MS = 60 * 1000; // Live-Status alle 60 Sekunden prüfen; fünf Offline-Bestätigungen bleiben erhalten
const LIVE_STATUS_INITIAL_DELAY_MS = 8000; // Twitch-Oberfläche nach dem Laden rendern lassen
const OFFLINE_CONFIRMATIONS_REQUIRED = 5; // Fünf aufeinanderfolgende Offline-Signale erforderlich
const OFFLINE_CONFIRMATION_MIN_SPAN_MS = 2 * 60 * 1000; // Signale müssen mindestens 2 Minuten umfassen
const OFFLINE_RECHECK_INTERVAL_MS = 5 * 60 * 1000; // Offline-Kanäle alle 5 Minuten erneut prüfen
const OFFLINE_PROBE_WAIT_MS = 10000; // Zeit für Twitch, den Player-Status zu rendern
const STREAM_OPEN_GAP_MS = 2200; // Abstand zwischen zwei neu geöffneten Twitch-Fenstern
const INSPECTION_GAP_MS = 1800; // Prüfungen verschiedener Twitch-Fenster stärker verteilen
const PAGE_ASSIST_INTERVAL_MS = 30000; // Cookie-/Player-Hilfsprüfung nur alle 30 Sekunden
const WATCH_TIME_TICK_MS = 30 * 1000; // lokale Live-Watchzeit mit weniger Timer-Aufrufen erfassen
const WATCH_TIME_BLOCK_MS = 5 * 60 * 1000; // normale Kanalpunkte alle 5 Minuten
const WATCH_STREAK_MIN_SESSION_MS = 10 * 60 * 1000; // Mindest-Watchzeit je beobachtetem Stream
const WATCH_STREAK_MIN_GAP_MS = 30 * 60 * 1000; // Mindestabstand zwischen beobachteten Streams
const MAX_AUTO_BALANCE_DELTA = 300; // Sprünge ab 300 Punkten gelten als unklare Baseline und werden nie automatisch gutgeschrieben.
const CHANNEL_POINTS_BASELINE_WARMUP_MS = 30 * 1000; // Twitch-Balance erst nach 30 Sekunden Lade-/Hydrationszeit als Ausgangsstand akzeptieren.
const CHANNEL_POINTS_BASELINE_SETTLE_MS = 10 * 60 * 1000; // Erste 10 Minuten nach der allerersten Baseline: verzögerte Kontostand-Hydration nicht als Verdienst zählen.
// ===========================

// Jeder Account bekommt eine eigene persistente Electron-Session (eigene Twitch-Cookies).
const ACCOUNTS = [
  { id: 'account-1', name: 'Account 1' },
  { id: 'account-2', name: 'Account 2' }
];
const DEFAULT_ACCOUNT_ID = ACCOUNTS[0].id;
const APP_SESSION_STARTED_AT = Date.now();
const DEFAULT_GIVEAWAY_SETTINGS = {
  enabled:false,
  keywords:'15m, 100m, !join',
  minChatters:5,
  chatWindowSeconds:45,
  openStreamOnDetection:true,
  accountUsernames:{ 'account-1':'', 'account-2':'' },
  minecraftIgn:'GameLuchs',
  messageTemplate:'Ing :{ign} pay mir'
};
const GIVEAWAY_CHAT_POLL_MS = 5000; // Chat-MutationObserver sammelt Nachrichten; Abfrage alle 5 Sekunden genügt
const GIVEAWAY_ROUND_TTL_MS = 15 * 60 * 1000;
const GIVEAWAY_SEND_GAP_MS = 2500; // Sendversuche über beide Accounts und Kanäle serialisieren.
const TWITCH_API_REDIRECT_URI = 'http://localhost:41783/twitch-oauth-callback';
const TWITCH_API_OAUTH_PORT = 41783;
const TWITCH_CHAT_REQUIRED_SCOPES = ['user:read:chat', 'user:write:chat'];
let giveawaySendQueue = Promise.resolve();
let giveawayLastSendAt = 0;
let giveawaySendQueuePending = 0;
let giveawaySendRunning = false;
const giveawayChatterWindows = new Map();
let DATA_FILE = null;
let DATA_LOAD_ERROR = null;
const desktopNotificationTimes = new Map();
const loginWins = new Map();
const loginAssistTimers = new Map();
let selectedAccountId = DEFAULT_ACCOUNT_ID;
let powerSaveBlockerId = null;

let data = { accounts: ACCOUNTS.map(a => ({ ...a })), selectedAccountId: DEFAULT_ACCOUNT_ID, streams: [], history: [], watchHistory: [], streakHistory: [], watchState: {}, watchMultipliers: {}, giveaways: [], twitchApiAuth: {}, log: [], settings: { autoReload: false, openStreamsInBothAccounts: true, reloadIntervalMinutes: 20, bonusCheckSeconds: DEFAULT_CHECK_SECONDS, keepAwake: true, desktopNotifications: true, automationMode:'balanced', giveaway: { ...DEFAULT_GIVEAWAY_SETTINGS, accountUsernames: { 'account-1':'', 'account-2':'' } } } };
const streams = new Map(); // id -> { id, win, url, paused, timer, busy, liveStatus, statusTimer }
let autoReloadTimer = null;
let offlineRetryTimer = null;
let offlineRetryBusy = false;
let showOnlyLiveWindows = false;
const streamOpenQueue = [];
let streamOpenQueueBusy = false;
const inspectionQueue = [];
let inspectionQueueBusy = false;
let nextId = 1;
let mainWin;
let overlayWin = null;
let giveawayAlertTimer = null;
let performanceTimer = null;
let quitting = false;
let saveDebounceTimer = null;
let saveWriteBusy = false;
let saveRevision = 0;
let savedRevision = 0;
let stateDebounceTimer = null;
let statsCache = null;
let statsCacheAt = 0;
const eventSubClients = new Map();
const eventSubReconnectTimers = new Map();
const twitchOAuthCancelHandlers = new Map();
let eventSubSyncTimer = null;
const CHAT_CAPTURE_JS = "(function(){\n  const selector = '[data-a-target=\"chat-line-message\"]';\n  if (!document.body) return [];\n  let state = window.__tcGiveawayChatState;\n  if (!state) {\n    const queue = [];\n    const lastSignature = new WeakMap();\n    const readRow = row => {\n      if (!row) return null;\n      const user = row.querySelector('[data-a-target=\"chat-message-username\"]');\n      const body = row.querySelector('[data-a-target=\"chat-line-message-body\"]');\n      const username = String(user ? (user.innerText || user.textContent) : '').trim().replace(/^@/, '');\n      const message = String(body ? (body.innerText || body.textContent) : '').replace(/\\s+/g, ' ').trim();\n      return username && message ? { username, message } : null;\n    };\n    const remember = (row, emit) => {\n      if (!row || !row.matches || !row.matches(selector)) return;\n      const item = readRow(row);\n      if (!item) return;\n      const signature = item.username.toLowerCase() + '\\n' + item.message;\n      if (lastSignature.get(row) === signature) return;\n      lastSignature.set(row, signature);\n      if (emit) {\n        queue.push(item);\n        if (queue.length > 500) queue.splice(0, queue.length - 500);\n      }\n    };\n    const collect = (node, emit) => {\n      if (!node || node.nodeType !== 1) return;\n      if (node.matches && node.matches(selector)) remember(node, emit);\n      const parentRow = node.closest && node.closest(selector);\n      if (parentRow) remember(parentRow, emit);\n      if (node.querySelectorAll) node.querySelectorAll(selector).forEach(row => remember(row, emit));\n    };\n    document.querySelectorAll(selector).forEach(row => remember(row, false));\n    const observer = new MutationObserver(records => {\n      for (const record of records) {\n        const target = record.target && (record.target.nodeType === 1 ? record.target : record.target.parentElement);\n        const row = target && target.closest ? target.closest(selector) : null;\n        if (row) remember(row, true);\n        for (const node of record.addedNodes || []) collect(node, true);\n      }\n    });\n    observer.observe(document.body, { childList:true, subtree:true, characterData:true });\n    state = { queue, observer, lastSignature };\n    window.__tcGiveawayChatState = state;\n  }\n  return state.queue.splice(0, 200);\n})()";
const GIVEAWAY_SEND_JS = "(async function(message, expectedUsername){\n  const readText = el => el ? String(el.isContentEditable ? (el.innerText || el.textContent || '') : (el.value || '')).replace(/\\u00a0/g, ' ').trim() : '';\n  const norm = value => String(value || '').replace(/\\s+/g, ' ').trim();\n  const visible = el => {\n    if (!el || !el.isConnected) return false;\n    const rect = el.getBoundingClientRect();\n    const style = window.getComputedStyle(el);\n    return rect.width > 0 && rect.height > 0 && style.visibility !== 'hidden' && style.display !== 'none';\n  };\n  const hasEcho = () => [...document.querySelectorAll('[data-a-target=\"chat-line-message\"]')].slice(-100).some(row => {\n    const user = row.querySelector('[data-a-target=\"chat-message-username\"]');\n    const body = row.querySelector('[data-a-target=\"chat-line-message-body\"]');\n    const name = norm(user ? (user.innerText || user.textContent) : '').replace(/^@/, '').toLowerCase();\n    const text = norm(body ? (body.innerText || body.textContent) : '');\n    return name === String(expectedUsername || '').toLowerCase() && text === String(message || '');\n  });\n  const selectors = [\n    '[data-a-target=\"chat-input\"][contenteditable=\"true\"]',\n    '[data-a-target=\"chat-input\"] [contenteditable=\"true\"]',\n    'textarea[data-a-target=\"chat-input\"]',\n    'input[data-a-target=\"chat-input\"]',\n    '[role=\"textbox\"][contenteditable=\"true\"]'\n  ];\n  let input = null;\n  // Twitch rendert den Chat-Editor teils deutlich nach dem Seiten-Load.\n  // Deshalb begrenzt auf bis zu 7 Sekunden warten statt sofort abzubrechen.\n  for (let attempt = 0; attempt < 14 && !input; attempt++) {\n    for (const selector of selectors) {\n      input = [...document.querySelectorAll(selector)].find(el =>\n        visible(el) && (el.isContentEditable || el.tagName === 'TEXTAREA' || el.tagName === 'INPUT') &&\n        !el.disabled && el.getAttribute('aria-disabled') !== 'true'\n      );\n      if (input) break;\n    }\n    if (!input && attempt < 13) await new Promise(resolve => setTimeout(resolve, 500));\n  }\n  if (!input) return { ok:false, attempted:false, needsEnter:false, reason:'Twitch-Chat-Eingabefeld nicht gefunden oder nicht aktiv. Bitte Login und Chat prüfen.' };\n  try {\n    input.focus();\n    if (input.isContentEditable) {\n      const selection = window.getSelection();\n      const range = document.createRange();\n      range.selectNodeContents(input);\n      selection.removeAllRanges();\n      selection.addRange(range);\n      document.execCommand('delete', false, null);\n      document.execCommand('insertText', false, message);\n    } else {\n      const proto = input.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;\n      const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;\n      if (setter) setter.call(input, message); else input.value = message;\n    }\n    input.dispatchEvent(new InputEvent('input', { bubbles:true, composed:true, inputType:'insertText', data:message }));\n    input.dispatchEvent(new Event('change', { bubbles:true }));\n    await new Promise(resolve => setTimeout(resolve, 350));\n    if (readText(input) !== message) {\n      return { ok:false, attempted:false, needsEnter:false, reason:'Twitch hat den Text nicht korrekt im Chat-Eingabefeld übernommen.' };\n    }\n    const form = input.closest('form');\n    const send = document.querySelector('[data-a-target=\"chat-send-button\"]') ||\n      (form && form.querySelector('button[type=\"submit\"],button:not([type])'));\n    if (!send || send.disabled || send.getAttribute('aria-disabled') === 'true') {\n      return { ok:false, attempted:false, needsEnter:true, reason:'Senden-Button fehlt oder ist deaktiviert; Enter-Fallback wird versucht.' };\n    }\n    send.click();\n    for (let attempt = 0; attempt < 8; attempt++) {\n      await new Promise(resolve => setTimeout(resolve, 350));\n      if (hasEcho()) return { ok:true, confirmed:true, attempted:true, method:'button-echo' };\n      if (readText(input) === '') return { ok:true, confirmed:false, attempted:true, method:'button' };\n    }\n    if (readText(input) === message) {\n      return { ok:false, confirmed:false, attempted:true, needsEnter:true, reason:'Button-Klick hat den Text nicht abgeschickt; Enter-Fallback wird versucht.' };\n    }\n    return { ok:true, confirmed:false, attempted:true, method:'button-pending' };\n  } catch (error) {\n    return { ok:false, attempted:false, needsEnter:true, reason:String(error && error.message || error) };\n  }\n})(__MESSAGE__, __USERNAME__)";
const GIVEAWAY_VERIFY_JS = "(function(message, expectedUsername){\n  const selectors = [\n    '[data-a-target=\"chat-input\"][contenteditable=\"true\"]',\n    '[data-a-target=\"chat-input\"] [contenteditable=\"true\"]',\n    'textarea[data-a-target=\"chat-input\"]',\n    'input[data-a-target=\"chat-input\"]',\n    '[role=\"textbox\"][contenteditable=\"true\"]'\n  ];\n  let input = null;\n  for (const selector of selectors) {\n    input = [...document.querySelectorAll(selector)].find(el =>\n      el.isContentEditable || el.tagName === 'TEXTAREA' || el.tagName === 'INPUT'\n    );\n    if (input) break;\n  }\n  const value = input ? String(input.isContentEditable ? (input.innerText || input.textContent || '') : (input.value || '')).replace(/\\u00a0/g, ' ').trim() : '';\n  const rows = [...document.querySelectorAll('[data-a-target=\"chat-line-message\"]')].slice(-100);\n  const echo = rows.some(row => {\n    const user = row.querySelector('[data-a-target=\"chat-message-username\"]');\n    const body = row.querySelector('[data-a-target=\"chat-line-message-body\"]');\n    const name = String(user ? (user.innerText || user.textContent) : '').trim().replace(/^@/, '').toLowerCase();\n    const text = String(body ? (body.innerText || body.textContent) : '').replace(/\\s+/g, ' ').trim();\n    return name === String(expectedUsername || '').toLowerCase() && text === String(message || '');\n  });\n  return { inputFound:!!input, inputEmpty:!!input && !value, echo };\n})(__MESSAGE__, __USERNAME__)";

// ---------- Daten speichern / laden ----------
// Hält Windows während der Laufzeit des Twitch Claimers vom Standby ab.
// Der Bildschirm darf weiterhin normal ausgehen. Es werden keine Windows-
// Energieplaneinstellungen verändert; beim Beenden wird der Blocker freigegeben.
function startKeepAwake() {
  try {
    if (powerSaveBlockerId !== null && powerSaveBlocker.isStarted(powerSaveBlockerId)) {
      return true;
    }
    powerSaveBlockerId = powerSaveBlocker.start('prevent-app-suspension');
    return powerSaveBlocker.isStarted(powerSaveBlockerId);
  } catch (error) {
    powerSaveBlockerId = null;
    console.error('Standby-Schutz konnte nicht aktiviert werden:', error.message);
    return false;
  }
}

function stopKeepAwake() {
  if (powerSaveBlockerId === null) return;
  try {
    if (powerSaveBlocker.isStarted(powerSaveBlockerId)) {
      powerSaveBlocker.stop(powerSaveBlockerId);
    }
  } catch (error) {
    console.error('Standby-Schutz konnte nicht freigegeben werden:', error.message);
  } finally {
    powerSaveBlockerId = null;
  }
}

function loadData() {
  DATA_LOAD_ERROR = null;
  if (!DATA_FILE) return;
  try {
    fs.statSync(DATA_FILE);
  } catch (error) {
    if (error && error.code === 'ENOENT') return;
    DATA_LOAD_ERROR = error;
    console.error('Lokale Twitch-Claimer-Daten sind nicht erreichbar. Die Originaldatei bleibt unverändert:', error);
    return;
  }
  try {
    const raw = fs.readFileSync(DATA_FILE, 'utf8');
    const d = JSON.parse(raw);
    if (!d || typeof d !== 'object' || Array.isArray(d)) {
      throw new Error('Daten-Datei enthält kein gültiges Objekt.');
    }
    data.accounts = ACCOUNTS.map(a => ({ ...a }));
    selectedAccountId = ACCOUNTS.some(a => a.id === d.selectedAccountId) ? d.selectedAccountId : DEFAULT_ACCOUNT_ID;
    data.selectedAccountId = selectedAccountId;
    data.streams = (Array.isArray(d.streams) ? d.streams : []).map(item => ({
      ...item, accountId: ACCOUNTS.some(a => a.id === item.accountId) ? item.accountId : DEFAULT_ACCOUNT_ID
    }));
    data.history = Array.isArray(d.history) ? d.history : [];
    data.watchHistory = Array.isArray(d.watchHistory) ? d.watchHistory : [];
    data.streakHistory = Array.isArray(d.streakHistory) ? d.streakHistory : [];
    for (const entry of [...data.history, ...data.watchHistory, ...data.streakHistory]) {
      if (!ACCOUNTS.some(a => a.id === entry.accountId)) entry.accountId = DEFAULT_ACCOUNT_ID;
    }
    const migrateAccountKeys = (source) => Object.fromEntries(
      Object.entries(source && typeof source === 'object' ? source : {}).map(([key, value]) => [
        key.includes(':') ? key : DEFAULT_ACCOUNT_ID + ':' + key, value
      ])
    );
    data.watchState = migrateAccountKeys(d.watchState);
    // Ein App-Neustart beendet die vorherige lokale LIVE-Zeitmessung.
    // Auf Twitch-Balance prüfen wir ab dem nächsten geladenen Stream neu.
    for (const state of Object.values(data.watchState)) {
      if (!state || typeof state !== 'object') continue;
      state.currentSessionStartedAt = null;
      state.currentSessionWatchMs = 0;
      state.currentSessionCreditedBlocks = 0;
      state.currentSessionQualified = false;
      state.sessionStreakEligible = false;
    }
    data.watchMultipliers = migrateAccountKeys(d.watchMultipliers);
    data.log = Array.isArray(d.log) ? d.log : [];
    data.twitchApiAuth = d.twitchApiAuth && typeof d.twitchApiAuth === 'object' && !Array.isArray(d.twitchApiAuth)
      ? { ...d.twitchApiAuth } : {};

    // Frühere Versionen konnten einen kurzfristigen 0→hoher-Kontostand-Sprung
    // irrtümlich als neue Punkte speichern. Eindeutig unplausible Einträge bleiben
    // zur Nachvollziehbarkeit in der Datei, werden aber aus Statistiken entfernt.
    let invalidatedPointRecords = 0;
    for (const entry of data.history) {
      const observedDelta = Number(entry && entry.observedDelta);
      if (entry && entry.verified === true && Number.isFinite(observedDelta) &&
          observedDelta >= MAX_AUTO_BALANCE_DELTA) {
        entry.verified = false;
        entry.invalidatedReason = 'Unplausible Kontostand-Erhöhung beim Truhen-Abgleich; aus Punkten ausgeschlossen';
        invalidatedPointRecords++;
      }
    }
    for (const entry of data.watchHistory) {
      if (!entry || entry.verified !== true) continue;
      const before = Number(entry.pointsBefore);
      const after = Number(entry.pointsAfter);
      const measuredDelta = Number.isFinite(before) && Number.isFinite(after)
        ? after - before : Number(entry.p);
      if (!Number.isFinite(measuredDelta) || measuredDelta <= 0) continue;
      // Die alte, mit Watchtime steigende Grenze ließ selbst 1.300 Punkte
      // nach längerer Laufzeit durch. Große Einzel-Sprünge bleiben immer verdächtig.
      if (measuredDelta >= MAX_AUTO_BALANCE_DELTA) {
        entry.verified = false;
        entry.invalidatedReason = 'Unplausibler Kontostand-Sprung aus einer älteren Version; aus Punkten ausgeschlossen';
        invalidatedPointRecords++;
      }
    }
    if (invalidatedPointRecords > 0) {
      data.log.push({
        t:Date.now(),
        msg:invalidatedPointRecords + ' unplausible alte Punkte-Einträge wurden aus den Statistiken ausgeschlossen. Die Historie bleibt zur Kontrolle erhalten.'
      });
      if (data.log.length > 500) data.log.splice(0, data.log.length - 500);
    }

    const savedSettings = d.settings && typeof d.settings === 'object' ? d.settings : {};
    const reloadInterval = Number(savedSettings.reloadIntervalMinutes);
    const bonusInterval = Number(savedSettings.bonusCheckSeconds);
    data.settings = {
      ...savedSettings,
      autoReload: !!savedSettings.autoReload,
      // Standardmaessig werden neue Kanaele fuer beide Accounts angelegt.
      openStreamsInBothAccounts: savedSettings.openStreamsInBothAccounts !== false,
      reloadIntervalMinutes: [15, 20, 30, 60].includes(reloadInterval) ? reloadInterval : 20,
      bonusCheckSeconds: [10, 15, 30].includes(bonusInterval) ? bonusInterval : DEFAULT_CHECK_SECONDS,
      keepAwake: savedSettings.keepAwake !== false,
      desktopNotifications: savedSettings.desktopNotifications !== false,
      automationMode:['responsive','balanced','energy'].includes(savedSettings.automationMode)
        ? savedSettings.automationMode : 'balanced',
      twitchApiClientId:/^[A-Za-z0-9]{10,80}$/.test(String(savedSettings.twitchApiClientId || ''))
        ? String(savedSettings.twitchApiClientId) : ''
    };
    const savedGiveaway = savedSettings.giveaway && typeof savedSettings.giveaway === 'object' ? savedSettings.giveaway : {};
    const savedUsernames = savedGiveaway.accountUsernames && typeof savedGiveaway.accountUsernames === 'object' ? savedGiveaway.accountUsernames : {};
    const cleanSavedName = name => /^[A-Za-z0-9_]{3,25}$/.test(String(name || '').trim()) ? String(name).trim() : '';
    data.settings.giveaway = {
      ...savedGiveaway,
      enabled:!!savedGiveaway.enabled,
      keywords:String(savedGiveaway.keywords || DEFAULT_GIVEAWAY_SETTINGS.keywords).slice(0, 500),
      minChatters:Math.max(3, Math.min(50, Math.round(Number(savedGiveaway.minChatters) || 5))),
      chatWindowSeconds:45,
      openStreamOnDetection:savedGiveaway.openStreamOnDetection !== false,
      accountUsernames:{
        'account-1':cleanSavedName(savedUsernames['account-1']),
        'account-2':cleanSavedName(savedUsernames['account-2'])
      },
      minecraftIgn:String(savedGiveaway.minecraftIgn || 'GameLuchs').replace(/[^A-Za-z0-9_]/g, '').slice(0, 16) || 'GameLuchs',
      messageTemplate:String(savedGiveaway.messageTemplate || 'Ing :{ign} pay mir').slice(0, 180)
    };
    data.giveaways = Array.isArray(d.giveaways) ? d.giveaways.slice(0, 30) : [];

    // Bestehende Streamlisten aus der bisherigen Version auf beide Accounts
    // spiegeln, sofern der Doppelbetrieb eingeschaltet ist. Bereits vorhandene
    // Account-Eintraege bleiben erhalten und werden nicht doppelt angelegt.
    if (data.settings.openStreamsInBothAccounts) {
      const existing = new Set(data.streams.map(item =>
        String(item.accountId) + ':' + nameFromUrl(item.url || '').toLowerCase()
      ));
      const originalStreams = data.streams.slice();
      for (const item of originalStreams) {
        const channel = nameFromUrl(item.url || '').toLowerCase();
        if (!channel) continue;
        for (const account of ACCOUNTS) {
          const key = account.id + ':' + channel;
          if (!existing.has(key)) {
            data.streams.push({ ...item, accountId: account.id });
            existing.add(key);
          }
        }
      }
    }
  } catch (error) {
    DATA_LOAD_ERROR = error;
    console.error('Lokale Twitch-Claimer-Daten konnten nicht geladen werden. Die Originaldatei bleibt unverändert:', error);
  }
}

function prepareDataForSave() {
  data.accounts = ACCOUNTS.map(a => ({ ...a }));
  data.selectedAccountId = selectedAccountId;
  data.streams = [...streams.values()].map(s => ({ url: s.url, paused: !!s.paused, accountId: s.accountId }));
}
function saveData() {
  if (!DATA_FILE || DATA_LOAD_ERROR) return false;
  prepareDataForSave();
  saveRevision++;
  if (saveDebounceTimer) clearTimeout(saveDebounceTimer);
  saveDebounceTimer = setTimeout(() => {
    saveDebounceTimer = null;
    void flushDataSave();
  }, 450);
  return true;
}
async function flushDataSave() {
  if (!DATA_FILE || DATA_LOAD_ERROR || saveWriteBusy || savedRevision >= saveRevision) return false;
  saveWriteBusy = true;
  const revision = saveRevision;
  try {
    prepareDataForSave();
    const serialized = JSON.stringify(data, null, 2);
    const tempFile = DATA_FILE + '.tmp';
    await fs.promises.mkdir(path.dirname(DATA_FILE), { recursive: true });
    await fs.promises.writeFile(tempFile, serialized, 'utf8');
    await fs.promises.rename(tempFile, DATA_FILE);
    savedRevision = revision;
    return true;
  } catch (e) {
    console.error('Speichern fehlgeschlagen:', e.message);
    return false;
  } finally {
    saveWriteBusy = false;
    if (savedRevision < saveRevision && !quitting) {
      if (saveDebounceTimer) clearTimeout(saveDebounceTimer);
      saveDebounceTimer = setTimeout(() => {
        saveDebounceTimer = null;
        void flushDataSave();
      }, 250);
    }
  }
}
function flushDataSaveSync() {
  if (!DATA_FILE || DATA_LOAD_ERROR) return false;
  try {
    if (saveDebounceTimer) { clearTimeout(saveDebounceTimer); saveDebounceTimer = null; }
    prepareDataForSave();
    const tempFile = DATA_FILE + '.tmp';
    fs.mkdirSync(path.dirname(DATA_FILE), { recursive: true });
    fs.writeFileSync(tempFile, JSON.stringify(data, null, 2), 'utf8');
    fs.renameSync(tempFile, DATA_FILE);
    savedRevision = saveRevision;
    return true;
  } catch (e) {
    console.error('Letztes Speichern fehlgeschlagen:', e.message);
    return false;
  }
}

// ---------- Statistik ----------
function stats() {
  const nowMs = Date.now();
  if (statsCache && nowMs - statsCacheAt < 2500) return statsCache;
  const now = new Date();
  const startToday = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  const daysSinceMonday = (now.getDay() + 6) % 7;
  const startWeek = new Date(now.getFullYear(), now.getMonth(), now.getDate() - daysSinceMonday).getTime();
  const startMonth = new Date(now.getFullYear(), now.getMonth(), 1).getTime();
  const dateKey = date => date.getFullYear() + '-' + String(date.getMonth() + 1).padStart(2, '0') + '-' + String(date.getDate()).padStart(2, '0');
  const daily = [];
  const dailyIndex = new Map();
  for (let offset = 6; offset >= 0; offset--) {
    const day = new Date(now.getFullYear(), now.getMonth(), now.getDate() - offset);
    const item = {
      key:dateKey(day),
      label:day.toLocaleDateString('de-DE', { weekday:'short' }),
      date:day.toLocaleDateString('de-DE', { day:'2-digit', month:'2-digit' }),
      points:0
    };
    daily.push(item);
    dailyIndex.set(item.key, item);
  }
  const r = {
    total: 0, today: 0, week: 0, month: 0,
    totalClaims: 0, todayClaims: 0, weekClaims: 0,
    bonusTotal: 0, watchTotal: 0, streakTotal: 0,
    last7Days:daily
  };
  const add = (entries, kind) => {
    for (const h of entries || []) {
      if (!h || h.verified !== true) continue;
      const p = Number.isFinite(h.p) ? h.p : 0;
      const timestamp = Number(h.t);
      if (!Number.isFinite(timestamp) || p <= 0) continue;
      r.total += p;
      if (timestamp >= startWeek) r.week += p;
      if (timestamp >= startToday) r.today += p;
      if (timestamp >= startMonth) r.month += p;
      const day = dailyIndex.get(dateKey(new Date(timestamp)));
      if (day) day.points += p;
      if (kind === 'bonus') {
        r.bonusTotal += p;
        r.totalClaims++;
        if (timestamp >= startWeek) r.weekClaims++;
        if (timestamp >= startToday) r.todayClaims++;
      } else if (kind === 'watch') r.watchTotal += p;
      else if (kind === 'streak') r.streakTotal += p;
    }
  };
  add(data.history, 'bonus');
  add(data.watchHistory, 'watch');
  add(data.streakHistory, 'streak');
  statsCache = r;
  statsCacheAt = nowMs;
  return r;
}

// ---------- Protokoll ----------
function updateFloatingOverlay() {
  if (!overlayWin || overlayWin.isDestroyed() || !overlayWin.webContents || overlayWin.webContents.isDestroyed()) return;
  const active = [...streams.values()].filter(stream=>!stream.paused).length;
  const live = [...streams.values()].filter(stream=>stream.liveStatus==='live').length;
  const waiting = giveawaySendQueuePending + (giveawaySendRunning ? 1 : 0);
  try {
    overlayWin.webContents.send('overlay-state', {
      active, live, waiting,
      giveaway:!!(data.settings.giveaway && data.settings.giveaway.enabled),
      mode:(data.settings.automationMode || 'balanced')
    });
  } catch { /* Overlay kann während des Schließens verschwinden */ }
}
function toggleFloatingOverlay() {
  if (overlayWin && !overlayWin.isDestroyed()) {
    overlayWin.close();
    overlayWin = null;
    log('Floating-Overlay geschlossen.');
    return;
  }
  overlayWin = new BrowserWindow({
    width:330, height:132, minWidth:300, minHeight:112,
    maxWidth:440, maxHeight:180,
    title:'Twitch Claimer · Live Status',
    frame:false, transparent:true, resizable:true,
    alwaysOnTop:true, skipTaskbar:true,
    webPreferences:{nodeIntegration:true,contextIsolation:false}
  });
  overlayWin.setAlwaysOnTop(true, 'floating');
  overlayWin.setMenuBarVisibility(false);
  overlayWin.on('closed',()=>{overlayWin=null;});
  const overlayHtml = `<!doctype html><html><head><meta charset="utf-8"><style>
  *{box-sizing:border-box}body{margin:0;background:transparent;color:#edf1ff;font:13px "Segoe UI",sans-serif}
  .card{padding:14px 16px;border:1px solid rgba(167,139,250,.45);border-radius:16px;background:rgba(12,15,27,.94);box-shadow:0 12px 40px #0008;backdrop-filter:blur(12px)}
  .top{display:flex;justify-content:space-between;align-items:center;font-weight:800;letter-spacing:.7px;color:#c4b5fd}
  button{background:#27243d;border:0;color:#ddd6fe;border-radius:8px;padding:3px 8px;cursor:pointer}
  .big{font-size:24px;font-weight:850;margin:9px 0 3px}.sub{color:#aab4ce;font-size:11px}
  .dot{color:#4ade80} </style></head><body><div class="card">
  <div class="top"><span>TWITCH CLAIMER · LIVE</span><button id="close">×</button></div>
  <div class="big" id="live">Wird geladen …</div><div class="sub" id="detail">Status wird synchronisiert</div>
  </div><script>const {ipcRenderer}=require('electron');document.getElementById('close').onclick=()=>ipcRenderer.send('closeOverlay');
  ipcRenderer.on('overlay-state',(_e,s)=>{document.getElementById('live').textContent=s.live+' LIVE / '+s.active+' aktiv';
  document.getElementById('detail').textContent=(s.giveaway?'Giveaway überwacht':'Giveaway aus')+' · '+s.waiting+' Sendeauftrag(e)';});</script></body></html>`;
  overlayWin.loadURL('data:text/html;charset=utf-8,'+encodeURIComponent(overlayHtml)).then(()=>updateFloatingOverlay()).catch(error=>log('Overlay konnte nicht geladen werden: '+error.message));
  log('Floating-Overlay geöffnet.');
}
async function backupDataToFile() {
  if (!DATA_FILE || DATA_LOAD_ERROR) return;
  try {
    while (saveWriteBusy) await sleep(100);
    flushDataSaveSync();
    const result = await dialog.showSaveDialog(mainWin,{
      title:'Twitch-Claimer-Daten sichern',
      defaultPath:path.join(app.getPath('documents'),'Twitch-Claimer-Backup-'+new Date().toISOString().replace(/[:.]/g,'-')+'.json'),
      filters:[{name:'JSON-Backup',extensions:['json']}]
    });
    if (result.canceled || !result.filePath) return;
    await fs.promises.copyFile(DATA_FILE,result.filePath);
    log('Daten-Backup erstellt: '+result.filePath);
    dialog.showMessageBox(mainWin,{type:'info',message:'Backup wurde erstellt.',detail:result.filePath});
  } catch(error) {
    log('Backup fehlgeschlagen: '+error.message);
    dialog.showErrorBox('Backup fehlgeschlagen',String(error.message||error));
  }
}
async function restoreDataFromFile() {
  if (!DATA_FILE || DATA_LOAD_ERROR) return;
  try {
    const result = await dialog.showOpenDialog(mainWin,{
      title:'Twitch-Claimer-Backup auswählen',
      properties:['openFile'],
      filters:[{name:'JSON-Backup',extensions:['json']}]
    });
    if (result.canceled || !result.filePaths || !result.filePaths[0]) return;
    const selected=result.filePaths[0];
    const raw=await fs.promises.readFile(selected,'utf8');
    const parsed=JSON.parse(raw);
    if (!parsed || typeof parsed!=='object' || Array.isArray(parsed)) throw new Error('Die ausgewählte Datei enthält kein gültiges Datenobjekt.');
    const confirm=await dialog.showMessageBox(mainWin,{
      type:'warning',buttons:['Abbrechen','Wiederherstellen'],defaultId:0,cancelId:0,
      message:'Backup wiederherstellen?',
      detail:'Die aktuellen Claimer-Daten werden vorher automatisch gesichert. Die App startet danach neu.'
    });
    if(confirm.response!==1)return;
    const before=DATA_FILE+'.before-restore-'+Date.now()+'.bak';
    await fs.promises.copyFile(DATA_FILE,before);
    const temp=DATA_FILE+'.restore.tmp';
    await fs.promises.writeFile(temp,JSON.stringify(parsed,null,2),'utf8');
    await fs.promises.rename(temp,DATA_FILE);
    app.relaunch();
    app.exit(0);
  } catch(error) {
    dialog.showErrorBox('Wiederherstellung fehlgeschlagen',String(error.message||error));
  }
}
function showDesktopNotification(title, body, key) {
  if (data.settings.desktopNotifications === false) return false;
  if (!Notification || typeof Notification.isSupported !== 'function' || !Notification.isSupported()) return false;
  const now = Date.now();
  const noticeKey = String(key || title || 'notice');
  if (now - (desktopNotificationTimes.get(noticeKey) || 0) < 15000) return false;
  desktopNotificationTimes.set(noticeKey, now);
  if (desktopNotificationTimes.size > 500) {
    const oldestKey = desktopNotificationTimes.keys().next().value;
    if (oldestKey !== undefined) desktopNotificationTimes.delete(oldestKey);
  }
  try {
    const notification = new Notification({
      title:String(title || 'Twitch Claimer'),
      body:String(body || '').slice(0, 240),
      silent:false
    });
    notification.on('click', () => {
      if (!mainWin || mainWin.isDestroyed()) return;
      if (mainWin.isMinimized()) mainWin.restore();
      mainWin.show();
      mainWin.focus();
    });
    notification.show();
    return true;
  } catch (error) {
    console.warn('Windows-Benachrichtigung konnte nicht angezeigt werden:', error.message);
    return false;
  }
}

function log(msg) {
  data.log.push({ t: Date.now(), msg });
  if (data.log.length > 500) data.log.splice(0, data.log.length - 500);
  saveData();
  sendState();
}

function nameFromUrl(url) {
  try { return new URL(url).pathname.split('/')[1] || url; } catch { return url; }
}

function accountName(accountId) {
  return ACCOUNTS.find(a => a.id === accountId)?.name || 'Account 1';
}
function getBonusCheckIntervalMs() {
  const seconds = Number(data.settings.bonusCheckSeconds) || DEFAULT_CHECK_SECONDS;
  return seconds * 1000;
}
function getReloadIntervalMs() {
  const minutes = Number(data.settings.reloadIntervalMinutes) || 20;
  return minutes * 60 * 1000;
}

const AUTOMATION_PROFILES = Object.freeze({
  responsive:{
    label:'Responsive',
    liveStatusMs:30 * 1000,
    inspectionGapMs:900,
    pageAssistantMs:20 * 1000,
    watchTickMs:15 * 1000,
    giveawayPollMs:2500
  },
  balanced:{
    label:'Balanced',
    liveStatusMs:LIVE_STATUS_INTERVAL_MS,
    inspectionGapMs:INSPECTION_GAP_MS,
    pageAssistantMs:PAGE_ASSIST_INTERVAL_MS,
    watchTickMs:WATCH_TIME_TICK_MS,
    giveawayPollMs:GIVEAWAY_CHAT_POLL_MS
  },
  energy:{
    label:'Energiesparen',
    liveStatusMs:120 * 1000,
    inspectionGapMs:3000,
    pageAssistantMs:60 * 1000,
    watchTickMs:60 * 1000,
    giveawayPollMs:8000
  }
});

function getAutomationProfile() {
  return AUTOMATION_PROFILES[data.settings.automationMode] || AUTOMATION_PROFILES.balanced;
}
function getAccountPartition(accountId) {
  // Account 1 übernimmt die bisherige Session-ID, damit das vorhandene Login
  // und dessen Cookies weiterverwendet werden. Account 2 bleibt getrennt.
  return accountId === 'account-2' ? 'persist:twitch-account-2' : 'persist:twitch';
}
function statsChannelKey(accountId, channelName) {
  const safeId = ACCOUNTS.some(a => a.id === accountId) ? accountId : DEFAULT_ACCOUNT_ID;
  return safeId + ':' + String(channelName || '').toLowerCase();
}
function channelKeyFromStream(s) {
  return statsChannelKey(s.accountId, nameFromUrl(s.url));
}

function getWatchState(s) {
  const key = channelKeyFromStream(s);
  if (!data.watchState[key]) {
    data.watchState[key] = {
      totalWatchMs: 0,
      currentSessionStartedAt: null,
      currentSessionWatchMs: 0,
      currentSessionCreditedBlocks: 0,
      currentSessionQualified: false,
      sessionStreakEligible: false,
      streakCount: 0,
      lastQualifiedEndAt: null,
      lastObservedChannelPoints: null,
      lastObservedChannelPointsAt: null
    };
  }
  return data.watchState[key];
}

function persistChannelPointsBaseline(s, points) {
  if (!s || !Number.isInteger(points) || points < 0) return;
  const state = getWatchState(s);
  const now = Date.now();
  if (!Number.isFinite(state.pointsBaselineCapturedAt)) {
    state.pointsBaselineCapturedAt = now;
  }
  state.lastObservedChannelPoints = points;
  state.lastObservedChannelPointsAt = now;
}

async function setManualChannelPointsBaseline(streamId) {
  const stream=streams.get(streamId);
  if(!stream||!hasStreamWindow(stream)) {
    log('Baseline konnte nicht gesetzt werden: Für diesen Account ist kein Twitch-Fenster geöffnet.');
    return;
  }
  if(stream.pointsBaselineManualBusy)return;
  stream.pointsBaselineManualBusy=true;
  try {
    const value=await readStableChannelPointsValue(stream,{samples:7,consecutive:3,delayMs:900});
    if(!Number.isInteger(value)) {
      log(nameFromUrl(stream.url)+': manueller Baseline-Abgleich fehlgeschlagen; Twitch-Punktestand war nicht stabil lesbar.');
      return;
    }
    stream.lastObservedChannelPoints=value;
    stream.lastObservedChannelPointsAt=Date.now();
    stream.pointsBaselineReady=true;
    const state=getWatchState(stream);
    state.pointsBaselineCapturedAt=Date.now();
    persistChannelPointsBaseline(stream,value);
    saveData();
    log(nameFromUrl(stream.url)+' ('+accountName(stream.accountId)+'): manueller Ausgangsstand von '+value.toLocaleString('de-DE')+' Kanalpunkten gespeichert. Die 10-Minuten-Einlesephase beginnt neu.');
    sendState();
  } finally {
    stream.pointsBaselineManualBusy=false;
  }
}

function startWatchSession(s) {
  const state = getWatchState(s);
  const now = Date.now();
  if (!state.currentSessionStartedAt) {
    state.currentSessionStartedAt = now;
    state.currentSessionWatchMs = 0;
    state.currentSessionCreditedBlocks = 0;
    state.currentSessionQualified = false;
    state.sessionStreakEligible = false;
    // Der bestätigte Kontostand-Ausgangspunkt bleibt über LIVE-Sitzungen hinweg erhalten.
    // So werden vorhandene Punkte auch beim nächsten Streamstart nicht erneut gezählt.
    s.pendingWatchPointsMinutes = 0;
    s.pendingWatchPointsCheck = false;
    saveData();
  }
  s.watchLastTickAt = now;
}

function recordWatchTime(s) {
  if (!s) return;
  const state = getWatchState(s);
  if (s.liveStatus !== 'live' || s.offlinePending || !hasStreamWindow(s)) {
    s.watchLastTickAt = null;
    return;
  }
  const wc = s.win.webContents;
  if (!wc || wc.isDestroyed() || wc.isLoading()) {
    s.watchLastTickAt = null;
    return;
  }
  if (!state.currentSessionStartedAt) startWatchSession(s);

  const now = Date.now();
  if (!s.watchLastTickAt) {
    s.watchLastTickAt = now;
    return;
  }
  const elapsed = now - s.watchLastTickAt;
  s.watchLastTickAt = now;
  // Große Verzögerungen (z. B. PC-Aufwachen) nicht als Watchzeit zählen.
  const delta = Math.min(Math.max(elapsed, 0), getAutomationProfile().watchTickMs * 3);
  if (!delta) return;

  state.totalWatchMs += delta;
  state.currentSessionWatchMs += delta;
  const blocks = Math.floor(state.currentSessionWatchMs / WATCH_TIME_BLOCK_MS);
  let reachedWatchBlock = false;
  while (state.currentSessionCreditedBlocks < blocks) {
    state.currentSessionCreditedBlocks++;
    s.pendingWatchPointsMinutes = (s.pendingWatchPointsMinutes || 0) + 5;
    reachedWatchBlock = true;
  }
  if (reachedWatchBlock) {
    log(nameFromUrl(s.url) + ': ' + s.pendingWatchPointsMinutes +
      ' Minuten lokal beobachtete LIVE-Zeit erreicht. Twitch-Punktestand wird auf echte Gutschriften geprüft.');
    void verifyObservedWatchPoints(s);
  }

  if (!state.currentSessionQualified && state.currentSessionWatchMs >= WATCH_STREAK_MIN_SESSION_MS) {
    // Twitch-Watch-Streak-Boni werden nicht aus lokalen Sitzungen erraten.
    // Sie werden nur dann als Punktänderung erfasst, wenn der Kontostand sie zeigt.
    state.currentSessionQualified = true;
    log(nameFromUrl(s.url) + ': mindestens 10 Minuten LIVE-Zeit lokal gemessen. Keine Watch-Streak-Punkte geschätzt.');
  }

  if (now - (s.lastWatchSaveAt || 0) >= 60000 || reachedWatchBlock || state.currentSessionQualified) {
    s.lastWatchSaveAt = now;
    saveData();
  }
  if (now - (s.lastWatchUiUpdateAt || 0) >= 30000 || reachedWatchBlock || state.currentSessionQualified) {
    s.lastWatchUiUpdateAt = now;
    sendState();
  }
}

function finishWatchSession(s) {
  const state = getWatchState(s);
  if (!state.currentSessionStartedAt) return;
  const endedAt = Date.now();
  if (state.currentSessionQualified) {
    state.lastQualifiedEndAt = endedAt;
  } else {
    // Eine beobachtete LIVE-Sitzung unter 10 Minuten zählt nicht als
    // qualifizierte Sitzung für die lokal geschätzte Watch-Streak.
    state.streakCount = 0;
    state.lastQualifiedEndAt = endedAt;
  }
  state.currentSessionStartedAt = null;
  state.currentSessionWatchMs = 0;
  state.currentSessionCreditedBlocks = 0;
  state.currentSessionQualified = false;
  state.sessionStreakEligible = false;
  s.watchLastTickAt = null;
  s.pendingWatchPointsMinutes = 0;
  s.pendingWatchPointsCheck = false;
  saveData();
  sendState();
}

function startWatchTimeTimer(s) {
  clearInterval(s.watchTimer);
  s.watchLastTickAt = Date.now();
  s.watchTimer = setInterval(() => recordWatchTime(s), getAutomationProfile().watchTickMs);
}

function sendPerformanceMetrics() {
  if (!mainWin || mainWin.isDestroyed() || !mainWin.webContents || mainWin.webContents.isDestroyed()) return;
  try {
    const metrics = typeof app.getAppMetrics === 'function' ? app.getAppMetrics() : [];
    let cpuPercent = 0;
    let workingSetKb = 0;
    let processCount = 0;
    let rendererCount = 0;
    for (const metric of metrics || []) {
      if (!metric) continue;
      processCount++;
      cpuPercent += Number(metric.cpu && metric.cpu.percentCPUUsage) || 0;
      workingSetKb += Number(metric.memory && metric.memory.workingSetSize) || 0;
      if (metric.type === 'Tab' || metric.type === 'Renderer' || String(metric.type || '').toLowerCase().includes('renderer')) rendererCount++;
    }
    const metricByPid=new Map((metrics||[]).filter(metric=>metric&&Number.isInteger(Number(metric.pid))).map(metric=>[Number(metric.pid),metric]));
    const streamMetrics=[...streams.values()].filter(stream=>hasStreamWindow(stream)).map(stream=>{
      let pid=null;try{pid=stream.win.webContents.getOSProcessId();}catch{}
      const metric=metricByPid.get(Number(pid));
      return {channel:nameFromUrl(stream.url),account:accountName(stream.accountId),cpuPercent:metric&&metric.cpu?Number(metric.cpu.percentCPUUsage)||0:null,memoryMb:metric&&metric.memory?Math.round((Number(metric.memory.workingSetSize)||0)/1024):null};
    }).filter(item=>Number.isFinite(item.cpuPercent)).sort((a,b)=>b.cpuPercent-a.cpuPercent).slice(0,5);
    mainWin.webContents.send('performance', {
      streamMetrics,
      cpuPercent:Math.round(cpuPercent * 10) / 10,
      memoryMb:Math.round(workingSetKb / 1024),
      processCount,
      rendererCount,
      activeStreams:[...streams.values()].filter(s => !s.paused).length,
      openStreamWindows:[...streams.values()].filter(s => hasStreamWindow(s)).length,
      inspectionQueueLength:inspectionQueue.length,
      giveawayQueuePending:giveawaySendQueuePending,
      giveawaySendRunning
    });
  } catch (error) {
    console.warn('Performance-Messung fehlgeschlagen:', error.message);
  }
}

function sendState() {
  if (!mainWin || mainWin.isDestroyed()) return;
  if (stateDebounceTimer) return;
  stateDebounceTimer = setTimeout(() => {
    stateDebounceTimer = null;
    sendStateNow();
  }, 120);
}
function sendStateNow() {
  if (!mainWin || mainWin.isDestroyed()) return;
  const perChannel = {};
  const ensureChannel = (key) => perChannel[key] || (perChannel[key] = {
    claims: 0, points: 0, watchPoints: 0, streakPoints: 0,
    sessionPoints: 0, sessionBonusPoints: 0, sessionWatchPoints: 0, sessionStreakPoints: 0
  });

  for (const h of data.history || []) {
    if (h.verified !== true) continue;
    const pc = ensureChannel(statsChannelKey(h.accountId, h.ch));
    const points = Number.isFinite(h.p) ? h.p : 0;
    pc.claims++;
    pc.points += points;
    if (Number(h.t) >= APP_SESSION_STARTED_AT) {
      pc.sessionPoints += points;
      pc.sessionBonusPoints += points;
    }
  }
  for (const h of data.watchHistory || []) {
    if (h.verified !== true) continue;
    const pc = ensureChannel(statsChannelKey(h.accountId, h.ch));
    const points = Number.isFinite(h.p) ? h.p : 0;
    pc.watchPoints += points;
    if (Number(h.t) >= APP_SESSION_STARTED_AT) {
      pc.sessionPoints += points;
      pc.sessionWatchPoints += points;
    }
  }
  for (const h of data.streakHistory || []) {
    if (h.verified !== true) continue;
    const pc = ensureChannel(statsChannelKey(h.accountId, h.ch));
    const points = Number.isFinite(h.p) ? h.p : 0;
    pc.streakPoints += points;
    if (Number(h.t) >= APP_SESSION_STARTED_AT) {
      pc.sessionPoints += points;
      pc.sessionStreakPoints += points;
    }
  }

  // Intern bleiben zwei Datensätze (ein Datensatz je Login) erhalten.
  // In der Oberfläche wird daraus aber genau eine Karte pro Kanal.
  const grouped = new Map();
  for (const stream of streams.values()) {
    const name = nameFromUrl(stream.url);
    const channelKey = name.toLowerCase();
    let group = grouped.get(channelKey);
    if (!group) {
      group = { id: stream.id, name, accounts: {}, paused: true, hasWindow: false };
      grouped.set(channelKey, group);
    }
    const statsKey = statsChannelKey(stream.accountId, name);
    const pc = perChannel[statsKey] || {
      sessionPoints: 0, sessionBonusPoints: 0, sessionWatchPoints: 0, sessionStreakPoints: 0
    };
    group.accounts[stream.accountId] = {
      id: stream.id,
      accountName: accountName(stream.accountId),
      paused: !!stream.paused,
      hasWindow: hasStreamWindow(stream),
      liveStatus: stream.liveStatus || 'checking',
      liveCheckedAt: stream.liveCheckedAt || null,
      channelPoints: Number.isInteger(stream.channelPoints) ? stream.channelPoints : null,
      channelPointsCheckedAt: stream.channelPointsCheckedAt || null,
      channelPointsStatus: stream.channelPointsStatus || 'checking',
      pointsBaselineReady:!!stream.pointsBaselineReady,
      baselinePoints:Number.isInteger(stream.lastObservedChannelPoints) ? stream.lastObservedChannelPoints : null,
      baselineCapturedAt:Number(getWatchState(stream).pointsBaselineCapturedAt) || null,
      sessionPoints: pc.sessionPoints,
      sessionBonusPoints: pc.sessionBonusPoints,
      sessionWatchPoints: pc.sessionWatchPoints,
      sessionStreakPoints: pc.sessionStreakPoints
    };
  }

  const channelRows = [...grouped.values()].map(group => {
    const accountRows = Object.values(group.accounts);
    group.paused = accountRows.length > 0 && accountRows.every(a => a.paused);
    group.hasWindow = accountRows.some(a => a.hasWindow);
    if (accountRows.some(a => a.liveStatus === 'live')) group.liveStatus = 'live';
    else if (accountRows.length && accountRows.every(a => a.liveStatus === 'offline')) group.liveStatus = 'offline';
    else if (accountRows.some(a => a.liveStatus === 'checking')) group.liveStatus = 'checking';
    else group.liveStatus = 'unknown';
    return group;
  });

  mainWin.webContents.send('state', {
    streams: channelRows,
    stats: stats(),
    settings: {
      autoReload: !!data.settings.autoReload,
      openStreamsInBothAccounts: data.settings.openStreamsInBothAccounts !== false,
      reloadIntervalMinutes: Number(data.settings.reloadIntervalMinutes) || 20,
      bonusCheckSeconds: Number(data.settings.bonusCheckSeconds) || DEFAULT_CHECK_SECONDS,
      keepAwake: data.settings.keepAwake !== false,
      desktopNotifications: data.settings.desktopNotifications !== false,
      automationMode:data.settings.automationMode || 'balanced',
      twitchApiClientId:String(data.settings.twitchApiClientId || '')
    },
    giveaway:{
      settings:JSON.parse(JSON.stringify(data.settings.giveaway || DEFAULT_GIVEAWAY_SETTINGS)),
      rounds:(data.giveaways || []).slice(0, 10),
      metrics:(()=>{
        const result={rounds:(data.giveaways||[]).length,attempts:{'account-1':0,'account-2':0},confirmed:{'account-1':0,'account-2':0},wins:{'account-1':0,'account-2':0}};
        for(const round of data.giveaways||[]){
          if(round.winner&&result.wins[round.winner.accountId]!==undefined)result.wins[round.winner.accountId]++;
          for(const account of ACCOUNTS){const p=round.participants&&round.participants[account.id];if(!p)continue;
            if(['sending','sent','confirmed','winner'].includes(p.status))result.attempts[account.id]++;
            if(p.echoConfirmed||['confirmed','winner'].includes(p.status))result.confirmed[account.id]++;
          }
        }
        return result;
      })()
    },
    twitchApi:twitchApiPublicStatus(),
    automation:{
      activeStreams:[...streams.values()].filter(s => !s.paused).length,
      openWindows:[...streams.values()].filter(s => hasStreamWindow(s)).length,
      inspectionQueueLength:inspectionQueue.length,
      inspectionQueueBusy:!!inspectionQueueBusy,
      giveawayEnabled:!!(data.settings.giveaway && data.settings.giveaway.enabled),
      mode:data.settings.automationMode || 'balanced',
      giveawaySendQueuePending:Number(giveawaySendQueuePending) || 0,
      giveawaySendRunning:!!giveawaySendRunning,
      health:{
        live:channelRows.filter(row=>row.liveStatus==='live').length,
        offline:channelRows.filter(row=>row.liveStatus==='offline').length,
        unknown:channelRows.filter(row=>row.liveStatus==='unknown'||row.liveStatus==='checking').length,
        pointsReadable:[...streams.values()].filter(stream=>hasStreamWindow(stream)&&stream.channelPointsStatus==='ok').length,
        baselinesReady:[...streams.values()].filter(stream=>hasStreamWindow(stream)&&stream.pointsBaselineReady).length
      }
    },
    notifications:(data.log || []).filter(entry =>
      /(giveaway|gewinn|offline bestaetigt|offline bestätigt|\bLIVE\b|punkte|truhe|fehlgeschlagen|\bfehler\b|login)/i.test(String(entry && entry.msg || ''))
    ).slice(-12).reverse(),
    accounts: ACCOUNTS.map(a => ({ ...a })),
    selectedAccountId,
    log: data.log.slice(-150).reverse(),
    dataFile: DATA_FILE
  });
  updateFloatingOverlay();
}

// ---------- Bonus-Truhe ----------
const CLICK_JS = `(function(){
  const i = document.querySelector('.claimable-bonus__icon');
  const b = i ? i.closest('button') : document.querySelector('button[aria-label*="Bonus"]');
  if (b) { b.click(); return true; }
  return false;
})()`;

const EXISTS_JS = `!!(document.querySelector('.claimable-bonus__icon') || document.querySelector('button[aria-label*="Bonus"]'))`;

// Twitch-Kanalstatus mit Werbeschutz und wiederholter Offline-Bestaetigung erkennen.
const LIVE_STATUS_JS = `(function(){
  const visible = (el) => {
    if (!el) return false;
    const rect = el.getBoundingClientRect();
    const style = window.getComputedStyle(el);
    return rect.width > 0 && rect.height > 0 && style.display !== 'none' && style.visibility !== 'hidden';
  };

  // Werbung, Ladeanzeigen und Captcha-/Fehlerzustände dürfen nie als OFFLINE gelten.
  const player = document.querySelector('[data-a-target="video-player"]') ||
    document.querySelector('.video-player') || document.querySelector('.persistent-player');
  const playerText = player ? (player.innerText || player.textContent || '').slice(0, 2500) : '';
  const adMarkers = document.querySelector(
    '[data-a-target="video-ad-label"], [data-a-target="video-ad-countdown"], ' +
    '[data-a-target="video-ad-overlay"], [data-a-target="video-ad-annotation"], ' +
    '.video-ad-overlay, .player-ad-overlay'
  );
  const adText = /(\\bwerbung\\b|\\banzeige\\b|advertisement|commercial break|\\bad\\s+\\d+\\s+of\\s+\\d+)/i.test(playerText);
  const loadingInPlayer = /(wird geladen|\\bloading\\b|versuche erneut|retrying)/i.test(playerText);
  const networkError = /(netzwerkfehler|network error|wiedergabefehler|playback error)/i.test(playerText);
  if (adMarkers || adText) return { status: 'unknown', ad: true, reason: 'Werbeunterbrechung im Player' };
  if (networkError) return { status: 'unknown', reason: 'Player meldet einen Netzwerk- oder Wiedergabefehler' };

  // Der Live-Header ist ein positives Signal. Twitch rendert ihn meist einige Sekunden nach dem Seitenaufruf.
  const streamTitle = document.querySelector('[data-a-target="stream-title"]');
  const viewers = document.querySelector('[data-a-target="animated-channel-viewers-count"]');
  const uptime = document.querySelector('.live-time');
  if (streamTitle && viewers && uptime && (uptime.innerText || uptime.textContent || '').trim()) {
    return { status: 'live', reason: 'Twitch-Live-Anzeige' };
  }

  // Twitchs Offline-Markierung hat je nach Seitenvariante mehrere bekannte Selektoren.
  const offlineMarkers = Array.from(document.querySelectorAll(
    '.channel-root__player--offline, [data-test-selector="offline-channel-video"], ' +
    '[data-a-target="offline-channel-main"], [data-a-target="offline-channel-video"]'
  )).filter(visible);
  const statusNodes = Array.from(document.querySelectorAll(
    '.channel-status-info, [data-a-target="channel-status-info"], ' +
    '[data-test-selector="channel-status-info"], .channel-info-content'
  )).filter(visible);
  const statusText = statusNodes.map(el => (el.innerText || el.textContent || '').trim()).join(' ');
  const markerText = offlineMarkers.map(el => (el.innerText || el.textContent || '').trim()).join(' ');
  const hasOfflineText = /(^|\\s)OFFLINE(\\s|$)|\\bis offline\\b|\\bist offline\\b/i.test(statusText + ' ' + markerText);
  if (offlineMarkers.length > 0) {
    return { status: 'offline', reason: 'Twitch-Offline-Markierung' };
  }
  if (hasOfflineText && statusNodes.length > 0) {
    return { status: 'offline', reason: 'Twitch-Offline-Status im Kanalbereich' };
  }
  if (loadingInPlayer) return { status: 'unknown', reason: 'Player lädt noch' };
  return { status: 'unknown', reason: 'Keine eindeutige Twitch-Live- oder Offline-Markierung gefunden' };
})()`;

// Liest den persoenlichen Channel-Points-Kontostand aus Twitches sichtbarer Chat-Leiste.
// Twitch bietet hierfuer keine offizielle Helix-API fuer den Zuschauer-Kontostand.
const CHANNEL_POINTS_JS = `(function(){
  const roots = Array.from(document.querySelectorAll(
    '.community-points-summary, [data-test-selector="community-points-summary"]'
  ));
  if (!roots.length) return { ok: false, reason: 'Channel-Points-Leiste nicht gefunden' };

  function parseBalance(text) {
    if (!text) return null;
    const match = String(text).match(/(?:^|[^\\d])([\\d\\s.,]+)\\s*([KMB])?(?![A-Za-z])/i);
    if (!match) return null;
    let token = match[1].trim().replace(/\\s/g, '');
    const suffix = (match[2] || '').toUpperCase();
    if (!token) return null;
    let value;
    if (suffix) {
      token = token.replace(',', '.');
      value = parseFloat(token);
      value *= suffix === 'K' ? 1e3 : suffix === 'M' ? 1e6 : 1e9;
    } else {
      // Ganze Punkte; Dezimalpunkte/-kommas werden als Tausendertrennzeichen behandelt.
      value = Number(token.replace(/[.,]/g, ''));
    }
    return Number.isFinite(value) && value >= 0 ? Math.round(value) : null;
  }

  for (const root of roots) {
    const candidates = [];
    const add = (value, source) => {
      if (typeof value === 'string' && value.trim()) candidates.push({ text: value.trim(), source });
    };

    // Prioritaet: Twitch-Tooltip/Label, dann Button-Beschriftungen, zuletzt Summary-Text.
    for (const el of root.querySelectorAll('[data-a-target="tw-tooltip-label"], [role="tooltip"]')) {
      add(el.innerText || el.textContent, 'tooltip');
    }
    for (const el of root.querySelectorAll('button, [role="button"]')) {
      add(el.getAttribute('aria-label'), 'aria-label');
      add(el.getAttribute('title'), 'title');
      add(el.innerText || el.textContent, 'button');
    }
    add(root.getAttribute('aria-label'), 'summary-aria-label');
    add(root.getAttribute('title'), 'summary-title');
    add(root.innerText || root.textContent, 'summary');

    for (const candidate of candidates) {
      const points = parseBalance(candidate.text);
      if (points !== null) return { ok: true, points, source: candidate.source };
    }
  }
  return { ok: false, reason: 'Punktestand in der Chat-Leiste noch nicht sichtbar' };
})()`;

// Erkennt ausschließlich den Cookie-Dialog und den beschriebenen Player-Wiederholungslink.
// Es wird bewusst nur "Ablehnen" angeklickt, niemals "Zustimmen".
const PAGE_ASSIST_JS = `(function(){
  const norm = (v) => String(v || '').replace(/\\s+/g, ' ').trim().toLowerCase();
  const visible = (el) => {
    if (!el) return false;
    const r = el.getBoundingClientRect();
    const st = window.getComputedStyle(el);
    return r.width > 0 && r.height > 0 && st.visibility !== 'hidden' && st.display !== 'none';
  };
  const controls = Array.from(document.querySelectorAll('button, a, [role="button"]'));

  // Cookie-Banner: Buttontext muss genau "Ablehnen" oder "Alle ablehnen" sein
  // und der umgebende Dialog muss erkennbar Cookie-/Datenschutztext enthalten.
  for (const el of controls) {
    if (!visible(el)) continue;
    const label = norm(el.innerText || el.textContent || el.getAttribute('aria-label') || '');
    if (label !== 'ablehnen' && label !== 'alle ablehnen') continue;
    let parent = el;
    let cookieContext = false;
    for (let i = 0; parent && i < 10; i++, parent = parent.parentElement) {
      const context = norm((parent.innerText || parent.textContent || '').slice(0, 7000));
      if (/(cookies?|werbeanzeigen|personalisierte inhalte|datenschutz|cookie-einstellungen|consent)/i.test(context)) {
        cookieContext = true;
        break;
      }
    }
    if (cookieContext) {
      el.click();
      return { action: 'cookie-rejected' };
    }
  }

  // Twitch-Player-Wiederherstellung: nur klicken, wenn zugleich ein
  // Netzwerkfehler sichtbar ist und der Button/Link eindeutig zum Neuladen auffordert.
  const bodyText = norm(document.body ? document.body.innerText : '');
  const hasNetworkError = /(ein netzwerkfehler ist aufgetreten|netzwerkfehler|network error)/i.test(bodyText);
  if (hasNetworkError && Date.now() - (window.__tcLastPlayerRetry || 0) > 15000) {
    for (const el of controls) {
      if (!visible(el)) continue;
      const label = norm(el.innerText || el.textContent || el.getAttribute('aria-label') || el.getAttribute('title') || '');
      const explicitRetry = ((/hier klicken|klicke hier/i.test(label)) && /(player|video|wiedergabe)/i.test(label) && /(erneut|neu laden|reload)/i.test(label))
        || (/(player|video|wiedergabe).{0,90}(erneut|noch einmal|neu).{0,50}(laden|starten|reload)/i.test(label));
      if (explicitRetry) {
        window.__tcLastPlayerRetry = Date.now();
        el.click();
        return { action: 'player-retry' };
      }
    }
  }
  return { action: null };
})()`;

function startPageAssistant(win, label) {
  let busy = false;
  return setInterval(async () => {
    if (busy || !win || win.isDestroyed()) return;
    const wc = win.webContents;
    if (!wc || wc.isDestroyed() || wc.isLoading()) return;
    busy = true;
    try {
      const result = await wc.executeJavaScript(PAGE_ASSIST_JS);
      if (result && result.action === 'cookie-rejected') {
        log('Cookie-Auswahl bei ' + label + ': Ablehnen wurde angeklickt.');
      } else if (result && result.action === 'player-retry') {
        log('Player bei ' + label + ': Twitch-Wiederholungslink wurde angeklickt.');
      }
    } catch { /* Twitch navigiert oder rendert gerade */ }
    finally { busy = false; }
  }, getAutomationProfile().pageAssistantMs);
}

const sleep = (ms) => new Promise(r => setTimeout(r, ms));

function hasStreamWindow(s) {
  return !!(s && s.win && !s.win.isDestroyed());
}

function stopStreamWindowTimers(s, win) {
  clearInterval(s.timer); s.timer = null;
  clearInterval(s.statusTimer); s.statusTimer = null;
  clearTimeout(s.statusStartTimeout); s.statusStartTimeout = null;
  clearInterval(s.assistTimer); s.assistTimer = null;
  clearInterval(s.watchTimer); s.watchTimer = null;
  clearInterval(s.giveawayTimer); s.giveawayTimer = null;
  s.watchLastTickAt = null;
  if (s.onPageLoaded && win && !win.isDestroyed()) {
    try { win.webContents.removeListener('did-finish-load', s.onPageLoaded); } catch { /* Fenster wird bereits geschlossen */ }
  }
  s.onPageLoaded = null;
}

function destroyStreamWindow(s) {
  if (!s || !hasStreamWindow(s)) {
    if (s) s.win = null;
    return;
  }
  const win = s.win;
  // Vor destroy() auf null setzen, damit der normale Schließen-Handler es nicht versteckt.
  s.win = null;
  stopStreamWindowTimers(s, win);
  try { win.destroy(); } catch { /* Fenster bereits geschlossen */ }
  saveData();
  sendState();
}

function enqueueInspection(s) {
  if (!s || s.inspectionQueued || !hasStreamWindow(s) || quitting) return;
  s.inspectionQueued = true;
  inspectionQueue.push(s);
  processInspectionQueue();
}

async function processInspectionQueue() {
  if (inspectionQueueBusy || quitting) return;
  inspectionQueueBusy = true;
  try {
    while (inspectionQueue.length && !quitting) {
      const s = inspectionQueue.shift();
      if (!s || !streams.has(s.id) || !hasStreamWindow(s)) {
        if (s) s.inspectionQueued = false;
        continue;
      }
      try {
        await checkLiveStatus(s);
        await readChannelPoints(s);
      } catch (error) {
        log('Prüfung bei ' + nameFromUrl(s.url) + ' fehlgeschlagen: ' + error.message);
      } finally {
        s.inspectionQueued = false;
      }
      await sleep(getAutomationProfile().inspectionGapMs);
    }
  } finally {
    inspectionQueueBusy = false;
    if (inspectionQueue.length && !quitting) processInspectionQueue();
  }
}

async function checkLiveStatus(s) {
  if (!s || s.statusBusy || !hasStreamWindow(s)) return;
  const win = s.win;
  const wc = win.webContents;
  if (!wc || wc.isDestroyed() || wc.isLoading()) return;

  s.statusBusy = true;
  try {
    const result = await wc.executeJavaScript(LIVE_STATUS_JS);
    // Das Partnerfenster kann waehrend der asynchronen Pruefung wegen eines
    // bestaetigten OFFLINE-Status geschlossen worden sein. Dann kein LIVE mehr setzen.
    if (!hasStreamWindow(s) || s.win !== win) return;
    const nextStatus = result && ['live', 'offline', 'unknown'].includes(result.status)
      ? result.status : 'unknown';
    const previousStatus = s.liveStatus;
    s.liveCheckedAt = Date.now();

    // Während einer erkannten Werbung bleibt ein zuvor bestätigter LIVE-Kanal LIVE.
    // Werbung darf weder Offline-Zähler erhöhen noch das Watchtime-Tracking beenden.
    if (result && result.ad) {
      s.offlineConfirmations = 0;
      s.offlineSinceAt = null;
      s.offlinePending = false;
      s.liveStatus = s.lastKnownLiveStatus === 'live' ? 'live' : 'unknown';
      if (s.liveStatus === 'live') {
        s.watchLastTickAt = Date.now();
        if (showOnlyLiveWindows && hasStreamWindow(s) && !win.isVisible()) minimizeStreamToTaskbar(win);
      } else s.watchLastTickAt = null;
      sendState();
      return;
    }

    if (nextStatus === 'live') {
      s.offlineConfirmations = 0;
      s.offlineSinceAt = null;
      s.offlinePending = false;
      s.liveStatus = 'live';
      s.lastKnownLiveStatus = 'live';
      syncChannelLiveStatus(s);
      if (previousStatus !== 'live') {
        log(nameFromUrl(s.url) + ' ist LIVE. Watchzeit-Tracking gestartet/fortgesetzt.');
      }
      s.watchLastTickAt = Date.now();
      if (showOnlyLiveWindows && hasStreamWindow(s) && !win.isVisible()) minimizeStreamToTaskbar(win);
      sendState();
      return;
    }

    if (nextStatus === 'offline') {
      // Den letzten Zeitraum noch zählen, solange der letzte bestätigte Zustand LIVE war.
      if ((s.offlineConfirmations || 0) === 0) {
        s.offlineSinceAt = Date.now();
        if (s.lastKnownLiveStatus === 'live') recordWatchTime(s);
      }
      s.offlineConfirmations = (s.offlineConfirmations || 0) + 1;
      s.offlinePending = true;
      // Einen zuvor LIVE bestätigten Kanal nicht ausblenden, bevor OFFLINE sicher ist.
      s.liveStatus = s.lastKnownLiveStatus === 'live' ? 'live' : 'unknown';
      s.watchLastTickAt = null;

      const offlineSpan = Date.now() - (s.offlineSinceAt || Date.now());
      if (s.offlineConfirmations < OFFLINE_CONFIRMATIONS_REQUIRED || offlineSpan < OFFLINE_CONFIRMATION_MIN_SPAN_MS) {
        if (s.offlineConfirmations === 1) {
          log(nameFromUrl(s.url) + ': einmalige OFFLINE-Anzeige erkannt (' + s.offlineConfirmations + '/' + OFFLINE_CONFIRMATIONS_REQUIRED + '). Fenster bleibt offen; Werbung/Player-Wechsel wird ausgeschlossen.');
        }
        sendState();
        return;
      }

      s.liveStatus = 'offline';
      s.offlinePending = false;
      s.lastKnownLiveStatus = 'offline';
      if (getWatchState(s).currentSessionStartedAt) finishWatchSession(s);
      closeChannelWindowsWhenOffline(s,
        'bei ' + accountName(s.accountId) + ' nach ' + OFFLINE_CONFIRMATIONS_REQUIRED + ' aufeinanderfolgenden Pruefungen als OFFLINE bestaetigt');
      return;
    }

    // Unbekannter Zustand (z. B. Player-Ladephase) unterbricht die Offline-Serie.
    // Ein unbekannter Zustand ist ausdrücklich KEIN Grund, ein Stream-Fenster zu schließen.
    s.offlineConfirmations = 0;
    s.offlineSinceAt = null;
    s.offlinePending = false;
    s.liveStatus = s.lastKnownLiveStatus === 'live' ? 'live' : 'unknown';
    s.watchLastTickAt = s.liveStatus === 'live' ? Date.now() : null;
    if (s.liveStatus === 'live' && showOnlyLiveWindows && hasStreamWindow(s) && !win.isVisible()) minimizeStreamToTaskbar(win);
    sendState();
  } catch {
    // Bei Navigation, Ladeproblemen oder Twitch-Änderungen nicht fälschlich OFFLINE melden.
    s.offlineConfirmations = 0;
    s.offlineSinceAt = null;
    s.offlinePending = false;
    if (s.liveStatus !== (s.lastKnownLiveStatus === 'live' ? 'live' : 'unknown')) {
      s.liveStatus = s.lastKnownLiveStatus === 'live' ? 'live' : 'unknown';
      s.watchLastTickAt = s.liveStatus === 'live' ? Date.now() : null;
      sendState();
    }
  } finally {
    s.statusBusy = false;
  }
}

async function readChannelPointsValue(s) {
  if (!s || !hasStreamWindow(s) || s.pointsBusy) return null;
  const wc = s.win.webContents;
  if (!wc || wc.isDestroyed() || wc.isLoading()) return null;

  s.pointsBusy = true;
  let points = null;
  try {
    const result = await wc.executeJavaScript(CHANNEL_POINTS_JS);
    s.channelPointsCheckedAt = Date.now();
    if (result && result.ok && Number.isInteger(result.points) && result.points >= 0) {
      const previous = s.channelPoints;
      const previousStatus = s.channelPointsStatus;
      points = result.points;
      s.channelPoints = points;
      s.channelPointsStatus = 'ok';
      if (previous !== points || previousStatus !== 'ok') sendState();
    } else if (s.channelPointsStatus !== 'unavailable') {
      s.channelPointsStatus = 'unavailable';
      sendState();
    }
  } catch {
    if (s.channelPointsStatus !== 'unavailable') {
      s.channelPointsStatus = 'unavailable';
      sendState();
    }
  } finally {
    s.pointsBusy = false;
    if (s.pendingWatchPointsCheck && !s.busy && !s.watchPointsBusy) {
      s.pendingWatchPointsCheck = false;
      void verifyObservedWatchPoints(s);
    }
  }
  return points;
}

async function readChannelPoints(s) {
  await readChannelPointsValue(s);
}

// Ein einzelner UI-Wert kann beim Twitch-Laden kurz veraltet oder unvollständig sein.
// Deshalb wird ein Kontostand erst akzeptiert, wenn mehrere aufeinanderfolgende
// Messungen denselben Wert zeigen.
async function readStableChannelPointsValue(s, { samples = 5, consecutive = 3, delayMs = 900 } = {}) {
  let candidate = null;
  let sameCount = 0;
  let busyWaits = 0;
  for (let attempt = 0; attempt < samples; attempt++) {
    if (!hasStreamWindow(s)) return null;
    if (s.pointsBusy) {
      if (busyWaits++ > 20) return null;
      await sleep(200);
      attempt--;
      continue;
    }
    const value = await readChannelPointsValue(s);
    if (Number.isInteger(value)) {
      if (value === candidate) sameCount++;
      else {
        candidate = value;
        sameCount = 1;
      }
      if (sameCount >= consecutive) return value;
    } else {
      candidate = null;
      sameCount = 0;
    }
    if (attempt < samples - 1) await sleep(delayMs);
  }
  return null;
}

async function ensureChannelPointsBaseline(s) {
  if (!s || !hasStreamWindow(s)) return null;
  if (s.pointsBaselineReady && Number.isInteger(s.lastObservedChannelPoints)) {
    return s.lastObservedChannelPoints;
  }
  // Den letzten bestätigten Kontostand aus der vorhandenen lokalen Watch-State-Datei
  // wiederherstellen. So beginnt ein späterer Programmstart nicht erneut bei 0.
  const savedBalance = getWatchState(s).lastObservedChannelPoints;
  if (Number.isInteger(savedBalance) && savedBalance >= 0) {
    const savedState = getWatchState(s);
    s.lastObservedChannelPoints = savedBalance;
    s.lastObservedChannelPointsAt = Number(savedState.lastObservedChannelPointsAt) || null;
    if (!Number.isFinite(savedState.pointsBaselineCapturedAt)) {
      savedState.pointsBaselineCapturedAt = Number(savedState.lastObservedChannelPointsAt) || Date.now();
      saveData();
    }
    s.pointsBaselineReady = true;
    return savedBalance;
  }
  if (s.pointsBaselineBusy) {
    for (let attempt = 0; attempt < 40 && s.pointsBaselineBusy; attempt++) await sleep(200);
    if (s.pointsBaselineReady && Number.isInteger(s.lastObservedChannelPoints)) {
      return s.lastObservedChannelPoints;
    }
    if (s.pointsBaselineBusy) return null;
  }

  s.pointsBaselineBusy = true;
  try {
    // Twitch zeigt beim Seitenstart gelegentlich zunächst 0/Platzhalter an.
    // Vor der ersten Baseline die Hydration abwarten, dann mehrere Messungen vergleichen.
    const pageLoadedAt = Number(s.pointsPageLoadedAt) || Date.now();
    const warmupRemaining = CHANNEL_POINTS_BASELINE_WARMUP_MS - (Date.now() - pageLoadedAt);
    if (warmupRemaining > 0) await sleep(warmupRemaining);
    if (!hasStreamWindow(s)) return null;
    const initial = await readStableChannelPointsValue(s, { samples:8, consecutive:4, delayMs:1500 });
    if (!Number.isInteger(initial)) return null;
    s.lastObservedChannelPoints = initial;
    s.lastObservedChannelPointsAt = Date.now();
    s.pointsBaselineReady = true;
    persistChannelPointsBaseline(s, initial);
    saveData();
    log(nameFromUrl(s.url) + ': stabiler Ausgangsstand von ' + initial.toLocaleString('de-DE') +
      ' Kanalpunkten gespeichert. Bereits vorhandene Punkte werden nicht als neu gezählt.');
    return initial;
  } finally {
    s.pointsBaselineBusy = false;
  }
}

// Übernimmt nur bestätigte Erhöhungen. Ein unplausibel großer Sprung (z. B.
// 0 → 1.300 beim Nachladen der Twitch-Anzeige) wird als korrigierter Ausgangsstand
// behandelt und ausdrücklich NICHT als neu verdiente Punkte verbucht.
function syncObservedChannelBalance(s, current, source, minutes = 5) {
  if (!s || !Number.isInteger(current)) return 0;
  const channel = nameFromUrl(s.url);
  const previous = s.lastObservedChannelPoints;
  if (!s.pointsBaselineReady || !Number.isInteger(previous)) {
    s.lastObservedChannelPoints = current;
    s.lastObservedChannelPointsAt = Date.now();
    s.pointsBaselineReady = true;
    persistChannelPointsBaseline(s, current);
    log(channel + ': Ausgangsstand von ' + current.toLocaleString('de-DE') +
      ' Kanalpunkten übernommen; vorhandene Punkte werden nicht gutgeschrieben.');
    return 0;
  }

  const delta = current - previous;
  if (delta > 0) {
    // Nie mit der vergangenen Watchtime hochskalieren: Ein Lade-Sprung von 0
    // auf den bereits vorhandenen Kontostand darf auch nach Stunden nicht zählen.
    s.lastObservedChannelPoints = current;
    s.lastObservedChannelPointsAt = Date.now();
    persistChannelPointsBaseline(s, current);
    if (delta >= MAX_AUTO_BALANCE_DELTA) {
      log(channel + ': ungewöhnlicher Kontostand-Sprung von +' + delta.toLocaleString('de-DE') +
        ' erkannt. Als neuer Ausgangsstand übernommen, aber NICHT als neue Punkte gezählt.');
      sendState();
      return 0;
    }
    const baselineCapturedAt = Number(getWatchState(s).pointsBaselineCapturedAt) || Date.now();
    if (Date.now() - baselineCapturedAt < CHANNEL_POINTS_BASELINE_SETTLE_MS) {
      log(channel + ': Kontostand-Änderung während der ersten 10 Minuten der Baseline-Einlesephase (' +
        previous.toLocaleString('de-DE') + ' → ' + current.toLocaleString('de-DE') +
        ') als neuer Ausgangsstand übernommen, nicht als Verdienst gezählt.');
      saveData();
      sendState();
      return 0;
    }
    data.watchHistory.push({
      t:Date.now(), accountId:s.accountId, ch:channel.toLowerCase(),
      p:delta, minutes:Number(minutes) || 0, verified:true, source,
      pointsBefore:previous, pointsAfter:current
    });
    if (data.watchHistory.length > 50000) data.watchHistory.splice(0, 5000);
    saveData();
    log('+' + delta.toLocaleString('de-DE') + ' neue Channel Points bei ' + channel +
      ' bestätigt (' + previous.toLocaleString('de-DE') + ' → ' +
      current.toLocaleString('de-DE') + ').');
    sendState();
  } else if (delta < 0) {
    s.lastObservedChannelPoints = current;
    s.lastObservedChannelPointsAt = Date.now();
    persistChannelPointsBaseline(s, current);
    log(channel + ': Twitch-Kontostand ist um ' + Math.abs(delta).toLocaleString('de-DE') +
      ' gesunken. Der Rückgang wird nicht als Verdienst gezählt.');
    sendState();
  }
  return delta;
}

async function verifyObservedWatchPoints(s) {
  if (!s || !hasStreamWindow(s) || s.liveStatus !== 'live') return;
  if (s.busy || s.pointsBusy || s.watchPointsBusy) {
    s.pendingWatchPointsCheck = true;
    return;
  }
  s.watchPointsBusy = true;
  const channel = nameFromUrl(s.url);
  try {
    const baseline = await ensureChannelPointsBaseline(s);
    if (!Number.isInteger(baseline)) {
      log(channel + ': stabiler Twitch-Ausgangsstand noch nicht lesbar. Es werden keine Punkte geschätzt.');
      return;
    }

    let candidate = null;
    let sameCount = 0;
    let latest = null;
    // Eine Änderung muss in mindestens zwei aufeinanderfolgenden Messungen sichtbar sein.
    for (let attempt = 0; attempt < 8; attempt++) {
      if (!hasStreamWindow(s) || s.liveStatus !== 'live') return;
      if (attempt > 0) await sleep(1200);
      const value = await readChannelPointsValue(s);
      if (!Number.isInteger(value)) continue;
      latest = value;
      if (value === candidate) sameCount++;
      else {
        candidate = value;
        sameCount = 1;
      }
      if (value !== baseline && sameCount >= 2) break;
    }

    if (!Number.isInteger(latest) || sameCount < 2) {
      log(channel + ': Twitch-Kontostand konnte nicht stabil bestätigt werden. Es werden keine Punkte gezählt.');
      return;
    }

    const minutes = s.pendingWatchPointsMinutes || 5;
    const delta = latest - baseline;
    if (delta > 0) {
      syncObservedChannelBalance(s, latest, 'observed-twitch-balance', minutes);
      s.pendingWatchPointsMinutes = 0;
    } else if (delta === 0) {
      log(channel + ': nach ' + minutes + ' Minuten lokaler LIVE-Zeit keine neue Twitch-Gutschrift sichtbar. Es werden 0 Punkte gezählt.');
    } else {
      syncObservedChannelBalance(s, latest, 'observed-twitch-balance', minutes);
    }
  } finally {
    s.watchPointsBusy = false;
    if (s.pendingWatchPointsCheck && !s.busy && !s.pointsBusy) {
      s.pendingWatchPointsCheck = false;
      void verifyObservedWatchPoints(s);
    }
  }
}

function startLiveStatusMonitor(s) {
  if (!hasStreamWindow(s)) return;
  clearInterval(s.statusTimer);
  clearTimeout(s.statusStartTimeout);
  if (s.onPageLoaded && s.win && !s.win.isDestroyed()) {
    try { s.win.webContents.removeListener('did-finish-load', s.onPageLoaded); } catch { /* Navigation/Close */ }
  }
  s.statusTimer = setInterval(() => enqueueInspection(s), getAutomationProfile().liveStatusMs);
  s.onPageLoaded = () => {
    clearTimeout(s.statusStartTimeout);
    s.statusStartTimeout = setTimeout(() => enqueueInspection(s), LIVE_STATUS_INITIAL_DELAY_MS);
  };
  s.win.webContents.on('did-finish-load', s.onPageLoaded);
  if (!s.win.webContents.isLoading()) s.onPageLoaded();
}

function startTimer(s) {
  clearInterval(s.timer);
  if (!hasStreamWindow(s) || s.paused) return;
  s.timer = setInterval(() => tick(s), getBonusCheckIntervalMs());
}

async function verifyBonusPointsIncrease(s, pointsBefore) {
  const channel = nameFromUrl(s.url);
  if (!Number.isInteger(pointsBefore)) {
    log(channel + ': Truhe wurde geklickt, aber der Punktestand davor war nicht lesbar. Die 50 Punkte werden deshalb nicht als bestätigt gezählt.');
    return false;
  }

  let stableCandidate = null;
  let stableCount = 0;
  let lastReadablePoints = null;
  const attempts = 7;
  for (let attempt = 1; attempt <= attempts; attempt++) {
    await sleep(1200);
    if (!hasStreamWindow(s)) return false;
    const pointsAfter = await readChannelPointsValue(s);
    if (!Number.isInteger(pointsAfter)) continue;
    lastReadablePoints = pointsAfter;
    if (pointsAfter === stableCandidate) stableCount++;
    else {
      stableCandidate = pointsAfter;
      stableCount = 1;
    }

    const delta = pointsAfter - pointsBefore;
    if (delta >= MAX_AUTO_BALANCE_DELTA && stableCount >= 2) {
      s.lastObservedChannelPoints = pointsAfter;
      s.lastObservedChannelPointsAt = Date.now();
      s.pointsBaselineReady = true;
      persistChannelPointsBaseline(s, pointsAfter);
      saveData();
      log(channel + ': ungewöhnlicher Sprung von +' + delta.toLocaleString('de-DE') +
        ' nach dem Truhen-Klick. Neuer Ausgangsstand gespeichert; keine Punkte als Gewinn gezählt.');
      sendState();
      return false;
    }

    // Eine Truhe gibt genau 50 Punkte. Größere kombinierte Änderungen sind nicht
    // zuverlässig der Truhe zuzuordnen (z. B. wenn Twitch parallel den alten
    // Kontostand nachlädt). Deshalb niemals den Überschuss als Watch-Punkte buchen.
    if (delta === POINTS && stableCount >= 2) {
      data.history.push({
        t:Date.now(),
        accountId:s.accountId,
        ch:channel.toLowerCase(),
        p:POINTS,
        verified:true,
        pointsBefore,
        pointsAfter,
        observedDelta:delta
      });
      if (data.history.length > 50000) data.history.splice(0, 5000);
      s.lastObservedChannelPoints = pointsAfter;
      s.lastObservedChannelPointsAt = Date.now();
      s.pointsBaselineReady = true;
      persistChannelPointsBaseline(s, pointsAfter);
      saveData();
      log('+' + POINTS + ' Punkte bei ' + channel + ' exakt und stabil bestätigt: ' +
        pointsBefore.toLocaleString('de-DE') + ' → ' + pointsAfter.toLocaleString('de-DE') + '.');
      sendState();
      return true;
    }
  }

  if (Number.isInteger(lastReadablePoints) && stableCount >= 2) {
    const delta = stableCandidate - pointsBefore;
    if (delta !== 0) {
      s.lastObservedChannelPoints = stableCandidate;
      s.lastObservedChannelPointsAt = Date.now();
      s.pointsBaselineReady = true;
      persistChannelPointsBaseline(s, stableCandidate);
      saveData();
      log(channel + ': stabiler Kontostand-Sprung von ' +
        (delta > 0 ? '+' : '') + delta.toLocaleString('de-DE') +
        ' nach dem Truhen-Klick. Da die Änderung nicht exakt +50 war, wurden keine Punkte gebucht.');
      sendState();
    } else {
      log(channel + ': Truhe wurde geklickt, aber es wurde keine Kontostand-Erhöhung bestätigt. Keine Punkte gebucht.');
    }
  } else {
    log(channel + ': Truhe wurde geklickt, aber der neue Punktestand war nicht stabil lesbar. Nicht als 50 Punkte gezählt.');
  }
  return false;
}

async function tick(s) {
  if (!s || s.busy || s.paused || s.liveStatus !== 'live' || s.offlinePending || !hasStreamWindow(s)) return;
  s.busy = true;
  const name = nameFromUrl(s.url);
  try {
    const wc = s.win.webContents;
    if (!wc || wc.isDestroyed() || wc.isLoading()) return;
    // Erst prüfen, ob eine Truhe sichtbar ist. Ohne Truhe keine unnötige Balance-Abfrage.
    const bonusAvailable = await wc.executeJavaScript(EXISTS_JS);
    if (!bonusAvailable) return;

    // Erst einen stabilen Ausgangsstand aufbauen, danach den aktuellen Stand mehrfach lesen.
    const initialBaseline = await ensureChannelPointsBaseline(s);
    const pointsBefore = Number.isInteger(initialBaseline)
      ? await readStableChannelPointsValue(s, { samples:4, consecutive:2, delayMs:700 })
      : null;
    if (!Number.isInteger(pointsBefore)) {
      if (!s.lastPointsBeforeWarningAt || Date.now() - s.lastPointsBeforeWarningAt > 30000) {
        s.lastPointsBeforeWarningAt = Date.now();
        log(name + ': Truhe noch nicht geklickt, weil Twitch den Punktestand davor nicht zuverlässig angezeigt hat. Die Prüfung wird später wiederholt.');
      }
      return;
    }
    // Alle seit der letzten Messung sichtbaren Punkte vor dem Truhen-Klick
    // sauber verbuchen oder einen unplausiblen Sprung als neue Basis übernehmen.
    syncObservedChannelBalance(s, pointsBefore, 'observed-balance-before-chest', s.pendingWatchPointsMinutes || 5);
    if (!hasStreamWindow(s) || s.win.webContents.isLoading()) return;
    const clicked = await wc.executeJavaScript(CLICK_JS);
    if (!clicked) {
      log(name + ': Truhen-Button war nicht mehr verfügbar. Kein Klick und keine Punkte verbucht.');
      return;
    }
    log('Klickversuch bei ' + name + ': Bonus-Button gefunden und geklickt');
    await sleep(1200);
    if (!hasStreamWindow(s)) return;
    const stillThere = await s.win.webContents.executeJavaScript(EXISTS_JS);
    const pointsVerified = await verifyBonusPointsIncrease(s, pointsBefore);
    if (stillThere && !pointsVerified) {
      log('Klick bei ' + name + ': Bonus-Button wird weiterhin angezeigt und die Erhöhung um 50 Punkte wurde nicht bestätigt. Neuer Versuch folgt.');
    } else if (stillThere && pointsVerified) {
      log(name + ': +50 Punkte wurden trotz noch sichtbarem Bonus-Button im Punktestand bestätigt.');
    }
  } catch { /* Seite lädt noch */ }
  finally {
    s.busy = false;
    if (s.pendingWatchPointsCheck && !s.pointsBusy && !s.watchPointsBusy) {
      s.pendingWatchPointsCheck = false;
      void verifyObservedWatchPoints(s);
    }
  }
}

// ---------- Offizielle Twitch Chat API (PKCE + EventSub) ----------
function twitchApiPublicStatus() {
  const result = {};
  for (const account of ACCOUNTS) {
    const saved = data.twitchApiAuth && data.twitchApiAuth[account.id];
    result[account.id] = {
      connected:!!(saved && saved.accessTokenEncrypted && saved.refreshTokenEncrypted),
      login:String(saved && saved.login || ''),
      userId:String(saved && saved.userId || ''),
      eventSubReady:!!(eventSubClients.get(account.id) && eventSubClients.get(account.id).ready),
    subscribedChannels:eventSubClients.get(account.id) ? eventSubClients.get(account.id).subscriptions.size : 0,
    subscriptionErrors:eventSubClients.get(account.id) ? eventSubClients.get(account.id).subscriptionErrors.size : 0
    };
  }
  return result;
}
function encryptTwitchSecret(value) {
  if (!safeStorage || !safeStorage.isEncryptionAvailable()) {
    throw new Error('Windows-/Systemverschlüsselung ist nicht verfügbar. Twitch-Token wurden nicht gespeichert.');
  }
  return safeStorage.encryptString(String(value || '')).toString('base64');
}
function decryptTwitchSecret(value) {
  if (!safeStorage || !safeStorage.isEncryptionAvailable()) {
    throw new Error('Systemverschlüsselung ist nicht verfügbar; gespeicherte Twitch-Tokens können nicht gelesen werden.');
  }
  return safeStorage.decryptString(Buffer.from(String(value || ''), 'base64'));
}
function twitchHttpsJson(urlValue, options = {}) {
  return new Promise((resolve, reject) => {
    const request = https.request(urlValue, {
      method:options.method || 'GET',
      headers:options.headers || {}
    }, response => {
      const chunks = [];
      let total = 0;
      response.on('data', chunk => {
        total += chunk.length;
        if (total > 1024 * 1024) {
          response.destroy(new Error('Twitch-Antwort ist unerwartet groß.'));
          return;
        }
        chunks.push(chunk);
      });
      response.on('end', () => {
        const raw = Buffer.concat(chunks).toString('utf8');
        let parsed = {};
        if (raw) {
          try { parsed = JSON.parse(raw); }
          catch { return reject(new Error('Twitch hat keine gültige JSON-Antwort geliefert.')); }
        }
        if (response.statusCode < 200 || response.statusCode >= 300) {
          const detail = parsed && (parsed.message || parsed.error_description || parsed.error);
          return reject(new Error('Twitch API (' + response.statusCode + '): ' + String(detail || response.statusMessage || 'Anfrage fehlgeschlagen').slice(0, 220)));
        }
        resolve(parsed);
      });
    });
    request.setTimeout(15000, () => request.destroy(new Error('Zeitüberschreitung bei der Verbindung zu Twitch.')));
    request.on('error', reject);
    if (options.body) request.write(options.body);
    request.end();
  });
}
async function twitchOAuthTokenRequest(parameters) {
  const body = new URLSearchParams(parameters).toString();
  return twitchHttpsJson('https://id.twitch.tv/oauth2/token', {
    method:'POST',
    headers:{'Content-Type':'application/x-www-form-urlencoded','Content-Length':Buffer.byteLength(body)},
    body
  });
}
async function validateTwitchOAuthToken(accessToken) {
  return twitchHttpsJson('https://id.twitch.tv/oauth2/validate', {
    headers:{Authorization:'OAuth ' + accessToken}
  });
}
async function twitchHelixRequest(clientId, accessToken, endpoint, method = 'GET', body = null) {
  const headers = {
    'Client-Id':clientId,
    Authorization:'Bearer ' + accessToken
  };
  const options = { method, headers };
  if (body !== null) {
    const raw = JSON.stringify(body);
    headers['Content-Type'] = 'application/json';
    headers['Content-Length'] = Buffer.byteLength(raw);
    options.body = raw;
  }
  return twitchHttpsJson('https://api.twitch.tv/helix' + endpoint, options);
}
async function refreshTwitchApiCredentials(accountId, saved) {
  const clientId = String(data.settings.twitchApiClientId || '');
  const refreshToken = decryptTwitchSecret(saved.refreshTokenEncrypted);
  const refreshed = await twitchOAuthTokenRequest({
    grant_type:'refresh_token',
    refresh_token:refreshToken,
    client_id:clientId
  });
  if (!refreshed.access_token || !refreshed.refresh_token) {
    throw new Error('Twitch hat beim Erneuern des Logins keine vollständigen Tokens geliefert.');
  }
  const validated = await validateTwitchOAuthToken(refreshed.access_token);
  if (validated.client_id !== clientId || String(validated.user_id) !== String(saved.userId)) {
    throw new Error('Der erneuerte Twitch-Login gehört nicht mehr zur erwarteten App oder zum erwarteten Account.');
  }
  const scopes = Array.isArray(validated.scopes) ? validated.scopes : [];
  if (!TWITCH_CHAT_REQUIRED_SCOPES.every(scope => scopes.includes(scope))) {
    throw new Error('Dem Twitch-Login fehlt user:read:chat oder user:write:chat. Bitte Account erneut verbinden.');
  }
  saved.accessTokenEncrypted = encryptTwitchSecret(refreshed.access_token);
  saved.refreshTokenEncrypted = encryptTwitchSecret(refreshed.refresh_token);
  saved.expiresAt = Date.now() + Math.max(60, Number(refreshed.expires_in) || 3600) * 1000;
  saved.scopes = scopes;
  data.twitchApiAuth[accountId] = saved;
  saveData();
  return {
    accessToken:refreshed.access_token,
    refreshToken:refreshed.refresh_token,
    userId:String(saved.userId),
    login:String(saved.login),
    clientId,
    expiresAt:Date.now() + Math.max(60, Number(refreshed.expires_in) || 3600) * 1000
  };
}
async function getValidTwitchApiAuth(accountId) {
  const saved = data.twitchApiAuth && data.twitchApiAuth[accountId];
  const clientId = String(data.settings.twitchApiClientId || '');
  if (!saved || !saved.accessTokenEncrypted || !saved.refreshTokenEncrypted) {
    throw new Error(accountName(accountId) + ' ist noch nicht mit der Twitch Chat API verbunden.');
  }
  if (!clientId || saved.clientId !== clientId) {
    throw new Error('Die gespeicherte Twitch-Verbindung gehört zu einer anderen Client-ID. Bitte den Account erneut verbinden.');
  }
  let accessToken;
  try {
    accessToken = decryptTwitchSecret(saved.accessTokenEncrypted);
  } catch (error) {
    throw new Error('Gespeichertes Twitch-Token kann nicht entschlüsselt werden: ' + String(error.message || error));
  }
  let validated;
  try {
    validated = await validateTwitchOAuthToken(accessToken);
  } catch (error) {
    // Nur ein abgelehntes/abgelaufenes Token wird erneuert. Netzwerkfehler,
    // Rate-Limits und Serverfehler sollen nicht unnötig das Refresh-Token rotieren.
    if (!/Twitch API \(401\)/.test(String(error && error.message || error))) throw error;
    return refreshTwitchApiCredentials(accountId, saved);
  }
  if (validated.client_id !== clientId || String(validated.user_id) !== String(saved.userId)) {
    throw new Error('Twitch-Token gehört nicht mehr zum gespeicherten Account. Bitte Account erneut verbinden.');
  }
  const scopes = Array.isArray(validated.scopes) ? validated.scopes : [];
  if (!TWITCH_CHAT_REQUIRED_SCOPES.every(scope => scopes.includes(scope))) {
    throw new Error('Dem Twitch-Login fehlt user:read:chat oder user:write:chat. Bitte Account erneut verbinden.');
  }
  if (Number(validated.expires_in) > 180) {
    return {accessToken,userId:String(saved.userId),login:String(saved.login),clientId,expiresAt:Date.now()+Math.max(60,Number(validated.expires_in)||3600)*1000};
  }
  return refreshTwitchApiCredentials(accountId, saved);
}
async function connectTwitchApiAccount(accountId) {
  if (!ACCOUNTS.some(account => account.id === accountId)) throw new Error('Unbekannter Account.');
  if (twitchOAuthCancelHandlers.size > 0) {
    throw new Error('Ein anderer Twitch-Login läuft bereits. Bitte erst diesen Login abschließen oder das Programm neu starten.');
  }
  const clientId = String(data.settings.twitchApiClientId || '').trim();
  if (!/^[A-Za-z0-9]{10,80}$/.test(clientId)) {
    throw new Error('Bitte zuerst eine gültige Twitch Client-ID in den Giveaway-API-Einstellungen eintragen.');
  }
  if (!safeStorage || !safeStorage.isEncryptionAvailable()) {
    throw new Error('Sichere lokale Token-Speicherung ist auf diesem System nicht verfügbar. Der Login wurde nicht gestartet.');
  }
  const verifier = crypto.randomBytes(32).toString('base64url');
  const challenge = crypto.createHash('sha256').update(verifier).digest('base64url');
  const state = crypto.randomBytes(24).toString('hex');
  const authorize = new URL('https://id.twitch.tv/oauth2/authorize');
  authorize.searchParams.set('response_type','code');
  authorize.searchParams.set('client_id',clientId);
  authorize.searchParams.set('redirect_uri',TWITCH_API_REDIRECT_URI);
  authorize.searchParams.set('scope',TWITCH_CHAT_REQUIRED_SCOPES.join(' '));
  authorize.searchParams.set('state',state);
  authorize.searchParams.set('code_challenge',challenge);
  authorize.searchParams.set('code_challenge_method','S256');
  authorize.searchParams.set('force_verify','true');

  const code = await new Promise((resolve, reject) => {
    let settled = false;
    let timeout = null;
    let cancel = null;
    const server = http.createServer((request, response) => {
      const remote = String(request.socket.remoteAddress || '');
      if (!['127.0.0.1','::1','::ffff:127.0.0.1'].includes(remote)) {
        response.writeHead(403, {'Content-Type':'text/plain; charset=utf-8'});
        response.end('Forbidden');
        return;
      }
      let callbackUrl;
      try { callbackUrl = new URL(request.url, 'http://localhost'); }
      catch {
        response.writeHead(400); response.end('Bad request'); return;
      }
      if (request.method !== 'GET') {
        response.writeHead(405, {'Content-Type':'text/plain; charset=utf-8'});
        response.end('Method not allowed');
        return;
      }
      if (callbackUrl.pathname !== '/twitch-oauth-callback') {
        response.writeHead(404); response.end('Not found'); return;
      }
      if (callbackUrl.searchParams.get('state') !== state) {
        response.writeHead(400, {'Content-Type':'text/plain; charset=utf-8'});
        response.end('Sicherheitsprüfung fehlgeschlagen. Bitte dieses Fenster schließen.');
        return;
      }
      const errorCode = callbackUrl.searchParams.get('error');
      if (errorCode) {
        response.writeHead(200, {'Content-Type':'text/html; charset=utf-8'});
        response.end('<!doctype html><meta charset="utf-8"><title>Twitch nicht verbunden</title><p>Die Twitch-Verbindung wurde nicht abgeschlossen. Du kannst dieses Fenster schließen.</p>');
        finish(new Error('Twitch-Login wurde abgebrochen: ' + errorCode));
        return;
      }
      const authorizationCode = callbackUrl.searchParams.get('code');
      if (!authorizationCode) {
        response.writeHead(400, {'Content-Type':'text/plain; charset=utf-8'});
        response.end('Kein Autorisierungscode erhalten.');
        finish(new Error('Twitch hat keinen Autorisierungscode zurückgegeben.'));
        return;
      }
      response.writeHead(200, {'Content-Type':'text/html; charset=utf-8'});
      response.end('<!doctype html><html lang="de"><meta charset="utf-8"><title>Twitch verbunden</title><body style="font:16px Arial;padding:32px;background:#111827;color:#eef2ff"><h2>Twitch-Verbindung empfangen</h2><p>Du kannst dieses Browserfenster schließen und zum Twitch Claimer zurückkehren.</p></body></html>');
      finish(null, authorizationCode);
    });
    const finish = (error, value) => {
      if (settled) return;
      settled = true;
      if (timeout) clearTimeout(timeout);
      if (cancel && twitchOAuthCancelHandlers.get(accountId) === cancel) {
        twitchOAuthCancelHandlers.delete(accountId);
      }
      try { server.close(); } catch {}
      if (error) reject(error); else resolve(value);
    };
    cancel = () => finish(new Error('Twitch-Login wurde beim Beenden der App abgebrochen.'));
    twitchOAuthCancelHandlers.set(accountId, cancel);
    timeout = setTimeout(() => finish(new Error('Twitch-Login ist nach fünf Minuten abgelaufen.')), 5 * 60 * 1000);
    server.once('error', error => finish(new Error('Lokaler Twitch-Callback konnte nicht gestartet werden (Port ' + TWITCH_API_OAUTH_PORT + '): ' + error.message)));
    server.listen(TWITCH_API_OAUTH_PORT, 'localhost', () => {
      shell.openExternal(authorize.toString()).catch(error => finish(new Error('Twitch-Login konnte nicht im Browser geöffnet werden: ' + error.message)));
    });
  });

  const token = await twitchOAuthTokenRequest({
    client_id:clientId,
    code,
    code_verifier:verifier,
    grant_type:'authorization_code',
    redirect_uri:TWITCH_API_REDIRECT_URI
  });
  if (!token.access_token || !token.refresh_token) throw new Error('Twitch hat kein vollständiges Benutzer-Token geliefert.');
  const validated = await validateTwitchOAuthToken(token.access_token);
  if (validated.client_id !== clientId) throw new Error('Twitch Client-ID stimmt nach dem Login nicht überein.');
  const scopes = Array.isArray(validated.scopes) ? validated.scopes : [];
  if (!TWITCH_CHAT_REQUIRED_SCOPES.every(scope => scopes.includes(scope))) {
    throw new Error('Twitch hat nicht beide benötigten Chat-Berechtigungen erteilt. Bitte erneut verbinden und beide Berechtigungen erlauben.');
  }
  const users = await twitchHelixRequest(clientId, token.access_token, '/users');
  const user = users && Array.isArray(users.data) ? users.data[0] : null;
  if (!user || !user.id || !user.login || String(user.id) !== String(validated.user_id)) {
    throw new Error('Twitch-Account konnte nach der Autorisierung nicht eindeutig geprüft werden.');
  }
  const oldClient = eventSubClients.get(accountId);
  if (oldClient) {
    eventSubClients.delete(accountId);
    try { oldClient.socket.close(); } catch {}
  }
  data.twitchApiAuth[accountId] = {
    clientId,
    userId:String(user.id),
    login:String(user.login),
    scopes,
    connectedAt:Date.now(),
    expiresAt:Date.now() + Math.max(60, Number(token.expires_in) || 3600) * 1000,
    accessTokenEncrypted:encryptTwitchSecret(token.access_token),
    refreshTokenEncrypted:encryptTwitchSecret(token.refresh_token)
  };
  saveData();
  log('Offizielle Twitch Chat API für ' + accountName(accountId) + ' (' + user.login + ') verbunden. Tokens werden verschlüsselt gespeichert.');
  sendState();
  if (data.settings.giveaway && data.settings.giveaway.enabled) {
    void startEventSubSocket(accountId).catch(error => log('Twitch EventSub für ' + accountName(accountId) + ' konnte nicht gestartet werden: ' + error.message));
  }
}
async function sendTwitchChatMessageApi(accountId, channel, message) {
  const auth = await getValidTwitchApiAuth(accountId);
  const configuredName = getGiveawayAccountUsername(accountId).toLowerCase();
  if (configuredName && configuredName !== auth.login.toLowerCase()) {
    throw new Error('Der API-Login ist @' + auth.login + ', aber in den Giveaway-Einstellungen steht @' + configuredName + '. Bitte die Namen angleichen.');
  }
  const users = await twitchHelixRequest(auth.clientId, auth.accessToken, '/users?login=' + encodeURIComponent(String(channel || '').toLowerCase()));
  const broadcaster = users && Array.isArray(users.data) ? users.data[0] : null;
  if (!broadcaster || !broadcaster.id) throw new Error('Twitch-Kanal "' + channel + '" konnte über die offizielle API nicht gefunden werden.');
  const result = await twitchHelixRequest(auth.clientId, auth.accessToken, '/chat/messages', 'POST', {
    broadcaster_id:String(broadcaster.id),
    sender_id:String(auth.userId),
    message:String(message || '').slice(0, 500)
  });
  const item = result && Array.isArray(result.data) ? result.data[0] : null;
  if (!item || item.is_sent !== true) {
    const reason = item && item.drop_reason && item.drop_reason.message;
    throw new Error('Twitch hat die Chat-Nachricht nicht angenommen' + (reason ? ': ' + reason : '.') );
  }
  return { accepted:true, messageId:String(item.message_id || '') };
}
function armEventSubKeepalive(client, seconds) {
  if (!client) return;
  if (client.keepaliveTimer) clearTimeout(client.keepaliveTimer);
  const timeoutMs = Math.max(10000, (Number(seconds) || 10) * 1000 + 4000);
  client.keepaliveTimer = setTimeout(() => {
    if (eventSubClients.get(client.accountId) !== client || !client.ready) return;
    log('Twitch EventSub für ' + accountName(client.accountId) + ' sendet kein Keepalive mehr. Verbindung wird erneuert.');
    try { client.socket.close(); } catch {}
  }, timeoutMs);
}
function isEventSubConnected(accountId, channelName = '') {
  const client = eventSubClients.get(accountId);
  const channel = String(channelName || '').toLowerCase();
  return !!(client && client.ready && client.socket && client.socket.readyState === 1 &&
    (!channel || client.subscriptions.has(channel)));
}
async function ensureEventSubSubscriptions(accountId, client) {
  if (!client || !client.ready || !client.sessionId || eventSubClients.get(accountId) !== client) return;
  if (!data.settings.giveaway || !data.settings.giveaway.enabled) return;
  const auth = client.auth && Number(client.auth.expiresAt) > Date.now() + 60000
    ? client.auth : await getValidTwitchApiAuth(accountId);
  client.auth = auth;
  const channels = [...new Set([...streams.values()]
    .filter(stream => stream.accountId === accountId)
    .map(stream => nameFromUrl(stream.url).toLowerCase()).filter(Boolean))];
  for (const channel of channels) {
    if (client.subscriptions.has(channel)) continue;
    try {
      const users = await twitchHelixRequest(auth.clientId, auth.accessToken, '/users?login=' + encodeURIComponent(channel));
      const broadcaster = users && Array.isArray(users.data) ? users.data[0] : null;
      if (!broadcaster || !broadcaster.id) throw new Error('Kanal wurde von Twitch nicht gefunden.');
      await twitchHelixRequest(auth.clientId, auth.accessToken, '/eventsub/subscriptions', 'POST', {
        type:'channel.chat.message',
        version:'1',
        condition:{broadcaster_user_id:String(broadcaster.id),user_id:String(auth.userId)},
        transport:{method:'websocket',session_id:client.sessionId}
      });
      client.subscriptions.add(channel);
      for (const stream of streams.values()) {
        if (stream.accountId === accountId && nameFromUrl(stream.url).toLowerCase() === channel) {
          stream.broadcasterUserId = String(broadcaster.id);
        }
      }
      client.subscriptionErrors.delete(channel);
      const matchingStream = [...streams.values()].find(stream =>
        stream.accountId === accountId && nameFromUrl(stream.url).toLowerCase() === channel
      );
      if (matchingStream) startGiveawayChatMonitor(matchingStream);
    } catch (error) {
      const message = String(error && error.message || error).slice(0, 180);
      const previous = client.subscriptionErrors.get(channel);
      if (!previous || previous.message !== message || Date.now() - previous.at > 5 * 60 * 1000) {
        log('EventSub-Abo für #' + channel + ' (' + accountName(accountId) + ') nicht verfügbar: ' + message + '. Für diesen Kanal bleibt der Twitch-Fenster-Fallback aktiv.');
        client.subscriptionErrors.set(channel, {message,at:Date.now()});
      }
      const matchingStream = [...streams.values()].find(stream =>
        stream.accountId === accountId && nameFromUrl(stream.url).toLowerCase() === channel
      );
      if (matchingStream) startGiveawayChatMonitor(matchingStream);
    }
  }
}
async function startEventSubSocket(accountId, reconnectUrl = null, inheritedSubscriptions = null) {
  if (!data.settings.giveaway || !data.settings.giveaway.enabled) return false;
  if (!data.twitchApiAuth || !data.twitchApiAuth[accountId]) return false;
  const WebSocketCtor = globalThis.WebSocket;
  if (typeof WebSocketCtor !== 'function') {
    log('Diese Electron-Version stellt keine WebSocket-API im Hauptprozess bereit. Giveaway-Chat nutzt für ' + accountName(accountId) + ' weiterhin die Twitch-Seite.');
    return false;
  }
  if (eventSubReconnectTimers.has(accountId)) {
    clearTimeout(eventSubReconnectTimers.get(accountId));
    eventSubReconnectTimers.delete(accountId);
  }
  const auth = reconnectUrl ? null : await getValidTwitchApiAuth(accountId);
  if (!data.twitchApiAuth || !data.twitchApiAuth[accountId]) return false;
  const previousClient = eventSubClients.get(accountId) || null;
  const socket = new WebSocketCtor(reconnectUrl || 'wss://eventsub.wss.twitch.tv/ws');
  const client = {
    accountId,
    socket,
    ready:false,
    sessionId:null,
    subscriptions:inheritedSubscriptions ? new Set(inheritedSubscriptions) : new Set(),
    messageIds:reconnectUrl && previousClient && previousClient.messageIds ? previousClient.messageIds : new Set(),
    subscriptionErrors:new Map(),
    previousClient:reconnectUrl ? previousClient : null,
    auth:auth || (reconnectUrl && previousClient ? previousClient.auth : null),
    keepaliveTimer:null,
    welcomeTimer:null,
    reconnecting:!!reconnectUrl
  };
  eventSubClients.set(accountId, client);
  client.welcomeTimer = setTimeout(() => {
    if (eventSubClients.get(accountId) === client && !client.ready) {
      log('Twitch EventSub für ' + accountName(accountId) + ' hat keine Welcome-Nachricht erhalten. Verbindung wird erneuert.');
      try { socket.close(); } catch {}
    }
  }, 15000);
  socket.addEventListener('message', event => {
    void (async () => {
      let packet;
      try { packet = JSON.parse(String(event.data || '')); }
      catch { return; }
      const metadata = packet && packet.metadata || {};
      const payload = packet && packet.payload || {};
      if (metadata.message_type === 'session_reconnect') {
        // Keep the old socket alive until the replacement socket welcomes; do not
        // apply its normal keepalive deadline during Twitch's reconnect grace window.
        if (client.keepaliveTimer) { clearTimeout(client.keepaliveTimer); client.keepaliveTimer = null; }
      } else {
        armEventSubKeepalive(client, payload.session && payload.session.keepalive_timeout_seconds || client.keepaliveSeconds || 10);
      }
      if (metadata.message_type === 'session_welcome') {
        if (client.welcomeTimer) { clearTimeout(client.welcomeTimer); client.welcomeTimer = null; }
        client.ready = true;
        client.sessionId = payload.session && payload.session.id || null;
        client.keepaliveSeconds = Number(payload.session && payload.session.keepalive_timeout_seconds) || 10;
        armEventSubKeepalive(client, client.keepaliveSeconds);
        if (eventSubClients.get(accountId) !== client) return;
        // Twitch transfers the subscriptions to the replacement socket. Close
        // the old socket only after the new Welcome arrived, as required by Twitch.
        if (client.previousClient) {
          if (client.previousClient.keepaliveTimer) clearTimeout(client.previousClient.keepaliveTimer);
          try { client.previousClient.socket.close(); } catch {}
          client.previousClient = null;
        }
        for (const stream of streams.values()) {
          if (stream.accountId === accountId && stream.giveawayTimer) {
            clearInterval(stream.giveawayTimer);
            stream.giveawayTimer = null;
          }
        }
        log('Twitch EventSub Chat für ' + accountName(accountId) + ' verbunden.');
        try { await ensureEventSubSubscriptions(accountId, client); }
        finally {
          for (const stream of streams.values()) {
            if (stream.accountId === accountId) startGiveawayChatMonitor(stream);
          }
        }
        sendState();
        return;
      }
      if (metadata.message_type === 'session_reconnect') {
        const url = payload.session && payload.session.reconnect_url;
        if (url) void startEventSubSocket(accountId, url, client.subscriptions)
          .catch(error => log('Twitch EventSub-Reconnect für ' + accountName(accountId) + ' fehlgeschlagen: ' + error.message));
        return;
      }
      if (metadata.message_type === 'revocation') {
        const revoked = payload.subscription || {};
        if (revoked.type === 'channel.chat.message') {
          const broadcasterId = String(revoked.condition && revoked.condition.broadcaster_user_id || '');
          for (const stream of streams.values()) {
            if (stream.accountId === accountId && String(stream.broadcasterUserId || '') === broadcasterId) {
              client.subscriptions.delete(nameFromUrl(stream.url).toLowerCase());
              startGiveawayChatMonitor(stream);
            }
          }
        }
        log('Twitch hat ein EventSub-Abonnement für ' + accountName(accountId) + ' widerrufen: ' + String(revoked.status || 'unbekannt'));
        return;
      }
      const subscription = payload.subscription || {};
      if (metadata.message_type !== 'notification' || subscription.type !== 'channel.chat.message') return;
      const messageId = String(metadata.message_id || '');
      if (messageId) {
        if (client.messageIds.has(messageId)) return;
        client.messageIds.add(messageId);
        if (client.messageIds.size > 1000) {
          client.messageIds.delete(client.messageIds.values().next().value);
        }
      }
      const chat = payload.event || {};
      const channel = String(chat.broadcaster_user_login || '').toLowerCase();
      const chatter = String(chat.chatter_user_login || '');
      const text = String(chat.message && chat.message.text || '');
      if (!channel || !chatter || !text) return;
      const target = [...streams.values()].find(stream =>
        stream.accountId === accountId && nameFromUrl(stream.url).toLowerCase() === channel
      );
      if (target) await handleGiveawayChatMessage(target, {username:chatter,message:text});
    })().catch(error => {
      log('Twitch EventSub-Nachricht bei ' + accountName(accountId) + ' konnte nicht verarbeitet werden: ' + error.message);
    });
  });
  socket.addEventListener('close', () => {
    if (client.keepaliveTimer) { clearTimeout(client.keepaliveTimer); client.keepaliveTimer = null; }
    if (client.welcomeTimer) { clearTimeout(client.welcomeTimer); client.welcomeTimer = null; }
    client.ready = false;
    if (eventSubClients.get(accountId) !== client) return;
    if (client.previousClient && client.previousClient.socket && client.previousClient.socket.readyState === 1) {
      eventSubClients.set(accountId, client.previousClient);
      client.previousClient = null;
      sendState();
      return;
    }
    eventSubClients.delete(accountId);
    for (const stream of streams.values()) {
      if (stream.accountId === accountId) startGiveawayChatMonitor(stream);
    }
    if (!quitting && data.settings.giveaway && data.settings.giveaway.enabled) {
      const timer = setTimeout(() => {
        eventSubReconnectTimers.delete(accountId);
        void startEventSubSocket(accountId).catch(error => log('Twitch EventSub konnte nicht neu verbunden werden: ' + error.message));
      }, 7000);
      eventSubReconnectTimers.set(accountId, timer);
    }
    sendState();
  });
  socket.addEventListener('error', () => {
    if (eventSubClients.get(accountId) === client) {
      log('Verbindung zu Twitch EventSub für ' + accountName(accountId) + ' ist gestört; automatische Wiederverbindung wird versucht.');
    }
  });
  return true;
}
async function syncEventSubSubscriptions() {
  if (!data.settings.giveaway || !data.settings.giveaway.enabled) return;
  for (const account of ACCOUNTS) {
    if (!data.twitchApiAuth || !data.twitchApiAuth[account.id]) continue;
    try {
      if (!eventSubClients.has(account.id)) await startEventSubSocket(account.id);
      const client = eventSubClients.get(account.id);
      if (client && client.ready) await ensureEventSubSubscriptions(account.id, client);
    } catch (error) {
      log('Twitch EventSub für ' + account.name + ': ' + String(error.message || error).slice(0, 180));
    }
  }
}
function stopEventSubSocket(accountId) {
  const client = eventSubClients.get(accountId);
  eventSubClients.delete(accountId);
  if (eventSubReconnectTimers.has(accountId)) {
    clearTimeout(eventSubReconnectTimers.get(accountId));
    eventSubReconnectTimers.delete(accountId);
  }
  if (!client) return;
  client.ready = false;
  if (client.keepaliveTimer) clearTimeout(client.keepaliveTimer);
  if (client.welcomeTimer) clearTimeout(client.welcomeTimer);
  if (client.previousClient) {
    if (client.previousClient.keepaliveTimer) clearTimeout(client.previousClient.keepaliveTimer);
    if (client.previousClient.welcomeTimer) clearTimeout(client.previousClient.welcomeTimer);
    try { client.previousClient.socket.close(); } catch {}
    client.previousClient = null;
  }
  try { client.socket.close(); } catch {}
}
function disconnectTwitchApiAccount(accountId) {
  if (!ACCOUNTS.some(account => account.id === accountId)) return;
  delete data.twitchApiAuth[accountId];
  stopEventSubSocket(accountId);
  saveData();
  log('Offizielle Twitch Chat API für ' + accountName(accountId) + ' getrennt.');
  for (const stream of streams.values()) {
    if (stream.accountId === accountId) startGiveawayChatMonitor(stream);
  }
  sendState();
}

// ---------- Giveaway-Überwachung ----------
function getGiveawayKeywords() {
  const raw = data.settings.giveaway && data.settings.giveaway.keywords || '';
  return [...new Set(String(raw).split(',').map(v => v.trim()).filter(Boolean).map(v => v.slice(0, 40)))].slice(0, 20);
}
function getGiveawayAccountUsername(accountId) {
  const names = data.settings.giveaway && data.settings.giveaway.accountUsernames || {};
  return String(names[accountId] || '').trim();
}
function markExpiredGiveaways() {
  const now = Date.now();
  let changed = false;
  for (const round of data.giveaways || []) {
    if (round.status !== 'won' && round.status !== 'expired' &&
        now - Number(round.detectedAt || 0) > GIVEAWAY_ROUND_TTL_MS) {
      round.status = 'expired';
      changed = true;
    }
  }
  if (changed) {
    data.giveaways = (data.giveaways || []).slice(0, 30);
    saveData();
    sendState();
  }
}
function usernameAppearsExactly(message, username) {
  const safe = String(username || '').trim();
  if (!/^[a-z0-9_]{3,25}$/i.test(safe)) return false;
  return new RegExp('(^|[^a-z0-9_])' + safe + '(?=$|[^a-z0-9_])', 'i').test(String(message || ''));
}
function isGiveawayWinAnnouncement(message, username) {
  if (!usernameAppearsExactly(message, username)) return false;
  return /\b(gewonnen|gewinner(in)?|hat\s+gewonnen|has\s+won|won|winner|congratulations|congrats|gl[üu]ckwunsch|you\s+won)\b/i.test(String(message || ''));
}
function getActiveGiveaway(channel, keyword) {
  const now = Date.now();
  return (data.giveaways || []).find(round =>
    String(round.channel || '').toLowerCase() === channel &&
    String(round.keyword || '').toLowerCase() === keyword.toLowerCase() &&
    round.status !== 'expired' && round.status !== 'won' &&
    now - Number(round.detectedAt || 0) <= GIVEAWAY_ROUND_TTL_MS
  ) || null;
}
async function openWinnerStream(channel, accountId) {
  let target = [...streams.values()].find(s =>
    s.accountId === accountId && nameFromUrl(s.url).toLowerCase() === String(channel).toLowerCase()
  );
  if (!target) {
    const added = addStreamForAccount('https://www.twitch.tv/' + channel, false, false, accountId);
    if (!added.ok) throw new Error(added.error || 'Stream konnte nicht hinzugefügt werden.');
    target = [...streams.values()].find(s =>
      s.accountId === accountId && nameFromUrl(s.url).toLowerCase() === String(channel).toLowerCase()
    );
  }
  if (!target) throw new Error('Stream-Eintrag für den Gewinner-Account fehlt.');
  target.showAfterOpen = true;
  if (!hasStreamWindow(target)) {
    await enqueueStreamOpen(target, { show:true, startMonitoring:true });
  } else {
    if (target.openQueueEntry && target.openQueueEntry.promise) {
      await target.openQueueEntry.promise;
    }
    if (hasStreamWindow(target)) {
      if (target.win.isMinimized()) target.win.restore();
      else target.win.show();
      target.win.focus();
    }
  }
}
async function notifyGiveawayWinner(round, accountId, announcement) {
  if (!round || round.winner) return;
  const username = getGiveawayAccountUsername(accountId);
  const cfg = data.settings.giveaway || DEFAULT_GIVEAWAY_SETTINGS;
  const ign = String(cfg.minecraftIgn || 'GameLuchs');
  const template = String(cfg.messageTemplate || 'Ing :{ign} pay mir');
  const draftText = template.replace(/\{ign\}/gi, ign).replace(/\{account\}/gi, username);
  showDesktopNotification(
    '🏆 Giveaway gewonnen!',
    username + ' · ' + round.channel + ' · ' + accountName(accountId),
    'winner:' + round.id
  );
  round.winner = { accountId, twitchUsername:username, announcement:String(announcement || '').slice(0, 300), detectedAt:Date.now() };
  round.status = 'won';
  round.wonAt = Date.now();
  const participant = round.participants && round.participants[accountId];
  if (participant) participant.status = 'winner';
  saveData();
  sendState();
  log('GEWINN ERKANNT: ' + username + ' bei ' + round.channel + ' (' + round.keyword + '). Stream wird mit ' + accountName(accountId) + ' geöffnet.');
  try {
    await openWinnerStream(round.channel, accountId);
  } catch (error) {
    log('Gewinner-Stream konnte nicht automatisch geöffnet werden: ' + error.message);
  }
  if (mainWin && !mainWin.isDestroyed()) {
    if (mainWin.isMinimized()) mainWin.restore();
    mainWin.show();
    mainWin.focus();
    mainWin.webContents.send('giveaway-win', {
      channel:round.channel, keyword:round.keyword, accountId,
      accountName:accountName(accountId), twitchUsername:username,
      minecraftIgn:ign, draftText
    });
  }
}
async function ensureGiveawayStreamWindow(channel, accountId) {
  let target = [...streams.values()].find(stream =>
    stream.accountId === accountId && nameFromUrl(stream.url).toLowerCase() === String(channel).toLowerCase()
  );
  if (!target) {
    const added = addStreamForAccount('https://www.twitch.tv/' + channel, false, false, accountId);
    if (!added.ok) throw new Error(added.error || 'Stream konnte nicht angelegt werden.');
    target = [...streams.values()].find(stream =>
      stream.accountId === accountId && nameFromUrl(stream.url).toLowerCase() === String(channel).toLowerCase()
    );
  }
  if (!target) throw new Error('Stream-Fenster konnte nicht vorbereitet werden.');
  if (!hasStreamWindow(target)) {
    await enqueueStreamOpen(target, { show:false, startMonitoring:true });
  } else if (target.openQueueEntry && target.openQueueEntry.promise) {
    await target.openQueueEntry.promise;
  }
  if (!hasStreamWindow(target)) throw new Error('Twitch-Fenster ist nicht verfügbar.');
  const wc = target.win.webContents;
  if (!wc || wc.isDestroyed()) throw new Error('Twitch-Fenster ist nicht verfügbar.');
  if (wc.isLoading()) {
    await new Promise((resolve, reject) => {
      let settled = false;
      const timer = setTimeout(() => finish(new Error('Twitch-Seite hat innerhalb von 20 Sekunden nicht fertig geladen.')), 20000);
      const cleanup = () => {
        clearTimeout(timer);
        wc.removeListener('did-finish-load', onLoad);
        wc.removeListener('did-stop-loading', onLoad);
        wc.removeListener('did-fail-load', onFail);
      };
      const finish = error => {
        if (settled) return;
        settled = true;
        cleanup();
        if (error) reject(error); else resolve();
      };
      const onLoad = () => finish();
      const onFail = (_event, code, description) => {
        if (code !== -3) finish(new Error('Twitch-Seite konnte nicht geladen werden: ' + description));
      };
      wc.once('did-finish-load', onLoad);
      wc.once('did-stop-loading', onLoad);
      wc.once('did-fail-load', onFail);
    });
  }
  return target;
}

async function submitGiveawayEntry(round, account) {
  const accountId = account.id;
  const participant = round.participants[accountId];
  if (!participant || participant.status !== 'sending') return;
  if (!data.settings.giveaway || !data.settings.giveaway.enabled) {
    participant.status = 'failed';
    participant.detail = 'Giveaway-Überwachung wurde vor dem Senden ausgeschaltet';
    saveData();
    sendState();
    return;
  }
  try {
    let result;
    if (data.twitchApiAuth && data.twitchApiAuth[accountId] && data.twitchApiAuth[accountId].accessTokenEncrypted) {
      // Eine Stream-Instanz hält den DOM-Echo-Fallback bereit, falls EventSub
      // für diesen Account/Kanal nicht verfügbar ist.
      await ensureGiveawayStreamWindow(round.channel, accountId);
      const apiResult = await sendTwitchChatMessageApi(accountId, round.channel, round.keyword);
      result = {ok:true,confirmed:false,method:'twitch-api',messageId:apiResult.messageId};
    } else {
      // Ohne verbundene API bleibt der bisherige DOM-Kompatibilitätsweg verfügbar.
    let target = [...streams.values()].find(s =>
      s.accountId === accountId && nameFromUrl(s.url).toLowerCase() === String(round.channel).toLowerCase()
    );
    if (!target) {
      const added = addStreamForAccount('https://www.twitch.tv/' + round.channel, false, false, accountId);
      if (!added.ok) throw new Error(added.error || 'Stream konnte nicht angelegt werden.');
      target = [...streams.values()].find(s =>
        s.accountId === accountId && nameFromUrl(s.url).toLowerCase() === String(round.channel).toLowerCase()
      );
    }
    if (!target) throw new Error('Stream-Fenster konnte nicht vorbereitet werden.');
    if (!hasStreamWindow(target)) {
      await enqueueStreamOpen(target, { show:false, startMonitoring:true });
    } else if (target.openQueueEntry && target.openQueueEntry.promise) {
      // Das Fenster existiert bereits, aber die von addStreamForAccount gestartete Navigation
      // kann noch laufen. Erst nach Abschluss der Navigation in den Chat schreiben.
      await target.openQueueEntry.promise;
    }
    if (!hasStreamWindow(target)) throw new Error('Twitch-Fenster ist nicht verfügbar.');
    const wc = target.win.webContents;
    if (!wc || wc.isDestroyed()) throw new Error('Twitch-Fenster ist nicht verfügbar.');
    if (wc.isLoading()) {
      await new Promise((resolve, reject) => {
        let settled = false;
        const timer = setTimeout(() => finish(new Error('Twitch-Seite hat innerhalb von 20 Sekunden nicht fertig geladen.')), 20000);
        const cleanup = () => {
          clearTimeout(timer);
          wc.removeListener('did-finish-load', onLoad);
          wc.removeListener('did-stop-loading', onLoad);
          wc.removeListener('did-fail-load', onFail);
        };
        const finish = error => {
          if (settled) return;
          settled = true;
          cleanup();
          if (error) reject(error); else resolve();
        };
        const onLoad = () => finish();
        const onFail = (_event, code, description) => {
          if (code !== -3) finish(new Error('Twitch-Seite konnte nicht geladen werden: ' + description));
        };
        wc.once('did-finish-load', onLoad);
        wc.once('did-stop-loading', onLoad);
        wc.once('did-fail-load', onFail);
      });
    }
    // Twitch baut den Chat-Editor oft erst kurz nach dem Seiten-Load auf.
    await sleep(900);
    const messageLiteral = JSON.stringify(round.keyword);
    const usernameLiteral = JSON.stringify(participant.twitchUsername || getGiveawayAccountUsername(accountId));
    result = await wc.executeJavaScript(
      GIVEAWAY_SEND_JS.replace('__MESSAGE__', messageLiteral).replace('__USERNAME__', usernameLiteral)
    );
    if (!result || !result.ok) {
      if (result && result.attempted && !result.needsEnter) {
        // Ein Sende-Klick wurde bereits ausgelöst. Nicht erneut senden, um Doppelposts zu vermeiden.
        result = { ok:true, confirmed:false, method:'button-pending' };
      } else {
        if (!result || !result.needsEnter) throw new Error(result && result.reason || 'Twitch hat die Nachricht nicht angenommen.');
        // Enter ist der Fallback, wenn der Button nicht funktioniert. Dafür muss
        // das Twitch-Chatfenster tatsächlich Tastatureingaben empfangen können.
        try {
          if (target.win.isMinimized()) target.win.restore();
          target.win.show();
          target.win.focus();
          if (typeof wc.focus === 'function') wc.focus();
        } catch { /* Fenster kann während des Sendeversuchs geschlossen werden */ }
        await sleep(120);
        wc.sendInputEvent({ type:'keyDown', keyCode:'ENTER' });
        wc.sendInputEvent({ type:'keyUp', keyCode:'ENTER' });
        let inputCleared = false;
        let echoConfirmed = false;
        for (let attempt = 0; attempt < 12; attempt++) {
          await sleep(400);
          const check = await wc.executeJavaScript(
            GIVEAWAY_VERIFY_JS.replace('__MESSAGE__', messageLiteral).replace('__USERNAME__', usernameLiteral)
          );
          if (check && check.echo) {
            echoConfirmed = true;
            break;
          }
          if (check && check.inputFound && check.inputEmpty) {
            inputCleared = true;
            // Noch kurz auf das Chat-Echo warten, ohne ein zweites Mal zu senden.
            continue;
          }
        }
        if (!echoConfirmed && !inputCleared) {
          throw new Error((result && result.reason ? result.reason + ' ' : '') +
            'Enter-Fallback wurde versucht, aber weder Chat-Echo noch geleertes Eingabefeld bestätigt.');
        }
        result = { ok:true, confirmed:echoConfirmed, method:'enter' };
      }
    }
    }
    participant.sentAt = Date.now();
    participant.echoConfirmed = !!participant.echoConfirmed || !!result.confirmed;
    participant.status = participant.echoConfirmed ? 'confirmed' : 'sent';
    participant.detail = participant.echoConfirmed
      ? 'Teilnahme im Chat sichtbar bestätigt'
      : (result.method === 'twitch-api'
        ? 'Twitch Chat API hat den Sendeversuch angenommen; Chat-Echo wird noch geprüft'
        : 'Sendeversuch ausgelöst; Chat-Echo steht noch aus');
    log('Giveaway-Teilnahme bei ' + round.channel + ': ' + account.name +
      (participant.echoConfirmed ? ' wurde im Chat bestätigt.' : ' wurde versucht; Echo steht noch aus.'));
  } catch (error) {
    if (participant.echoConfirmed) {
      // Das Chat-Echo ist der stärkste Beleg: Ein späterer UI-/Fensterfehler
      // darf eine bereits bestätigte Teilnahme nicht wieder auf FAILED setzen.
      participant.status = 'confirmed';
      participant.detail = 'Teilnahme im Twitch-Chat sichtbar bestätigt';
    } else {
      participant.status = 'failed';
      participant.detail = String(error.message || error).slice(0, 180);
      log('Giveaway-Teilnahme bei ' + round.channel + ' für ' + account.name + ' fehlgeschlagen: ' + participant.detail);
    }
  }
  saveData();
  sendState();
}
function enqueueGiveawaySubmission(round, account) {
  giveawaySendQueuePending++;
  let started = false;
  const task = giveawaySendQueue.then(async () => {
    started = true;
    giveawaySendQueuePending = Math.max(0, giveawaySendQueuePending - 1);
    giveawaySendRunning = true;
    try {
      const wait = GIVEAWAY_SEND_GAP_MS - (Date.now() - giveawayLastSendAt);
      if (wait > 0) await sleep(wait);
      await submitGiveawayEntry(round, account);
      giveawayLastSendAt = Date.now();
    } finally {
      giveawaySendRunning = false;
    }
  });
  giveawaySendQueue = task.catch(error => {
    giveawaySendRunning = false;
    if (!started) giveawaySendQueuePending = Math.max(0, giveawaySendQueuePending - 1);
    log('Giveaway-Sendequeue: ' + String(error && error.message || error));
  });
  // Nur die bereits abgefangene Queue-Promise zurückgeben, damit kein
  // unbehandeltes Promise-Rejection aus dem automatischen Giveaway-Flow entsteht.
  return giveawaySendQueue;
}

async function beginGiveawayParticipation(round) {
  const accountTasks = [];
  for (const account of ACCOUNTS) {
    const username = getGiveawayAccountUsername(account.id);
    round.participants[account.id] = {
      accountName:account.name,
      twitchUsername:username,
      status:username ? 'sending' : 'username_missing',
      detail:username ? 'Teilnahme wird vorbereitet' : 'Twitch-Name fehlt in den Einstellungen'
    };
    if (username) accountTasks.push(account);
  }
  round.status = accountTasks.length ? 'participating' : 'needs_setup';
  saveData();
  sendState();
  for (const account of accountTasks) {
    await enqueueGiveawaySubmission(round, account);
  }
  if (round.status !== 'won') {
    const anySent = Object.values(round.participants).some(p => p.status === 'sent' || p.status === 'confirmed');
    round.status = anySent ? 'joined' : 'failed';
  }
  saveData();
  sendState();
}
async function notifyGiveawayDetected(stream, round) {
  const cfg = data.settings.giveaway || DEFAULT_GIVEAWAY_SETTINGS;
  if (!round || !stream || cfg.openStreamOnDetection === false) return;
  showDesktopNotification(
    '🎁 Giveaway erkannt',
    round.channel + ' · Teilnahme-Wort: ' + round.keyword + ' · ' + round.chatterCount + ' Chatter',
    'giveaway:' + round.id
  );

  // Show the exact account session whose chat observed the threshold being reached.
  try {
    if (hasStreamWindow(stream)) {
      if (stream.win.isMinimized()) stream.win.restore();
      else stream.win.show();
      stream.win.focus();
    } else {
      stream.showAfterOpen = true;
      await enqueueStreamOpen(stream, { show:true, startMonitoring:true });
    }
  } catch (error) {
    log('Giveaway-Stream konnte nicht nach vorne geholt werden: ' + error.message);
  }

  if (mainWin && !mainWin.isDestroyed()) {
    if (mainWin.isMinimized()) mainWin.restore();
    mainWin.show();
    mainWin.focus();
    mainWin.webContents.send('giveaway-detected', {
      channel:round.channel,
      keyword:round.keyword,
      chatterCount:round.chatterCount,
      accountName:accountName(stream.accountId)
    });
  }
}
async function handleGiveawayChatMessage(stream, chatMessage) {
  if (!data.settings.giveaway || !data.settings.giveaway.enabled) return;
  const channel = nameFromUrl(stream.url).toLowerCase();
  const chatter = String(chatMessage.username || '').trim().replace(/^@/, '').toLowerCase();
  const text = String(chatMessage.message || '').replace(/\s+/g, ' ').trim();
  if (!chatter || !text) return;
  markExpiredGiveaways();

  // Teilnahme-Echo bestätigen und nur nach vorheriger Teilnahme nach einem Gewinn suchen.
  for (const round of (data.giveaways || [])) {
    if (String(round.channel || '').toLowerCase() !== channel || round.status === 'expired') continue;
    for (const account of ACCOUNTS) {
      const p = round.participants && round.participants[account.id];
      const expected = String(p && p.twitchUsername || getGiveawayAccountUsername(account.id)).trim();
      if (!p || !expected) continue;
      if (chatter === expected.toLowerCase() &&
          text.toLowerCase() === String(round.keyword).toLowerCase() &&
          ['sending', 'sent', 'confirmed'].includes(p.status)) {
        p.echoConfirmed = true;
        p.status = 'confirmed';
        p.detail = 'Teilnahme im Twitch-Chat sichtbar bestätigt';
        saveData();
        sendState();
      }
      if (!round.winner && ['sent', 'confirmed'].includes(p.status) && isGiveawayWinAnnouncement(text, expected)) {
        await notifyGiveawayWinner(round, account.id, text);
        return;
      }
    }
  }

  const cfg = data.settings.giveaway;
  const ownNames = ACCOUNTS.map(a => getGiveawayAccountUsername(a.id).toLowerCase()).filter(Boolean);
  if (ownNames.includes(chatter)) return;
  for (const keyword of getGiveawayKeywords()) {
    if (text.toLowerCase() !== keyword.toLowerCase()) continue;
    const windowKey = channel + '|' + keyword.toLowerCase();
    let chatters = giveawayChatterWindows.get(windowKey);
    if (!chatters) {
      chatters = new Map();
      giveawayChatterWindows.set(windowKey, chatters);
    }
    const now = Date.now();
    chatters.set(chatter, now);
    for (const [name, seenAt] of chatters) {
      if (now - seenAt > Number(cfg.chatWindowSeconds || 45) * 1000) chatters.delete(name);
    }
    const existing = getActiveGiveaway(channel, keyword);
    if (!existing && chatters.size >= Number(cfg.minChatters || 5)) {
      const round = {
        id:String(now) + '-' + Math.random().toString(36).slice(2, 8),
        channel,
        keyword,
        detectedAt:now,
        chatterCount:chatters.size,
        status:'detected',
        participants:{},
        winner:null
      };
      data.giveaways.unshift(round);
      data.giveaways = data.giveaways.slice(0, 30);
      saveData();
      log('Mögliches Giveaway erkannt: ' + channel + ' – "' + keyword + '" von ' + chatters.size + ' verschiedenen Chattern.');
      sendState();
      void notifyGiveawayDetected(stream, round);
      void beginGiveawayParticipation(round);
    }
  }
}
async function pollGiveawayChat(stream) {
  if (!stream || !data.settings.giveaway || !data.settings.giveaway.enabled || !hasStreamWindow(stream)) return;
  if (isEventSubConnected(stream.accountId, nameFromUrl(stream.url))) return;
  const wc = stream.win.webContents;
  if (!wc || wc.isDestroyed() || wc.isLoading() || stream.giveawayPollBusy) return;
  stream.giveawayPollBusy = true;
  try {
    const messages = await wc.executeJavaScript(CHAT_CAPTURE_JS);
    if (Array.isArray(messages)) {
      for (const message of messages) {
        await handleGiveawayChatMessage(stream, message);
      }
    }
  } catch (error) {
    if (!stream.giveawayDomWarningAt || Date.now() - stream.giveawayDomWarningAt > 60000) {
      stream.giveawayDomWarningAt = Date.now();
      log('Giveaway-Chat bei ' + nameFromUrl(stream.url) + ' konnte gerade nicht gelesen werden: ' + error.message);
    }
  } finally {
    stream.giveawayPollBusy = false;
  }
}
function startGiveawayChatMonitor(stream) {
  if (!stream) return;
  clearInterval(stream.giveawayTimer);
  stream.giveawayTimer = null;
  if (!data.settings.giveaway || !data.settings.giveaway.enabled || !hasStreamWindow(stream)) return;
  if (isEventSubConnected(stream.accountId, nameFromUrl(stream.url))) return;
  stream.giveawayTimer = setInterval(() => pollGiveawayChat(stream), getAutomationProfile().giveawayPollMs);
  pollGiveawayChat(stream);
}
function setGiveawaySettings(input) {
  const value = input && typeof input === 'object' ? input : {};
  const names = value.accountUsernames && typeof value.accountUsernames === 'object' ? value.accountUsernames : {};
  const cleanName = name => /^[A-Za-z0-9_]{3,25}$/.test(String(name || '').trim()) ? String(name).trim() : '';
  const keywords = [...new Set(String(value.keywords || '').split(',').map(v => v.trim()).filter(Boolean))].slice(0, 20);
  const minChatters = Math.max(3, Math.min(50, Math.round(Number(value.minChatters) || 5)));
  const ign = String(value.minecraftIgn || 'GameLuchs').trim().replace(/[^A-Za-z0-9_]/g, '').slice(0, 16) || 'GameLuchs';
  const template = String(value.messageTemplate || 'Ing :{ign} pay mir').replace(/[\r\n]/g, ' ').trim().slice(0, 180) || 'Ing :{ign} pay mir';
  data.settings.giveaway = {
    enabled:!!value.enabled,
    keywords:keywords.join(', '),
    minChatters,
    chatWindowSeconds:45,
    openStreamOnDetection:value.openStreamOnDetection !== false,
    accountUsernames:{
      'account-1':cleanName(names['account-1']),
      'account-2':cleanName(names['account-2'])
    },
    minecraftIgn:ign,
    messageTemplate:template
  };
  for (const stream of streams.values()) startGiveawayChatMonitor(stream);
  if (data.settings.giveaway.enabled) {
    if (!eventSubSyncTimer) eventSubSyncTimer = setInterval(() => { void syncEventSubSubscriptions(); }, 30000);
    void syncEventSubSubscriptions();
  } else {
    if (eventSubSyncTimer) { clearInterval(eventSubSyncTimer); eventSubSyncTimer = null; }
    for (const account of ACCOUNTS) stopEventSubSocket(account.id);
  }
  const persisted = saveData();
  log(data.settings.giveaway.enabled
    ? 'Giveaway-Überwachung eingeschaltet. Teilnahme-Wörter: ' + (keywords.join(', ') || 'keine')
    : 'Giveaway-Überwachung ausgeschaltet.');
  sendState();
  return persisted;
}

// ---------- Streams verwalten ----------
function normalize(input) {
  input = (input || '').trim();
  if (/^https?:\/\//i.test(input)) {
    try {
      const u = new URL(input);
      const host = u.hostname.toLowerCase().replace(/^www\./, '');
      const channel = u.pathname.split('/').filter(Boolean)[0] || '';
      if (host !== 'twitch.tv' || !/^[A-Za-z0-9_]{3,25}$/.test(channel)) return null;
      return 'https://www.twitch.tv/' + channel;
    } catch { return null; }
  }
  if (/^(www\.)?twitch\.tv\//i.test(input)) return normalize('https://' + input);
  if (/^[A-Za-z0-9_]{3,25}$/.test(input)) return 'https://www.twitch.tv/' + input;
  return null;
}

// Zeigt ein Stream-Fenster ohne Fokusübernahme und minimiert es direkt
// in die Windows-Taskleiste. So bleibt der Stream geladen, verdeckt aber nicht
// den Desktop oder das Hauptfenster. Manuelles "Anzeigen" bleibt weiterhin möglich.
function minimizeStreamToTaskbar(win) {
  if (!win || win.isDestroyed()) return;
  try {
    if (win.isMinimized()) return;
    if (!win.isVisible()) win.showInactive();
    win.minimize();
  } catch (error) {
    console.warn('Stream-Fenster konnte nicht minimiert werden:', error.message);
  }
}

function createStreamWindow(s, show = false, minimizeOnReady = true) {
  const name = nameFromUrl(s.url);
  const win = new BrowserWindow({
    width: 1100, height: 650, show: false,
    title: 'Twitch (' + accountName(s.accountId) + '): ' + name,
    webPreferences: { partition: getAccountPartition(s.accountId), backgroundThrottling: true }
  });
  s.win = win;
  win.setMenuBarVisibility(false);
  win.once('ready-to-show', () => {
    if (s.win !== win || win.isDestroyed()) return;
    if (s.showAfterOpen || show) {
      s.showAfterOpen = false;
      win.show();
      win.focus();
    } else if (minimizeOnReady) {
      minimizeStreamToTaskbar(win);
    } else {
      win.hide();
    }
  });
  win.webContents.setAudioMuted(true);
  win.webContents.on('did-fail-load', (_e, code, desc) => {
    if (code !== -3 && streams.has(s.id)) log('Ladefehler bei ' + name + ': ' + desc);
  });
  win.on('close', (e) => {
    if (!quitting && streams.has(s.id) && s.win === win) { e.preventDefault(); win.hide(); }
  });
  win.on('closed', () => {
    if (s.win === win) {
      stopStreamWindowTimers(s, win);
      s.win = null;
      saveData();
      sendState();
    }
  });
  s.assistTimer = startPageAssistant(win, name);
  startWatchTimeTimer(s);
  return win;
}

async function openStreamWindow(s, { show = false, startMonitoring = true } = {}) {
  const win = createStreamWindow(s, show, !show);
  if (show) s.showAfterOpen = true;
  try {
    await win.loadURL(s.url);
  } catch (error) {
    if (streams.has(s.id)) log('Stream konnte nicht geladen werden: ' + nameFromUrl(s.url) + ' (' + error.message + ')');
  }
  if (streams.has(s.id) && hasStreamWindow(s)) {
    s.pointsPageLoadedAt = Date.now();
    startGiveawayChatMonitor(s);
    void (async () => {
      await sleep(4500);
      if (streams.has(s.id) && hasStreamWindow(s) && !s.pointsBaselineReady) {
        await ensureChannelPointsBaseline(s);
      }
    })();
  }
  if (startMonitoring && streams.has(s.id) && hasStreamWindow(s)) {
    if (!s.paused) startTimer(s);
    startLiveStatusMonitor(s);
  }
  return win;
}

function enqueueStreamOpen(s, { show = false, startMonitoring = true } = {}) {
  if (!s || !streams.has(s.id) || quitting) return Promise.resolve();
  if (hasStreamWindow(s)) {
    if (show) {
      if (s.win.isMinimized()) s.win.restore();
      else s.win.show();
      s.win.focus();
    }
    return Promise.resolve();
  }
  if (s.openQueueEntry) {
    if (show) {
      s.openQueueEntry.show = true;
      s.showAfterOpen = true;
    }
    return s.openQueueEntry.promise;
  }

  let resolveEntry;
  const promise = new Promise(resolve => { resolveEntry = resolve; });
  const entry = { s, show, startMonitoring, resolve: resolveEntry, promise };
  s.openQueueEntry = entry;
  streamOpenQueue.push(entry);
  processStreamOpenQueue();
  return promise;
}

async function processStreamOpenQueue() {
  if (streamOpenQueueBusy || quitting) return;
  streamOpenQueueBusy = true;
  try {
    while (streamOpenQueue.length && !quitting) {
      const entry = streamOpenQueue.shift();
      const s = entry.s;
      if (!s || !streams.has(s.id)) {
        if (s) s.openQueueEntry = null;
        entry.resolve();
        continue;
      }
      try {
        await openStreamWindow(s, { show: entry.show, startMonitoring: entry.startMonitoring });
        // Erst nach Ende der Navigation und kurzem Abstand den nächsten Stream öffnen.
        await sleep(STREAM_OPEN_GAP_MS);
      } catch (error) {
        log('Stream-Öffnungswarteschlange: ' + error.message);
      } finally {
        s.openQueueEntry = null;
        entry.resolve();
      }
    }
  } finally {
    streamOpenQueueBusy = false;
    if (streamOpenQueue.length && !quitting) processStreamOpenQueue();
  }
}

function addStreamForAccount(input, paused = false, restored = false, accountId = DEFAULT_ACCOUNT_ID) {
  const url = normalize(input);
  if (!url) return { ok: false, error: 'Ungueltige URL oder Kanalname' };
  if (!ACCOUNTS.some(a => a.id === accountId)) accountId = DEFAULT_ACCOUNT_ID;
  const name = nameFromUrl(url);
  for (const s of streams.values()) {
    if (s.accountId === accountId && nameFromUrl(s.url).toLowerCase() === name.toLowerCase())
      return { ok: false, error: name + ' ist bei ' + accountName(accountId) + ' bereits in der Liste' };
  }

  const id = nextId++;
  const s = {
    id, accountId, win: null, url, paused, timer: null, busy: false,
    liveStatus: 'checking', lastKnownLiveStatus: null, liveCheckedAt: null, offlineConfirmations: 0, offlineSinceAt: null, offlinePending: false,
    channelPoints: null, channelPointsCheckedAt: null, channelPointsStatus: 'checking', pointsBusy: false,
    lastObservedChannelPoints:null, lastObservedChannelPointsAt:null, pointsBaselineReady:false, pointsBaselineBusy:false, pointsPageLoadedAt:null, watchPointsBusy:false,
    pendingWatchPointsCheck:false, pendingWatchPointsMinutes:0,
    statusTimer: null, statusStartTimeout: null, statusBusy: false, onPageLoaded: null,
    assistTimer: null, probeBusy: false, watchTimer: null, giveawayTimer:null, giveawayPollBusy:false, watchLastTickAt: null,
    lastWatchSaveAt: 0, lastWatchUiUpdateAt: 0, inspectionQueued: false, openQueueEntry: null, showAfterOpen: false
  };
  streams.set(id, s);
  enqueueStreamOpen(s, { show: false, startMonitoring: true });
  if (!restored) log('Stream hinzugefuegt (' + accountName(accountId) + '): ' + name);
  else saveData();
  sendState();
  return { ok: true, accountId };
}

// Bei aktivem Doppelbetrieb wird jeder neu eingetragene Kanal in zwei
// voneinander getrennten Electron-Sessions geoeffnet. Wenn der Kanal bereits
// auf einem Account existiert, wird nur die fehlende zweite Instanz erstellt.
function addStream(input, paused = false, restored = false, accountId = selectedAccountId) {
  const url = normalize(input);
  if (!url) return { ok: false, error: 'Ungueltige URL oder Kanalname' };
  if (!ACCOUNTS.some(a => a.id === accountId)) accountId = DEFAULT_ACCOUNT_ID;
  const targets = data.settings.openStreamsInBothAccounts
    ? ACCOUNTS.map(a => a.id)
    : [accountId];
  const addedAccounts = [];
  const existingAccounts = [];
  const errors = [];

  for (const targetId of targets) {
    const result = addStreamForAccount(url, paused, restored, targetId);
    if (result.ok) addedAccounts.push(targetId);
    else if (/bereits in der Liste/.test(result.error || '')) existingAccounts.push(targetId);
    else errors.push(result.error || 'Unbekannter Fehler');
  }

  if (addedAccounts.length === 0) {
    return { ok: false, error: errors[0] || ('Dieser Kanal ist bereits bei ' + existingAccounts.map(accountName).join(' und ') + ' eingetragen.') };
  }
  return { ok: true, addedAccounts, existingAccounts };
}

function setOpenStreamsInBothAccounts(enabled) {
  data.settings.openStreamsInBothAccounts = !!enabled;
  saveData();
  if (data.settings.openStreamsInBothAccounts) {
    // Beim Einschalten auch bereits vorhandene Kanaele auf dem jeweils
    // fehlenden Account ergaenzen, nicht nur kuenftige Eintraege.
    const currentChannels = [...streams.values()].map(s => ({ url: s.url, paused: !!s.paused }));
    for (const item of currentChannels) {
      for (const account of ACCOUNTS) {
        const name = nameFromUrl(item.url).toLowerCase();
        const exists = [...streams.values()].some(s =>
          s.accountId === account.id && nameFromUrl(s.url).toLowerCase() === name
        );
        if (!exists) addStreamForAccount(item.url, item.paused, false, account.id);
      }
    }
    log('Doppelbetrieb eingeschaltet: Alle vorhandenen und neuen Kanaele laufen auf beiden Accounts.');
  } else {
    log('Doppelbetrieb ausgeschaltet: Neue Kanaele werden nur beim ausgewaehlten Account geoeffnet. Bestehende Fenster bleiben bestehen.');
  }
  sendState();
}

function setReloadInterval(minutes) {
  const value = Number(minutes);
  if (![15, 20, 30, 60].includes(value)) return;
  data.settings.reloadIntervalMinutes = value;
  saveData();
  if (data.settings.autoReload) startAutoReloadTimer();
  log('Automatisches Reload-Intervall auf ' + value + ' Minuten gesetzt (nur OFFLINE-Seiten).');
}

function setBonusCheckInterval(seconds) {
  const value = Number(seconds);
  if (![10, 15, 30].includes(value)) return;
  data.settings.bonusCheckSeconds = value;
  for (const stream of streams.values()) {
    if (!stream.paused && hasStreamWindow(stream)) startTimer(stream);
  }
  saveData();
  log('Bonus-Pruefintervall auf ' + value + ' Sekunden gesetzt.');
}

function setAutomationMode(mode) {
  if (!Object.prototype.hasOwnProperty.call(AUTOMATION_PROFILES, mode)) return;
  data.settings.automationMode = mode;
  for (const stream of streams.values()) {
    if (!hasStreamWindow(stream)) continue;
    clearInterval(stream.assistTimer);
    stream.assistTimer = startPageAssistant(stream.win, nameFromUrl(stream.url));
    startWatchTimeTimer(stream);
    startLiveStatusMonitor(stream);
    startGiveawayChatMonitor(stream);
    if (!stream.paused) startTimer(stream);
  }
  for (const [accountId, win] of loginWins) {
    if (!win || win.isDestroyed()) continue;
    const existing = loginAssistTimers.get(accountId);
    if (existing) clearInterval(existing);
    loginAssistTimers.set(accountId, startPageAssistant(win, 'Twitch-Login (' + accountName(accountId) + ')'));
  }
  saveData();
  log('Automatisierungsmodus auf ' + AUTOMATION_PROFILES[mode].label + ' gesetzt.');
  sendState();
}

function setKeepAwakeEnabled(enabled) {
  data.settings.keepAwake = !!enabled;
  if (data.settings.keepAwake) {
    const ok = startKeepAwake();
    log(ok ? 'PC-Wachhalten eingeschaltet.' : 'PC-Wachhalten konnte nicht aktiviert werden.');
  } else {
    stopKeepAwake();
    log('PC-Wachhalten ausgeschaltet. Windows-Energieeinstellungen gelten wieder.');
  }
  saveData();
  sendState();
}
function getChannelStreams(id) {
  const selected = streams.get(id);
  if (!selected) return [];
  const channel = nameFromUrl(selected.url).toLowerCase();
  return [...streams.values()].filter(s => nameFromUrl(s.url).toLowerCase() === channel);
}

// Ein eindeutig erkanntes LIVE-Signal gilt fuer den ganzen Kanal und wird
// sofort auf beide Account-Zeilen uebertragen. Fehlt das Partnerfenster (z. B.
// weil der Kanal zuvor gemeinsam OFFLINE war), wird es ueber die serielle
// Oeffnungswarteschlange nachgeladen.
function syncChannelLiveStatus(source) {
  if (!source) return;
  const group = getChannelStreams(source.id);
  if (!group.length) return;

  const now = Date.now();
  let changed = false;
  const reopened = [];

  for (const peer of group) {
    if (peer.liveStatus !== 'live' || peer.lastKnownLiveStatus !== 'live') changed = true;
    peer.liveStatus = 'live';
    peer.lastKnownLiveStatus = 'live';
    peer.liveCheckedAt = now;
    peer.offlineConfirmations = 0;
    peer.offlineSinceAt = null;
    peer.offlinePending = false;

    if (hasStreamWindow(peer)) {
      const watchState = getWatchState(peer);
      if (!watchState.currentSessionStartedAt) startWatchSession(peer);
      if (!peer.watchTimer) startWatchTimeTimer(peer);
      if (!peer.paused && !peer.timer) startTimer(peer);
      if (!peer.watchLastTickAt) peer.watchLastTickAt = now;
      if (showOnlyLiveWindows && !peer.win.isVisible()) minimizeStreamToTaskbar(peer.win);
    } else {
      // Ohne geladenen Stream darf keine Watchtime gutgeschrieben werden.
      peer.watchLastTickAt = null;
      if (peer !== source && !peer.openQueueEntry && !peer.probeBusy) {
        enqueueStreamOpen(peer, { show: false, startMonitoring: true });
        reopened.push(accountName(peer.accountId));
      }
    }
  }

  if (changed && group.length > 1) {
    log(nameFromUrl(source.url) + ': LIVE-Status mit ' + group.length + ' Accounts synchronisiert' +
      (reopened.length ? '; fehlendes Fenster wird fuer ' + reopened.join(', ') + ' nachgeladen' : '') + '.');
  }
  sendState();
}

// Ein bestätigter OFFLINE-Status gilt für den Kanal, nicht nur für einen Login.
// Deshalb werden beide Account-Fenster gemeinsam geschlossen und beide Karten-
// Status auf OFFLINE gesetzt. Unbekannte Zustände/Ads rufen diese Funktion nie auf.
function closeChannelWindowsWhenOffline(source, reason = 'OFFLINE bestaetigt') {
  if (!source) return;
  const group = getChannelStreams(source.id);
  if (!group.length) return;

  const now = Date.now();
  const channelName = nameFromUrl(source.url);
  const closedAccounts = [];

  for (const peer of group) {
    // Den letzten messbaren Live-Zeitraum des anderen Accounts noch sichern,
    // bevor dessen Fenster und Watchtime-Timer geschlossen werden.
    if (peer !== source && peer.liveStatus === 'live' && hasStreamWindow(peer)) {
      recordWatchTime(peer);
    }

    const watchState = getWatchState(peer);
    if (watchState.currentSessionStartedAt) finishWatchSession(peer);

    peer.liveStatus = 'offline';
    peer.lastKnownLiveStatus = 'offline';
    peer.liveCheckedAt = now;
    peer.offlineSinceAt = source.offlineSinceAt || now;
    peer.offlineConfirmations = Math.max(peer.offlineConfirmations || 0, OFFLINE_CONFIRMATIONS_REQUIRED);
    peer.offlinePending = false;
    peer.watchLastTickAt = null;
    peer.channelOfflineConfirmedAt = now;

    if (hasStreamWindow(peer)) {
      closedAccounts.push(accountName(peer.accountId));
      destroyStreamWindow(peer);
    }
  }

  log(channelName + ': ' + reason + '. Fenster fuer beide Accounts geschlossen' +
    (closedAccounts.length ? ' (' + closedAccounts.join(', ') + ')' : '') +
    '. Neue gemeinsame Pruefung in 5 Minuten.');
  saveData();
  sendState();
}

function removeStream(id) {
  const group = getChannelStreams(id);
  if (!group.length) return;
  // Erst alle aus der Map entfernen, damit jeder Speichervorgang die Gruppe vollständig entfernt.
  for (const s of group) streams.delete(s.id);
  for (const s of group) destroyStreamWindow(s);
  saveData();
  log('Kanal entfernt: ' + nameFromUrl(group[0].url) + ' (' + group.length + ' Account(s)).');
  sendState();
}

function setPaused(s, paused) {
  s.paused = !!paused;
  if (s.paused) clearInterval(s.timer);
  else if (hasStreamWindow(s)) startTimer(s);
  else enqueueStreamOpen(s, { show: false, startMonitoring: true });
  saveData();
  sendState();
}

function toggleChannelStreams(id) {
  const group = getChannelStreams(id);
  if (!group.length) return;
  const shouldPause = !group.every(s => s.paused);
  for (const s of group) setPaused(s, shouldPause);
  log((shouldPause ? 'Pausiert: ' : 'Gestartet: ') + nameFromUrl(group[0].url) + ' für ' + group.length + ' Account(s).');
}

async function showChannelStreams(id) {
  const selected = streams.get(id);
  if (!selected) return;
  const group = getChannelStreams(id).sort((a, b) => a.accountId.localeCompare(b.accountId));
  for (const s of group) {
    if (hasStreamWindow(s)) {
      try {
        if (s.win.isMinimized()) s.win.restore();
        else s.win.show();
        s.win.focus();
      } catch (error) {
        log('Fenster konnte nicht angezeigt werden (' + accountName(s.accountId) + '): ' + error.message);
      }
    } else {
      s.showAfterOpen = true;
      await enqueueStreamOpen(s, { show: true, startMonitoring: true });
    }
    await sleep(350);
  }
  log(nameFromUrl(selected.url) + ': Fenster für ' + group.length + ' Account(s) angezeigt.');
}

async function probeOfflineStream(s, { showWhenLive = false } = {}) {
  if (!s || !streams.has(s.id) || s.probeBusy || s.openQueueEntry) return;
  if (hasStreamWindow(s)) {
    if (showWhenLive && s.liveStatus === 'live') minimizeStreamToTaskbar(s.win);
    return;
  }

  s.probeBusy = true;
  s.liveStatus = 'checking';
  sendState();
  // Probe-Fenster bleiben unsichtbar, bis LIVE wirklich bestätigt ist.
  const win = createStreamWindow(s, false, false);
  try {
    await win.loadURL(s.url);
    await sleep(OFFLINE_PROBE_WAIT_MS);
    if (!streams.has(s.id) || win.isDestroyed() || s.win !== win) return;
    const result = await win.webContents.executeJavaScript(LIVE_STATUS_JS);
    if (!streams.has(s.id) || win.isDestroyed() || s.win !== win) return;
    const status = result && ['live', 'offline', 'unknown'].includes(result.status) ? result.status : 'unknown';
    s.liveCheckedAt = Date.now();

    if (status === 'live') {
      s.offlineConfirmations = 0;
      s.offlineSinceAt = null;
      s.offlinePending = false;
      s.liveStatus = 'live';
      s.lastKnownLiveStatus = 'live';
      syncChannelLiveStatus(s);
      startWatchSession(s);
      startWatchTimeTimer(s);
      if (!s.paused) startTimer(s);
      startLiveStatusMonitor(s);
      startGiveawayChatMonitor(s);
      enqueueInspection(s);
      minimizeStreamToTaskbar(win);
      log(nameFromUrl(s.url) + ' ist wieder LIVE. Stream-Fenster bleibt minimiert.');
    } else if (status === 'offline' && !(result && result.ad)) {
      if ((s.offlineConfirmations || 0) === 0) s.offlineSinceAt = Date.now();
      s.offlineConfirmations = (s.offlineConfirmations || 0) + 1;
      s.offlinePending = true;
      s.liveStatus = s.lastKnownLiveStatus === 'live' ? 'live' : 'unknown';
      const offlineSpan = Date.now() - (s.offlineSinceAt || Date.now());
      if (s.offlineConfirmations >= OFFLINE_CONFIRMATIONS_REQUIRED && offlineSpan >= OFFLINE_CONFIRMATION_MIN_SPAN_MS) {
        s.liveStatus = 'offline';
        s.offlinePending = false;
        s.lastKnownLiveStatus = 'offline';
        closeChannelWindowsWhenOffline(s,
          'bei ' + accountName(s.accountId) + ' in der Wiederholungspruefung ' + OFFLINE_CONFIRMATIONS_REQUIRED + ' Mal als OFFLINE bestaetigt');
      } else {
        startWatchTimeTimer(s);
        if (!s.paused) startTimer(s);
        startLiveStatusMonitor(s);
      startGiveawayChatMonitor(s);
        enqueueInspection(s);
        log(nameFromUrl(s.url) + ': OFFLINE-Signal ' + s.offlineConfirmations + '/' + OFFLINE_CONFIRMATIONS_REQUIRED + '. Fenster bleibt unsichtbar und prüft erneut.');
      }
    } else {
      // Werbung/Status unbekannt niemals als OFFLINE interpretieren. Fenster verborgen
      // weiterlaufen lassen, bis eine eindeutige LIVE- oder fünffache OFFLINE-Bestätigung vorliegt.
      s.offlineConfirmations = 0;
      s.offlineSinceAt = null;
      s.offlinePending = false;
      s.liveStatus = s.lastKnownLiveStatus === 'live' ? 'live' : 'unknown';
      if (s.liveStatus === 'live' && showOnlyLiveWindows) minimizeStreamToTaskbar(win);
      startWatchTimeTimer(s);
      if (!s.paused) startTimer(s);
      startLiveStatusMonitor(s);
      startGiveawayChatMonitor(s);
      enqueueInspection(s);
      log(nameFromUrl(s.url) + ': Live-Status nicht eindeutig' + ((result && result.ad) ? ' (Werbung erkannt)' : '') + '. Fenster bleibt unsichtbar und wird weiter geprüft.');
    }
  } catch (error) {
    s.liveStatus = 'unknown';
    s.offlineConfirmations = 0;
    s.offlineSinceAt = null;
    s.offlinePending = false;
    s.liveCheckedAt = Date.now();
    startWatchTimeTimer(s);
    startLiveStatusMonitor(s);
      startGiveawayChatMonitor(s);
    enqueueInspection(s);
    log('Live-Prüfung bei ' + nameFromUrl(s.url) + ' fehlgeschlagen: ' + error.message + '. Fenster bleibt verborgen und wird weiter geprüft.');
  } finally {
    s.probeBusy = false;
    sendState();
  }
}

async function retryOfflineStreams() {
  if (quitting || offlineRetryBusy) return;
  offlineRetryBusy = true;
  try {
    const candidates = [...streams.values()].filter(s => !hasStreamWindow(s) && !s.probeBusy);
    for (const s of candidates) {
      if (quitting) break;
      await probeOfflineStream(s, { showWhenLive: showOnlyLiveWindows });
      await sleep(STREAM_OPEN_GAP_MS);
    }
  } finally {
    offlineRetryBusy = false;
  }
}

function startOfflineRetryTimer() {
  if (offlineRetryTimer) clearInterval(offlineRetryTimer);
  offlineRetryTimer = setInterval(() => { retryOfflineStreams(); }, OFFLINE_RECHECK_INTERVAL_MS);
}

async function showAllLiveStreams() {
  showOnlyLiveWindows = true;
  for (const s of streams.values()) {
    if (quitting) break;
    if (!hasStreamWindow(s)) {
      await probeOfflineStream(s, { showWhenLive: true });
    } else {
      await checkLiveStatus(s);
      if (hasStreamWindow(s)) {
        if (s.liveStatus === 'live') minimizeStreamToTaskbar(s.win);
        else s.win.hide();
      }
    }
    await sleep(STREAM_OPEN_GAP_MS);
  }
  log('Alle Kanäle nacheinander geprüft. LIVE-Fenster bleiben minimiert; bestätigte OFFLINE-Kanäle werden alle 5 Minuten einzeln erneut geprüft.');
}

// ---------- Automatischer Seiten-Reload ----------
function stopAutoReloadTimer() {
  if (autoReloadTimer) {
    clearInterval(autoReloadTimer);
    autoReloadTimer = null;
  }
}

function reloadAllStreamPages() {
  if (!data.settings.autoReload) return;

  let reloaded = 0;
  let skipped = 0;
  for (const s of streams.values()) {
    if (!s.win || s.win.isDestroyed()) continue;
    const wc = s.win.webContents;
    if (!wc || wc.isDestroyed()) continue;

    // LIVE-Streams niemals automatisch neu laden: Das könnte laufende
    // Watchzeit/15-Minuten-Boni unterbrechen. Unbekannte Status ebenfalls auslassen.
    if (s.liveStatus !== 'offline' || s.busy || wc.isLoading()) {
      skipped++;
      continue;
    }

    try {
      wc.reload();
      reloaded++;
    } catch (error) {
      log('Reload fehlgeschlagen bei ' + nameFromUrl(s.url) + ': ' + error.message);
    }
  }

  if (reloaded || skipped) {
    log('20-Minuten-Reload: ' + reloaded + ' Stream(s) neu geladen' +
      (skipped ? ', ' + skipped + ' wegen laufender Aktivität übersprungen.' : '.'));
  }
}

function startAutoReloadTimer() {
  stopAutoReloadTimer();
  if (!data.settings.autoReload) return;
  // Der erste Reload erfolgt erst nach 20 Minuten, nicht sofort beim Einschalten.
  autoReloadTimer = setInterval(reloadAllStreamPages, getReloadIntervalMs());
}

function setAutoReload(enabled) {
  data.settings.autoReload = !!enabled;
  saveData();
  if (data.settings.autoReload) {
    startAutoReloadTimer();
    log('Automatischer Seiten-Reload eingeschaltet (alle ' + (Number(data.settings.reloadIntervalMinutes) || 20) + ' Minuten; nur OFFLINE-Seiten).');
  } else {
    stopAutoReloadTimer();
    log('Automatischer Seiten-Reload ausgeschaltet.');
  }
}

// ---------- Oberfläche (HTML) ----------
const HTML = `<!DOCTYPE html>
<html lang="de"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Twitch Claimer 1.9.0</title>
<style>
  :root {
    color-scheme: dark;
    --bg: #090b13;
    --panel: rgba(20, 24, 39, .92);
    --panel-2: #171d30;
    --line: rgba(160, 174, 218, .13);
    --muted: #8e98b5;
    --text: #edf1ff;
    --purple: #a78bfa;
    --purple-2: #7c3aed;
    --cyan: #67e8f9;
    --green: #4ade80;
    --red: #fb7185;
    --amber: #fbbf24;
  }
  * { box-sizing: border-box; }
  html { min-height: 100%; background: var(--bg); }
  body {
    min-height: 100vh; margin: 0; padding: 26px 28px 34px;
    color: var(--text); font-family: Inter, "Segoe UI", system-ui, sans-serif;
    background:
      radial-gradient(900px 500px at 5% -5%, rgba(124, 58, 237, .21), transparent 62%),
      radial-gradient(750px 440px at 100% 2%, rgba(34, 211, 238, .12), transparent 62%),
      linear-gradient(145deg, #090b13 0%, #0c1020 52%, #0a0e19 100%);
  }
  button, input, select { font: inherit; }
  button { border: 0; color: white; cursor: pointer; transition: transform .18s ease, filter .18s ease, box-shadow .18s ease; }
  button:hover { filter: brightness(1.12); transform: translateY(-1px); }
  button:active { transform: translateY(0) scale(.98); }
  button:disabled { opacity: .55; cursor: wait; transform: none; }
  .app-shell { max-width: 1440px; margin: 0 auto; }
  .hero { display: flex; align-items: center; justify-content: space-between; gap: 18px; margin-bottom: 24px; }
  .brand { display: flex; align-items: center; gap: 14px; min-width: 0; }
  .brand-mark {
    width: 52px; height: 52px; display: grid; place-items: center; flex: 0 0 auto;
    border-radius: 17px; color: white; font-size: 24px; font-weight: 900;
    background: linear-gradient(145deg, #a78bfa, #7c3aed 58%, #4f46e5);
    box-shadow: 0 9px 30px rgba(124, 58, 237, .34), inset 0 1px 0 rgba(255,255,255,.28);
  }
  .brand h1 { margin: 0; font-size: clamp(22px, 3vw, 29px); letter-spacing: -.8px; line-height: 1.12; }
  .brand p { margin: 5px 0 0; color: var(--muted); font-size: 12px; letter-spacing: .2px; }
  .header-pill { display: inline-flex; align-items: center; gap: 9px; padding: 9px 13px; border: 1px solid var(--line); border-radius: 999px; background: rgba(17, 22, 38, .8); color: #c4cce2; font-size: 11px; font-weight: 800; letter-spacing: 1.05px; white-space: nowrap; }
  .header-pill .pulse { width: 8px; height: 8px; border-radius: 50%; background: var(--green); box-shadow: 0 0 0 0 rgba(74,222,128,.55); animation: pulseDot 1.9s infinite; }
  .stats-grid { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 13px; margin-bottom: 15px; }
  .stat-card { position: relative; overflow: hidden; min-height: 122px; padding: 17px 19px; border: 1px solid var(--line); border-radius: 17px; background: linear-gradient(135deg, rgba(28, 34, 56, .96), rgba(17, 21, 36, .96)); box-shadow: 0 12px 30px rgba(0,0,0,.14); }
  .stat-card::after { content: ""; position: absolute; width: 130px; height: 130px; right: -40px; top: -55px; border-radius: 50%; background: var(--glow, rgba(167,139,250,.2)); filter: blur(2px); }
  .stat-card:nth-child(2) { --glow: rgba(103,232,249,.18); }
  .stat-card:nth-child(3) { --glow: rgba(74,222,128,.15); }
  .stat-top { display: flex; align-items: center; justify-content: space-between; color: #aab4ce; font-size: 12px; font-weight: 650; }
  .stat-icon { width: 29px; height: 29px; display: grid; place-items: center; border-radius: 10px; background: rgba(167,139,250,.14); color: #c4b5fd; font-size: 15px; }
  .stat-card:nth-child(2) .stat-icon { background: rgba(103,232,249,.12); color: var(--cyan); }
  .stat-card:nth-child(3) .stat-icon { background: rgba(74,222,128,.12); color: var(--green); }
  .stat-value { position: relative; z-index: 1; margin-top: 9px; font-size: 29px; font-weight: 850; letter-spacing: -.8px; line-height: 1; font-variant-numeric: tabular-nums; }
  .stat-sub { position: relative; z-index: 1; margin-top: 7px; color: #8792af; font-size: 11px; }
  .panel { border: 1px solid var(--line); border-radius: 18px; background: var(--panel); box-shadow: 0 16px 42px rgba(0,0,0,.18); backdrop-filter: blur(16px); }
  .leaderboard-panel { padding: 17px 18px 15px; margin-bottom: 15px; }
  .section-heading { display: flex; align-items: flex-start; justify-content: space-between; gap: 12px; margin-bottom: 13px; }
  .section-title { margin: 0; font-size: 15px; font-weight: 800; letter-spacing: -.2px; }
  .section-subtitle { margin: 4px 0 0; color: var(--muted); font-size: 11px; }
  .section-tag { padding: 6px 9px; border: 1px solid rgba(167,139,250,.2); border-radius: 999px; color: #c4b5fd; background: rgba(124,58,237,.11); font-size: 10px; font-weight: 800; letter-spacing: .6px; white-space: nowrap; }
  #leaderboard { display: grid; gap: 7px; }
  .rank-row { position: relative; overflow: hidden; display: grid; grid-template-columns: 31px minmax(120px, 1fr) minmax(90px, 170px) auto; align-items: center; gap: 12px; min-height: 54px; padding: 8px 11px; border: 1px solid rgba(153, 167, 208, .09); border-radius: 12px; background: rgba(12, 17, 31, .75); }
  .rank-number { width: 27px; height: 27px; display: grid; place-items: center; border-radius: 9px; color: #aab4ce; background: rgba(148,163,184,.1); font-size: 11px; font-weight: 900; }
  .rank-row:nth-child(1) .rank-number { color: #1d1535; background: linear-gradient(135deg, #f8d878, #b78aef); }
  .rank-row:nth-child(2) .rank-number { color: #10233a; background: linear-gradient(135deg, #d5e7f6, #8ca9c8); }
  .rank-row:nth-child(3) .rank-number { color: #321b12; background: linear-gradient(135deg, #eab38b, #b77c55); }
  .rank-main { min-width: 0; }
  .rank-name { overflow: hidden; color: #edf1ff; font-size: 12px; font-weight: 750; text-overflow: ellipsis; white-space: nowrap; }
  .rank-accounts { margin-top: 3px; color: #7f8aa8; font-size: 10px; }
  .rank-track { height: 5px; overflow: hidden; border-radius: 20px; background: rgba(148,163,184,.12); }
  .rank-track span { display: block; height: 100%; width: 0; border-radius: inherit; background: linear-gradient(90deg, #8b5cf6, #67e8f9); transition: width .65s cubic-bezier(.2,.8,.2,1); }
  .rank-points { min-width: 75px; text-align: right; color: #c4b5fd; font-size: 12px; font-weight: 850; font-variant-numeric: tabular-nums; white-space: nowrap; }
  .rank-points small { color: #7783a0; font-size: 9px; font-weight: 600; }
  .empty-rank { padding: 13px; border: 1px dashed rgba(153,167,208,.16); border-radius: 12px; color: #7f8aa8; text-align: center; font-size: 11px; }
  .streams-panel { padding: 18px; margin-bottom: 15px; }
  .stream-head { align-items: center; }
  .toolbar { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; margin-bottom: 10px; }
  .control-select, input { min-height: 40px; padding: 9px 12px; border: 1px solid rgba(153,167,208,.17); border-radius: 10px; outline: none; background: #0e1425; color: var(--text); font-size: 12px; }
  .control-select:focus, input:focus { border-color: rgba(167,139,250,.7); box-shadow: 0 0 0 3px rgba(124,58,237,.13); }
  #accountSelect { min-width: 145px; }
  .btn { display: inline-flex; align-items: center; justify-content: center; gap: 7px; min-height: 39px; padding: 9px 13px; border-radius: 10px; font-size: 11px; font-weight: 750; letter-spacing: .1px; white-space: nowrap; }
  .btn-primary { background: linear-gradient(135deg, #8b5cf6, #6d36d9); box-shadow: 0 6px 16px rgba(109,54,217,.22); }
  .btn-quiet { border: 1px solid rgba(153,167,208,.14); background: rgba(39,47,70,.85); color: #d7def2; }
  .btn-green { background: linear-gradient(135deg, #22c55e, #15803d); }
  .btn-orange { background: linear-gradient(135deg, #f59e0b, #b45309); }
  .btn-red { border: 1px solid rgba(251,113,133,.18); background: rgba(190, 43, 74, .82); }
  .add-row { display: flex; gap: 8px; margin-bottom: 9px; }
  .add-row input { flex: 1; min-width: 130px; }
  #err { min-height: 17px; margin: 0 0 8px; color: #fda4af; font-size: 11px; }
  .action-row { padding-bottom: 13px; border-bottom: 1px solid var(--line); }
  #list { display: grid; gap: 9px; margin-top: 13px; }
  .item { position: relative; overflow: hidden; display: grid; grid-template-columns: minmax(0,1fr) auto; align-items: center; gap: 16px; padding: 14px 15px; border: 1px solid rgba(153,167,208,.13); border-radius: 14px; background: linear-gradient(110deg, rgba(27,34,55,.94), rgba(16,22,38,.96)); box-shadow: 0 7px 22px rgba(0,0,0,.12); transition: border-color .2s ease, transform .2s ease, box-shadow .2s ease; }
  .item::before { content: ""; position: absolute; inset: 0 auto 0 0; width: 3px; background: linear-gradient(180deg, #a78bfa, #67e8f9); opacity: .9; }
  .item:hover { transform: translateY(-1px); border-color: rgba(167,139,250,.28); box-shadow: 0 11px 26px rgba(0,0,0,.2); }
  .channel-info { min-width: 0; display: flex; align-items: center; flex-wrap: wrap; gap: 8px 10px; }
  .name { max-width: 100%; overflow-wrap: anywhere; color: #f2f4ff; font-size: 14px; font-weight: 850; letter-spacing: -.1px; }
  .channel-metrics { display: flex; flex-wrap: wrap; gap: 7px; flex-basis: 100%; margin-top: 3px; }
  .account-lines { flex-direction: column; }
  .account-line { display: flex; align-items: center; flex-wrap: wrap; gap: 5px 9px; width: fit-content; max-width: 100%; padding: 6px 9px; border: 1px solid rgba(153,167,208,.1); border-radius: 9px; background: rgba(8,13,25,.54); color: #c8d0e6; font-size: 10px; }
  .account-label { color: #aeb8d2; font-size: 10px; font-weight: 800; }
  .account-details { color: #8d99b7; font-size: 10px; }
  .live-status { display: inline-flex; align-items: center; gap: 5px; padding: 4px 8px; border: 1px solid transparent; border-radius: 999px; font-size: 9px; font-weight: 900; letter-spacing: .7px; white-space: nowrap; }
  .live-status.live { border-color: rgba(74,222,128,.19); background: rgba(22,163,74,.14); color: #6ee7a0; }
  .live-status.live::before { content: ""; width: 6px; height: 6px; border-radius: 50%; background: #4ade80; box-shadow: 0 0 9px rgba(74,222,128,.75); }
  .live-status.offline { border-color: rgba(251,113,133,.18); background: rgba(190,24,93,.13); color: #fda4af; }
  .live-status.offline::before { content: ""; width: 6px; height: 6px; border-radius: 50%; background: #fb7185; }
  .live-status.checking { border-color: rgba(167,139,250,.18); background: rgba(124,58,237,.13); color: #c4b5fd; }
  .live-status.checking::before { content: ""; width: 6px; height: 6px; border: 1px solid #c4b5fd; border-right-color: transparent; border-radius: 50%; animation: spin .8s linear infinite; }
  .live-status.unknown { border-color: rgba(251,191,36,.18); background: rgba(180,83,9,.13); color: #fcd34d; }
  .balance { color: #c4b5fd; }
  .session-earned { color: #6ee7a0; }
  .channel-actions { display: flex; align-items: center; justify-content: flex-end; gap: 6px; flex-wrap: wrap; }
  .channel-actions .btn { min-height: 34px; padding: 7px 10px; font-size: 10px; }
  .empty { padding: 22px 14px; border: 1px dashed rgba(153,167,208,.17); border-radius: 13px; color: #8490ad; text-align: center; font-size: 12px; }
  .hint-strip { display: grid; grid-template-columns: repeat(2, minmax(0,1fr)); gap: 8px; margin-top: 12px; }
  .hint { padding: 9px 11px; border: 1px solid rgba(153,167,208,.08); border-radius: 10px; background: rgba(8,13,25,.36); color: #7f8aa7; font-size: 10px; line-height: 1.5; }
  .bottom-panel { padding: 16px 18px; }
  #log { height: 160px; overflow-y: auto; padding: 7px; border: 1px solid rgba(153,167,208,.1); border-radius: 11px; background: rgba(7,11,21,.78); font: 10px/1.5 Consolas, monospace; }
  #log .log-row { display: flex; gap: 9px; padding: 4px 6px; border-bottom: 1px solid rgba(153,167,208,.06); color: #b6c0d8; }
  #log .log-row.problem { border-left: 2px solid #fb7185; background: rgba(190,24,93,.10); color: #fda4af; font-weight: 650; }
  #log .log-row.problem .t { color: #fb7185; }
  #log .t { color: #68748f; white-space: nowrap; }
  .log-actions { display: flex; flex-wrap: wrap; gap: 7px; margin-top: 9px; }
  #dataFile { margin-top: 10px; color: #66728e; word-break: break-word; }
  .modal-backdrop { position: fixed; inset: 0; z-index: 20; display: flex; align-items: center; justify-content: center; padding: 18px; background: rgba(3,5,12,.78); backdrop-filter: blur(10px); }
  .modal-backdrop[hidden] { display: none; }
  .modal { width: min(660px,100%); max-height: 90vh; overflow-y: auto; padding: 21px; border: 1px solid rgba(167,139,250,.22); border-radius: 18px; background: linear-gradient(145deg,#171d30,#101525); box-shadow: 0 25px 90px rgba(0,0,0,.62); }
  .modal-head { display: flex; align-items: center; justify-content: space-between; gap: 12px; margin-bottom: 14px; }
  .modal-head h2 { margin: 0; font-size: 17px; }
  .settings-block { margin: 10px 0; padding: 14px; border: 1px solid rgba(153,167,208,.11); border-radius: 13px; background: rgba(7,12,24,.4); }
  .settings-block > strong { display: block; margin-bottom: 10px; color: #e4e9fa; font-size: 12px; }
  .settings-block small { display: block; margin-top: 6px; color: #818daa; font-size: 10px; line-height: 1.55; }
  .settings-line { display: flex; align-items: center; justify-content: space-between; flex-wrap: wrap; gap: 10px; margin: 9px 0; color: #cbd4ea; font-size: 11px; }
  .settings-line label { display: flex; align-items: center; gap: 9px; cursor: pointer; }
  input[type="checkbox"] { width: 16px; height: 16px; accent-color: #8b5cf6; }
  .settings-buttons { display: flex; flex-wrap: wrap; gap: 8px; margin-top: 10px; }

  .giveaway-panel { padding:17px 18px; margin-bottom:15px; }
  .giveaway-top { display:flex; align-items:center; justify-content:space-between; gap:12px; flex-wrap:wrap; margin-bottom:12px; }
  .giveaway-toggle { display:flex; align-items:center; gap:9px; color:#e4e9fa; font-size:12px; font-weight:800; }
  .giveaway-grid { display:grid; grid-template-columns:repeat(2,minmax(0,1fr)); gap:9px 12px; }
  .giveaway-field { display:flex; flex-direction:column; gap:5px; color:#aeb8d2; font-size:10px; font-weight:750; }
  .giveaway-field input { width:100%; min-width:0; }
  .giveaway-help { margin:10px 0; color:#818daa; font-size:10px; line-height:1.55; }
  .giveaway-account-grid { display:grid; grid-template-columns:repeat(2,minmax(0,1fr)); gap:8px; margin-top:12px; }
  .giveaway-account { min-width:0; padding:10px 11px; border:1px solid rgba(153,167,208,.1); border-radius:11px; background:rgba(8,13,25,.54); }
  .giveaway-account strong { display:block; color:#dce4fa; font-size:11px; }
  .giveaway-account span { display:block; margin-top:4px; color:#93a0bd; font-size:10px; overflow-wrap:anywhere; }
  #giveawayHistory { display:grid; gap:5px; margin-top:10px; }
  .giveaway-history-row { padding:7px 9px; border:1px solid rgba(153,167,208,.08); border-radius:8px; color:#99a5c1; font-size:10px; overflow-wrap:anywhere; }
  .giveaway-save-row { display:flex; justify-content:flex-end; margin-top:10px; }
  .win-modal { border-color:rgba(250,204,21,.45); box-shadow:0 25px 90px rgba(0,0,0,.62), 0 0 38px rgba(250,204,21,.12); }
  .win-title { margin:2px 0 9px; color:#fde68a; font-size:24px; font-weight:950; text-align:center; }
  .win-details { color:#d7def2; text-align:center; font-size:12px; line-height:1.6; margin-bottom:14px; }
  .win-message-label { display:block; color:#cbd4ea; font-size:11px; font-weight:750; margin:10px 0 6px; }
  #winMessage { width:100%; min-height:72px; resize:vertical; padding:10px; border:1px solid rgba(153,167,208,.17); border-radius:10px; outline:none; background:#0e1425; color:var(--text); font:inherit; font-size:12px; line-height:1.5; }
  .win-actions { display:flex; justify-content:flex-end; flex-wrap:wrap; gap:8px; margin-top:12px; }
  @media(max-width:620px){ .giveaway-grid,.giveaway-account-grid { grid-template-columns:1fr; } }

  .points-fly { position: fixed; z-index: 50; pointer-events: none; padding: 7px 10px; border: 1px solid rgba(110,231,183,.55); border-radius: 999px; background: linear-gradient(135deg,rgba(16,185,129,.96),rgba(8,145,178,.96)); color: #f0fdfa; font-size: 11px; font-weight: 950; letter-spacing: .2px; box-shadow: 0 7px 25px rgba(16,185,129,.27); white-space: nowrap; }
  .rank-row.gain { border-color: rgba(103,232,249,.55); box-shadow: 0 0 0 1px rgba(103,232,249,.1), 0 0 24px rgba(103,232,249,.08); }
  .rank-row.gain .rank-points { color: #6ee7b7; }
  @keyframes pulseDot { 0% { box-shadow: 0 0 0 0 rgba(74,222,128,.55); } 70% { box-shadow: 0 0 0 7px rgba(74,222,128,0); } 100% { box-shadow: 0 0 0 0 rgba(74,222,128,0); } }
  @keyframes spin { to { transform: rotate(360deg); } }
  @media (max-width: 850px) {
    body { padding: 18px 14px 25px; }
    .hero { align-items: flex-start; }
    .header-pill { font-size: 9px; }
    .item { grid-template-columns: 1fr; }
    .channel-actions { justify-content: flex-start; }
  }
  @media (max-width: 620px) {
    .stats-grid { gap: 7px; }
    .stat-card { min-height: 112px; padding: 12px; }
    .stat-value { font-size: 22px; }
    .stat-sub { font-size: 9px; }
    .header-pill { display: none; }
    .rank-row { grid-template-columns: 28px minmax(80px,1fr) auto; gap: 8px; }
    .rank-track { display: none; }
    .hint-strip { grid-template-columns: 1fr; }
    .add-row { flex-wrap: wrap; }
    .add-row input { flex-basis: 100%; }
  }
  @media (prefers-reduced-motion: reduce) { *, *::before, *::after { scroll-behavior: auto !important; animation-duration: .01ms !important; animation-iteration-count: 1 !important; transition-duration: .01ms !important; } }

  /* Animated takeover alerts for giveaways and winners */
  .giveaway-alert-backdrop {
    z-index:9999; overflow:hidden; padding:24px;
    background:
      radial-gradient(ellipse at 50% 45%,rgba(124,58,237,.27),transparent 48%),
      radial-gradient(ellipse at 15% 15%,rgba(34,211,238,.13),transparent 36%),
      rgba(2,4,14,.91);
    backdrop-filter:blur(16px) saturate(1.35);
    animation:alertBackdropIn .35s ease-out both;
  }
  .giveaway-alert-backdrop::before,.giveaway-alert-backdrop::after {
    content:""; position:absolute; inset:-45%; pointer-events:none; opacity:.42;
    background:conic-gradient(from 0deg,transparent 0 18%,rgba(139,92,246,.13) 25%,transparent 34% 55%,rgba(34,211,238,.10) 64%,transparent 74%);
    animation:alertGalaxy 22s linear infinite;
  }
  .giveaway-alert-backdrop::after { opacity:.22; animation-direction:reverse; animation-duration:31s; transform:scale(.8); }
  .alert-card {
    position:relative; isolation:isolate; width:min(610px,100%); max-height:92vh; overflow:auto;
    padding:30px 32px 24px; border-radius:27px; text-align:center;
    border:1px solid rgba(167,139,250,.58);
    background:
      radial-gradient(ellipse at 50% -18%,rgba(139,92,246,.28),transparent 58%),
      linear-gradient(145deg,rgba(20,25,48,.98),rgba(7,12,27,.99) 64%,rgba(12,21,39,.99));
    box-shadow:0 30px 110px rgba(0,0,0,.68),0 0 0 1px rgba(139,92,246,.13),0 0 70px rgba(124,58,237,.28),inset 0 1px 0 rgba(255,255,255,.09);
    animation:alertCardEntrance .72s cubic-bezier(.16,1,.3,1) both;
  }
  .alert-card::before {
    content:""; position:absolute; z-index:-1; inset:-2px; border-radius:inherit; padding:1px;
    background:linear-gradient(115deg,rgba(34,211,238,.85),transparent 28%,rgba(167,139,250,.85) 55%,transparent 78%,rgba(34,211,238,.75));
    -webkit-mask:linear-gradient(#fff 0 0) content-box,linear-gradient(#fff 0 0);
    -webkit-mask-composite:xor; mask-composite:exclude; opacity:.8; animation:alertBorderFlow 6s linear infinite;
  }
  .alert-orb { position:absolute; z-index:-1; width:190px; height:190px; border-radius:50%; filter:blur(38px); opacity:.25; pointer-events:none; animation:alertOrbFloat 8s ease-in-out infinite alternate; }
  .alert-orb-one { top:40px; left:-90px; background:#8b5cf6; }
  .alert-orb-two { right:-90px; bottom:20px; background:#06b6d4; animation-delay:-3s; }
  .alert-confetti { position:absolute; top:12px; left:0; right:0; color:rgba(196,181,253,.55); font-size:17px; letter-spacing:9px; white-space:nowrap; pointer-events:none; animation:alertConfettiDrift 5s ease-in-out infinite; }
  .alert-topline { display:flex; justify-content:center; align-items:center; gap:9px; color:#a5b4fc; font-size:10px; font-weight:950; letter-spacing:2.4px; }
  .alert-live-dot,.alert-mini-pulse { width:8px; height:8px; display:inline-block; border-radius:50%; background:#4ade80; box-shadow:0 0 0 0 rgba(74,222,128,.7); animation:alertPulse 1.65s ease-out infinite; }
  .alert-chip { padding:5px 9px; border:1px solid rgba(34,211,238,.35); border-radius:999px; background:rgba(34,211,238,.10); color:#67e8f9; font-size:9px; letter-spacing:1.2px; }
  .alert-icon-wrap { width:92px; height:92px; margin:23px auto 15px; display:grid; place-items:center; border:1px solid rgba(167,139,250,.48); border-radius:28px; background:linear-gradient(145deg,rgba(139,92,246,.25),rgba(34,211,238,.10)); box-shadow:0 0 0 9px rgba(139,92,246,.045),0 0 40px rgba(139,92,246,.25),inset 0 1px 0 rgba(255,255,255,.14); animation:alertIconFloat 3s ease-in-out infinite; }
  .alert-icon-wrap span { font-size:48px; filter:drop-shadow(0 8px 18px rgba(167,139,250,.42)); }
  .alert-overline { margin:7px 0 5px; color:#8191b2; font-size:9px; font-weight:900; letter-spacing:3.1px; }
  .alert-main-title { margin:0; color:#f8fafc; font-size:clamp(28px,6vw,43px); font-weight:1000; line-height:1.08; letter-spacing:-1.6px; text-shadow:0 0 28px rgba(167,139,250,.28); }
  .alert-main-title span { display:block; background:linear-gradient(90deg,#67e8f9,#c4b5fd 42%,#f0abfc 75%,#67e8f9); background-size:220% auto; -webkit-background-clip:text; background-clip:text; color:transparent; animation:alertTextShimmer 4s linear infinite; }
  .alert-keyword { width:fit-content; max-width:100%; margin:19px auto 16px; padding:9px 22px; overflow-wrap:anywhere; border:1px solid rgba(103,232,249,.4); border-radius:13px; background:linear-gradient(100deg,rgba(8,145,178,.15),rgba(124,58,237,.21)); color:#a5f3fc; font:900 20px/1.3 Consolas,monospace; letter-spacing:1px; box-shadow:0 0 30px rgba(34,211,238,.10),inset 0 1px 0 rgba(255,255,255,.07); animation:alertKeywordPop .55s .16s cubic-bezier(.16,1,.3,1) both; }
  .alert-detail-panel { padding:13px 15px; border:1px solid rgba(148,163,184,.16); border-radius:15px; background:rgba(5,10,24,.62); color:#cbd5e1; font-size:12px; line-height:1.7; box-shadow:inset 0 1px 0 rgba(255,255,255,.035); }
  .alert-bottom { display:flex; align-items:center; justify-content:space-between; gap:12px; margin-top:19px; }
  .alert-footnote { display:flex; align-items:center; gap:8px; color:#8998b6; font-size:10px; font-weight:750; }
  .alert-mini-pulse { width:7px; height:7px; }
  .alert-confirm-btn { min-height:42px; padding:10px 18px; border:1px solid rgba(103,232,249,.46); border-radius:12px; background:linear-gradient(110deg,#7c3aed,#2563eb 55%,#0891b2); color:white; font-size:11px; font-weight:950; letter-spacing:.3px; box-shadow:0 8px 26px rgba(79,70,229,.32),inset 0 1px 0 rgba(255,255,255,.18); transition:transform .18s ease,filter .18s ease,box-shadow .18s ease; }
  .alert-confirm-btn:hover { transform:translateY(-2px) scale(1.025); filter:brightness(1.15); box-shadow:0 12px 32px rgba(79,70,229,.48); }
  .alert-confirm-btn span { margin-left:8px; }
  .alert-scanline { position:absolute; top:-20%; left:0; right:0; height:15%; pointer-events:none; background:linear-gradient(180deg,transparent,rgba(103,232,249,.055),transparent); animation:alertScan 5.5s ease-in-out infinite; }
  .alert-card-win { border-color:rgba(250,204,21,.58); background:radial-gradient(ellipse at 50% -18%,rgba(234,179,8,.24),transparent 58%),linear-gradient(145deg,rgba(34,27,34,.99),rgba(17,15,27,.99) 64%,rgba(28,21,34,.99)); box-shadow:0 30px 110px rgba(0,0,0,.7),0 0 0 1px rgba(250,204,21,.13),0 0 75px rgba(234,179,8,.24),inset 0 1px 0 rgba(255,255,255,.09); }
  .alert-card-win::before { background:linear-gradient(115deg,rgba(250,204,21,.9),transparent 28%,rgba(251,191,36,.85) 55%,transparent 78%,rgba(253,224,71,.8)); }
  .alert-gold-dot { background:#facc15; box-shadow:0 0 0 0 rgba(250,204,21,.7); }
  .alert-chip-gold { border-color:rgba(250,204,21,.35); background:rgba(250,204,21,.10); color:#fde68a; }
  .alert-icon-gold { border-color:rgba(250,204,21,.5); background:linear-gradient(145deg,rgba(234,179,8,.25),rgba(249,115,22,.10)); box-shadow:0 0 0 9px rgba(250,204,21,.04),0 0 42px rgba(234,179,8,.23),inset 0 1px 0 rgba(255,255,255,.14); }
  .alert-icon-gold span { filter:drop-shadow(0 8px 18px rgba(250,204,21,.42)); animation:alertTrophyBounce 2.4s ease-in-out infinite; }
  .alert-title-gold span { background:linear-gradient(90deg,#fef08a,#fbbf24 45%,#fb923c 75%,#fef08a); background-size:220% auto; -webkit-background-clip:text; background-clip:text; color:transparent; }
  .alert-keyword-gold { border-color:rgba(250,204,21,.42); background:linear-gradient(100deg,rgba(217,119,6,.16),rgba(234,179,8,.12)); color:#fde68a; box-shadow:0 0 30px rgba(234,179,8,.11); }
  .alert-message-label { display:block; margin:17px 0 7px; text-align:left; color:#f7d98b; }
  #winMessage { position:relative; z-index:1; min-height:74px; }
  .alert-secondary-btn { border-radius:11px; }
  .alert-gold-btn { border-color:rgba(250,204,21,.5); background:linear-gradient(110deg,#a16207,#d97706 55%,#b45309); box-shadow:0 8px 25px rgba(217,119,6,.24),inset 0 1px 0 rgba(255,255,255,.18); }
  @keyframes alertBackdropIn { from { opacity:0; } to { opacity:1; } }
  @keyframes alertCardEntrance { from { opacity:0; transform:translateY(35px) scale(.91) rotateX(8deg); filter:blur(8px); } to { opacity:1; transform:translateY(0) scale(1) rotateX(0); filter:blur(0); } }
  @keyframes alertGalaxy { to { transform:rotate(360deg); } }
  @keyframes alertBorderFlow { to { filter:hue-rotate(360deg); } }
  @keyframes alertOrbFloat { to { transform:translate3d(35px,-22px,0) scale(1.18); opacity:.38; } }
  @keyframes alertConfettiDrift { 0%,100% { transform:translateY(0); opacity:.45; } 50% { transform:translateY(8px); opacity:.85; } }
  @keyframes alertPulse { 0% { box-shadow:0 0 0 0 rgba(74,222,128,.65); } 75%,100% { box-shadow:0 0 0 10px rgba(74,222,128,0); } }
  @keyframes alertIconFloat { 0%,100% { transform:translateY(0) rotate(-2deg); } 50% { transform:translateY(-7px) rotate(2deg); } }
  @keyframes alertKeywordPop { from { opacity:0; transform:translateY(9px) scale(.86); } to { opacity:1; transform:translateY(0) scale(1); } }
  @keyframes alertTextShimmer { to { background-position:220% center; } }
  @keyframes alertScan { 0%,100% { transform:translateY(-60%); opacity:0; } 35%,60% { opacity:1; } 90% { transform:translateY(850%); opacity:0; } }
  @keyframes alertTrophyBounce { 0%,100% { transform:translateY(0) rotate(-5deg); } 50% { transform:translateY(-8px) rotate(5deg); } }
  @media(max-width:620px) {
    .alert-card { padding:25px 18px 19px; border-radius:21px; }
    .alert-bottom { align-items:stretch; flex-direction:column; }
    .alert-footnote { justify-content:center; }
    .alert-confirm-btn { width:100%; }
  }
  @media(prefers-reduced-motion:reduce) {
    .giveaway-alert-backdrop::before,.giveaway-alert-backdrop::after,.alert-card::before,.alert-orb,.alert-confetti,.alert-live-dot,.alert-mini-pulse,.alert-icon-wrap,.alert-icon-gold span,.alert-main-title span,.alert-keyword,.alert-scanline { animation:none !important; }
  }

  .automation-panel,.performance-panel,.stats-pro-panel,.notification-panel { padding:17px 18px; margin-bottom:15px; }
  .automation-grid,.performance-grid { display:grid; grid-template-columns:repeat(4,minmax(0,1fr)); gap:9px; }
  .automation-tile,.performance-tile { min-width:0; padding:13px 14px; border:1px solid rgba(153,167,208,.12); border-radius:12px; background:rgba(12,17,31,.72); }
  .automation-tile span,.performance-tile span { display:block; color:#8792af; font-size:10px; font-weight:700; }
  .automation-tile strong,.performance-tile strong { display:block; margin-top:7px; color:#e7eaff; font-size:22px; font-weight:900; font-variant-numeric:tabular-nums; }
  .automation-foot { margin:11px 1px 0; color:#8995b2; font-size:10px; line-height:1.55; }
  .daily-chart { min-height:128px; display:grid; grid-template-columns:repeat(7,minmax(0,1fr)); align-items:end; gap:10px; padding:9px 4px 0; }
  .daily-col { min-width:0; display:grid; grid-template-rows:auto 84px auto; gap:6px; justify-items:center; }
  .daily-value { color:#b8c2de; font-size:10px; font-weight:800; font-variant-numeric:tabular-nums; }
  .daily-track { width:100%; max-width:54px; height:84px; display:flex; align-items:flex-end; overflow:hidden; border-radius:9px; background:rgba(148,163,184,.10); }
  .daily-bar { width:100%; min-height:2px; border-radius:8px 8px 3px 3px; background:linear-gradient(180deg,#67e8f9,#8b5cf6); box-shadow:0 0 16px rgba(139,92,246,.18); transition:height .45s ease; }
  .daily-label { color:#8995b2; font-size:10px; text-align:center; }
  .notification-feed { display:grid; gap:7px; }
  .notification-row { display:flex; align-items:flex-start; gap:10px; padding:9px 11px; border:1px solid rgba(153,167,208,.10); border-radius:10px; background:rgba(12,17,31,.68); }
  .notification-dot { flex:0 0 auto; width:7px; height:7px; margin-top:4px; border-radius:50%; background:#67e8f9; }
  .notification-row.warning .notification-dot { background:#fbbf24; }
  .notification-row.error .notification-dot { background:#fb7185; }
  .notification-row.success .notification-dot { background:#4ade80; }
  .notification-copy { min-width:0; flex:1; color:#d5dcf1; font-size:11px; line-height:1.45; overflow-wrap:anywhere; }
  .notification-time { flex:0 0 auto; color:#7884a2; font-size:9px; white-space:nowrap; }
  @media(max-width:900px) { .automation-grid,.performance-grid { grid-template-columns:repeat(2,minmax(0,1fr)); } }
  @media(max-width:540px) { .daily-chart { gap:4px; } .daily-value { font-size:8px; } .daily-label { font-size:9px; } }
</style></head>
<body>
<div class="app-shell">
  <header class="hero">
    <div class="brand">
      <div class="brand-mark">TC</div>
      <div><h1>Twitch Claimer</h1><p>NEBULA DASHBOARD · 2 GETRENNTE ACCOUNTS</p></div>
    </div>
    <div class="header-pill"><span class="pulse"></span> MONITORING AKTIV</div>
  </header>

  <section class="stats-grid">
    <div class="stat-card"><div class="stat-top"><span>Gesamt gesammelt</span><span class="stat-icon">✦</span></div><div class="stat-value" id="sTotal">0</div><div class="stat-sub" id="sTotalC">0 Truhen</div></div>
    <div class="stat-card"><div class="stat-top"><span>Heute gesammelt</span><span class="stat-icon">◷</span></div><div class="stat-value" id="sToday">0</div><div class="stat-sub" id="sTodayC">0 Truhen</div></div>
    <div class="stat-card"><div class="stat-top"><span>Diese Woche</span><span class="stat-icon">↗</span></div><div class="stat-value" id="sWeek">0</div><div class="stat-sub" id="sWeekC">0 Truhen</div></div>
  </section>

  <section class="panel leaderboard-panel">
    <div class="section-heading"><div><h2 class="section-title">✦ Punkte-Ranking</h2><p class="section-subtitle">Kanäle nach bestätigtem Twitch-Kontostand-Zuwachs · beide Accounts zusammengerechnet</p></div><span class="section-tag">TOP KANÄLE</span></div>
    <div id="leaderboard"><div class="empty-rank">Sobald Punkte gesammelt werden, erscheint hier dein Ranking.</div></div>
  </section>


  <section class="panel giveaway-panel">
    <div class="section-heading">
      <div><h2 class="section-title">🎁 Giveaway-Monitor</h2><p class="section-subtitle">Chat-Wörter erkennen, Teilnahme je Twitch-Login verfolgen und Gewinne sichtbar melden</p></div>
      <span class="section-tag" id="giveawayStatus">DEAKTIVIERT</span>
    </div>
    <div class="giveaway-top">
      <label class="giveaway-toggle"><input id="giveawayEnabled" type="checkbox"> Giveaway-Erkennung einschalten</label>
      <span class="section-subtitle" id="giveawaySummary">Wartet auf Einstellungen</span>
    </div>
    <p class="giveaway-help" id="giveawayMetrics">Teilnahme-Statistik wird geladen …</p>
    <div class="giveaway-grid">
      <label class="giveaway-field">Teilnahme-Wörter (kommagetrennt)
        <input id="giveawayKeywords" maxlength="500" value="15m, 100m, !join">
      </label>
      <label class="giveaway-field">Mindestanzahl verschiedener Chatter
        <input id="giveawayMinChatters" type="number" min="3" max="50" value="5">
      </label>
      <label class="giveaway-field">Twitch-Name von Account 1
        <input id="giveawayAccount1" maxlength="25" placeholder="Exakter Twitch-Login">
      </label>
      <label class="giveaway-field">Twitch-Name von Account 2
        <input id="giveawayAccount2" maxlength="25" placeholder="Exakter Twitch-Login">
      </label>
      <label class="giveaway-field">Dein Minecraft-IGN
        <input id="giveawayIgn" maxlength="16" value="GameLuchs">
      </label>
      <label class="giveaway-field">Nachrichtenvorlage ({ign} wird ersetzt)
        <input id="giveawayMessageTemplate" maxlength="180" value="Ing :{ign} pay mir">
      </label>
    </div>
    <div class="settings-line" style="margin-top:12px">
      <label><input id="giveawayOpenOnDetection" type="checkbox" checked> Streamfenster bei erkannter Teilnahme nach vorne holen und Hinweis anzeigen</label>
    </div>
    <p class="giveaway-help">Ein Wort gilt als erkannt, wenn mindestens die eingestellte Zahl verschiedener Chat-Namen es innerhalb von 45 Sekunden exakt schreiben. Danach wird das Wort höchstens einmal je eingestelltem Account abgesendet. Der Twitch-Name muss zur jeweiligen eingeloggten Session passen.</p>
    <div class="panel" style="margin-top:14px;padding:14px;border:1px solid rgba(103,232,249,.18);background:rgba(13,20,37,.72)">
      <div class="section-heading">
        <div><h3 class="section-title" style="font-size:13px">🔌 Offizielle Twitch Chat API</h3><p class="section-subtitle">OAuth-PKCE, verschlüsselte Tokens und EventSub-Chat; DOM bleibt als Fallback verfügbar</p></div>
        <span class="section-tag">API</span>
      </div>
      <label class="giveaway-field">Twitch Developer Client-ID
        <input id="twitchApiClientId" maxlength="80" placeholder="Client-ID deiner Twitch-App">
      </label>
      <p class="giveaway-help">In deiner Twitch-App muss als OAuth-Redirect exakt <code>http://localhost:41783/twitch-oauth-callback</code> eingetragen sein. Der Claimer fragt nur <code>user:read:chat</code> und <code>user:write:chat</code> an. Kein Client Secret und keine Tokens in den Code eintragen.</p>
      <div class="giveaway-account-grid">
        <div class="giveaway-account"><strong>Account 1</strong><span id="twitchApiStatus1">Nicht verbunden</span><div class="giveaway-save-row"><button class="btn btn-primary" id="twitchApiConnect1">Mit Twitch verbinden</button><button class="btn btn-quiet" id="twitchApiDisconnect1">Trennen</button></div></div>
        <div class="giveaway-account"><strong>Account 2</strong><span id="twitchApiStatus2">Nicht verbunden</span><div class="giveaway-save-row"><button class="btn btn-primary" id="twitchApiConnect2">Mit Twitch verbinden</button><button class="btn btn-quiet" id="twitchApiDisconnect2">Trennen</button></div></div>
      </div>
      <p class="giveaway-help" id="twitchApiHelp">Ohne API-Login bleibt der bisherige Chat-Weg über das geöffnete Twitch-Fenster aktiv.</p>
    </div>
    <div class="giveaway-account-grid" id="giveawayAccountStatus">
      <div class="giveaway-account"><strong>Account 1</strong><span>Wartet auf Giveaway</span></div>
      <div class="giveaway-account"><strong>Account 2</strong><span>Wartet auf Giveaway</span></div>
    </div>
    <div id="giveawayHistory"></div>
    <div class="giveaway-save-row">
      <span id="giveawaySaveStatus" aria-live="polite" style="align-self:center;margin-right:auto;color:#93a0bd;font-size:10px">Änderungen werden automatisch gespeichert</span>
      <button class="btn btn-primary" id="giveawaySave">Jetzt speichern</button>
    </div>
  </section>

  <section class="panel automation-panel">
    <div class="section-heading">
      <div><h2 class="section-title">⚙ Smart Automation Center</h2><p class="section-subtitle">Gemeinsam koordinierte Hintergrundaufgaben und Sende-Warteschlange</p></div>
      <span class="section-tag" id="automationModeTag">AUTOMATION</span>
    </div>
    <div class="automation-grid">
      <div class="automation-tile"><span>Aktive Streams</span><strong id="automationActiveStreams">0</strong></div>
      <div class="automation-tile"><span>Offene Twitch-Fenster</span><strong id="automationOpenWindows">0</strong></div>
      <div class="automation-tile"><span>Wartende Prüfungen</span><strong id="automationQueuedChecks">0</strong></div>
      <div class="automation-tile"><span>Giveaway-Sendequeue</span><strong id="automationQueuedSends">0</strong></div>
    </div>
    <p class="automation-foot" id="automationFoot">Wartet auf Statusdaten …</p>
    <p class="automation-foot" id="automationHealth">Diagnose wird geladen …</p>
  </section>

  <section class="panel performance-panel">
    <div class="section-heading">
      <div><h2 class="section-title">⚡ Smart Performance Manager</h2><p class="section-subtitle">Lokale Electron-Prozessmessung · Aktualisierung alle 10 Sekunden</p></div>
      <span class="section-tag">SYSTEM</span>
    </div>
    <div class="performance-grid">
      <div class="performance-tile"><span>CPU der App</span><strong id="perfCpu">-- %</strong></div>
      <div class="performance-tile"><span>Arbeitsspeicher</span><strong id="perfRam">-- MB</strong></div>
      <div class="performance-tile"><span>Prozesse</span><strong id="perfProcesses">--</strong></div>
      <div class="performance-tile"><span>Renderer</span><strong id="perfRenderers">--</strong></div>
    </div>
    <p class="automation-foot" id="perfFoot">Messwerte beziehen sich auf die Electron-Prozesse des Programms.</p>
  </section>

  <section class="panel stats-pro-panel">
    <div class="section-heading">
      <div><h2 class="section-title">📊 Statistics PRO</h2><p class="section-subtitle">Nur bestätigte Punkte · Verlauf der letzten 7 Tage</p></div>
      <span class="section-tag" id="statsProMonth">MONAT: 0</span>
    </div>
    <div class="daily-chart" id="dailyStatsChart"><div class="empty-rank">Noch keine bestätigten Punkte im Zeitraum.</div></div>
  </section>

  <section class="panel notification-panel">
    <div class="section-heading">
      <div><h2 class="section-title">🔔 Notification Center</h2><p class="section-subtitle">Wichtige Ereignisse, Fehler, Giveaway- und Punkte-Meldungen</p></div>
      <span class="section-tag" id="notificationCount">0 NEU</span>
    </div>
    <div class="notification-feed" id="notificationFeed"><div class="empty-rank">Noch keine wichtigen Benachrichtigungen.</div></div>
  </section>

  <section class="panel streams-panel">
    <div class="section-heading stream-head"><div><h2 class="section-title">Deine Streams</h2><p class="section-subtitle">Ein Eintrag pro Kanal · beide Twitch-Logins separat verwaltet</p></div><button class="btn btn-quiet" id="settingsOpen">⚙ Einstellungen</button></div>
    <div class="toolbar">
      <select class="control-select" id="accountSelect" aria-label="Account fuer Einzelbetrieb"><option value="account-1">Account 1</option><option value="account-2">Account 2</option></select>
      <button class="btn btn-quiet" id="login">⇧ Ausgewählten Account einloggen</button>
    </div>
    <div class="add-row"><input id="url" placeholder="Twitch-Kanal oder URL eingeben, z. B. gronkh"><button class="btn btn-primary" id="add">＋ Stream hinzufügen</button></div>
    <div id="err"></div>
    <div class="toolbar action-row"><button class="btn btn-green" id="startAll">▶ Alle starten</button><button class="btn btn-orange" id="pauseAll">Ⅱ Alle pausieren</button><button class="btn btn-quiet" id="showAll">▣ Alle LIVE anzeigen</button></div>
    <div id="list"></div>
    <div class="hint-strip">
      <div class="hint" id="modeHint">Doppelbetrieb ist standardmäßig aktiv. Melde dich separat bei Account 1 und Account 2 an.</div>
      <div class="hint">OFFLINE wird erst nach mehreren eindeutigen Prüfungen bestätigt. Werbung, Ladephasen und unklare Zustände lösen kein Schließen aus.</div>
      <div class="hint">Es werden nur sichtbare Twitch-Kontostand-Änderungen als echte Punkte gezählt. Die 5-Minuten-LIVE-Zeit wird lokal erfasst; Twitch entscheidet über die tatsächliche Gutschrift.</div>
      <div class="hint">Streams werden nacheinander geöffnet und geprüft, um Lastspitzen zu reduzieren. LIVE-Seiten werden beim automatischen Reload ausgelassen.</div>
    </div>
  </section>

  <section class="panel bottom-panel">
    <div class="section-heading"><div><h2 class="section-title">Aktivitätsprotokoll</h2><p class="section-subtitle">Ereignisse, erkannte Punkte und mögliche Fehler</p></div><span class="section-tag">LIVE LOG</span></div>
    <div id="log"></div>
    <div class="log-actions"><button class="btn btn-quiet" id="clearLog">Protokoll leeren</button><button class="btn btn-quiet" id="openData">Datenordner öffnen</button></div>
    <div class="hint" id="dataFile"></div>
  </section>



  <div id="giveawayDetectedOverlay" class="modal-backdrop giveaway-alert-backdrop" hidden>
    <div class="alert-card alert-card-detected" role="dialog" aria-modal="true" aria-labelledby="giveawayDetectedTitle">
      <div class="alert-orb alert-orb-one"></div><div class="alert-orb alert-orb-two"></div>
      <div class="alert-confetti" aria-hidden="true">✦　✧　✦　✧　✦　✧</div>
      <div class="alert-topline"><span class="alert-live-dot"></span><span>LIVE CHAT SIGNAL</span><span class="alert-chip">GIVEAWAY</span></div>
      <div class="alert-icon-wrap"><span>🎁</span></div>
      <div class="alert-overline">EIN EVENT WURDE ERKANNT</div>
      <h2 class="alert-main-title" id="giveawayDetectedTitle">GIVEAWAY <span>ERKANNT!</span></h2>
      <div class="alert-keyword" id="giveawayDetectedKeyword">!join</div>
      <div class="alert-detail-panel" id="giveawayDetectedDetails"></div>
      <div class="alert-bottom">
        <span class="alert-footnote"><span class="alert-mini-pulse"></span> Teilnahme wird vorbereitet</span>
        <button class="btn alert-confirm-btn" id="closeGiveawayDetected">Alles klar <span>↗</span></button>
      </div>
      <div class="alert-scanline"></div>
    </div>
  </div>

  <div id="winOverlay" class="modal-backdrop giveaway-alert-backdrop win-alert-backdrop" hidden>
    <div class="alert-card alert-card-win" role="dialog" aria-modal="true" aria-labelledby="winTitle">
      <div class="alert-orb alert-orb-one"></div><div class="alert-orb alert-orb-two"></div>
      <div class="alert-confetti" aria-hidden="true">✦　✧　✦　✧　✦　✧</div>
      <div class="alert-topline"><span class="alert-live-dot alert-gold-dot"></span><span>WINNER CONFIRMED</span><span class="alert-chip alert-chip-gold">VICTORY</span></div>
      <div class="alert-icon-wrap alert-icon-gold"><span>🏆</span></div>
      <div class="alert-overline">DAS IST DEIN MOMENT</div>
      <h2 class="alert-main-title alert-title-gold" id="winTitle">DU HAST <span>GEWONNEN!</span></h2>
      <div class="alert-keyword alert-keyword-gold" id="winKeyword"></div>
      <div class="alert-detail-panel" id="winDetails"></div>
      <label class="win-message-label alert-message-label" for="winMessage">Deine Minecraft-Nachricht · bearbeiten & kopieren</label>
      <textarea id="winMessage" rows="2"></textarea>
      <div class="alert-bottom">
        <button class="btn btn-quiet alert-secondary-btn" id="closeWin">Schließen</button>
        <button class="btn alert-confirm-btn alert-gold-btn" id="copyWinMessage">Text kopieren <span>✦</span></button>
      </div>
      <div class="alert-scanline"></div>
    </div>
  </div>

  <div id="settingsOverlay" class="modal-backdrop" hidden>
    <div class="modal" role="dialog" aria-modal="true" aria-labelledby="settingsTitle">
      <div class="modal-head"><h2 id="settingsTitle">⚙ Einstellungen</h2><button class="btn btn-quiet" id="settingsClose">Schließen</button></div>
      <div class="settings-block">
        <strong>Accounts und Streams</strong>
        <div class="settings-line"><label><input id="openBothAccounts" type="checkbox"> Neue Streams in beiden Accounts öffnen</label></div>
        <small>Wenn aktiviert, wird jeder Kanal in beiden getrennten Twitch-Sessions geöffnet. Beim Einschalten werden bereits gespeicherte Kanäle auf den fehlenden Account ergänzt.</small>
        <div class="settings-buttons"><button class="btn btn-quiet" id="loginAccount1">Account 1 bei Twitch anmelden</button><button class="btn btn-quiet" id="loginAccount2">Account 2 bei Twitch anmelden</button></div>
      </div>
      <div class="settings-block">
        <strong>Automatische Abläufe</strong>
        <div class="settings-line"><label for="automationMode">Automatisierungsmodus</label><select class="control-select" id="automationMode"><option value="responsive">Responsive – schneller</option><option value="balanced">Balanced – empfohlen</option><option value="energy">Energiesparen – weniger CPU</option></select></div>
        <small>Der Modus passt Hintergrund-Prüfintervalle an. Deine Bonus-Truhen-Einstellung und deine gespeicherten Giveaway-Werte bleiben separat erhalten.</small>
        <div class="settings-line"><label><input id="autoReload" type="checkbox"> Automatisches Neuladen aktivieren</label></div>
        <div class="settings-line"><label for="reloadInterval">Reload-Abstand</label><select class="control-select" id="reloadInterval"><option value="15">15 Minuten</option><option value="20">20 Minuten</option><option value="30">30 Minuten</option><option value="60">60 Minuten</option></select></div>
        <small>Nur bestätigte OFFLINE-Seiten werden neu geladen. LIVE-Streams und unklare Status werden übersprungen.</small>
        <div class="settings-line"><label for="bonusInterval">Bonus-Truhe prüfen alle</label><select class="control-select" id="bonusInterval"><option value="10">10 Sekunden</option><option value="15">15 Sekunden (sparsam)</option><option value="30">30 Sekunden (maximal sparsam)</option></select></div>
      </div>
      <div class="settings-block">
        <strong>Benachrichtigungen</strong>
        <div class="settings-line"><label><input id="desktopNotifications" type="checkbox" checked> Windows-Benachrichtigungen für Giveaways und Gewinne anzeigen</label></div>
        <small>Wichtige Ereignisse werden zusätzlich zum Notification Center als Windows-Meldung angezeigt. Die Einstellung ist jederzeit abschaltbar.</small>
      </div>
      <div class="settings-block">
        <strong>Windows</strong>
        <div class="settings-line"><label><input id="keepAwake" type="checkbox"> PC wach halten, solange der Claimer läuft</label></div>
        <small>Der Bildschirm darf weiterhin ausgehen. Beim Deaktivieren gelten wieder deine normalen Windows-Energieeinstellungen.</small>
        <div class="settings-buttons"><button class="btn btn-quiet" id="overlayToggle">Floating-Overlay öffnen / schließen</button></div>
      </div>
      <div class="settings-block">
        <strong>Daten-Sicherheit</strong>
        <small>Ein Backup enthält lokale Statistiken und Einstellungen, aber keine Twitch-Cookies oder Login-Sitzungen.</small>
        <div class="settings-buttons"><button class="btn btn-quiet" id="backupData">Backup erstellen</button><button class="btn btn-quiet" id="restoreData">Backup wiederherstellen</button></div>
      </div>
    </div>
  </div>
</div>

<script>
  const { ipcRenderer } = require('electron');
  const $ = (id) => document.getElementById(id);
  const fmt = (n) => n.toLocaleString('de-DE');
  const previousChannelTotals = new Map();
  let firstStateReceived = false;

  async function add() {
    const input = $('url').value.trim();
    if (!input) { $('err').textContent = 'Bitte einen Twitch-Kanalnamen oder eine Twitch-URL eingeben.'; return; }
    $('err').textContent = '';
    $('add').disabled = true;
    try {
      const r = await ipcRenderer.invoke('add', input, $('accountSelect').value);
      if (!r.ok) { $('err').textContent = r.error || 'Stream konnte nicht hinzugefügt werden.'; }
      else {
        $('url').value = '';
        const added = (r.addedAccounts || []).map(id => id === 'account-1' ? 'Account 1' : 'Account 2');
        const existed = (r.existingAccounts || []).map(id => id === 'account-1' ? 'Account 1' : 'Account 2');
        $('err').textContent = existed.length
          ? 'Neu geöffnet: ' + (added.join(', ') || 'kein Account') + '. Bereits vorhanden: ' + existed.join(', ') + '.'
          : 'Stream für ' + added.join(' und ') + ' hinzugefügt.';
      }
    } catch (error) {
      $('err').textContent = 'Fehler beim Hinzufügen: ' + (error && error.message ? error.message : String(error));
    } finally { $('add').disabled = false; }
  }
  $('add').onclick = add;
  $('url').onkeydown = (e) => { if (e.key === 'Enter') add(); };
  $('login').onclick = () => ipcRenderer.send('login', $('accountSelect').value);
  $('loginAccount1').onclick = () => ipcRenderer.send('login', 'account-1');
  $('loginAccount2').onclick = () => ipcRenderer.send('login', 'account-2');
  $('settingsOpen').onclick = () => { $('settingsOverlay').hidden = false; };
  $('settingsClose').onclick = () => { $('settingsOverlay').hidden = true; };
  $('settingsOverlay').onclick = (e) => { if (e.target === $('settingsOverlay')) $('settingsOverlay').hidden = true; };
  $('openBothAccounts').onchange = () => ipcRenderer.send('setOpenBothAccounts', $('openBothAccounts').checked);
  $('reloadInterval').onchange = () => ipcRenderer.send('setReloadInterval', $('reloadInterval').value);
  $('bonusInterval').onchange = () => ipcRenderer.send('setBonusCheckInterval', $('bonusInterval').value);
  $('keepAwake').onchange = () => ipcRenderer.send('setKeepAwake', $('keepAwake').checked);
  $('automationMode').onchange = () => ipcRenderer.send('setAutomationMode', $('automationMode').value);
  $('desktopNotifications').onchange = () => ipcRenderer.send('setDesktopNotifications', $('desktopNotifications').checked);
  $('accountSelect').onchange = () => ipcRenderer.send('setActiveAccount', $('accountSelect').value);
  $('startAll').onclick = () => ipcRenderer.send('startAll');
  $('pauseAll').onclick = () => ipcRenderer.send('pauseAll');
  $('showAll').onclick = () => ipcRenderer.send('showAll');
  $('autoReload').onchange = () => ipcRenderer.send('setAutoReload', $('autoReload').checked);
  $('clearLog').onclick = () => ipcRenderer.send('clearLog');
  $('openData').onclick = () => ipcRenderer.send('openData');
  $('overlayToggle').onclick = () => ipcRenderer.send('toggleOverlay');
  $('backupData').onclick = () => ipcRenderer.send('backupData');
  $('restoreData').onclick = () => ipcRenderer.send('restoreData');
  let giveawaySaveTimer = null;
  let giveawayEditVersion = 0;
  let giveawayDirty = false;
  function collectGiveawayForm() {
    return {
      enabled:$('giveawayEnabled').checked,
      keywords:$('giveawayKeywords').value,
      minChatters:$('giveawayMinChatters').value,
      openStreamOnDetection:$('giveawayOpenOnDetection').checked,
      accountUsernames:{ 'account-1':$('giveawayAccount1').value, 'account-2':$('giveawayAccount2').value },
      minecraftIgn:$('giveawayIgn').value,
      messageTemplate:$('giveawayMessageTemplate').value
    };
  }
  function saveGiveawayFormNow() {
    clearTimeout(giveawaySaveTimer);
    giveawaySaveTimer = null;
    const version = giveawayEditVersion;
    $('giveawaySaveStatus').textContent = 'Speichere…';
    $('giveawaySaveStatus').style.color = '#fbbf24';
    ipcRenderer.send('setGiveawaySettings', collectGiveawayForm(), version);
  }
  function scheduleGiveawaySave() {
    giveawayDirty = true;
    giveawayEditVersion++;
    $('giveawaySaveStatus').textContent = 'Änderungen erkannt – speichere automatisch…';
    $('giveawaySaveStatus').style.color = '#fbbf24';
    clearTimeout(giveawaySaveTimer);
    giveawaySaveTimer = setTimeout(saveGiveawayFormNow, 500);
  }
  for (const id of ['giveawayKeywords','giveawayMinChatters','giveawayAccount1','giveawayAccount2','giveawayIgn','giveawayMessageTemplate']) {
    $(id).addEventListener('input', scheduleGiveawaySave);
    $(id).addEventListener('change', scheduleGiveawaySave);
  }
  $('giveawayEnabled').addEventListener('change', scheduleGiveawaySave);
  $('giveawayOpenOnDetection').addEventListener('change', scheduleGiveawaySave);
  $('giveawaySave').onclick = saveGiveawayFormNow;
  $('twitchApiClientId').addEventListener('change', () => ipcRenderer.send('setTwitchApiClientId', $('twitchApiClientId').value));
  $('twitchApiConnect1').onclick = () => ipcRenderer.send('connectTwitchApi', 'account-1');
  $('twitchApiConnect2').onclick = () => ipcRenderer.send('connectTwitchApi', 'account-2');
  $('twitchApiDisconnect1').onclick = () => ipcRenderer.send('disconnectTwitchApi', 'account-1');
  $('twitchApiDisconnect2').onclick = () => ipcRenderer.send('disconnectTwitchApi', 'account-2');
  function renderTwitchApiState(api, clientId) {
    const input = $('twitchApiClientId');
    if (document.activeElement !== input) input.value = clientId || '';
    const statuses = api || {};
    for (const id of ['account-1','account-2']) {
      const value = statuses[id] || {};
      const target = $(id === 'account-1' ? 'twitchApiStatus1' : 'twitchApiStatus2');
      target.textContent = value.connected
        ? ('Verbunden als @' + (value.login || 'unbekannt') + (value.eventSubReady
          ? ' · EventSub: ' + (Number(value.subscribedChannels) || 0) + ' Kanal/Kanäle'
          : ' · EventSub verbindet / DOM-Fallback'))
        : 'Nicht verbunden';
      $(id === 'account-1' ? 'twitchApiDisconnect1' : 'twitchApiDisconnect2').disabled = !value.connected;
    }
    const failedSubscriptions = Object.values(statuses).reduce((sum,value)=>sum+(Number(value && value.subscriptionErrors)||0),0);
    $('twitchApiHelp').textContent = Object.values(statuses).some(value => value && value.connected)
      ? ('Verbundene Accounts senden Teilnahmen über die offizielle Twitch API. Chat-Echo wird weiterhin geprüft; EventSub liest Nachrichten, wenn die Verbindung verfügbar ist.' + (failedSubscriptions ? ' Für ' + failedSubscriptions + ' Kanal(e) ist die Chat-Verbindung auf den Twitch-Fenster-Fallback zurückgefallen.' : ''))
      : 'Ohne API-Login bleibt der bisherige Chat-Weg über das geöffnete Twitch-Fenster aktiv.';
  }

  ipcRenderer.on('giveaway-settings-saved', (_e, result) => {
    if (!result || result.version !== giveawayEditVersion) return;
    if (result.ok) {
      giveawayDirty = false;
      $('giveawaySaveStatus').textContent = 'Gespeichert ✓';
      $('giveawaySaveStatus').style.color = '#4ade80';
    } else {
      giveawayDirty = true;
      $('giveawaySaveStatus').textContent = 'Speichern fehlgeschlagen – bitte Datenordner / Schreibrechte prüfen';
      $('giveawaySaveStatus').style.color = '#fb7185';
    }
  });
  const detectedQueue = [];
  function setGiveawayAlertForeground(active) {
    ipcRenderer.send('giveaway-alert-visibility', !!active);
  }
  function finishDetectedAlert() {
    $('giveawayDetectedOverlay').hidden = true;
    if (detectedQueue.length) showNextGiveawayDetected();
    else if ($('winOverlay').hidden) setGiveawayAlertForeground(false);
  }
  function showNextGiveawayDetected() {
    if (!detectedQueue.length) return;
    const notice = detectedQueue.shift();
    $('giveawayDetectedTitle').innerHTML = 'GIVEAWAY <span>ERKANNT!</span>';
    $('giveawayDetectedKeyword').textContent = notice.keyword || 'TEILNAHME';
    $('giveawayDetectedDetails').textContent =
      '📡 Kanal: ' + notice.channel + '  ·  👥 ' + notice.chatterCount +
      ' verschiedene Chatter  ·  Account: ' + notice.accountName +
      '. Dein Claimer hat das Signal erkannt und bereitet die Teilnahme vor.';
    $('giveawayDetectedOverlay').hidden = false;
    setGiveawayAlertForeground(true);
    $('closeGiveawayDetected').focus();
  }
  ipcRenderer.on('giveaway-detected', (_e, notice) => {
    detectedQueue.push(notice || {});
    if ($('giveawayDetectedOverlay').hidden) showNextGiveawayDetected();
  });
  $('closeGiveawayDetected').onclick = finishDetectedAlert;
  $('giveawayDetectedOverlay').onclick = (e) => {
    if (e.target === $('giveawayDetectedOverlay')) finishDetectedAlert();
  };

  const winQueue = [];
  function finishWinAlert() {
    $('winOverlay').hidden = true;
    if (winQueue.length) showNextWin();
    else if ($('giveawayDetectedOverlay').hidden && !detectedQueue.length) setGiveawayAlertForeground(false);
  }
  function showNextWin() {
    if (!winQueue.length) return;
    const win = winQueue.shift();
    $('winTitle').innerHTML = 'DU HAST <span>GEWONNEN!</span>';
    $('winKeyword').textContent = win.keyword || 'GIVEAWAY';
    $('winDetails').textContent = '🏆 Kanal: ' + win.channel + '  ·  Twitch-Account: ' + win.twitchUsername + ' (' + win.accountName + '). Der passende Stream wurde mit diesem Account geöffnet.';
    $('winMessage').value = win.draftText || ('Ing :' + (win.minecraftIgn || 'GameLuchs') + ' pay mir');
    $('winOverlay').hidden = false;
    setGiveawayAlertForeground(true);
    // Das Textfeld direkt fokussieren, damit die Nachricht sofort bearbeitet werden kann.
    setTimeout(() => {
      if (!$('winOverlay').hidden) {
        $('winMessage').focus();
        $('winMessage').setSelectionRange($('winMessage').value.length, $('winMessage').value.length);
      }
    }, 0);
  }
  ipcRenderer.on('giveaway-win', (_e, win) => {
    winQueue.push(win || {});
    if ($('winOverlay').hidden) showNextWin();
  });
  $('closeWin').onclick = finishWinAlert;
  $('winOverlay').onclick = (e) => {
    if (e.target === $('winOverlay')) finishWinAlert();
  };
  $('copyWinMessage').onclick = () => ipcRenderer.send('copyText', $('winMessage').value);

  function renderGiveawayState(giveaway, accounts) {
    const cfg = giveaway && giveaway.settings || {};
    const setValue = (id, value) => {
      const el = $(id);
      if (document.activeElement !== el) el.value = value == null ? '' : String(value);
    };
    const names = cfg.accountUsernames || {};
    if (!giveawayDirty) {
      $('giveawayEnabled').checked = !!cfg.enabled;
      $('giveawayOpenOnDetection').checked = cfg.openStreamOnDetection !== false;
      setValue('giveawayKeywords', cfg.keywords || '15m, 100m, !join');
      setValue('giveawayMinChatters', cfg.minChatters || 5);
      setValue('giveawayAccount1', names['account-1'] || '');
      setValue('giveawayAccount2', names['account-2'] || '');
      setValue('giveawayIgn', cfg.minecraftIgn || 'GameLuchs');
      setValue('giveawayMessageTemplate', cfg.messageTemplate || 'Ing :{ign} pay mir');
    }
    const metrics=giveaway&&giveaway.metrics||{};
    const attempts=metrics.attempts||{};const confirmed=metrics.confirmed||{};const wins=metrics.wins||{};
    $('giveawayMetrics').textContent='Runden: '+fmt(Number(metrics.rounds)||0)+' · A1 Echo: '+fmt(Number(confirmed['account-1'])||0)+'/'+fmt(Number(attempts['account-1'])||0)+' · A2 Echo: '+fmt(Number(confirmed['account-2'])||0)+'/'+fmt(Number(attempts['account-2'])||0)+' · Gewinne A1/A2: '+fmt(Number(wins['account-1'])||0)+'/'+fmt(Number(wins['account-2'])||0);
    const rounds = giveaway && Array.isArray(giveaway.rounds) ? giveaway.rounds : [];
    const latest = rounds.find(r => r.status !== 'expired') || rounds[0];
    $('giveawayStatus').textContent = !cfg.enabled ? 'DEAKTIVIERT' : (latest && latest.status === 'won' ? 'GEWINN ERKANNT' : 'ÜBERWACHT');
    $('giveawaySummary').textContent = !cfg.enabled
      ? 'Überwachung ist ausgeschaltet'
      : ('Wörter: ' + (cfg.keywords || 'keine') + ' · Schwelle: ' + (cfg.minChatters || 5) + ' Chatter / 45 Sek.');
    const statusHost = $('giveawayAccountStatus');
    statusHost.innerHTML = '';
    for (const account of (accounts || [])) {
      const p = latest && latest.participants && latest.participants[account.id];
      const line = document.createElement('div');
      line.className = 'giveaway-account';
      const strong = document.createElement('strong');
      strong.textContent = account.name + (names[account.id] ? ' · ' + names[account.id] : '');
      const span = document.createElement('span');
      const labels = {
        sending:'Teilnahme wird gesendet…',
        sent:'Teilnahme gesendet · Chat-Echo wird geprüft',
        confirmed:'Teilnahme im Chat bestätigt',
        winner:'Gewinner erkannt',
        failed:'Teilnahme fehlgeschlagen',
        username_missing:'Twitch-Name fehlt in den Einstellungen'
      };
      span.textContent = p ? (labels[p.status] || p.detail || p.status) : (latest ? 'Bei dieser Runde noch nicht teilgenommen' : (cfg.enabled ? 'Wartet auf Giveaway' : 'Überwachung aus'));
      if (p && p.detail && p.status === 'failed') span.textContent += ' – ' + p.detail;
      line.append(strong, span);
      statusHost.appendChild(line);
    }
    const history = $('giveawayHistory');
    history.innerHTML = '';
    for (const round of rounds.slice(0, 5)) {
      const row = document.createElement('div');
      row.className = 'giveaway-history-row';
      const winner = round.winner ? ' · Gewinn: ' + round.winner.twitchUsername : '';
      row.textContent = new Date(round.detectedAt).toLocaleTimeString('de-DE') + ' · ' + round.channel + ' · "' + round.keyword + '" · ' + (round.chatterCount || 0) + ' Chatter' + winner;
      history.appendChild(row);
    }
  }

  function renderAutomationState(state) {
    const a = state || {};
    $('automationActiveStreams').textContent = fmt(Number(a.activeStreams) || 0);
    $('automationOpenWindows').textContent = fmt(Number(a.openWindows) || 0);
    $('automationQueuedChecks').textContent = fmt(Number(a.inspectionQueueLength) || 0);
    $('automationQueuedSends').textContent = fmt(Number(a.giveawaySendQueuePending) || 0);
    const modeNames = { responsive:'Responsive', balanced:'Balanced', energy:'Energiesparen' };
    $('automationModeTag').textContent = modeNames[a.mode] || 'Balanced';
    const sending = a.giveawaySendRunning ? 'Ein Giveaway-Sendevorgang läuft gerade.' : 'Keine Giveaway-Nachricht wird gerade gesendet.';
    $('automationFoot').textContent = (a.giveawayEnabled ? 'Giveaway-Überwachung aktiv' : 'Giveaway-Überwachung ausgeschaltet') +
      ' · ' + (a.inspectionQueueBusy ? 'Prüfwarteschlange arbeitet' : 'Prüfwarteschlange bereit') +
      ' · ' + sending;
    const h=a.health||{};
    $('automationHealth').textContent='Stream-Diagnose: '+fmt(h.live||0)+' LIVE · '+fmt(h.offline||0)+' offline · '+fmt(h.unknown||0)+' unklar · '+fmt(h.pointsReadable||0)+' Punkte lesbar · '+fmt(h.baselinesReady||0)+' Baselines gesichert';
  }

  function renderStatisticsPro(stats) {
    const s = stats || {};
    $('statsProMonth').textContent = 'MONAT: ' + fmt(Number(s.month) || 0);
    const host = $('dailyStatsChart');
    host.innerHTML = '';
    const days = Array.isArray(s.last7Days) ? s.last7Days : [];
    if (!days.length || !days.some(day => Number(day.points) > 0)) {
      host.innerHTML = '<div class="empty-rank" style="grid-column:1/-1">Noch keine bestätigten Punkte im Zeitraum.</div>';
      return;
    }
    const max = Math.max(1, ...days.map(day => Number(day.points) || 0));
    for (const day of days) {
      const col = document.createElement('div');
      col.className = 'daily-col';
      const value = document.createElement('div');
      value.className = 'daily-value';
      value.textContent = fmt(Number(day.points) || 0);
      const track = document.createElement('div');
      track.className = 'daily-track';
      const bar = document.createElement('div');
      bar.className = 'daily-bar';
      bar.style.height = Math.max(2, ((Number(day.points) || 0) / max) * 100) + '%';
      bar.title = String(day.date || '') + ': ' + fmt(Number(day.points) || 0) + ' bestätigte Punkte';
      track.appendChild(bar);
      const label = document.createElement('div');
      label.className = 'daily-label';
      label.textContent = day.label || '';
      col.append(value, track, label);
      host.appendChild(col);
    }
  }

  function renderNotifications(items) {
    const host = $('notificationFeed');
    host.innerHTML = '';
    const notifications = Array.isArray(items) ? items : [];
    $('notificationCount').textContent = String(notifications.length) + ' EREIGNISSE';
    if (!notifications.length) {
      host.innerHTML = '<div class="empty-rank">Noch keine wichtigen Benachrichtigungen.</div>';
      return;
    }
    for (const item of notifications.slice(0, 12)) {
      const row = document.createElement('div');
      const message = String(item.msg || '');
      row.className = 'notification-row ' +
        (/(fehler|fehlgeschlagen|error)/i.test(message) ? 'error' :
         /(warnung|ungewöhnlich|uebersprungen|übersprungen)/i.test(message) ? 'warning' :
         /(bestätigt|bestaetigt|gewinn|abgesendet|LIVE)/i.test(message) ? 'success' : '');
      const dot = document.createElement('span');
      dot.className = 'notification-dot';
      const copy = document.createElement('span');
      copy.className = 'notification-copy';
      copy.textContent = message;
      const time = document.createElement('time');
      time.className = 'notification-time';
      time.textContent = item.t ? new Date(item.t).toLocaleTimeString('de-DE') : '';
      row.append(dot, copy, time);
      host.appendChild(row);
    }
  }

  function btn(text, cls, fn) {
    const b = document.createElement('button');
    b.className = 'btn ' + cls; b.textContent = text; b.onclick = fn;
    return b;
  }

  function channelPointsTotal(stream) {
    return Object.values(stream.accounts || {}).reduce((sum, account) => sum + (Number(account.sessionPoints) || 0), 0);
  }

  function renderLeaderboard(streams) {
    const host = $('leaderboard');
    host.innerHTML = '';
    const ranked = (streams || []).map((stream) => ({
      name: stream.name,
      key: String(stream.name || '').toLowerCase(),
      total: channelPointsTotal(stream),
      a1: Number(stream.accounts && stream.accounts['account-1'] && stream.accounts['account-1'].sessionPoints) || 0,
      a2: Number(stream.accounts && stream.accounts['account-2'] && stream.accounts['account-2'].sessionPoints) || 0
    })).sort((a, b) => b.total - a.total || a.name.localeCompare(b.name, 'de'));
    if (!ranked.length) {
      host.innerHTML = '<div class="empty-rank">Sobald Punkte gesammelt werden, erscheint hier dein Ranking.</div>';
      return;
    }
    const max = Math.max(1, ranked[0].total);
    ranked.slice(0, 8).forEach((entry, index) => {
      const row = document.createElement('div');
      row.className = 'rank-row';
      row.dataset.channel = entry.key;
      const number = document.createElement('div');
      number.className = 'rank-number'; number.textContent = String(index + 1);
      const main = document.createElement('div'); main.className = 'rank-main';
      const name = document.createElement('div'); name.className = 'rank-name'; name.textContent = entry.name;
      const accounts = document.createElement('div'); accounts.className = 'rank-accounts';
      accounts.textContent = 'A1 +' + fmt(entry.a1) + ' · A2 +' + fmt(entry.a2);
      main.append(name, accounts);
      const track = document.createElement('div'); track.className = 'rank-track';
      const fill = document.createElement('span'); fill.style.width = Math.max(2, (entry.total / max) * 100) + '%'; track.appendChild(fill);
      const points = document.createElement('div'); points.className = 'rank-points';
      points.textContent = '+' + fmt(entry.total);
      const unit = document.createElement('small'); unit.textContent = ' PUNKTE'; points.appendChild(unit);
      row.append(number, main, track, points);
      host.appendChild(row);
    });
  }

  function animatePointGain(channelKey, delta) {
    const source = Array.from($('list').querySelectorAll('.item')).find((el) => el.dataset.channel === channelKey);
    const target = Array.from($('leaderboard').querySelectorAll('.rank-row')).find((el) => el.dataset.channel === channelKey);
    if (!source) return;
    const from = source.getBoundingClientRect();
    const to = target ? target.getBoundingClientRect() : $('leaderboard').getBoundingClientRect();
    const chip = document.createElement('div');
    chip.className = 'points-fly';
    chip.textContent = '+' + fmt(delta) + ' Punkte';
    const startX = from.left + Math.min(from.width - 80, 190);
    const startY = from.top + Math.min(from.height - 18, 30);
    chip.style.left = startX + 'px';
    chip.style.top = startY + 'px';
    document.body.appendChild(chip);
    const endX = to.left + Math.max(10, Math.min(to.width - 90, to.width * .72));
    const endY = to.top + Math.max(4, to.height / 2);
    const dx = endX - startX;
    const dy = endY - startY;
    if (typeof chip.animate === 'function') {
      const animation = chip.animate([
        { transform: 'translate(0,0) scale(1)', opacity: 0, offset: 0 },
        { transform: 'translate(0,-12px) scale(1.06)', opacity: 1, offset: .16 },
        { transform: 'translate(' + (dx * .58) + 'px,' + (dy * .58 - 24) + 'px) scale(.9)', opacity: 1, offset: .72 },
        { transform: 'translate(' + dx + 'px,' + dy + 'px) scale(.52)', opacity: 0, offset: 1 }
      ], { duration: 1050, easing: 'cubic-bezier(.2,.8,.2,1)' });
      animation.onfinish = () => chip.remove();
    } else {
      setTimeout(() => chip.remove(), 1100);
    }
    if (target) {
      target.classList.remove('gain');
      void target.offsetWidth;
      target.classList.add('gain');
      setTimeout(() => target.classList.remove('gain'), 750);
    }
  }

  ipcRenderer.on('performance', (_e, p) => {
    if (!p) return;
    $('perfCpu').textContent = Number.isFinite(p.cpuPercent) ? p.cpuPercent.toFixed(1) + ' %' : '-- %';
    $('perfRam').textContent = Number.isFinite(p.memoryMb) ? fmt(p.memoryMb) + ' MB' : '-- MB';
    $('perfProcesses').textContent = fmt(Number(p.processCount) || 0);
    $('perfRenderers').textContent = fmt(Number(p.rendererCount) || 0);
    const hot=(p.streamMetrics||[]).slice(0,3).map(item=>item.channel+' ('+item.account+'): '+Number(item.cpuPercent).toFixed(1)+'%').join(' · ');
    $('perfFoot').textContent = fmt(Number(p.openStreamWindows) || 0) + ' Streamfenster · ' +
      fmt(Number(p.inspectionQueueLength) || 0) + ' Prüfungen warten · ' +
      fmt(Number(p.giveawayQueuePending) || 0) + ' Giveaway-Sendeaufträge warten' +
      (hot ? ' · Fenster-CPU: '+hot : ' · Fenster-CPU wird zugeordnet');
  });

  ipcRenderer.on('state', (_e, st) => {
    $('sTotal').textContent = fmt(st.stats.total);
    $('sTotalC').textContent = 'Truhen bestätigt: ' + fmt(st.stats.totalClaims) + ' · Balance-Zuwachs beim Zuschauen: ' + fmt(st.stats.watchTotal);
    $('sToday').textContent = fmt(st.stats.today);
    $('sTodayC').textContent = 'Twitch-bestätigte Truhen: ' + fmt(st.stats.todayClaims);
    $('sWeek').textContent = fmt(st.stats.week);
    $('sWeekC').textContent = 'Twitch-bestätigte Truhen: ' + fmt(st.stats.weekClaims);
    const settings = st.settings || {};
    $('autoReload').checked = !!settings.autoReload;
    $('openBothAccounts').checked = settings.openStreamsInBothAccounts !== false;
    $('reloadInterval').value = String(settings.reloadIntervalMinutes || 20);
    $('bonusInterval').value = String(settings.bonusCheckSeconds || 15);
    $('keepAwake').checked = settings.keepAwake !== false;
    $('desktopNotifications').checked = settings.desktopNotifications !== false;
    $('automationMode').value = settings.automationMode || 'balanced';
    renderTwitchApiState(st.twitchApi, settings.twitchApiClientId);
    $('modeHint').textContent = settings.openStreamsInBothAccounts !== false
      ? 'Doppelbetrieb ist aktiv: Jeder neue Kanal wird in zwei getrennten Twitch-Sessions geöffnet.'
      : 'Einzelbetrieb ist aktiv: Neue Kanäle werden nur dem oben ausgewählten Account zugeordnet.';
    if (st.selectedAccountId && $('accountSelect').value !== st.selectedAccountId) $('accountSelect').value = st.selectedAccountId;
    $('dataFile').textContent = 'Daten gespeichert in: ' + st.dataFile;
    renderGiveawayState(st.giveaway, st.accounts);
    renderAutomationState(st.automation);
    renderStatisticsPro(st.stats);
    renderNotifications(st.notifications);

    const pointGains = [];
    for (const stream of (st.streams || [])) {
      const key = String(stream.name || '').toLowerCase();
      const total = channelPointsTotal(stream);
      if (firstStateReceived && previousChannelTotals.has(key)) {
        const previous = previousChannelTotals.get(key);
        if (total > previous) pointGains.push({ key, delta: total - previous });
      }
      previousChannelTotals.set(key, total);
    }

    const list = $('list');
    list.innerHTML = '';
    if (st.streams.length === 0) {
      list.innerHTML = '<div class="empty">Noch keine Streams. Trage oben einen Twitch-Kanal ein, um loszulegen.</div>';
    }
    for (const s of st.streams) {
      const d = document.createElement('div');
      d.className = 'item';
      d.dataset.channel = String(s.name || '').toLowerCase();

      const info = document.createElement('div');
      info.className = 'channel-info';
      const name = document.createElement('span');
      name.className = 'name'; name.textContent = s.name;
      info.append(name);

      const metrics = document.createElement('div');
      metrics.className = 'channel-metrics account-lines';
      const statusLabels = { live: 'LIVE', offline: 'OFFLINE', checking: 'PRÜFE…', unknown: 'STATUS UNKLAR' };
      for (const account of (st.accounts || [])) {
        const a = s.accounts && s.accounts[account.id];
        if (!a) continue;
        const line = document.createElement('div'); line.className = 'account-line';
        const accountLabel = document.createElement('span'); accountLabel.className = 'account-label'; accountLabel.textContent = account.name;
        const status = document.createElement('span');
        const statusKey = ['live', 'offline', 'checking', 'unknown'].includes(a.liveStatus) ? a.liveStatus : 'unknown';
        status.className = 'live-status ' + statusKey; status.textContent = statusLabels[statusKey] || 'STATUS UNKLAR';
        const balance = Number.isInteger(a.channelPoints)
          ? fmt(a.channelPoints) + ' Kanalpunkte'
          : (a.channelPointsStatus === 'unavailable' ? 'Kanalpunkte nicht erkannt' : 'Kanalpunkte werden gelesen…');
        const details = document.createElement('span'); details.className = 'account-details';
        const baselineLabel = a.pointsBaselineReady ? 'Baseline gesichert' : 'Baseline wird erfasst';
        details.textContent = balance + '   ·   Sitzung ' + fmt(a.sessionPoints || 0) + ' Punkte · ' + baselineLabel;
        const baselineButton = btn('Baseline', 'btn-quiet', () => ipcRenderer.send('setBaseline', a.id));
        baselineButton.title = 'Stabilen aktuellen Twitch-Punktestand als neuen Ausgangswert übernehmen';
        line.append(accountLabel, status, details, baselineButton);
        line.title = 'Getrennte Twitch-Session. Letzter Kanalpunktestand: ' +
          (a.channelPointsCheckedAt ? new Date(a.channelPointsCheckedAt).toLocaleString('de-DE') : 'noch nicht gelesen') +
          '. Baseline: ' + (a.pointsBaselineReady ? fmt(a.baselinePoints || 0) + ' Punkte, gesichert' : 'wird noch erfasst') +
          '. Sitzungs-Punkte zeigen nur verifizierte Twitch-Kontostand-Änderungen; Live-Zeit wird lokal erfasst.';
        metrics.appendChild(line);
      }
      info.append(metrics);

      const actions = document.createElement('div'); actions.className = 'channel-actions';
      actions.append(
        s.paused ? btn('▶ Start', 'btn-green', () => ipcRenderer.send('toggle', s.id))
                 : btn('Ⅱ Pause', 'btn-orange', () => ipcRenderer.send('toggle', s.id)),
        btn('▣ Anzeigen', 'btn-quiet', () => ipcRenderer.send('show', s.id)),
        btn('✕ Entfernen', 'btn-red', () => ipcRenderer.send('remove', s.id))
      );
      d.append(info, actions);
      list.appendChild(d);
    }

    renderLeaderboard(st.streams || []);
    if (firstStateReceived) pointGains.forEach((gain) => animatePointGain(gain.key, gain.delta));
    firstStateReceived = true;

    const logEl = $('log');
    logEl.innerHTML = '';
    if (st.log.length === 0) logEl.innerHTML = '<div class="empty">Noch keine Ereignisse.</div>';
    for (const l of st.log) {
      const row = document.createElement('div');
      const message = String(l.msg || '');
      const isProblem = /(\bfehler\b|\berror\b|fehlgeschlagen|ohne wirkung|problem|konnte nicht|nicht eindeutig|nicht geladen|übersprungen)/i.test(message);
      row.className = isProblem ? 'log-row problem' : 'log-row';
      const t = document.createElement('span'); t.className = 't'; t.textContent = new Date(l.t).toLocaleString('de-DE');
      const m = document.createElement('span'); m.textContent = (isProblem ? '⚠ ' : '') + message;
      row.append(t, m); logEl.appendChild(row);
    }
  });
</script></body></html>`;

// ---------- Start ----------
function openLoginWindow(accountId = selectedAccountId) {
  const account = ACCOUNTS.find(a => a.id === accountId) || ACCOUNTS[0];
  const existing = loginWins.get(account.id);
  if (existing && !existing.isDestroyed()) {
    existing.show();
    existing.focus();
    return;
  }
  const win = new BrowserWindow({
    width: 500, height: 700,
    title: 'Bei Twitch einloggen – ' + account.name,
    webPreferences: { partition: getAccountPartition(account.id) }
  });
  loginWins.set(account.id, win);
  win.setMenuBarVisibility(false);
  win.on('closed', () => {
    const timer = loginAssistTimers.get(account.id);
    if (timer) clearInterval(timer);
    loginAssistTimers.delete(account.id);
    if (loginWins.get(account.id) === win) loginWins.delete(account.id);
  });
  const timer = startPageAssistant(win, 'Twitch-Login (' + account.name + ')');
  loginAssistTimers.set(account.id, timer);
  win.webContents.on('did-fail-load', (_event, code, description) => {
    if (code !== -3) log('Twitch-Login (' + account.name + ') konnte nicht geladen werden: ' + description);
  });
  win.webContents.setWindowOpenHandler(() => ({ action: 'allow' }));
  win.loadURL('https://www.twitch.tv/login').catch(error => {
    log('Twitch-Login (' + account.name + ') konnte nicht geöffnet werden: ' + error.message);
  });
  win.show();
  win.focus();
  log('Twitch-Loginfenster für ' + account.name + ' geöffnet.');
}
app.whenReady().then(() => {
  // Electron-Pfade erst nach app.whenReady() abfragen.
  DATA_FILE = path.join(app.getPath('userData'), 'twitch-claimer-data.json');
  loadData();
  if (DATA_LOAD_ERROR) {
    dialog.showErrorBox(
      'Twitch Claimer – vorhandene Daten konnten nicht gelesen werden',
      'Die Datei wurde NICHT überschrieben. Bitte sichere und prüfe diese Datei:\n' +
        DATA_FILE + '\n\nFehler: ' + String(DATA_LOAD_ERROR.message || DATA_LOAD_ERROR)
    );
    app.quit();
    return;
  }

  // Standby während der gesamten Programmlaufzeit verhindern; Display darf ausgehen.
  const keepAwakeActive = data.settings.keepAwake !== false ? startKeepAwake() : false;

  // IPC vor dem Laden der Oberfläche registrieren.
  ipcMain.handle('add', (_e, input, accountId) => addStream(input, false, false, accountId));
  ipcMain.on('remove', (_e, id) => removeStream(id));
  ipcMain.on('show', (_e, id) => {
    showChannelStreams(id);
  });
  ipcMain.on('toggle', (_e, id) => toggleChannelStreams(id));
  ipcMain.on('startAll', () => {
    for (const s of streams.values()) setPaused(s, false);
    log('Alle Bonus-Prüfungen gestartet');
  });
  ipcMain.on('pauseAll', () => {
    for (const s of streams.values()) setPaused(s, true);
    log('Alle Bonus-Prüfungen pausiert');
  });
  ipcMain.on('showAll', () => { showAllLiveStreams(); });
  ipcMain.on('setAutoReload', (_e, enabled) => setAutoReload(enabled));
  ipcMain.on('setOpenBothAccounts', (_e, enabled) => setOpenStreamsInBothAccounts(enabled));
  ipcMain.on('setReloadInterval', (_e, minutes) => setReloadInterval(minutes));
  ipcMain.on('setBonusCheckInterval', (_e, seconds) => setBonusCheckInterval(seconds));
  ipcMain.on('setKeepAwake', (_e, enabled) => setKeepAwakeEnabled(enabled));
  ipcMain.on('setAutomationMode', (_e, mode) => setAutomationMode(mode));
  ipcMain.on('setDesktopNotifications', (_e, enabled) => {
    data.settings.desktopNotifications = !!enabled;
    saveData();
    log('Windows-Benachrichtigungen ' + (enabled ? 'eingeschaltet.' : 'ausgeschaltet.'));
    sendState();
  });
  ipcMain.on('setMultiplier', (_e, id, multiplier) => {
    const s = streams.get(id);
    if (!s) return;
    const value = Number(multiplier);
    if (![1, 1.2, 1.4, 2].includes(value)) return;
    data.watchMultipliers[channelKeyFromStream(s)] = value;
    log('Watch-Punkte-Faktor für ' + nameFromUrl(s.url) + ' auf ' + value.toFixed(1) + 'x gesetzt.');
  });
  ipcMain.on('clearLog', () => { data.log = []; saveData(); sendState(); });
  ipcMain.on('openData', () => {
    saveData();
    shell.showItemInFolder(DATA_FILE);
  });
  ipcMain.on('toggleOverlay', () => toggleFloatingOverlay());
  ipcMain.on('closeOverlay', () => { if (overlayWin && !overlayWin.isDestroyed()) overlayWin.close(); });
  ipcMain.on('backupData', () => { void backupDataToFile(); });
  ipcMain.on('restoreData', () => { void restoreDataFromFile(); });
  ipcMain.on('copyText', (_e, text) => {
    try { clipboard.writeText(String(text || '')); } catch (error) { log('Text konnte nicht kopiert werden: ' + error.message); }
  });
  ipcMain.on('setTwitchApiClientId', (_event, clientId) => {
    const value = String(clientId || '').trim();
    if (value && !/^[A-Za-z0-9]{10,80}$/.test(value)) {
      log('Twitch Client-ID wurde nicht gespeichert: Format ungültig.');
      return;
    }
    const previous = String(data.settings.twitchApiClientId || '');
    data.settings.twitchApiClientId = value;
    if (previous && value !== previous) {
      for (const account of ACCOUNTS) {
        if (data.twitchApiAuth && data.twitchApiAuth[account.id]) disconnectTwitchApiAccount(account.id);
      }
    }
    saveData();
    sendState();
  });
  ipcMain.on('connectTwitchApi', (_event, accountId) => {
    void connectTwitchApiAccount(accountId).catch(error => {
      if (!quitting) {
        log('Twitch API-Verbindung für ' + accountName(accountId) + ' fehlgeschlagen: ' + String(error.message || error).slice(0, 220));
        sendState();
      }
    });
  });
  ipcMain.on('disconnectTwitchApi', (_event, accountId) => disconnectTwitchApiAccount(accountId));
  ipcMain.on('setGiveawaySettings', (event, settings, version) => {
    const ok = setGiveawaySettings(settings);
    if (event.sender && !event.sender.isDestroyed()) {
      event.sender.send('giveaway-settings-saved', { ok:!!ok, version });
    }
  });
  ipcMain.on('giveaway-alert-visibility', (_event, visible) => {
    if (giveawayAlertTimer) {
      clearTimeout(giveawayAlertTimer);
      giveawayAlertTimer = null;
    }
    if (!mainWin || mainWin.isDestroyed()) return;
    if (!visible) {
      try { mainWin.setAlwaysOnTop(false); } catch { /* Fenster kann bereits geschlossen werden */ }
      mainWin.flashFrame(false);
      return;
    }
    try {
      if (mainWin.isMinimized()) mainWin.restore();
      mainWin.setAlwaysOnTop(true, 'screen-saver');
      mainWin.show();
      mainWin.focus();
      mainWin.flashFrame(true);
    } catch (error) {
      console.warn('Giveaway-Popup konnte nicht in den Vordergrund gesetzt werden:', error.message);
      try { mainWin.setAlwaysOnTop(true); mainWin.show(); mainWin.focus(); } catch { /* Fenster wird geschlossen */ }
    }
    // Nur kurz im Vordergrund halten; danach bleibt der Taskleisten-Hinweis aktiv,
    // bis der Nutzer die Meldung bestätigt.
    giveawayAlertTimer = setTimeout(() => {
      giveawayAlertTimer = null;
      if (mainWin && !mainWin.isDestroyed()) {
        try { mainWin.setAlwaysOnTop(false); } catch { /* Fenster bereits geschlossen */ }
      }
    }, 12000);
  });
  ipcMain.on('login', (_e, accountId) => openLoginWindow(accountId));
  ipcMain.on('setBaseline', (_e, streamId) => { void setManualChannelPointsBaseline(streamId); });
  ipcMain.on('setActiveAccount', (_e, accountId) => {
    if (!ACCOUNTS.some(a => a.id === accountId)) return;
    selectedAccountId = accountId;
    saveData();
    sendState();
  });

  mainWin = new BrowserWindow({
    width: 1220,
    height: 940,
    minWidth: 960,
    minHeight: 700,
    title: 'Twitch Claimer 1.9.0 · Nebula Dashboard',
    show: false,
    webPreferences: { nodeIntegration: true, contextIsolation: false }
  });
  mainWin.setMenuBarVisibility(false);
  mainWin.once('ready-to-show', () => {
    if (mainWin && !mainWin.isDestroyed()) mainWin.show();
  });
  mainWin.on('closed', () => { mainWin = null; app.quit(); });
  mainWin.webContents.on('did-finish-load', () => {
    sendState();
    sendPerformanceMetrics();
  });
  performanceTimer = setInterval(sendPerformanceMetrics, 10000);
  mainWin.webContents.on('render-process-gone', (_event, details) => {
    console.error('Oberfläche beendet:', details.reason || 'unbekannt');
  });
  mainWin.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(HTML)).catch((error) => {
    console.error('Oberfläche konnte nicht geladen werden:', error);
  });

  // Gespeicherte Stream-Fenster aus der JSON-Datei wiederherstellen.
  const saved = data.streams.slice();
  for (const item of saved) {
    const result = addStreamForAccount(item.url, !!item.paused, true, item.accountId || DEFAULT_ACCOUNT_ID);
    if (!result.ok) log('Gespeicherter Stream übersprungen: ' + (item.url || 'unbekannt'));
  }
  saveData();
  startAutoReloadTimer();
  startOfflineRetryTimer();
  if (data.settings.giveaway && data.settings.giveaway.enabled) {
    eventSubSyncTimer = setInterval(() => { void syncEventSubSubscriptions(); }, 30000);
    void syncEventSubSubscriptions();
  }
  log('Programm gestartet, ' + streams.size + ' Stream(s) wiederhergestellt. Offline-Schutz: 5 eindeutige Bestätigungen über mindestens 2 Minuten erforderlich.');
  if (data.settings.keepAwake === false) {
    log('PC-Wachhalten ist in den Einstellungen ausgeschaltet.');
  } else if (keepAwakeActive) {
    log('Standby-Schutz ist aktiv: Der PC geht während Twitch Claimer läuft nicht automatisch in den Energiesparmodus. Der Bildschirm darf ausgehen.');
  } else {
    log('FEHLER: Standby-Schutz konnte nicht aktiviert werden. Windows-Energiespareinstellungen bitte prüfen.');
  }
  if (data.settings.autoReload) log('Automatischer Seiten-Reload ist aktiv (alle ' + (Number(data.settings.reloadIntervalMinutes) || 20) + ' Minuten).');
}).catch((error) => {
  console.error('Twitch Claimer konnte nicht gestartet werden:', error);
  app.quit();
});

app.on('before-quit', () => {
  quitting = true;
  for (const cancel of [...twitchOAuthCancelHandlers.values()]) cancel();
  twitchOAuthCancelHandlers.clear();
  if (giveawayAlertTimer) { clearTimeout(giveawayAlertTimer); giveawayAlertTimer = null; }
  if (performanceTimer) { clearInterval(performanceTimer); performanceTimer = null; }
  if (eventSubSyncTimer) { clearInterval(eventSubSyncTimer); eventSubSyncTimer = null; }
  for (const account of ACCOUNTS) stopEventSubSocket(account.id);
  for (const timer of eventSubReconnectTimers.values()) clearTimeout(timer);
  eventSubReconnectTimers.clear();
  if (overlayWin && !overlayWin.isDestroyed()) { try { overlayWin.close(); } catch {} overlayWin = null; }
  // Standby-Schutz sofort freigeben: Windows verwendet danach wieder die
  // normalen Energieeinstellungen des Nutzers.
  stopKeepAwake();
  stopAutoReloadTimer();
  if (offlineRetryTimer) { clearInterval(offlineRetryTimer); offlineRetryTimer = null; }
  if (stateDebounceTimer) { clearTimeout(stateDebounceTimer); stateDebounceTimer = null; }
  if (saveDebounceTimer) { clearTimeout(saveDebounceTimer); saveDebounceTimer = null; }
  flushDataSaveSync();
  for (const s of streams.values()) {
    if (hasStreamWindow(s)) {
      const win = s.win;
      s.win = null;
      stopStreamWindowTimers(s, win);
      if (!win.isDestroyed()) win.destroy();
    }
  }
  streams.clear();
  for (const timer of loginAssistTimers.values()) clearInterval(timer);
  loginAssistTimers.clear();
  for (const win of loginWins.values()) {
    if (win && !win.isDestroyed()) win.destroy();
  }
  loginWins.clear();
});

app.on('window-all-closed', () => app.quit());
