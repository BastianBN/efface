import { EphemeralChatCrypto, isCryptoSupported } from './crypto.js';

const BASE_TITLE = 'Passby — Ephemeral text chat';
const MAX_MESSAGE_LENGTH = 1000;
const SKIP_CONFIRM_MS = 3500;
const TYPING_STOP_MS = 2400;
const TYPING_THROTTLE_MS = 1800;
const PEER_TYPING_TIMEOUT_MS = 4000;
const HEARTBEAT_INTERVAL_MS = 20_000;
const PONG_TIMEOUT_MS = 7000;
const MAX_RECONNECT_ATTEMPTS = 8;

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

  btnSkip: document.getElementById('btn-skip'),
  btnSkipLabel: document.getElementById('btn-skip-label'),
  btnLeave: document.getElementById('btn-leave'),
  soundButtons: Array.from(document.querySelectorAll('.btn-sound-toggle')),
  themeButtons: Array.from(document.querySelectorAll('.btn-theme-toggle')),

  messageList: document.getElementById('message-list'),
  btnScrollBottom: document.getElementById('btn-scroll-bottom'),
  typingIndicator: document.getElementById('typing-indicator'),
  chatFeedback: document.getElementById('chat-feedback'),

  composerForm: document.getElementById('composer-form'),
  messageInput: document.getElementById('message-input'),
  charCount: document.getElementById('char-count'),
  btnSend: document.getElementById('btn-send'),
};

const state = {
  phase: 'landing', // 'landing' | 'waiting' | 'chatting' | 'ended'
  ws: null,
  crypto: new EphemeralChatCrypto(),
  pendingEncryptedMessages: [],
  selfCountry: { code: 'XX', name: 'Unknown location' },
  peerCountry: { code: 'XX', name: 'Unknown location' },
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

  // Tab alerts, theme & synthesized audio chime (memory-only, zero persistence)
  theme: 'light',
  soundEnabled: true,
  audioCtx: null,
  unreadTabCount: 0,
};

const timeFormatter = new Intl.DateTimeFormat(undefined, {
  hour: '2-digit',
  minute: '2-digit',
});

function sanitizePlainText(value) {
  if (typeof value !== 'string') return '';
  return value
    .replace(/\r\n?/g, '\n')
    .replace(/[\u0000-\u0008\u000B-\u001F\u007F]/g, '')
    .slice(0, MAX_MESSAGE_LENGTH);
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
  const isKnown = country && typeof country.code === 'string' && /^[A-Z]{2}$/.test(country.code) && country.code !== 'XX';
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

function showChatFeedback(text, durationMs = 3500) {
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

// --- Tab Title Alerts & Synthesized Web Audio Chime ---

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
    document.title = 'Matched! — Passby';
  } else if (kind === 'message') {
    state.unreadTabCount += 1;
    document.title = `(${state.unreadTabCount}) New message — Passby`;
  } else if (kind === 'leave') {
    document.title = 'Stranger left — Passby';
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
      playTone(ctx, 523.25, 0, 0.16, 0.06); // C5
      playTone(ctx, 659.25, 0.09, 0.22, 0.065); // E5
    } else if (kind === 'message') {
      playTone(ctx, 587.33, 0, 0.11, 0.045); // D5
    } else if (kind === 'leave' && document.hidden) {
      playTone(ctx, 440, 0, 0.14, 0.035); // A4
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

function toggleTheme() {
  applyTheme(state.theme === 'dark' ? 'light' : 'dark');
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
  for (const flagImg of [el.selfCountryFlag, el.waitCountryFlag, el.peerCountryFlag]) {
    flagImg.addEventListener('error', () => {
      if (flagImg.getAttribute('src') !== '/flags/XX.svg') {
        flagImg.setAttribute('src', '/flags/XX.svg');
      }
    });
  }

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

function appendMessage(sender, text) {
  const shouldStick = sender === 'self' || isNearBottom();

  const row = document.createElement('div');
  row.className = `msg-row ${sender === 'self' ? 'is-self' : 'is-peer'}`;

  const bubble = document.createElement('div');
  bubble.className = 'msg-bubble';
  // Strictly plain text rendering via textContent — never innerHTML
  bubble.textContent = text;

  const time = document.createElement('span');
  time.className = 'msg-time';
  time.textContent = timeFormatter.format(new Date());

  row.appendChild(bubble);
  row.appendChild(time);
  el.messageList.appendChild(row);

  if (shouldStick) {
    scrollToBottom();
  } else {
    el.btnScrollBottom.hidden = false;
  }
}

/**
 * Destroy all in-memory conversation state, DOM messages, and cryptographic keys.
 */
function wipeConversation() {
  state.crypto.destroy();
  state.pendingEncryptedMessages = [];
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
        // Detect dead half-open mobile/Wi-Fi TCP connections promptly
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

    // Server explicitly closed for abuse/policy violation: return to landing cleanly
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
      hidePeerTyping();
      resetLocalTyping();
      setComposerEnabled(false);
      setView('ended');
      disarmSkip();
      setEncryptionIndicator('ended', 'Connection interrupted');
      appendEndedCard('Connection interrupted. Nothing was saved.');
      notifyTab('leave');
      return;
    }

    // In 'ended' phase, stay quietly on screen; clicking Find next stranger reconnects seamlessly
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
  state.peerCountry = msg.peerCountry || { code: 'XX', name: 'Unknown location' };
  renderCountryStamp(el.peerCountryFlag, el.peerCountryName, state.peerCountry);

  el.peerCountryStamp.classList.remove('is-fresh');
  void el.peerCountryStamp.offsetWidth;
  el.peerCountryStamp.classList.add('is-fresh');

  setView('chatting');
  disarmSkip();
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
    const safeText = sanitizePlainText(decrypted).trim();
    if (!safeText) return;
    hidePeerTyping();
    appendMessage('peer', safeText);
    notifyTab('message');
    playChime('message');
  } catch {
    showChatFeedback('Ignored an unreadable message.');
  }
}

function handlePartnerLeft() {
  if (state.phase !== 'chatting') return;
  state.crypto.destroy();
  state.pendingEncryptedMessages = [];
  hidePeerTyping();
  resetLocalTyping();
  setComposerEnabled(false);
  setView('ended');
  disarmSkip();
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

  if (state.isTyping) {
    resetLocalTyping();
    sendJson({ type: 'typing', active: false });
  }

  try {
    const encrypted = await state.crypto.encryptText(text);
    const sent = sendJson({
      type: 'msg',
      seq: encrypted.seq,
      iv: encrypted.iv,
      ct: encrypted.ct,
    });
    if (!sent) {
      showChatFeedback('Could not send message.');
      return;
    }
    appendMessage('self', text);
    el.messageInput.value = '';
    autoResizeInput();
    updateCharCounter();
    el.messageInput.focus({ preventScroll: true });
  } catch {
    showChatFeedback('Message could not be encrypted.');
  }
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
    if (window.scrollY !== 0) {
      window.scrollTo(0, 0);
    }
    if (wasNearBottom && (state.phase === 'chatting' || state.phase === 'ended')) {
      requestAnimationFrame(scrollToBottom);
    }
  };

  vv.addEventListener('resize', syncViewportHeight);
  vv.addEventListener('scroll', syncViewportHeight);
  syncViewportHeight();
}

async function loadInitialCountry() {
  try {
    const response = await fetch(`/api/country${getSafeCountryQuery()}`, {
      cache: 'no-store',
      credentials: 'omit',
    });
    if (!response.ok) return;
    const country = await response.json();
    updateSelfCountry(country);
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

  // Default to system color preference (in-memory only, zero storage), toggleable anytime
  const prefersDark = Boolean(window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches);
  applyTheme(prefersDark ? 'dark' : 'light');

  syncSoundButtons();
  setupMobileViewport();
  loadInitialCountry();

  el.btnStart.addEventListener('click', connectAndJoin);
  el.btnCancelWait.addEventListener('click', leaveToLanding);
  el.btnSkip.addEventListener('click', handleSkipAction);
  el.btnLeave.addEventListener('click', leaveToLanding);
  el.btnScrollBottom.addEventListener('click', scrollToBottom);
  el.composerForm.addEventListener('submit', handleSendMessage);
  el.messageInput.addEventListener('input', handleComposerInput);

  for (const btn of el.soundButtons) {
    btn.addEventListener('click', toggleSound);
  }

  for (const btn of el.themeButtons) {
    btn.addEventListener('click', toggleTheme);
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
  });

  // Restore tab title and nudge pending reconnects when user returns to the tab or regains network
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

  // Enforce text-only experience: ignore file/image drops anywhere on the page
  window.addEventListener('dragover', (event) => event.preventDefault());
  window.addEventListener('drop', (event) => event.preventDefault());

  // Wipe volatile state cleanly when closing or leaving the page
  window.addEventListener('pagehide', () => {
    cancelReconnect();
    wipeConversation();
    closeSocket(true);
  });
}

init();
