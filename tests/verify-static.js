#!/usr/bin/env node
'use strict';

// Static smoke tests for the Electron source and scripts embedded in Twitch pages.
// Run from the repository root with: node tests/verify-static.js
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const sourcePath = path.join(__dirname, '..', 'twitch-claimer-v2.js');
const source = fs.readFileSync(sourcePath, 'utf8');
const launcherPath = path.join(__dirname, '..', 'START-TWITCH-CLAIMER.bat');
const launcher = fs.readFileSync(launcherPath, 'utf8');
const packagePath = path.join(__dirname, '..', 'package.json');
const packageJson = JSON.parse(fs.readFileSync(packagePath, 'utf8'));
const checks = [];

function check(name, run) {
  run();
  checks.push(name);
}

function extractScript(name) {
  const marker = 'const ' + name + ' = ';
  const declaration = source.indexOf(marker);
  assert.notEqual(declaration, -1, 'Missing declaration: ' + name);
  const start = declaration + marker.length;
  const quote = source[start];
  assert.ok(quote === '"' || quote === String.fromCharCode(96) || quote === "'", 'Unexpected literal type: ' + name);
  let end;
  if (quote === String.fromCharCode(96)) {
    let escaped = false;
    end = start + 1;
    for (; end < source.length; end++) {
      const char = source[end];
      if (escaped) { escaped = false; continue; }
      if (char === '\\') { escaped = true; continue; }
      if (char === quote) break;
    }
    assert.ok(end < source.length, 'Unterminated template: ' + name);
    end += 1;
  } else {
    // String-concatenated embedded probes end at the declaration semicolon.
    end = source.indexOf(';\n', start);
    assert.ok(end > start, 'Unterminated string expression: ' + name);
  }
  const initializer = source.slice(start, end);
  const context = {};
  if (name === 'CLICK_JS' || name === 'EXISTS_JS') {
    context.BONUS_CLAIM_FIND_JS = extractScript('BONUS_CLAIM_FIND_JS');
  }
  return vm.runInNewContext('(' + initializer + ')', context);
}
const extractLiteral = extractScript;

check('Main Electron source parses', () => {
  new vm.Script(source, { filename: sourcePath });
});

check('Dashboard renderer script parses', () => {
  const backtick = String.fromCharCode(96);
  const marker = 'const HTML = ' + backtick;
  const start = source.indexOf(marker);
  assert.ok(start >= 0, 'Could not find dashboard HTML template');
  const endMarker = backtick + ';' + '\n\n// ---------- Start ----------';
  const end = source.indexOf(endMarker, start + marker.length);
  assert.ok(end > start, 'Could not isolate dashboard HTML template');
  const html = source.slice(start + marker.length, end);
  const scripts = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)];
  assert.equal(scripts.length, 1, 'Expected exactly one dashboard script');
  new vm.Script(scripts[0][1], { filename: 'dashboard-renderer.js' });
});

for (const name of [
  'CHAT_CAPTURE_JS',
  'GIVEAWAY_SEND_JS',
  'GIVEAWAY_VERIFY_JS',
  'CHANNEL_POINTS_JS',
  'BONUS_CLAIM_FIND_JS',
  'CLICK_JS',
  'EXISTS_JS',
  'BONUS_DIAGNOSTICS_JS',
  'LIVE_STATUS_JS',
  'STREAM_PAGE_HEALTH_JS',
  'PAGE_ASSIST_JS'
]) {
  check(name + ' parses', () => {
    const script = extractLiteral(name);
    new vm.Script(script, { filename: name + '.js' });
  });
}

check('Bonus claim detection uses stable markers and scoped text fallback', () => {
  const helper = extractScript('BONUS_CLAIM_FIND_JS');
  assert.match(helper, /data-test-selector="claimable-bonus"/);
  assert.match(helper, /community-points-claim/);
  assert.match(helper, /chat-claim-bonus-button/);
  assert.match(helper, /findIn\(summary\) \|\| findIn\(document\)/);
  assert.match(helper, /document\.fullscreenElement/);
  assert.doesNotMatch(helper, /document\.querySelectorAll\(['"]button['"]\)/);
});

check('Missing bonus detections produce a throttled DOM diagnostic', () => {
  assert.match(source, /BONUS_DIAGNOSTICS_JS/);
  assert.match(source, /lastBonusDiagnosticsAt/);
  assert.match(source, /Bonus-Diagnose/);
  assert.match(source, /120000/);
});

check('A vanished bonus button is not counted without an exact +50 balance change', () => {
  assert.match(source, /Claim-Schaltfläche ist nach dem Klick verschwunden/);
  assert.match(source, /pointsVerified/);
  assert.match(source, /Einlösung bleibt unbestätigt und wird nicht gezählt/);
});

check('Activity log offers all-events and errors-only filtering', () => {
  assert.ok(source.includes('id="logFilter"'));
  assert.ok(source.includes('<option value="all">Alle Einträge</option>'));
  assert.ok(source.includes('<option value="errors">Nur Fehler</option>'));
  assert.ok(source.includes("logFilterMode = $('logFilter').value === 'errors' ? 'errors' : 'all'"));
  assert.ok(source.includes('function isLogProblem(message)'));
  assert.ok(source.includes('all.filter(entry => isLogProblem(entry && entry.msg))'));
  assert.ok(source.includes('lastLogEntries = Array.isArray(st.log) ? st.log : []'));
});

check('Activity log filter only changes rendering and preserves stored entries', () => {
  assert.ok(source.includes('renderActivityLog(lastLogEntries)'));
  assert.ok(!source.includes('data.log = data.log.filter'));
  assert.ok(!source.includes('st.log = st.log.filter'));
});

check('Dashboard uses a complete clean responsive grid design', () => {
  assert.ok(source.includes('--surface-raised:#162236'));
  assert.ok(source.includes('grid-template-areas:'));
  assert.ok(source.includes('"leaderboard giveaway"'));
  assert.ok(source.includes('"automation giveaway"'));
  assert.ok(source.includes('"streams streams"'));
  assert.ok(source.includes('max-width:980px'));
  assert.ok(source.includes('max-width:680px'));
});

check('Dashboard animations respect reduced-motion preferences', () => {
  assert.ok(source.includes('@keyframes panelReveal'));
  assert.ok(source.includes('@keyframes rowReveal'));
  assert.ok(source.includes('@keyframes statusPulse'));
  assert.ok(source.includes('prefers-reduced-motion:reduce'));
  assert.ok(source.includes('animation:none !important;transition:none !important'));
});

check('Main dashboard cards, forms, stream rows and log have explicit styles', () => {
  for (const selector of ['.panel {','.section-heading {','.stat-card {','.giveaway-grid {','.automation-tile,',
    '.item {','.account-line {','.channel-actions {','.bottom-panel #log {','.modal {']) {
    assert.ok(source.includes(selector), 'Missing dashboard design rule: ' + selector);
  }
});

check('Existing controls and functional element IDs remain present after redesign', () => {
  for (const id of ['accountSelect','add','list','giveawayEnabled','logFilter','clearLog','settingsOpen',
    'miniGameOverlay','miniGameCanvas','backupData','restoreData']) {
    assert.ok(source.includes('id="' + id + '"'), 'Missing UI id: ' + id);
  }
});

check('Chromium error pages are recognized even when they contain browser error text', () => {
  const script = extractLiteral('STREAM_PAGE_HEALTH_JS');
  assert.match(script, /isBrowserError \|\| \(isTwitch && !hasTwitchContent\)/);
  assert.doesNotMatch(script, /bodyText\.length >= 12/);
});

check('Renderer crashes trigger bounded stream-window recovery', () => {
  assert.match(source, /on\('render-process-gone'/);
  assert.ok(source.includes("handleStreamPageProblem(s, 'renderer-gone', 'Streamfenster-Renderer abgestürzt (' + reason + ')', true)"));
  assert.match(source, /typeof wc\.getURL === 'function' \? wc\.getURL\(\)/);
  assert.match(source, /wc\.loadURL\(s\.url\)/);
});

check('Concurrent saves use unique temporary files and avoid stale shutdown writes', () => {
  assert.match(source, /\.tmp-' \+ process\.pid \+ '-' \+ revision/);
  assert.match(source, /if \(quitting \|\| revision !== saveRevision\)/);
  assert.match(source, /if \(saveWriteBusy && !quitSaveWaitActive\)/);
});

check('Ads do not trigger player error recovery', () => {
  const script = extractLiteral('STREAM_PAGE_HEALTH_JS');
  assert.match(script, /const isAd = adMarkers \|\| adText/);
  assert.match(script, /const playerError = !isAd && hasLiveHeader/);
});

check('The dashboard displays loading and player failure states', () => {
  assert.match(source, /pageProblemActive:!!stream\.pageProblemActive/);
  assert.match(source, /a\.pageProblemActive \? 'PLAYER-FEHLER'/);
  assert.match(source, /a\.pageHealthPending \? 'LÄDT…'/);
});

check('A failed health inspection is not allowed to continue LIVE counting', () => {
  assert.match(source, /health-check-failed/);
  assert.match(source, /handleStreamPageProblem\(s, 'health-check-failed'/);
});

check('Low-point watchdog waits for sustained healthy LIVE watchtime and a warmed balance baseline', () => {
  const start = source.indexOf('function monitorLowPointYield');
  const end = source.indexOf('function recordWatchTime', start);
  assert.ok(start >= 0 && end > start, 'Could not isolate low-point watchdog');
  const watchdog = source.slice(start, end);
  assert.match(source, /LOW_POINTS_MIN_WATCH_MS = 25 \* 60 \* 1000/);
  assert.match(source, /LOW_POINTS_BASE_POINTS_PER_BLOCK = 10/);
  assert.match(watchdog, /s\.liveStatus === 'live'/);
  assert.match(watchdog, /!s\.pageHealthPending/);
  assert.match(watchdog, /!s\.pageProblemActive/);
  assert.match(watchdog, /CHANNEL_POINTS_BASELINE_SETTLE_MS/);
  assert.match(watchdog, /windowWatchMs < LOW_POINTS_MIN_WATCH_MS/);
  assert.match(watchdog, /getLowPointYieldThreshold\(/);
  const thresholdStart = source.indexOf('function getLowPointYieldThreshold');
  const thresholdEnd = source.indexOf('function monitorLowPointYield', thresholdStart);
  assert.ok(thresholdStart >= 0 && thresholdEnd > thresholdStart, 'Could not isolate conservative yield threshold');
  const threshold = vm.runInNewContext('(' + source.slice(thresholdStart, thresholdEnd).trim() + ')');
  const twentyFiveMinutes = threshold(25 * 60 * 1000, 5 * 60 * 1000, 10, 0.5);
  assert.equal(twentyFiveMinutes.expectedPoints, 40);
  assert.equal(twentyFiveMinutes.minimumExpectedPoints, 20);
  const twentyMinutes = threshold(20 * 60 * 1000, 5 * 60 * 1000, 10, 0.5);
  assert.equal(twentyMinutes.expectedPoints, 30);
  assert.equal(twentyMinutes.minimumExpectedPoints, 15);
});

check('Low-point reload is bounded by the shared page-recovery limit and resumes after health check', () => {
  const start = source.indexOf('function recoverLowPointYield');
  const end = source.indexOf('function monitorLowPointYield', start);
  assert.ok(start >= 0 && end > start, 'Could not isolate low-point recovery');
  const recovery = source.slice(start, end);
  assert.match(recovery, /pageRecoveryTimes = \(s\.pageRecoveryTimes \|\| \[\]\)\.filter/);
  assert.match(recovery, /s\.pageRecoveryTimes\.length >= 3/);
  assert.match(recovery, /wc\.reload\(\)/);
  assert.match(recovery, /s\.pageHealthPending = true/);
  assert.match(source, /monitorLowPointYield\(s, latest\)/);
  assert.match(source, /s\.lowPointsRecoveryBusy = false/);
});

check('Restore waits for writes and blocks new saves before replacing the data file', () => {
  assert.match(source, /while\(saveWriteBusy\) await sleep\(25\)/);
  assert.match(source, /quitting = true;[\s\S]{0,80}flushDataSaveSync\(\)/);
  assert.match(source, /function saveData\(\) \{\n  if \(!DATA_FILE \|\| DATA_LOAD_ERROR \|\| quitting\)/);
});

check('Blank Twitch pages are detected by the embedded health probe', () => {
  const script = extractLiteral('STREAM_PAGE_HEALTH_JS');
  assert.match(script, /document\.readyState === 'complete'/);
  assert.match(script, /mainText\.length >= 24/);
  assert.match(script, /isBrowserError/);
  assert.match(script, /video\.error/);
  assert.match(script, /Number\(video\.networkState\) === 3/);
});

check('Blank or network-error pages pause points and watchtime', () => {
  assert.match(source, /playerError:true/);
  assert.match(source, /if \(health\.playerError\)/);
  assert.match(source, /pageHealthPending \|\| s\.pageProblemActive/);
  assert.match(source, /function handleStreamPageProblem\(s, kind, detail, immediate = false\)/);
  assert.match(source, /s\.watchLastTickAt = null/);
});

check('Automatic blank-page recovery is limited to three reloads per 30 minutes', () => {
  assert.match(source, /\(s\.pageRecoveryTimes \|\| \[\]\)\.filter\(t => now - t < 30 \* 60 \* 1000\)/);
  assert.match(source, /s\.pageRecoveryTimes\.length >= 3/);
  assert.match(source, /wc\.reload\(\)/);
});

check('Giveaway chat capture reads messages from the Twitch browser DOM', () => {
  assert.match(source, /const CHAT_CAPTURE_JS =/);
  assert.match(source, /async function pollGiveawayChat\(stream\)/);
  assert.match(source, /executeJavaScript\(CHAT_CAPTURE_JS\)/);
});

check('Giveaway sending uses the Twitch browser chat editor', () => {
  const start = source.indexOf('async function submitGiveawayEntry');
  const end = source.indexOf('function enqueueGiveawaySubmission', start);
  assert.ok(start >= 0 && end > start, 'Could not isolate Giveaway submission');
  const submission = source.slice(start, end);
  assert.match(submission, /executeJavaScript\(\s*GIVEAWAY_SEND_JS/);
  assert.match(submission, /sendInputEvent\(\{ type:'keyDown', keyCode:'ENTER' \}\)/);
  assert.doesNotMatch(submission, /twitchApi|sendTwitchChatMessageApi|helix/i);
});

check('A participation is confirmed only by the exact account chat echo', () => {
  assert.match(source, /name === String\(expectedUsername \|\| ''\)\.toLowerCase\(\) && text === String\(message \|\| ''\)/);
  assert.match(source, /GIVEAWAY_VERIFY_JS\.replace\('__MESSAGE__'/);
  assert.match(source, /participant\.echoConfirmed = !!participant\.echoConfirmed \|\| !!result\.confirmed/);
});

check('DOM chat polling stays active for Giveaway-enabled stream windows', () => {
  const start = source.indexOf('function startGiveawayChatMonitor');
  const end = source.indexOf('function setGiveawaySettings', start);
  assert.ok(start >= 0 && end > start, 'Could not isolate Giveaway monitor');
  const monitor = source.slice(start, end);
  assert.match(monitor, /setInterval\(\(\) => pollGiveawayChat\(stream\)/);
  assert.doesNotMatch(monitor, /EventSub|eventSub|twitchApi/i);
});

check('No Twitch OAuth, EventSub or Helix chat integration remains', () => {
  assert.doesNotMatch(source, /https:\/\/id\.twitch\.tv\/oauth2|https:\/\/api\.twitch\.tv\/helix|eventsub\.wss\.twitch\.tv|safeStorage|code_challenge|TWITCH_API_REDIRECT_URI|sendTwitchChatMessageApi/i);
  assert.doesNotMatch(source, /twitchApiConnect|twitchApiDisconnect|Offizielle Twitch Chat API/i);
});

check('Legacy chat API credentials are not loaded into application state', () => {
  assert.doesNotMatch(source, /data\.twitchApiAuth\s*=|data\.twitchApiAuth\[/);
  assert.match(source, /delete data\.settings\.twitchApiClientId/);
});

check('Five title clicks unlock the hidden Neon Breaker game', () => {
  assert.match(source, /id="secretGameTrigger"/);
  assert.match(source, /secretTitleClicks>=5/);
  assert.match(source, /function openMiniGame\(\)/);
  assert.match(source, /id="miniGameOverlay"/);
});

check('Neon Breaker implements brick rows, multi-hit blocks and level progression', () => {
  assert.match(source, /function makeMiniGameBricks\(level\)/);
  assert.match(source, /maxHp,maxHp/);
  assert.match(source, /function breakMiniGameBrick\(brick\)/);
  assert.match(source, /state\.level\+=1/);
  assert.match(source, /state\.score\+=10\*Math\.min\(6,state\.combo\)/);
  assert.match(source, /state\.score\+=100\+state\.level\*25/);
});

check('Neon Breaker includes paddle physics, ball collision and power-ups', () => {
  assert.match(source, /function launchMiniGameBall\(\)/);
  assert.match(source, /function updateMiniGame\(delta\)/);
  assert.match(source, /function applyMiniGameDrop\(drop\)/);
  for (const power of ['wide','multi','slow','life']) assert.ok(source.includes("'"+power+"'"));
  assert.match(source, /ball\.vx=Math\.sin\(angle\)\*speedNow/);
  assert.match(source, /state\.lives-=1/);
});

check('Neon Breaker supports mouse, touch, keyboard, pause and clean close', () => {
  assert.match(source, /pointermove/);
  assert.match(source, /\$\('miniGameOverlay'\)\.hidden/);
  assert.match(source, /pointerdown/);
  assert.match(source, /ArrowLeft:'left',KeyA:'left'/);
  assert.match(source, /event\.code==='Space'/);
  assert.match(source, /function toggleMiniGamePause\(\)/);
  assert.match(source, /function closeMiniGame\(\)/);
  assert.match(source, /cancelAnimationFrame\(miniGameFrame\)/);
});

check('Giveaway submission opens and focuses the matching Twitch stream window', () => {
  assert.match(source, /enqueueStreamOpen\(target, \{ show:true, startMonitoring:true \}\)/);
  assert.ok(source.includes('target.win.show();'));
  assert.ok(source.includes('target.win.focus();'));
  assert.match(source, /if \(typeof wc\.focus === 'function'\) wc\.focus\(\);/);
});

check('Giveaway entry is typed character-by-character before the existing send and echo verification', () => {
  assert.match(source, /for \(const character of String\(message\)\)/);
  assert.match(source, /await pause\(90\)/);
  assert.match(source, /data:character/);
  assert.match(source, /send\.click\(\)/);
  assert.match(source, /GIVEAWAY_VERIFY_JS/);
});


check('Electron dependency and app metadata are pinned to the current stable release', () => {
  assert.equal(packageJson.version, '1.10.4');
  assert.equal(packageJson.main, 'twitch-claimer-v2.js');
  assert.equal(packageJson.devDependencies && packageJson.devDependencies.electron, '45.5.0');
  assert.equal(packageJson.scripts && packageJson.scripts.start, 'electron .');
  assert.equal(packageJson.scripts && packageJson.scripts.test, 'node tests/verify-static.js');
});

check('Windows launcher installs the pinned package and lets Electron bootstrap its first binary', () => {
  assert.match(launcher, /npm install --include=dev --no-audit --no-fund/);
  assert.ok(launcher.includes('node_modules/electron/package.json'));
  assert.match(launcher, /p\.version==='45\.5\.0'/);
  assert.match(launcher, /call npm start/);
  assert.match(launcher, /Electron downloads its runtime automatically on the first launch/);
  assert.doesNotMatch(launcher, /node_modules\\electron\\dist\\electron\.exe/);
  assert.match(launcher, /endlocal\s*&\s*exit \/b %APP_EXIT_CODE%/);
  assert.doesNotMatch(launcher, /electron@latest|npx/);
});

check('Application prevents parallel instances and focuses the existing window', () => {
  assert.match(source, /app\.requestSingleInstanceLock\(\)/);
  assert.match(source, /app\.on\('second-instance'/);
  assert.match(source, /if \(mainWin\.isMinimized\(\)\) mainWin\.restore\(\)/);
  assert.match(source, /mainWin\.show\(\);\s*mainWin\.focus\(\)/);
});


check('Legacy Electron userData directory is restored before app readiness', () => {
  const start = source.indexOf('function restoreLegacyUserDataPath()');
  const end = source.indexOf("const hasSingleInstanceLock = app.requestSingleInstanceLock();", start);
  assert.ok(start >= 0 && end > start, 'Legacy userData resolver is missing');
  const resolver = source.slice(start, end);
  assert.match(resolver, /app\.getPath\('appData'\)/);
  assert.match(resolver, /'Electron'/);
  assert.match(resolver, /twitch-claimer-data\.json/);
  assert.match(resolver, /app\.setPath\('userData', legacyPath\)/);
  assert.match(resolver, /app\.setPath\('sessionData', legacyPath\)/);
  assert.match(source, /legacyUserDataPath = hasSingleInstanceLock \? restoreLegacyUserDataPath\(\) : null/);
  assert.match(source, /legacyUserDataPath && !DATA_LOAD_ERROR/);
});

  console.log('PASS: ' + checks.length + ' static checks');
for (const name of checks) console.log('  ✓ ' + name);
