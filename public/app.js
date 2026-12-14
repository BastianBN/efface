import { EphemeralChatCrypto, bytesToBase64, isCryptoSupported } from './crypto.js';
import { MessageTranslator, getLanguageForCountry } from './translator.js';

const BASE_TITLE = 'Efface — Ephemeral text chat';
const MAX_MESSAGE_LENGTH = 1000;
const MAX_QUOTE_SNIPPET = 90;
const SKIP_CONFIRM_MS = 3500;
const TYPING_STOP_MS = 2400;
const TYPING_THROTTLE_MS = 1800;
const PEER_TYPING_TIMEOUT_MS = 4000;
const HEARTBEAT_INTERVAL_MS = 20_000;
const PONG_TIMEOUT_MS = 7000;
const MAX_RECONNECT_ATTEMPTS = 8;

const ALLOWED_REACTIONS = Object.freeze(['👍', '😂', '❤️', '😮']);
const RPS_MOVES = Object.freeze([
  { id: 'rock', label: 'Rock', icon: '✊' },
  { id: 'paper', label: 'Paper', icon: '✋' },
  { id: 'scissors', label: 'Scissors', icon: '✌️' },
]);
const RPS_VALID_SET = new Set(['rock', 'paper', 'scissors']);

const el = {
  viewLanding: document.getElementById('view-landing'),
  viewWaiting: document.getElementById('view-waiting'),
  viewChat: document.getElementById('view-chat'),

  insecureBanner: document.getElementById('insecure-banner'),
  landingError: document.getElementById('landing-error'),
  btnStart: document.getElementById('btn-start'),
  selfCountryFlag: document.getElementById('self-country-flag'),
  selfCountryName: document.getElementById('self-country-name'),

  btnCancelWait: document.getElementById('btn-cancel-wait'),
  waitingTitle: document.getElementById('waiting-title'),
  waitingSub: document.getElementById('waiting-sub'),
  waitCountryFlag: document.getElementById('wait-country-flag'),
  waitCountryName: document.getElementById('wait-country-name'),

  peerCountryStamp: document.getElementById('peer-country-stamp'),
  peerCountryFlag: document.getElementById('peer-country-flag'),
  peerCountryName: document.getElementById('peer-country-name'),
  chatEncStatus: document.getElementById('chat-enc-status'),
  chatEncLabel: document.getElementById('chat-enc-label'),

  btnTranslate: document.getElementById('btn-translate'),
  btnSkip: document.getElementById('btn-skip'),
  btnSkipLabel: document.getElementById('btn-skip-label'),
  btnLeave: document.getElementById('btn-leave'),
  soundButtons: Array.from(document.querySelectorAll('.btn-sound-toggle')),
  themeButtons: Array.from(document.querySelectorAll('.btn-theme-toggle')),
  paletteDock: document.getElementById('palette-dock'),
  paletteSwatches: Array.from(document.querySelectorAll('.palette-swatch')),
  paletteTriggers: Array.from(document.querySelectorAll('.btn-palette-trigger')),
  horizonBackdrop: document.querySelector('.horizon-backdrop'),

  rpsScoreboard: document.getElementById('rps-scoreboard'),
  rpsScoreboardRecord: document.getElementById('rps-scoreboard-record'),
  rpsScoreboardDraws: document.getElementById('rps-scoreboard-draws'),
  btnRpsRematch: document.getElementById('btn-rps-rematch'),

  messageList: document.getElementById('message-list'),
  btnScrollBottom: document.getElementById('btn-scroll-bottom'),
  typingIndicator: document.getElementById('typing-indicator'),
  chatFeedback: document.getElementById('chat-feedback'),

  replyBar: document.getElementById('reply-bar'),
  replyBarAuthor: document.getElementById('reply-bar-author'),
  replyBarSnippet: document.getElementById('reply-bar-snippet'),
  btnCancelReply: document.getElementById('btn-cancel-reply'),

  composerForm: document.getElementById('composer-form'),
  btnRps: document.getElementById('btn-rps'),
  messageInput: document.getElementById('message-input'),
  charCount: document.getElementById('char-count'),
  btnSend: document.getElementById('btn-send'),
};

const state = {
  phase: 'landing', // 'landing' | 'waiting' | 'chatting' | 'ended'
  ws: null,
  crypto: new EphemeralChatCrypto(),
  translator: new MessageTranslator(),
  pendingEncryptedMessages: [],
  selfCountry: { code: 'XX', name: 'Unknown location' },
  peerCountry: { code: 'XX', name: 'Unknown location' },
  myRole: null,
  localMsgCounter: 0,
  messages: new Map(), // msgId -> record
  replyTarget: null, // { id, sender, snippet }
  openActionsRow: null,

  // Ephemeral RPS game state (wiped on skip/leave)
  rps: {
    round: 0,
    myScore: 0,
    peerScore: 0,
    draws: 0,
    active: null,
  },

  // On-device translation state (memory-only, hidden automatically on unsupported browsers)
  translateAvailability: 'unavailable', // 'unavailable' | 'downloadable' | 'downloading' | 'available'
  translateBusy: false,
  translateEnabled: false,
  translateUserTouched: false,

  skipArmed: false,
  skipConfirmTimer: null,
  isTyping: false,
  lastTypingSentAt: 0,
  typingStopTimer: null,
  peerTypingTimer: null,
  feedbackTimer: null,
  intentionalClose: false,

  // Connection resilience
  heartbeatTimer: null,
  pongTimer: null,
  reconnectTimer: null,
  reconnectAttempts: 0,

  // Tab alerts, theme, palette & synthesized audio chime (memory-only, zero persistence)
  theme: 'light',
  palette: 'amber',
  paletteOpen: false,
  soundEnabled: true,
  audioCtx: null,
  unreadTabCount: 0,
};

const timeFormatter = new Intl.DateTimeFormat(undefined, {
  hour: '2-digit',
  minute: '2-digit',
});

function sanitizePlainText(value, maxLen = MAX_MESSAGE_LENGTH) {
  if (typeof value !== 'string') return '';
  return value
    .replace(/\r\n?/g, '\n')
    .replace(/[\u0000-\u0008\u000B-\u001F\u007F]/g, '')
    .slice(0, maxLen);
}

function getSafeCountryQuery() {
  const params = new URLSearchParams(window.location.search);
  const raw = params.get('country');
  if (raw && /^[a-zA-Z]{2}$/.test(raw)) {
    return `?country=${raw.toUpperCase()}`;
  }
  return '';
}

function renderCountryStamp(flagEl, nameEl, country) {
  const isKnown =
    country &&
    typeof country.code === 'string' &&
    /^[A-Z]{2}$/.test(country.code) &&
    country.code !== 'XX';
  const nextSrc = isKnown ? `/flags/${country.code}.svg` : '/flags/XX.svg';
  if (flagEl.getAttribute('src') !== nextSrc) {
    flagEl.setAttribute('src', nextSrc);
  }
  nameEl.textContent = country?.name || 'Unknown location';
}

function updateSelfCountry(country) {
  if (!country || typeof country.code !== 'string' || typeof country.name !== 'string') return;
  state.selfCountry = country;
  renderCountryStamp(el.selfCountryFlag, el.selfCountryName, country);
  renderCountryStamp(el.waitCountryFlag, el.waitCountryName, country);
  syncTranslateButton();
}

function setWaitingCopy(reconnecting = false) {
  if (reconnecting) {
    el.waitingTitle.textContent = 'Reconnecting...';
    el.waitingSub.textContent = 'Restoring your connection automatically.';
  } else {
    el.waitingTitle.textContent = 'Looking for someone';
    el.waitingSub.textContent = 'You will be paired as soon as another person joins.';
  }
}

function setView(phase) {
  state.phase = phase;
  el.viewLanding.hidden = phase !== 'landing';
  el.viewWaiting.hidden = phase !== 'waiting';
  el.viewChat.hidden = phase !== 'chatting' && phase !== 'ended';
}

function showLandingError(text) {
  if (!text) {
    el.landingError.hidden = true;
    el.landingError.textContent = '';
    return;
  }
  el.landingError.textContent = text;
  el.landingError.hidden = false;
}

function showChatFeedback(text, durationMs = 3800) {
  clearTimeout(state.feedbackTimer);
  if (!text) {
    el.chatFeedback.hidden = true;
    el.chatFeedback.textContent = '';
    return;
  }
  el.chatFeedback.textContent = text;
  el.chatFeedback.hidden = false;
  if (durationMs > 0) {
    state.feedbackTimer = setTimeout(() => {
      el.chatFeedback.hidden = true;
      el.chatFeedback.textContent = '';
    }, durationMs);
  }
}

function setEncryptionIndicator(mode, label) {
  el.chatEncStatus.classList.toggle('is-secure', mode === 'secure');
  el.chatEncStatus.classList.toggle('is-ended', mode === 'ended');
  el.chatEncLabel.textContent = label;
}

function setComposerEnabled(enabled) {
  el.messageInput.disabled = !enabled;
  el.btnRps.disabled = !enabled;
  el.btnSend.disabled = !enabled || el.messageInput.value.trim().length === 0;
  if (enabled) {
    el.messageInput.focus({ preventScroll: true });
  }
}

function disarmSkip() {
  clearTimeout(state.skipConfirmTimer);
  state.skipConfirmTimer = null;
  state.skipArmed = false;
  el.btnSkip.classList.remove('is-confirm');
  el.btnSkip.hidden = state.phase === 'ended';
  el.btnSkipLabel.textContent = 'Skip';
}

function armSkip() {
  clearTimeout(state.skipConfirmTimer);
  state.skipArmed = true;
  el.btnSkip.classList.add('is-confirm');
  el.btnSkipLabel.textContent = 'Skip now?';
  state.skipConfirmTimer = setTimeout(disarmSkip, SKIP_CONFIRM_MS);
}

// --- On-Device Translation Toggle & Auto-Translation ---

function syncTranslateButton() {
  const status = state.translateAvailability;
  const visible = status === 'available' || status === 'downloadable' || status === 'downloading';
  el.btnTranslate.hidden = !visible;

  if (!visible) {
    state.translateEnabled = false;
    el.btnTranslate.setAttribute('aria-pressed', 'false');
    el.messageList.classList.add('is-translations-hidden');
    return;
  }

  // Never show the button as enabled unless the local language pack is actually ready
  if (status !== 'available') {
    state.translateEnabled = false;
  } else if (!state.translateUserTouched) {
    state.translateEnabled = true;
  }

  const target = getLanguageForCountry(state.selfCountry.code);
  el.btnTranslate.disabled = state.translateBusy;
  el.btnTranslate.setAttribute('aria-pressed', String(state.translateEnabled));
  el.btnTranslate.setAttribute(
    'aria-label',
    state.translateEnabled
      ? `Disable on-device translation to ${target.name}`
      : `Enable on-device translation to ${target.name}`
  );
  el.btnTranslate.title = state.translateBusy
    ? `Preparing ${target.name} language pack...`
    : state.translateEnabled
      ? `On-device translation to ${target.name} (on)`
      : status === 'downloadable'
        ? `Enable on-device translation to ${target.name} (downloads language pack)`
        : `On-device translation to ${target.name} (off)`;

  el.messageList.classList.toggle('is-translations-hidden', !state.translateEnabled);
}

async function refreshTranslationAvailability() {
  const sessionGen = state.crypto.generation;
  if (!state.translator.hasLocalEngine()) {
    state.translateAvailability = 'unavailable';
    syncTranslateButton();
    return;
  }

  const target = getLanguageForCountry(state.selfCountry.code);
  const status = await state.translator.probeAvailability({
    targetLang: target.code,
    peerCountryCode: state.peerCountry.code,
  });

  if (sessionGen !== state.crypto.generation) return;

  state.translateAvailability = status;
  syncTranslateButton();

  // If pack is already installed and translation is enabled, translate any peer messages received while probing
  if (status === 'available' && state.translateEnabled) {
    for (const record of state.messages.values()) {
      if (record.sender === 'peer' && !record.translated) {
        translateMessageRecord(record);
      }
    }
  }
}

async function translateMessageRecord(record, { allowDownload = false } = {}) {
  if (!record || record.sender !== 'peer' || record.translated || record.translating) return;
  if (!state.translateEnabled || state.translateAvailability !== 'available') return;

  const target = getLanguageForCountry(state.selfCountry.code);
  const targetLang = target.code;
  const sessionGen = state.crypto.generation;
  record.translating = true;

  if (!record.translationEl) {
    const tr = document.createElement('span');
    tr.className = 'msg-translation is-loading';
    tr.textContent = 'Translating...';
    record.bubbleEl.appendChild(tr);
    record.translationEl = tr;
  }

  const shouldStick = isNearBottom();

  try {
    const result = await state.translator.translate({
      text: record.text,
      targetLang,
      peerCountryCode: state.peerCountry.code,
      allowDownload,
    });

    if (sessionGen !== state.crypto.generation || !state.messages.has(record.id)) return;

    if (result && result.text) {
      record.translated = true;
      record.translationEl.classList.remove('is-loading');
      record.translationEl.textContent = result.text;
      if (shouldStick) scrollToBottom();
    } else {
      record.translated = Boolean(result?.skippedSameLang);
      record.translationEl?.remove();
      record.translationEl = null;
    }
  } catch {
    record.translationEl?.remove();
    record.translationEl = null;
  } finally {
    record.translating = false;
  }
}

async function toggleTranslate() {
  if (state.translateBusy || state.translateAvailability === 'unavailable') return;
  state.translateUserTouched = true;

  const target = getLanguageForCountry(state.selfCountry.code);

  // Turning OFF
  if (state.translateEnabled) {
    state.translateEnabled = false;
    syncTranslateButton();
    showChatFeedback('Translation paused.', 2000);
    return;
  }

  // Turning ON: if language pack still needs download, start immediately inside this click gesture
  if (state.translateAvailability !== 'available') {
    const sessionGen = state.crypto.generation;
    state.translateBusy = true;
    syncTranslateButton();
    showChatFeedback(`Loading ${target.name} language pack on your device...`, 0);

    const ready = await state.translator.warmUp({
      targetLang: target.code,
      peerCountryCode: state.peerCountry.code,
      onProgress: (pct) => {
        if (sessionGen === state.crypto.generation && state.translateBusy) {
          showChatFeedback(`Downloading ${target.name} language pack (${pct}%)...`, 0);
        }
      },
    });

    if (sessionGen !== state.crypto.generation) {
      state.translateBusy = false;
      return;
    }

    state.translateBusy = false;
    if (!ready) {
      state.translateEnabled = false;
      syncTranslateButton();
      showChatFeedback('Could not load on-device translation in this browser.', 4000);
      return;
    }
    state.translateAvailability = 'available';
  }

  state.translateEnabled = true;
  syncTranslateButton();
  showChatFeedback(`Translating messages locally to ${target.name}.`, 2400);

  for (const record of state.messages.values()) {
    if (record.sender === 'peer' && !record.translated) {
      translateMessageRecord(record);
    }
  }
}

// --- Tab Title Alerts, Theme & Synthesized Web Audio Chime ---

function clearTabAlert() {
  state.unreadTabCount = 0;
  if (document.title !== BASE_TITLE) {
    document.title = BASE_TITLE;
  }
}

function notifyTab(kind) {
  if (!document.hidden) return;
  if (kind === 'match') {
    state.unreadTabCount = 0;
    document.title = 'Matched! — Efface';
  } else if (kind === 'message') {
    state.unreadTabCount += 1;
    document.title = `(${state.unreadTabCount}) New message — Efface`;
  } else if (kind === 'leave') {
    document.title = 'Stranger left — Efface';
  }
}

function unlockAudio() {
  try {
    const AudioCtx = window.AudioContext || window.webkitAudioContext;
    if (!AudioCtx) return;
    if (!state.audioCtx) {
      state.audioCtx = new AudioCtx();
    }
    if (state.audioCtx.state === 'suspended') {
      state.audioCtx.resume().catch(() => {});
    }
  } catch {
    // Web Audio unavailable; fail silently
  }
}

function playTone(ctx, freq, startOffset, duration, peakGain) {
  const now = ctx.currentTime + startOffset;
  const osc = ctx.createOscillator();
  const gain = ctx.createGain();
  osc.type = 'sine';
  osc.frequency.setValueAtTime(freq, now);

  gain.gain.setValueAtTime(0.0001, now);
  gain.gain.exponentialRampToValueAtTime(peakGain, now + 0.015);
  gain.gain.exponentialRampToValueAtTime(0.0001, now + duration);

  osc.connect(gain);
  gain.connect(ctx.destination);
  osc.start(now);
  osc.stop(now + duration + 0.02);
}

function playChime(kind) {
  if (!state.soundEnabled) return;
  try {
    const AudioCtx = window.AudioContext || window.webkitAudioContext;
    if (!AudioCtx) return;
    if (!state.audioCtx) {
      state.audioCtx = new AudioCtx();
    }
    const ctx = state.audioCtx;
    if (ctx.state === 'suspended') {
      ctx.resume().catch(() => {});
    }
    if (ctx.state !== 'running') return;

    if (kind === 'match') {
      playTone(ctx, 523.25, 0, 0.16, 0.06);
      playTone(ctx, 659.25, 0.09, 0.22, 0.065);
    } else if (kind === 'message') {
      playTone(ctx, 587.33, 0, 0.11, 0.045);
    } else if (kind === 'leave' && document.hidden) {
      playTone(ctx, 440, 0, 0.14, 0.035);
    }
  } catch {
    // Never break chat if audio is blocked
  }
}

function applyTheme(nextTheme) {
  state.theme = nextTheme === 'dark' ? 'dark' : 'light';
  document.documentElement.dataset.theme = state.theme;

  const isDark = state.theme === 'dark';
  for (const btn of el.themeButtons) {
    btn.setAttribute('aria-label', isDark ? 'Switch to light theme' : 'Switch to dark theme');
    btn.title = isDark ? 'Switch to light theme' : 'Switch to dark theme';
    const sun = btn.querySelector('.icon-theme-sun');
    const moon = btn.querySelector('.icon-theme-moon');
    if (sun) sun.hidden = !isDark;
    if (moon) moon.hidden = isDark;
  }
}

const ALLOWED_PALETTES = new Set(['amber', 'coral', 'sage', 'ocean', 'mulberry', 'ink']);

function triggerHorizonBloom() {
  if (!el.horizonBackdrop) return;
  el.horizonBackdrop.classList.remove('is-blooming');
  void el.horizonBackdrop.offsetWidth;
  el.horizonBackdrop.classList.add('is-blooming');
}

function applyPalette(nextPalette, { animate = false } = {}) {
  const chosen = ALLOWED_PALETTES.has(nextPalette) ? nextPalette : 'amber';
  const changed = state.palette !== chosen;
  state.palette = chosen;
  document.documentElement.dataset.palette = chosen;

  for (const btn of el.paletteSwatches) {
    btn.setAttribute('aria-pressed', String(btn.dataset.palette === chosen));
  }

  if (animate && changed) {
    triggerHorizonBloom();
  }
}

function setPalettePopoverOpen(open) {
  state.paletteOpen = Boolean(open);
  if (el.paletteDock) {
    el.paletteDock.classList.toggle('is-open', state.paletteOpen);
  }
  for (const btn of el.paletteTriggers) {
    btn.setAttribute('aria-expanded', String(state.paletteOpen));
  }
}

function toggleTheme() {
  applyTheme(state.theme === 'dark' ? 'light' : 'dark');
  triggerHorizonBloom();
  for (const btn of el.themeButtons) {
    btn.classList.remove('is-flipped');
    void btn.offsetWidth;
    btn.classList.add('is-flipped');
  }
}

function syncSoundButtons() {
  for (const btn of el.soundButtons) {
    btn.setAttribute('aria-pressed', String(state.soundEnabled));
    btn.setAttribute(
      'aria-label',
      state.soundEnabled ? 'Mute notification sound' : 'Unmute notification sound'
    );
    btn.title = state.soundEnabled ? 'Notification sound on' : 'Notification sound muted';
    const onIcon = btn.querySelector('.icon-sound-on');
    const offIcon = btn.querySelector('.icon-sound-off');
    if (onIcon) onIcon.hidden = !state.soundEnabled;
    if (offIcon) offIcon.hidden = state.soundEnabled;
  }
}

function toggleSound() {
  state.soundEnabled = !state.soundEnabled;
  syncSoundButtons();
  if (state.soundEnabled) {
    unlockAudio();
    playChime('message');
  }
}

// --- Typing & Scrolling ---

function hidePeerTyping() {
  clearTimeout(state.peerTypingTimer);
  state.peerTypingTimer = null;
  el.typingIndicator.hidden = true;
}

function showPeerTyping() {
  clearTimeout(state.peerTypingTimer);
  el.typingIndicator.hidden = false;
  state.peerTypingTimer = setTimeout(hidePeerTyping, PEER_TYPING_TIMEOUT_MS);
}

function resetLocalTyping() {
  clearTimeout(state.typingStopTimer);
  state.typingStopTimer = null;
  state.isTyping = false;
}

function autoResizeInput() {
  el.messageInput.style.height = 'auto';
  const scrollHeight = el.messageInput.scrollHeight;
  const nextHeight = Math.min(scrollHeight, 132);
  el.messageInput.style.height = `${Math.max(44, nextHeight)}px`;
  el.messageInput.style.overflowY = scrollHeight > 132 ? 'auto' : 'hidden';
}

function updateCharCounter() {
  const len = el.messageInput.value.length;
  if (len >= 800) {
    el.charCount.textContent = `${len}/${MAX_MESSAGE_LENGTH}`;
    el.charCount.classList.toggle('is-near-limit', len >= 950);
    el.charCount.hidden = false;
  } else {
    el.charCount.hidden = true;
  }
  el.btnSend.disabled = el.messageInput.disabled || el.messageInput.value.trim().length === 0;
}

function isNearBottom() {
  const gap = el.messageList.scrollHeight - el.messageList.scrollTop - el.messageList.clientHeight;
  return gap <= 72;
}

function scrollToBottom() {
  el.messageList.scrollTop = el.messageList.scrollHeight;
  el.btnScrollBottom.hidden = true;
}

// --- Reply Bar & Message Actions ---

function clearReplyTarget() {
  state.replyTarget = null;
  el.replyBar.hidden = true;
  el.replyBarSnippet.textContent = '';
}

function setReplyTarget(record) {
  if (state.phase !== 'chatting' || !state.crypto.isReady()) return;
  const compact = record.text.replace(/\s+/g, ' ').trim();
  const snippet = compact.length > MAX_QUOTE_SNIPPET
    ? `${compact.slice(0, MAX_QUOTE_SNIPPET - 1)}…`
    : compact;

  state.replyTarget = {
    id: record.id,
    sender: record.sender,
    snippet,
  };
  el.replyBarAuthor.textContent = record.sender === 'self' ? 'Replying to yourself' : 'Replying to Stranger';
  el.replyBarSnippet.textContent = snippet;
  el.replyBar.hidden = false;
  closeOpenActionsRow();
  el.messageInput.focus({ preventScroll: true });
}

function closeOpenActionsRow() {
  if (state.openActionsRow) {
    state.openActionsRow.classList.remove('is-actions-open', 'is-actions-below');
    state.openActionsRow = null;
  }
}

function jumpToMessage(targetId) {
  const target = state.messages.get(targetId);
  if (!target?.rowEl) return;
  target.rowEl.scrollIntoView({ behavior: 'smooth', block: 'center' });
  target.rowEl.classList.remove('is-highlighted');
  void target.rowEl.offsetWidth;
  target.rowEl.classList.add('is-highlighted');
  setTimeout(() => target.rowEl.classList.remove('is-highlighted'), 1200);
}

function renderMessageReactions(record) {
  record.reactionsEl.replaceChildren();

  const counts = new Map();
  if (record.myReaction) {
    counts.set(record.myReaction, { count: 1, mine: true });
  }
  if (record.peerReaction) {
    const existing = counts.get(record.peerReaction);
    if (existing) {
      existing.count += 1;
    } else {
      counts.set(record.peerReaction, { count: 1, mine: false });
    }
  }

  for (const [emoji, meta] of counts.entries()) {
    const chip = document.createElement('button');
    chip.type = 'button';
    chip.className = `reaction-chip${meta.mine ? ' is-mine' : ''}`;
    chip.textContent = meta.count > 1 ? `${emoji} ${meta.count}` : emoji;
    chip.setAttribute('aria-label', meta.mine ? `Remove ${emoji} reaction` : `React with ${emoji}`);
    chip.addEventListener('click', (event) => {
      event.stopPropagation();
      sendReaction(record.id, emoji);
    });
    record.reactionsEl.appendChild(chip);
  }

  // Sync active highlight inside action bar buttons
  for (const btn of record.reactButtons) {
    btn.classList.toggle('is-active', btn.dataset.emoji === record.myReaction);
  }
}

async function sendEncryptedEnvelope(envelope) {
  if (state.phase !== 'chatting' || !state.crypto.isReady()) return false;
  try {
    const encrypted = await state.crypto.encryptText(JSON.stringify(envelope));
    return sendJson({
      type: 'msg',
      seq: encrypted.seq,
      iv: encrypted.iv,
      ct: encrypted.ct,
    });
  } catch {
    showChatFeedback('Could not encrypt message.');
    return false;
  }
}

async function sendReaction(targetId, emoji) {
  if (state.phase !== 'chatting' || !state.crypto.isReady()) return;
  if (!ALLOWED_REACTIONS.includes(emoji)) return;
  const record = state.messages.get(targetId);
  if (!record) return;

  const nextEmoji = record.myReaction === emoji ? null : emoji;
  const ok = await sendEncryptedEnvelope({
    k: 'react',
    targetId,
    emoji: nextEmoji,
  });
  if (!ok) return;

  record.myReaction = nextEmoji;
  renderMessageReactions(record);
  closeOpenActionsRow();
}

function handleIncomingReaction(payload) {
  if (typeof payload.targetId !== 'string') return;
  const record = state.messages.get(payload.targetId);
  if (!record) return;

  if (payload.emoji === null) {
    record.peerReaction = null;
  } else if (typeof payload.emoji === 'string' && ALLOWED_REACTIONS.includes(payload.emoji)) {
    record.peerReaction = payload.emoji;
  } else {
    return;
  }
  renderMessageReactions(record);
}

// --- Inline Cryptographic Commit-Reveal Rock Paper Scissors ---

async function computeRpsCommit(round, choice, nonce) {
  const bytes = new TextEncoder().encode(`${round}:${choice}:${nonce}`);
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return bytesToBase64(new Uint8Array(digest));
}

function moveLabel(choice) {
  const found = RPS_MOVES.find((m) => m.id === choice);
  return found ? `${found.icon} ${found.label}` : choice;
}

function decideRpsWinner(mine, peer) {
  if (mine === peer) return 'draw';
  if (
    (mine === 'rock' && peer === 'scissors') ||
    (mine === 'paper' && peer === 'rock') ||
    (mine === 'scissors' && peer === 'paper')
  ) {
    return 'win';
  }
  return 'lose';
}

function updateRpsScoreboard({ bump = false } = {}) {
  const hasPlayed = state.rps.round > 0;
  el.rpsScoreboard.hidden = !hasPlayed;
  if (!hasPlayed) return;

  el.rpsScoreboardRecord.textContent = `You ${state.rps.myScore} – ${state.rps.peerScore} Stranger`;
  if (bump) {
    el.rpsScoreboardRecord.classList.remove('is-bumped');
    void el.rpsScoreboardRecord.offsetWidth;
    el.rpsScoreboardRecord.classList.add('is-bumped');
  }

  if (state.rps.draws > 0) {
    el.rpsScoreboardDraws.textContent =
      state.rps.draws === 1 ? '1 draw' : `${state.rps.draws} draws`;
    el.rpsScoreboardDraws.hidden = false;
  } else {
    el.rpsScoreboardDraws.hidden = true;
  }

  const inProgress = Boolean(state.rps.active && !state.rps.active.finished);
  const canRematch = state.phase === 'chatting' && state.crypto.isReady() && !inProgress;
  el.btnRpsRematch.disabled = !canRematch;
  el.btnRpsRematch.textContent = inProgress ? `Round ${state.rps.round}` : 'Next round';
}

function createRpsCard(round) {
  const card = document.createElement('div');
  card.className = 'rps-card';

  const header = document.createElement('div');
  header.className = 'rps-header';

  const title = document.createElement('span');
  title.className = 'rps-title';
  title.textContent = `Rock, Paper, Scissors`;

  const score = document.createElement('span');
  score.className = 'rps-score';
  score.textContent = `Score ${state.rps.myScore}–${state.rps.peerScore}`;

  header.appendChild(title);
  header.appendChild(score);

  const status = document.createElement('p');
  status.className = 'rps-status';
  status.textContent = 'Pick a move. Choices stay encrypted until both players lock in.';

  const movesWrap = document.createElement('div');
  movesWrap.className = 'rps-moves';

  const buttons = new Map();
  for (const move of RPS_MOVES) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'rps-move-btn';

    const icon = document.createElement('span');
    icon.className = 'rps-move-icon';
    icon.setAttribute('aria-hidden', 'true');
    icon.textContent = move.icon;

    const label = document.createElement('span');
    label.textContent = move.label;

    btn.appendChild(icon);
    btn.appendChild(label);
    btn.addEventListener('click', () => {
      pickRpsMove(round, move.id);
    });
    movesWrap.appendChild(btn);
    buttons.set(move.id, btn);
  }

  const resultRow = document.createElement('div');
  resultRow.className = 'rps-result-row';
  resultRow.hidden = true;

  const againBtn = document.createElement('button');
  againBtn.type = 'button';
  againBtn.className = 'btn btn-secondary rps-again-btn';
  againBtn.textContent = 'Play next round';
  againBtn.hidden = true;
  againBtn.addEventListener('click', () => {
    startRpsRound();
  });

  card.appendChild(header);
  card.appendChild(status);
  card.appendChild(movesWrap);
  card.appendChild(resultRow);
  card.appendChild(againBtn);

  el.messageList.appendChild(card);
  scrollToBottom();

  return { card, score, status, buttons, resultRow, againBtn };
}

function ensureRpsRound(round) {
  if (state.rps.active && state.rps.active.round === round) {
    return state.rps.active;
  }
  if (round < state.rps.round) return null;

  // Disable old round controls cleanly
  if (state.rps.active) {
    for (const btn of state.rps.active.ui.buttons.values()) btn.disabled = true;
    state.rps.active.ui.againBtn.hidden = true;
  }

  state.rps.round = round;
  const ui = createRpsCard(round);
  state.rps.active = {
    round,
    myChoice: null,
    myNonce: null,
    myCommit: null,
    myRevealSent: false,
    peerCommit: null,
    peerChoice: null,
    peerNonce: null,
    finished: false,
    ui,
  };
  updateRpsScoreboard();
  return state.rps.active;
}

async function startRpsRound() {
  if (state.phase !== 'chatting' || !state.crypto.isReady()) return;

  // If a current round is unfinished, just scroll to it instead of spamming cards
  if (state.rps.active && !state.rps.active.finished) {
    state.rps.active.ui.card.scrollIntoView({ behavior: 'smooth', block: 'center' });
    return;
  }

  const nextRound = state.rps.round + 1;
  ensureRpsRound(nextRound);
  await sendEncryptedEnvelope({ k: 'rps_invite', round: nextRound });
}

async function maybeRevealRps(game) {
  if (!game || game.finished || game.myRevealSent) return;
  if (!game.myCommit || !game.peerCommit) return;

  game.myRevealSent = true;
  await sendEncryptedEnvelope({
    k: 'rps_reveal',
    round: game.round,
    choice: game.myChoice,
    nonce: game.myNonce,
  });
}

async function tryFinalizeRps(game) {
  if (!game || game.finished) return;
  if (!game.myChoice || !game.peerChoice || !game.peerCommit || !game.peerNonce) return;

  // Cryptographically verify peer's revealed choice matches their earlier SHA-256 commitment
  const expected = await computeRpsCommit(game.round, game.peerChoice, game.peerNonce);
  game.finished = true;

  for (const btn of game.ui.buttons.values()) {
    btn.disabled = true;
  }

  if (expected !== game.peerCommit) {
    game.ui.status.textContent = 'Round cancelled — invalid move proof.';
    game.ui.againBtn.hidden = false;
    return;
  }

  const outcome = decideRpsWinner(game.myChoice, game.peerChoice);
  if (outcome === 'win') state.rps.myScore += 1;
  else if (outcome === 'lose') state.rps.peerScore += 1;
  else state.rps.draws += 1;

  game.ui.score.textContent = `Score ${state.rps.myScore}–${state.rps.peerScore}`;
  updateRpsScoreboard({ bump: true });
  game.ui.status.hidden = true;

  game.ui.resultRow.replaceChildren();
  const detail = document.createElement('span');
  detail.textContent = `${moveLabel(game.myChoice)} vs ${moveLabel(game.peerChoice)}`;

  const badge = document.createElement('span');
  badge.className = `rps-outcome${outcome === 'win' ? ' is-win' : outcome === 'lose' ? ' is-lose' : ''}`;
  badge.textContent = outcome === 'win' ? 'You win' : outcome === 'lose' ? 'Stranger wins' : 'Draw';

  game.ui.resultRow.appendChild(detail);
  game.ui.resultRow.appendChild(badge);
  game.ui.resultRow.hidden = false;
  game.ui.againBtn.hidden = false;
  scrollToBottom();
}

async function pickRpsMove(round, choice) {
  if (state.phase !== 'chatting' || !state.crypto.isReady()) return;
  if (!RPS_VALID_SET.has(choice)) return;
  const game = state.rps.active;
  if (!game || game.round !== round || game.myChoice || game.finished) return;

  const nonceBytes = crypto.getRandomValues(new Uint8Array(16));
  const nonce = bytesToBase64(nonceBytes);
  const commit = await computeRpsCommit(round, choice, nonce);

  game.myChoice = choice;
  game.myNonce = nonce;
  game.myCommit = commit;

  for (const [id, btn] of game.ui.buttons.entries()) {
    btn.disabled = true;
    btn.classList.toggle('is-picked', id === choice);
  }
  game.ui.status.textContent = game.peerCommit
    ? `Locked in ${moveLabel(choice)}. Revealing...`
    : `Locked in ${moveLabel(choice)}. Waiting for stranger...`;

  const ok = await sendEncryptedEnvelope({ k: 'rps_commit', round, commit });
  if (!ok) return;

  await maybeRevealRps(game);
  await tryFinalizeRps(game);
}

async function handleIncomingRps(payload) {
  const round = payload.round;
  if (!Number.isSafeInteger(round) || round < 1 || round > 1000) return;

  if (payload.k === 'rps_invite') {
    ensureRpsRound(round);
    notifyTab('message');
    playChime('message');
    return;
  }

  const game = ensureRpsRound(round);
  if (!game || game.finished) return;

  if (payload.k === 'rps_commit') {
    if (typeof payload.commit !== 'string' || payload.commit.length > 80 || game.peerCommit) return;
    game.peerCommit = payload.commit;
    if (!game.myChoice) {
      game.ui.status.textContent = 'Stranger locked in their move. Your turn!';
    } else {
      game.ui.status.textContent = 'Both players locked in. Revealing...';
    }
    await maybeRevealRps(game);
    return;
  }

  if (payload.k === 'rps_reveal') {
    if (!RPS_VALID_SET.has(payload.choice) || typeof payload.nonce !== 'string' || payload.nonce.length > 64) {
      return;
    }
    if (!game.peerCommit) return;
    game.peerChoice = payload.choice;
    game.peerNonce = payload.nonce;
    await tryFinalizeRps(game);
  }
}

// --- Message Stream Rendering ---

function appendSystemEvent(text) {
  const div = document.createElement('div');
  div.className = 'system-event';
  div.textContent = text;
  el.messageList.appendChild(div);
  scrollToBottom();
}

function appendEndedCard(text) {
  const box = document.createElement('div');
  box.className = 'system-event is-ended';

  const label = document.createElement('span');
  label.textContent = text;
  box.appendChild(label);

  const nextBtn = document.createElement('button');
  nextBtn.type = 'button';
  nextBtn.className = 'btn btn-primary';
  nextBtn.textContent = 'Find next stranger';
  nextBtn.addEventListener('click', () => {
    requestNextStranger();
  });
  box.appendChild(nextBtn);

  el.messageList.appendChild(box);
  scrollToBottom();
}

function createReplyIconSvg() {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('viewBox', '0 0 16 16');
  svg.setAttribute('width', '14');
  svg.setAttribute('height', '14');
  svg.setAttribute('aria-hidden', 'true');
  const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
  path.setAttribute(
    'd',
    'M6.53 3.22a.75.75 0 0 1 0 1.06L4.31 6.5H9.5A4.5 4.5 0 0 1 14 11v1.25a.75.75 0 0 1-1.5 0V11a3 3 0 0 0-3-3H4.31l2.22 2.22a.75.75 0 1 1-1.06 1.06l-3.5-3.5a.75.75 0 0 1 0-1.06l3.5-3.5a.75.75 0 0 1 1.06 0Z'
  );
  path.setAttribute('fill', 'currentColor');
  svg.appendChild(path);
  return svg;
}

function appendMessage({ id, sender, text, replyTo = null }) {
  const shouldStick = sender === 'self' || isNearBottom();

  const row = document.createElement('div');
  row.className = `msg-row ${sender === 'self' ? 'is-self' : 'is-peer'}`;
  row.dataset.msgId = id;

  const wrap = document.createElement('div');
  wrap.className = 'msg-bubble-wrap';

  const bubble = document.createElement('div');
  bubble.className = 'msg-bubble';

  if (replyTo && typeof replyTo.snippet === 'string' && replyTo.snippet.trim()) {
    const quoteBtn = document.createElement('button');
    quoteBtn.type = 'button';
    quoteBtn.className = 'msg-quote';
    quoteBtn.textContent = sanitizePlainText(replyTo.snippet, MAX_QUOTE_SNIPPET);
    if (typeof replyTo.id === 'string') {
      quoteBtn.addEventListener('click', (event) => {
        event.stopPropagation();
        jumpToMessage(replyTo.id);
      });
    }
    bubble.appendChild(quoteBtn);
  }

  const textSpan = document.createElement('span');
  textSpan.className = 'msg-text';
  // Strictly plain text rendering via textContent — never innerHTML
  textSpan.textContent = text;
  bubble.appendChild(textSpan);

  // Quick reactions + reply toolbar
  const actions = document.createElement('div');
  actions.className = 'msg-actions';

  const reactButtons = [];
  for (const emoji of ALLOWED_REACTIONS) {
    const reactBtn = document.createElement('button');
    reactBtn.type = 'button';
    reactBtn.className = 'msg-action-btn';
    reactBtn.dataset.emoji = emoji;
    reactBtn.textContent = emoji;
    reactBtn.setAttribute('aria-label', `React with ${emoji}`);
    reactBtn.addEventListener('click', (event) => {
      event.stopPropagation();
      sendReaction(id, emoji);
    });
    actions.appendChild(reactBtn);
    reactButtons.push(reactBtn);
  }

  const replyBtn = document.createElement('button');
  replyBtn.type = 'button';
  replyBtn.className = 'msg-action-btn';
  replyBtn.setAttribute('aria-label', 'Reply to message');
  replyBtn.title = 'Reply';
  replyBtn.appendChild(createReplyIconSvg());
  replyBtn.addEventListener('click', (event) => {
    event.stopPropagation();
    const rec = state.messages.get(id);
    if (rec) setReplyTarget(rec);
  });
  actions.appendChild(replyBtn);

  // Tap bubble to toggle quick reaction / reply bar cleanly on touch devices
  bubble.addEventListener('click', (event) => {
    event.stopPropagation();
    if (state.phase !== 'chatting') return;
    const alreadyOpen = state.openActionsRow === row;
    closeOpenActionsRow();
    if (!alreadyOpen) {
      const listTop = el.messageList.getBoundingClientRect().top;
      const bubbleTop = bubble.getBoundingClientRect().top;
      row.classList.toggle('is-actions-below', bubbleTop - listTop < 56);
      row.classList.add('is-actions-open');
      state.openActionsRow = row;
    }
  });

  wrap.appendChild(bubble);
  wrap.appendChild(actions);

  const reactionsEl = document.createElement('div');
  reactionsEl.className = 'msg-reactions';

  const time = document.createElement('span');
  time.className = 'msg-time';
  time.textContent = timeFormatter.format(new Date());

  row.appendChild(wrap);
  row.appendChild(reactionsEl);
  row.appendChild(time);
  el.messageList.appendChild(row);

  const record = {
    id,
    sender,
    text,
    rowEl: row,
    bubbleEl: bubble,
    translationEl: null,
    reactionsEl,
    reactButtons,
    myReaction: null,
    peerReaction: null,
    translated: false,
    translating: false,
  };
  state.messages.set(id, record);

  if (shouldStick) {
    scrollToBottom();
  } else {
    el.btnScrollBottom.hidden = false;
  }

  if (sender === 'peer' && state.translateEnabled) {
    translateMessageRecord(record);
  }

  return record;
}

/**
 * Destroy all in-memory conversation state, DOM messages, games, and cryptographic keys.
 */
function wipeConversation() {
  state.crypto.destroy();
  state.translator.clear();
  state.pendingEncryptedMessages = [];
  state.messages.clear();
  state.localMsgCounter = 0;
  state.rps = { round: 0, myScore: 0, peerScore: 0, draws: 0, active: null };
  state.translateAvailability = 'unavailable';
  state.translateBusy = false;
  updateRpsScoreboard();
  syncTranslateButton();
  clearReplyTarget();
  closeOpenActionsRow();
  hidePeerTyping();
  resetLocalTyping();
  showChatFeedback('');
  el.messageList.replaceChildren();
  el.btnScrollBottom.hidden = true;
  el.messageInput.value = '';
  autoResizeInput();
  updateCharCounter();
  setComposerEnabled(false);
}

// --- WebSocket Connection Stability & Auto-Reconnect ---

function clearConnectionTimers() {
  clearInterval(state.heartbeatTimer);
  state.heartbeatTimer = null;
  clearTimeout(state.pongTimer);
  state.pongTimer = null;
}

function cancelReconnect() {
  clearTimeout(state.reconnectTimer);
  state.reconnectTimer = null;
  state.reconnectAttempts = 0;
}

function startClientHeartbeat(ws) {
  clearConnectionTimers();
  state.heartbeatTimer = setInterval(() => {
    if (state.ws !== ws || ws.readyState !== WebSocket.OPEN) {
      clearConnectionTimers();
      return;
    }
    sendJson({ type: 'ping' });
    clearTimeout(state.pongTimer);
    state.pongTimer = setTimeout(() => {
      if (state.ws === ws && ws.readyState === WebSocket.OPEN) {
        ws.close(4000, 'Heartbeat timeout');
      }
    }, PONG_TIMEOUT_MS);
  }, HEARTBEAT_INTERVAL_MS);
}

function sendJson(payload) {
  if (state.ws && state.ws.readyState === WebSocket.OPEN) {
    try {
      state.ws.send(JSON.stringify(payload));
      return true;
    } catch {
      return false;
    }
  }
  return false;
}

function scheduleWaitingReconnect() {
  if (state.phase !== 'waiting') return;

  if (state.reconnectAttempts >= MAX_RECONNECT_ATTEMPTS) {
    cancelReconnect();
    wipeConversation();
    setView('landing');
    disarmSkip();
    showLandingError('Could not reconnect to the server. Try starting again.');
    return;
  }

  state.reconnectAttempts += 1;
  setWaitingCopy(true);

  const baseDelay = Math.min(10_000, 800 * (2 ** (state.reconnectAttempts - 1)));
  const jitter = Math.floor(Math.random() * 300);
  clearTimeout(state.reconnectTimer);
  state.reconnectTimer = setTimeout(() => {
    state.reconnectTimer = null;
    if (state.phase === 'waiting') {
      openSocketAndJoin({ isReconnect: true });
    }
  }, baseDelay + jitter);
}

function openSocketAndJoin({ isReconnect = false } = {}) {
  if (!isCryptoSupported()) {
    el.insecureBanner.hidden = false;
    return;
  }

  showLandingError('');
  if (!isReconnect) {
    cancelReconnect();
    wipeConversation();
  }

  if (state.ws && state.ws.readyState === WebSocket.OPEN) {
    setWaitingCopy(false);
    setView('waiting');
    sendJson({ type: 'join' });
    return;
  }

  closeSocket(true);
  state.intentionalClose = false;
  setWaitingCopy(isReconnect);
  setView('waiting');

  const wsProto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
  const wsUrl = `${wsProto}//${window.location.host}/ws${getSafeCountryQuery()}`;
  const ws = new WebSocket(wsUrl);
  state.ws = ws;

  ws.addEventListener('open', () => {
    if (state.ws !== ws) return;
    cancelReconnect();
    setWaitingCopy(false);
    startClientHeartbeat(ws);
    sendJson({ type: 'join' });
  });

  ws.addEventListener('message', (event) => {
    if (state.ws !== ws || typeof event.data !== 'string') return;
    handleServerMessage(event.data);
  });

  ws.addEventListener('close', (event) => {
    if (state.ws !== ws) return;
    state.ws = null;
    clearConnectionTimers();

    const wasIntentional = state.intentionalClose;
    state.intentionalClose = false;
    if (wasIntentional) return;

    if (event.code === 1008 || event.code === 1003) {
      cancelReconnect();
      wipeConversation();
      setView('landing');
      disarmSkip();
      showLandingError('Connection closed by server. Wait a moment before trying again.');
      return;
    }

    if (state.phase === 'waiting') {
      scheduleWaitingReconnect();
      return;
    }

    if (state.phase === 'chatting') {
      state.crypto.destroy();
      state.pendingEncryptedMessages = [];
      clearReplyTarget();
      closeOpenActionsRow();
      hidePeerTyping();
      resetLocalTyping();
      setComposerEnabled(false);
      setView('ended');
      disarmSkip();
      updateRpsScoreboard();
      setEncryptionIndicator('ended', 'Connection interrupted');
      appendEndedCard('Connection interrupted. Nothing was saved.');
      notifyTab('leave');
      return;
    }

    if (state.phase === 'ended') {
      return;
    }

    wipeConversation();
    setView('landing');
    disarmSkip();
    showLandingError('Connection lost. Start chatting again to reconnect.');
  });

  ws.addEventListener('error', () => {
    // Close event handles transition consistently
  });
}

function connectAndJoin() {
  unlockAudio();
  openSocketAndJoin({ isReconnect: false });
}

function closeSocket(intentional = true) {
  state.intentionalClose = intentional;
  clearConnectionTimers();
  if (state.ws) {
    const ws = state.ws;
    state.ws = null;
    if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) {
      ws.close(1000, 'Left');
    }
  }
}

function requestNextStranger() {
  unlockAudio();
  clearTabAlert();
  cancelReconnect();
  wipeConversation();
  disarmSkip();
  setWaitingCopy(false);
  setView('waiting');
  if (state.ws && state.ws.readyState === WebSocket.OPEN) {
    sendJson({ type: 'skip' });
  } else {
    openSocketAndJoin({ isReconnect: false });
  }
}

function leaveToLanding() {
  cancelReconnect();
  clearTabAlert();
  if (state.ws && state.ws.readyState === WebSocket.OPEN) {
    sendJson({ type: 'leave' });
  }
  closeSocket(true);
  wipeConversation();
  setView('landing');
  disarmSkip();
}

// --- Protocol Handling ---

async function handleServerMessage(raw) {
  let msg;
  try {
    msg = JSON.parse(raw);
  } catch {
    return;
  }

  if (!msg || typeof msg.type !== 'string') return;

  switch (msg.type) {
    case 'pong':
      clearTimeout(state.pongTimer);
      state.pongTimer = null;
      break;

    case 'hello':
      updateSelfCountry(msg.country);
      break;

    case 'waiting':
      wipeConversation();
      setWaitingCopy(false);
      setView('waiting');
      disarmSkip();
      break;

    case 'idle':
      wipeConversation();
      setView('landing');
      disarmSkip();
      break;

    case 'matched':
      await handleMatched(msg);
      break;

    case 'key':
      await handlePeerKey(msg);
      break;

    case 'msg':
      await handleEncryptedMessage(msg);
      break;

    case 'typing':
      if (state.phase === 'chatting' && state.crypto.isReady()) {
        if (msg.active) showPeerTyping();
        else hidePeerTyping();
      }
      break;

    case 'partner_left':
      handlePartnerLeft();
      break;

    case 'rate_limited': {
      const waitSec = typeof msg.retryAfterMs === 'number'
        ? Math.max(1, Math.ceil(msg.retryAfterMs / 1000))
        : 2;
      showChatFeedback(`Slow down — wait ${waitSec}s before trying again.`, waitSec * 1000 + 800);
      break;
    }
  }
}

async function handleMatched(msg) {
  wipeConversation();
  state.myRole = msg.role === 'a' ? 'a' : 'b';
  state.peerCountry = msg.peerCountry || { code: 'XX', name: 'Unknown location' };
  renderCountryStamp(el.peerCountryFlag, el.peerCountryName, state.peerCountry);

  el.peerCountryStamp.classList.remove('is-fresh');
  void el.peerCountryStamp.offsetWidth;
  el.peerCountryStamp.classList.add('is-fresh');

  setView('chatting');
  disarmSkip();
  syncTranslateButton();
  setEncryptionIndicator('pending', 'Securing...');
  setComposerEnabled(false);

  const locationPhrase = state.peerCountry.code !== 'XX'
    ? `Connected with someone in ${state.peerCountry.name}.`
    : 'Connected with someone from an unknown location.';
  appendSystemEvent(locationPhrase);

  notifyTab('match');
  playChime('match');

  try {
    const localPublicKeyBase64 = await state.crypto.beginSession({
      role: msg.role,
      saltBase64: msg.salt,
    });
    if (state.phase !== 'chatting') return;
    sendJson({ type: 'key', pub: localPublicKeyBase64 });
  } catch (err) {
    if (err?.message === 'Session superseded' || state.phase !== 'chatting') return;
    showChatFeedback('Could not start encryption. Finding someone else...');
    requestNextStranger();
  }
}

async function handlePeerKey(msg) {
  if (state.phase !== 'chatting' || typeof msg.pub !== 'string') return;

  try {
    await state.crypto.completeHandshake(msg.pub);
    if (state.phase !== 'chatting' || !state.crypto.isReady()) return;
    setEncryptionIndicator('secure', 'End-to-end encrypted');
    setComposerEnabled(true);
    refreshTranslationAvailability();

    const queued = state.pendingEncryptedMessages;
    state.pendingEncryptedMessages = [];
    for (const queuedMsg of queued) {
      await handleEncryptedMessage(queuedMsg);
    }
  } catch (err) {
    if (err?.message === 'Session superseded' || state.phase !== 'chatting') return;
    showChatFeedback('Encryption handshake failed. Finding someone else...');
    requestNextStranger();
  }
}

function parseDecryptedPayload(decrypted, seq) {
  if (decrypted.startsWith('{')) {
    try {
      const parsed = JSON.parse(decrypted);
      if (parsed && typeof parsed === 'object' && typeof parsed.k === 'string') {
        return parsed;
      }
    } catch {
      // Fall through to plain text compatibility
    }
  }
  return { k: 'text', id: `p-${seq}`, text: decrypted };
}

async function handleEncryptedMessage(msg) {
  if (state.phase !== 'chatting') return;

  if (!state.crypto.isReady()) {
    if (state.pendingEncryptedMessages.length < 10) {
      state.pendingEncryptedMessages.push(msg);
    }
    return;
  }

  try {
    const decrypted = await state.crypto.decryptText(msg);
    const payload = parseDecryptedPayload(decrypted, msg.seq);

    if (payload.k === 'text') {
      const safeText = sanitizePlainText(payload.text).trim();
      if (!safeText) return;
      const msgId =
        typeof payload.id === 'string' && /^[a-z0-9_-]{1,24}$/i.test(payload.id)
          ? payload.id
          : `p-${msg.seq}`;
      const replyTo =
        payload.replyTo && typeof payload.replyTo === 'object'
          ? {
              id: typeof payload.replyTo.id === 'string' ? payload.replyTo.id : null,
              snippet: sanitizePlainText(payload.replyTo.snippet, MAX_QUOTE_SNIPPET).trim(),
            }
          : null;

      hidePeerTyping();
      appendMessage({ id: msgId, sender: 'peer', text: safeText, replyTo });
      notifyTab('message');
      playChime('message');
      return;
    }

    if (payload.k === 'react') {
      handleIncomingReaction(payload);
      return;
    }

    if (payload.k === 'rps_invite' || payload.k === 'rps_commit' || payload.k === 'rps_reveal') {
      await handleIncomingRps(payload);
    }
  } catch {
    showChatFeedback('Ignored an unreadable message.');
  }
}

function handlePartnerLeft() {
  if (state.phase !== 'chatting') return;
  state.crypto.destroy();
  state.pendingEncryptedMessages = [];
  clearReplyTarget();
  closeOpenActionsRow();
  hidePeerTyping();
  resetLocalTyping();
  setComposerEnabled(false);
  setView('ended');
  disarmSkip();
  updateRpsScoreboard();
  setEncryptionIndicator('ended', 'Disconnected');
  appendEndedCard('Stranger left. Nothing was saved.');
  notifyTab('leave');
  playChime('leave');
}

async function handleSendMessage(event) {
  event.preventDefault();
  if (state.phase !== 'chatting' || !state.crypto.isReady()) return;

  const text = sanitizePlainText(el.messageInput.value).trim();
  if (!text) return;

  if (text.toLowerCase() === '/rps') {
    el.messageInput.value = '';
    autoResizeInput();
    updateCharCounter();
    await startRpsRound();
    return;
  }

  if (state.isTyping) {
    resetLocalTyping();
    sendJson({ type: 'typing', active: false });
  }

  state.localMsgCounter += 1;
  const msgId = `${state.myRole || 'm'}-${state.localMsgCounter}`;
  const replyTo = state.replyTarget
    ? { id: state.replyTarget.id, snippet: state.replyTarget.snippet }
    : null;

  const envelope = { k: 'text', id: msgId, text };
  if (replyTo) envelope.replyTo = replyTo;

  const sent = await sendEncryptedEnvelope(envelope);
  if (!sent) {
    showChatFeedback('Could not send message.');
    return;
  }

  appendMessage({ id: msgId, sender: 'self', text, replyTo });
  clearReplyTarget();
  el.messageInput.value = '';
  autoResizeInput();
  updateCharCounter();
  el.messageInput.focus({ preventScroll: true });
}

function handleSkipAction() {
  if (state.phase === 'ended') {
    requestNextStranger();
    return;
  }
  if (state.phase !== 'chatting') return;

  if (!state.skipArmed) {
    armSkip();
  } else {
    requestNextStranger();
  }
}

function handleComposerInput() {
  autoResizeInput();
  updateCharCounter();

  if (state.phase !== 'chatting' || !state.crypto.isReady()) return;

  const hasText = el.messageInput.value.trim().length > 0;
  const now = Date.now();

  if (hasText) {
    if (!state.isTyping || now - state.lastTypingSentAt >= TYPING_THROTTLE_MS) {
      state.isTyping = true;
      state.lastTypingSentAt = now;
      sendJson({ type: 'typing', active: true });
    }
    clearTimeout(state.typingStopTimer);
    state.typingStopTimer = setTimeout(() => {
      if (state.isTyping) {
        state.isTyping = false;
        sendJson({ type: 'typing', active: false });
      }
    }, TYPING_STOP_MS);
  } else if (state.isTyping) {
    resetLocalTyping();
    sendJson({ type: 'typing', active: false });
  }
}

// --- Practical Mobile Viewport & Keyboard Handling ---

function setupMobileViewport() {
  const vv = window.visualViewport;
  if (!vv) return;

  const syncViewportHeight = () => {
    const wasNearBottom = isNearBottom();
    document.documentElement.style.setProperty('--app-height', `${Math.round(vv.height)}px`);
    document.documentElement.style.setProperty('--app-offset-top', `${Math.round(vv.offsetTop)}px`);
    if (wasNearBottom && (state.phase === 'chatting' || state.phase === 'ended')) {
      requestAnimationFrame(scrollToBottom);
    }
  };

  vv.addEventListener('resize', syncViewportHeight);
  vv.addEventListener('scroll', syncViewportHeight);
  window.addEventListener('resize', syncViewportHeight);
  syncViewportHeight();
}

async function loadInitialCountry() {
  try {
    const response = await fetch(`/api/country${getSafeCountryQuery()}`, {
      cache: 'no-store',
      credentials: 'omit',
    });
    if (!response.ok) return;
    const data = await response.json();
    updateSelfCountry(data);
  } catch {
    updateSelfCountry({ code: 'XX', name: 'Unknown location' });
  }
}

function init() {
  if (!isCryptoSupported()) {
    el.insecureBanner.hidden = false;
    el.btnStart.disabled = true;
  }

  for (const flagImg of [el.selfCountryFlag, el.waitCountryFlag, el.peerCountryFlag]) {
    flagImg.addEventListener('error', () => {
      if (flagImg.getAttribute('src') !== '/flags/XX.svg') {
        flagImg.setAttribute('src', '/flags/XX.svg');
      }
    });
  }

  const prefersDark = Boolean(
    window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches
  );
  applyTheme(prefersDark ? 'dark' : 'light');
  applyPalette('amber');

  syncSoundButtons();
  syncTranslateButton();
  setupMobileViewport();
  loadInitialCountry();

  el.btnStart.addEventListener('click', connectAndJoin);
  el.btnCancelWait.addEventListener('click', leaveToLanding);
  el.btnSkip.addEventListener('click', handleSkipAction);
  el.btnLeave.addEventListener('click', leaveToLanding);
  el.btnTranslate.addEventListener('click', toggleTranslate);
  el.btnCancelReply.addEventListener('click', clearReplyTarget);
  el.btnRps.addEventListener('click', startRpsRound);
  el.btnRpsRematch.addEventListener('click', startRpsRound);
  el.btnScrollBottom.addEventListener('click', scrollToBottom);
  el.composerForm.addEventListener('submit', handleSendMessage);
  el.messageInput.addEventListener('input', handleComposerInput);

  for (const btn of el.soundButtons) {
    btn.addEventListener('click', toggleSound);
  }

  for (const btn of el.themeButtons) {
    btn.addEventListener('click', toggleTheme);
  }

  for (const btn of el.paletteSwatches) {
    btn.addEventListener('click', () => {
      applyPalette(btn.dataset.palette, { animate: true });
      setPalettePopoverOpen(false);
    });
  }

  for (const btn of el.paletteTriggers) {
    btn.addEventListener('click', (event) => {
      event.stopPropagation();
      setPalettePopoverOpen(!state.paletteOpen);
    });
  }

  el.messageList.addEventListener('scroll', () => {
    if (isNearBottom()) {
      el.btnScrollBottom.hidden = true;
    }
  });

  el.messageInput.addEventListener('keydown', (event) => {
    if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) {
      event.preventDefault();
      el.composerForm.requestSubmit();
    }
  });

  document.addEventListener('keydown', (event) => {
    if (event.key !== 'Escape') return;
    if (state.paletteOpen) {
      event.preventDefault();
      setPalettePopoverOpen(false);
      return;
    }
    if (state.replyTarget) {
      event.preventDefault();
      clearReplyTarget();
      return;
    }
    if (state.phase === 'chatting' || state.phase === 'ended') {
      event.preventDefault();
      handleSkipAction();
    } else if (state.phase === 'waiting') {
      event.preventDefault();
      leaveToLanding();
    }
  });

  document.addEventListener('click', (event) => {
    if (state.skipArmed && !el.btnSkip.contains(event.target)) {
      disarmSkip();
    }
    if (state.openActionsRow && !state.openActionsRow.contains(event.target)) {
      closeOpenActionsRow();
    }
    if (
      state.paletteOpen &&
      el.paletteDock &&
      !el.paletteDock.contains(event.target) &&
      !el.paletteTriggers.some((b) => b.contains(event.target))
    ) {
      setPalettePopoverOpen(false);
    }
  });

  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) {
      clearTabAlert();
      if (state.phase === 'waiting' && state.reconnectTimer) {
        clearTimeout(state.reconnectTimer);
        state.reconnectTimer = null;
        openSocketAndJoin({ isReconnect: true });
      }
    }
  });

  window.addEventListener('focus', clearTabAlert);

  window.addEventListener('online', () => {
    if (state.phase === 'waiting' && (!state.ws || state.ws.readyState !== WebSocket.OPEN)) {
      cancelReconnect();
      openSocketAndJoin({ isReconnect: true });
    }
  });

  window.addEventListener('dragover', (event) => event.preventDefault());
  window.addEventListener('drop', (event) => event.preventDefault());

  window.addEventListener('pagehide', () => {
    cancelReconnect();
    wipeConversation();
    closeSocket(true);
  });
}

init();
