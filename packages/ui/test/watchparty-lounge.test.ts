import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const uiRoot = existsSync(resolve(process.cwd(), 'src/styles/player.css'))
  ? resolve(process.cwd())
  : resolve(process.cwd(), 'packages/ui');

function hasGroupedPseudoSelector(css: string, pseudo: string): boolean {
  const clean = css.replace(/\/\*[\s\S]*?\*\//g, '');
  const blocks = clean.split('}');
  for (const block of blocks) {
    const braceIdx = block.indexOf('{');
    if (braceIdx < 0) continue;
    const selector = block.slice(0, braceIdx);
    if (selector.includes(pseudo) && selector.includes(',')) return true;
  }
  return false;
}

test('Watch Party Lounge: native exo/av selector hides only > video and split-theatre + lounge CSS is Chrome 53 safe', () => {
  const playerCss = readFileSync(resolve(uiRoot, 'src/styles/player.css'), 'utf8');
  const mobileCss = readFileSync(resolve(uiRoot, 'src/styles/mobile.css'), 'utf8');
  const tvCss = readFileSync(resolve(uiRoot, 'src/styles/tv.css'), 'utf8');

  // Critical fix: descendant `.player.is-exo video` hid Watch Party `.p-call-tile video` cameras!
  assert.equal(/\.player\.is-exo\s+video\b/.test(playerCss), false, 'must use direct child > video, never descendant');
  assert.match(playerCss, /\.player\.is-exo\s*>\s*video\b/);

  // Explicit camera visibility & split-theatre docked layout
  assert.match(playerCss, /\.p-call-tile\s+video[\s\S]*opacity:\s*1;[\s\S]*visibility:\s*visible;/);
  assert.match(playerCss, /\.player\.is-party-docked\s*>\s*video/);
  assert.match(playerCss, /\.player\.is-party-docked\s+\.p-party\b/);
  assert.match(playerCss, /\.p-call-grid\b/);
  assert.match(playerCss, /\.p-call-dock\b/);
  assert.match(playerCss, /\.p-spec-pill[\s\S]*text-overflow:\s*ellipsis;/);
  assert.match(mobileCss, /@media\s*\(max-width:\s*719px\)[\s\S]*height:\s*42vh[\s\S]*\.player\.is-party-docked\s+\.p-party[\s\S]*max-height:\s*58vh/);
  assert.match(tvCss, /\.no-flex-gap\s+\.p-call-dock/);
  assert.match(tvCss, /\.no-flex-gap\s+\.p-party-queue-item/);

  // Spotlight, per-peer volume, ambiance themes, typing, queue, polls & activities CSS
  assert.match(playerCss, /\.p-call-tile\.is-spotlight[\s\S]*grid-column:\s*1\s*\/\s*-1/);
  assert.match(playerCss, /\.p-call-vol\b/);
  assert.match(playerCss, /\.p-party\[data-ambiance="living"\]/);
  assert.match(playerCss, /\.p-party\[data-ambiance="drivein"\]/);
  assert.match(playerCss, /\.p-party\[data-ambiance="neon"\]/);
  assert.match(playerCss, /\.p-party-typing\b/);
  assert.match(playerCss, /\.p-party-queue\b/);
  assert.match(playerCss, /\.p-party-poll\b/);
  assert.match(playerCss, /\.p-party-activities\b/);

  // Strict Chrome 53 / older Android WebView CSS safety
  for (const [name, css] of [['player.css', playerCss], ['mobile.css', mobileCss], ['tv.css', tvCss]]) {
    assert.equal(/(^|[;\s{])inset\s*:/.test(css), false, `${name} must not use inset: shorthand`);
    assert.equal(/#[0-9a-fA-F]{8}\b/.test(css), false, `${name} must not use 8-digit hex`);
    assert.equal(hasGroupedPseudoSelector(css, ':focus-visible'), false, `${name} must not group :focus-visible with commas`);
    assert.equal(hasGroupedPseudoSelector(css, ':focus-within'), false, `${name} must not group :focus-within with commas`);
  }
});

test('Watch Party Lounge: PartyMeshCall camera/spotlight/per-peer volume + Queue/Polls/Ambiance/Typing/Activities wiring', () => {
  const callTs = readFileSync(resolve(uiRoot, 'src/party-call.ts'), 'utf8');
  const callTsx = readFileSync(resolve(uiRoot, 'src/components/PartyCall.tsx'), 'utf8');
  const overlaysTsx = readFileSync(resolve(uiRoot, 'src/components/PlayerOverlays.tsx'), 'utf8');
  const playerTsx = readFileSync(resolve(uiRoot, 'src/player.tsx'), 'utf8');
  const mainActivity = readFileSync(resolve(uiRoot, '../mobile/android/app/src/main/java/app/easyplay/mobile/MainActivity.java'), 'utf8');
  const swift = readFileSync(resolve(uiRoot, '../mobile/ios/App/App/NativeAvPlayer.swift'), 'utf8');

  // Fresh MediaStream + localStreamVersion guarantees WebView/WKWebView video decode
  assert.match(callTs, /localStreamVersion\s*\+=\s*1/);
  assert.match(callTs, /this\.localStream\s*=\s*v\s*\?\s*new MediaStream\(\[v\]\)\s*:\s*new MediaStream\(\)/);
  assert.match(callTs, /async flipCamera\(/);
  assert.match(callTs, /OverconstrainedError/);

  // VideoTile uses onLoadedMetadata + streamVersion, Spotlight + per-peer volume/mute, PartyCallTiles hides when panelOpen
  assert.match(callTsx, /onLoadedMetadata=/);
  assert.match(callTsx, /\[stream,\s*streamVersion,\s*showVideo,\s*micOn\]/);
  assert.match(callTsx, /if\s*\(!call\s*\|\|\s*panelOpen\)\s*return null;/);
  assert.match(callTsx, /export const PartyCallGrid\b/);
  assert.match(callTsx, /export function PartyCallDock\b/);
  assert.match(callTsx, /spotlightId/);
  assert.match(callTsx, /!peers\.some\(\(p\)\s*=>\s*p\.peerId\s*===\s*spotlightId\)/);
  assert.match(callTsx, /is-spotlight/);
  assert.match(callTsx, /p-call-vol/);
  assert.match(callTsx, /el\.volume\s*=/);
  assert.match(callTsx, /el\.muted\s*=/);

  // WatchPartyOverlay preserves smoke-site selectors & adds Queue, Polls, Ambiance, Typing, Activities & Media Switch
  assert.match(overlaysTsx, /<PartyCallGrid call=\{call\} \/>/);
  assert.match(overlaysTsx, /<PartyCallDock call=\{call\} \/>/);
  assert.match(overlaysTsx, /useState<'chat' \| 'queue' \| 'polls' \| 'room'>\('chat'\)/);
  assert.match(overlaysTsx, /data-ambiance=\{ambiance\}/);
  assert.match(overlaysTsx, /Create Watch Party/);
  assert.match(overlaysTsx, /p-party-chat-in/);
  assert.match(overlaysTsx, /p-party-msgs/);
  assert.match(overlaysTsx, /party:customize/);
  assert.match(overlaysTsx, /party:queue-add/);
  assert.match(overlaysTsx, /party:queue-play/);
  assert.match(overlaysTsx, /party:queue-remove/);
  assert.match(overlaysTsx, /party:poll-create/);
  assert.match(overlaysTsx, /party:poll-vote/);
  assert.match(overlaysTsx, /party:poll-close/);
  assert.match(overlaysTsx, /easyplay:party-typing/);
  assert.match(overlaysTsx, /party:typing/);
  assert.match(overlaysTsx, /party:activity/);
  assert.match(overlaysTsx, /Roll Dice/);
  assert.match(overlaysTsx, /Flip Coin/);
  assert.match(overlaysTsx, /Pick Random/);
  assert.match(overlaysTsx, /easyplay:party-media-change/);
  assert.match(overlaysTsx, /openPlayer\(/);

  // Player syncs docked class + native ExoPlayer/AVPlayer viewport insets
  assert.match(playerTsx, /partyOpen \? ' is-party-docked' : ''/);
  assert.match(playerTsx, /exoSetViewportInsets/);
  assert.match(playerTsx, /avSetViewportInsets/);

  // Android WebView grants local camera/mic capture with runtime check; iOS supports avSetViewportInsets
  assert.match(mainActivity, /public void onPermissionRequest\(/);
  assert.match(mainActivity, /RESOURCE_VIDEO_CAPTURE/);
  assert.match(mainActivity, /Manifest\.permission\.CAMERA/);
  assert.match(mainActivity, /exoSetViewportInsets\(/);
  assert.match(swift, /case "avSetViewportInsets":/);
});

test('Watch Party Lounge: zero legacy competitor branding remains in code or styles', () => {
  const files = [
    resolve(uiRoot, 'src/party-call.ts'),
    resolve(uiRoot, 'src/components/PartyCall.tsx'),
    resolve(uiRoot, 'src/components/PlayerOverlays.tsx'),
    resolve(uiRoot, 'src/styles/player.css'),
    resolve(uiRoot, 'src/styles/mobile.css'),
    resolve(uiRoot, 'src/styles/tv.css'),
    resolve(uiRoot, 'src/party-relay.ts'),
    resolve(uiRoot, '../server/src/watchparty.ts')
  ];
  for (const file of files) {
    const text = readFileSync(file, 'utf8');
    assert.equal(/kosmi/i.test(text), false, `${file} must not contain competitor branding`);
  }
});
