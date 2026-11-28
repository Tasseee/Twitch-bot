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
const checks = [];

function check(name, run) {
  run();
  checks.push(name);
}

function extractLiteral(name) {
  const marker = 'const ' + name + ' = ';
  const declaration = source.indexOf(marker);
  assert.notEqual(declaration, -1, 'Missing declaration: ' + name);
  const start = declaration + marker.length;
  const quote = source[start];
  assert.ok(quote === '"' || quote === String.fromCharCode(96) || quote === "'", 'Unexpected literal type: ' + name);
  let end = start + 1;
  let escaped = false;
  for (; end < source.length; end++) {
    const char = source[end];
    if (escaped) { escaped = false; continue; }
    if (char === '\\') { escaped = true; continue; }
    if (char === quote) break;
  }
  assert.ok(end < source.length, 'Unterminated literal: ' + name);
  const literal = source.slice(start, end + 1);
  const interpolationMarker = '$' + '{';
  assert.ok(!literal.slice(1, -1).includes(interpolationMarker), 'Unexpected interpolation in ' + name);
  return vm.runInNewContext('(' + literal + ')');
}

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
  'CLICK_JS',
  'EXISTS_JS',
  'LIVE_STATUS_JS',
  'PAGE_ASSIST_JS'
]) {
  check(name + ' parses', () => {
    const script = extractLiteral(name);
    new vm.Script(script, { filename: name + '.js' });
  });
}

check('Official chat API uses the minimum user scopes', () => {
  assert.match(source, /TWITCH_CHAT_REQUIRED_SCOPES\s*=\s*\['user:read:chat',\s*'user:write:chat'\]/);
});

check('OAuth uses PKCE and a fixed loopback callback', () => {
  assert.match(source, /code_challenge_method/);
  assert.match(source, /http:\/\/localhost:41783\/twitch-oauth-callback/);
  assert.match(source, /crypto\.createHash\('sha256'\)/);
});

check('Tokens are encrypted with Electron safeStorage', () => {
  assert.match(source, /safeStorage\.encryptString/);
  assert.match(source, /safeStorage\.decryptString/);
  assert.match(source, /safeStorage\.isEncryptionAvailable/);
});

check('Chat send and EventSub endpoints are present', () => {
  assert.match(source, /\/chat\/messages/);
  assert.match(source, /type:'channel\.chat\.message'/);
  assert.match(source, /wss:\/\/eventsub\.wss\.twitch\.tv\/ws/);
});

check('EventSub reconnect, keepalive and per-channel fallback are guarded', () => {
  assert.match(source, /armEventSubKeepalive/);
  assert.match(source, /welcomeTimer/);
  assert.match(source, /previousClient\.socket\.close\(\)/);
  assert.match(source, /client\.subscriptionErrors/);
  assert.match(source, /Für diesen Kanal bleibt der Twitch-Fenster-Fallback aktiv/);
});

check('Transient API failures do not rotate refresh tokens', () => {
  assert.ok(source.includes('Twitch API \\(401\\)'), 'Missing explicit 401-only refresh guard');
});

check('The renderer receives public connection state, not token records', () => {
  const sendStateStart = source.indexOf('function sendStateNow()');
  const sendStateEnd = source.indexOf('// ---------- Bonus-Truhe ----------', sendStateStart);
  assert.ok(sendStateStart >= 0 && sendStateEnd > sendStateStart, 'Could not isolate sendStateNow');
  const stateCode = source.slice(sendStateStart, sendStateEnd);
  assert.match(stateCode, /twitchApi:twitchApiPublicStatus\(\)/);
  assert.doesNotMatch(stateCode, /twitchApiAuth/);
  assert.doesNotMatch(stateCode, /accessTokenEncrypted|refreshTokenEncrypted/);
});

check('The API path keeps a browser window for chat-echo fallback', () => {
  const start = source.indexOf('async function submitGiveawayEntry');
  const end = source.indexOf('function enqueueGiveawaySubmission', start);
  assert.ok(start >= 0 && end > start, 'Could not isolate Giveaway submission');
  assert.match(source.slice(start, end), /ensureGiveawayStreamWindow\(round\.channel,\s*accountId\)/);
});

check('EventSub only runs while Giveaway monitoring is enabled', () => {
  assert.match(source, /async function startEventSubSocket[\s\S]{0,180}if \(!data\.settings\.giveaway \|\| !data\.settings\.giveaway\.enabled\) return false/);
});

check('OAuth loopback listener uses the same localhost host as its redirect', () => {
  assert.match(source, /server\.listen\(TWITCH_API_OAUTH_PORT,\s*'localhost'/);
  assert.match(source, /request\.method !== 'GET'/);
});

check('Disconnect closes the active and any replacing EventSub socket', () => {
  const start = source.indexOf('function stopEventSubSocket');
  const end = source.indexOf('function disconnectTwitchApiAccount', start);
  assert.ok(start >= 0 && end > start, 'Could not isolate EventSub shutdown');
  const shutdown = source.slice(start, end);
  assert.match(shutdown, /client\.previousClient\.socket\.close\(\)/);
  assert.match(shutdown, /client\.socket\.close\(\)/);
});

check('EventSub filters the payload subscription and deduplicates message IDs', () => {
  assert.match(source, /const subscription = payload\.subscription \|\| \{\}/);
  assert.match(source, /subscription\.type !== 'channel\.chat\.message'/);
  assert.match(source, /client\.messageIds\.has\(messageId\)/);
});

check('Pending OAuth callback servers are cancelled when the app exits', () => {
  assert.match(source, /twitchOAuthCancelHandlers/);
  assert.match(source, /cancel = \(\) => finish/);
  assert.match(source, /for \(const cancel of \[\.\.\.twitchOAuthCancelHandlers\.values\(\)\]\) cancel\(\)/);
});

console.log('PASS: ' + checks.length + ' static checks');
for (const name of checks) console.log('  ✓ ' + name);
