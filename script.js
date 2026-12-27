/* =============================================================
   ROLEPLAY CHAT APP — script.js
   All logic: IndexedDB, API calls, UI rendering, event handling
   ============================================================= */

'use strict';

// ─────────────────────────────────────────────
// MAINTENANCE MODE
// To enable: set MAINTENANCE to true and set MAINTENANCE_SINCE to
// new Date().toISOString() — then push to GitHub.
// To disable: set MAINTENANCE back to false and push again.
// ─────────────────────────────────────────────
const MAINTENANCE       = false;
const MAINTENANCE_SINCE = null; // e.g. '2026-03-14T18:00:00Z'

if (MAINTENANCE) {
  document.documentElement.classList.remove('has-intro');
  const intro = document.getElementById('world-intro');
  if (intro) intro.hidden = true;
  document.getElementById('maintenance-screen').style.display = 'flex';
  document.body.style.overflow = 'hidden';

  const since = MAINTENANCE_SINCE ? new Date(MAINTENANCE_SINCE) : new Date();
  const timerEl = document.getElementById('maintenance-timer');

  function updateTimer() {
    const diff = Math.floor((Date.now() - since) / 1000);
    const h = String(Math.floor(diff / 3600)).padStart(2, '0');
    const m = String(Math.floor((diff % 3600) / 60)).padStart(2, '0');
    const s = String(diff % 60).padStart(2, '0');
    timerEl.textContent = `${h}:${m}:${s}`;
  }
  updateTimer();
  setInterval(updateTimer, 1000);

  // Stop the rest of the app from loading
  throw new Error('Maintenance mode active.');
}

// ─────────────────────────────────────────────
// INDEXEDDB
// ─────────────────────────────────────────────
const DB_NAME    = 'roleplay-app';
const DB_VERSION = 2;
let db = null;

function openDB() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);

    req.onupgradeneeded = (e) => {
      const d = e.target.result;
      if (!d.objectStoreNames.contains('characters')) {
        d.createObjectStore('characters', { keyPath: 'id' });
      }
      if (!d.objectStoreNames.contains('chats')) {
        d.createObjectStore('chats', { keyPath: 'id' });
      }
      if (!d.objectStoreNames.contains('settings')) {
        d.createObjectStore('settings', { keyPath: 'id' });
      }
      // Rosie's own transcript. Kept out of characters/chats so a refresh
      // can restore it without touching those stores.
      if (!d.objectStoreNames.contains('rosie')) {
        d.createObjectStore('rosie', { keyPath: 'id' });
      }
    };

    req.onsuccess  = (e) => resolve(e.target.result);
    req.onerror    = (e) => reject(e.target.error);
  });
}

function dbGet(store, key) {
  return new Promise((resolve, reject) => {
    const tx  = db.transaction(store, 'readonly');
    const req = tx.objectStore(store).get(key);
    req.onsuccess = () => resolve(req.result);
    req.onerror   = () => reject(req.error);
  });
}

function dbGetAll(store) {
  return new Promise((resolve, reject) => {
    const tx  = db.transaction(store, 'readonly');
    const req = tx.objectStore(store).getAll();
    req.onsuccess = () => resolve(req.result);
    req.onerror   = () => reject(req.error);
  });
}

function dbWrite(stores, write) {
  return new Promise((resolve, reject) => {
    const tx = db.transaction(stores, 'readwrite');
    let failure;
    const abort = error => {
      failure = error;
      tx.abort();
    };

    tx.oncomplete = () => {
      if (tx.objectStoreNames.contains('characters') || tx.objectStoreNames.contains('chats')) {
        scheduleLocalSnapshot();
      }
      resolve();
    };
    tx.onabort = () => reject(failure || tx.error || new Error('The database write was canceled.'));
    try {
      write(tx, abort);
    } catch (error) {
      abort(error);
    }
  });
}

function dbPut(store, value) {
  return dbWrite(store, tx => tx.objectStore(store).put(value));
}

async function createChatIfMissing(character) {
  let chat;
  await dbWrite(['characters', 'chats'], (tx, abort) => {
    const store = tx.objectStore('chats');
    const existing = store.get(character.id);
    existing.onsuccess = () => {
      chat = existing.result;
      if (chat) return;
      const saved = tx.objectStore('characters').get(character.id);
      saved.onsuccess = () => {
        if (!saved.result) {
          abort(new Error('This character is no longer available.'));
          return;
        }
        const opening = saved.result.openingMessage;
        chat = {
          id: character.id,
          messages: opening ? [{ role: 'assistant', content: opening, timestamp: Date.now() }] : [],
        };
        store.add(chat);
      };
    };
  });
  return chat;
}

async function persistChatMessages(chat, messages, patch = null) {
  await dbWrite('chats', (tx, abort) => {
    const store = tx.objectStore('chats');
    const request = store.get(chat.id);
    request.onsuccess = () => {
      const saved = request.result;
      if (!saved || JSON.stringify(saved.messages) !== JSON.stringify(chat.messages)) {
        abort(new Error('This chat changed in another tab. Reopen it before trying again.'));
        return;
      }
      const next = { ...saved, messages };
      if (patch) Object.assign(next, patch);
      store.put(next);
    };
  });

  chat.messages = messages;
  if (patch) Object.assign(chat, patch);
  chatCounts?.set(chat.id, messages.filter(msg => msg.role === 'assistant').length);
  noteChatActivity(chat.id, messages);
  characterOrderStale = true;
  updateCharacterCounts();
}

// ─────────────────────────────────────────────
// APP STATE
// ─────────────────────────────────────────────
let characters   = [];   // all characters from DB
let settings     = {};   // API key, model, temperature, persona
let currentChar  = null; // character object currently in chat
let currentChat  = null; // { id, messages: [] }
let busyChat = null;
let deletingCharacterId = null;
let streamingRow = null;
let chatNavigation = 0;
// Unsent chat text per character, kept in localStorage so it survives a
// reload or the phone browser dropping the tab.
const CHAT_DRAFTS_KEY = 'rp-chat-drafts';
const chatDrafts = new Map((() => {
  try {
    const saved = JSON.parse(localStorage.getItem(CHAT_DRAFTS_KEY) || '[]');
    return Array.isArray(saved) ? saved : [];
  } catch { return []; }
})());
function setChatDraft(charId, text) {
  if (text) chatDrafts.set(charId, text);
  else chatDrafts.delete(charId);
  try { localStorage.setItem(CHAT_DRAFTS_KEY, JSON.stringify([...chatDrafts])); } catch { /* storage full — keep in memory */ }
}
let editMsgIndex = null; // index of message being edited
let profileCharId   = null;  // char shown in profile modal
let profileUsePersona = true;
let profileTrigger = null;
let chatUsePersona  = true;  // whether to inject user persona into system prompt

// ─────────────────────────────────────────────
// UTILITY
// ─────────────────────────────────────────────
function generateId() {
  return Date.now().toString(36) + Math.random().toString(36).slice(2);
}

function escapeHtml(str) {
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

// Text of an HTML snippet. DOMParser does not run scripts, unlike innerHTML.
function htmlToText(html) {
  const doc = new DOMParser().parseFromString(String(html ?? ''), 'text/html');
  return (doc.body.textContent || '').replace(/<<[^>]*>>/g, '').replace(/\s+/g, ' ').trim();
}

function safeImageSrc(value) {
  if (typeof value !== 'string' || !value) return '';
  const compact = value.replace(/\s+/g, '');
  if (/^data:image\/[a-z0-9.+-]+;base64,[a-z0-9+/]+={0,2}$/i.test(compact)) return compact;
  try {
    const url = new URL(value);
    if ((url.protocol === 'https:' || url.protocol === 'http:') && !url.username && !url.password) return url.href;
  } catch { /* not a URL */ }
  return '';
}

// Chat backgrounds are data URLs from the file picker. Anything else is
// refused so a backup cannot break out of the CSS url().
function safeCssImage(value) {
  const src = safeImageSrc(value);
  if (!src.startsWith('data:image/')) return '';
  return `url("${src}")`;
}

function formatTime(ts) {
  const d = new Date(ts);
  return d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
}

function initials(name) {
  return (name || '?').trim().charAt(0).toUpperCase();
}

// Replace {{char}} / {{user}} placeholders with actual names
function fillPlaceholders(text, character = currentChar, userName = settings.persona?.name || 'User') {
  if (!text) return text;
  const charName = character?.name || 'Character';
  return text.replace(/\{\{(char|user)\}\}/gi, (_, role) => role.toLowerCase() === 'char' ? charName : userName);
}

// Render message text into an element, embedding any image URLs as <img> tags
function renderMessageContent(text, el) {
  el.innerHTML = '';
  const userName = chatUsePersona ? settings.persona?.name || 'User' : 'User';
  const filled = fillPlaceholders(text, currentChar, userName) || '';
  // Match markdown images ![alt](url) OR bare image URLs
  const imgRe = /!\[([^\]]*)\]\((https?:\/\/[^)\s]+)\)|https?:\/\/\S+\.(?:jpg|jpeg|png|gif|webp)(?:[?#]\S*)?/gi;
  let last = 0, match;
  while ((match = imgRe.exec(filled)) !== null) {
    if (match.index > last) appendWithDialogue(el, filled.slice(last, match.index));
    const url = match[2] || match[0];
    const safe = safeImageSrc(url);
    if (!safe) {
      appendWithDialogue(el, match[0]);
      last = match.index + match[0].length;
      continue;
    }
    const img = document.createElement('img');
    img.src = safe;
    img.alt = match[1] || '';
    img.className = 'msg-inline-img';
    img.onerror = () => img.style.display = 'none';
    el.appendChild(img);
    last = match.index + match[0].length;
  }
  if (last < filled.length) appendWithDialogue(el, filled.slice(last));
}

// Append text to element: *actions* in italics and **emphasis** in bold
// (asterisks hidden), with quoted dialogue bolded inside either. Display only;
// the stored message keeps its asterisks.
function appendWithDialogue(el, text) {
  const actionRe = /\*\*([^*\n]+)\*\*|\*([^*\n]+)\*/g;
  let last = 0, match;
  while ((match = actionRe.exec(text)) !== null) {
    if (match.index > last) appendDialogue(el, text.slice(last, match.index));
    const styled = document.createElement(match[1] !== undefined ? 'strong' : 'em');
    appendDialogue(styled, match[1] ?? match[2]);
    el.appendChild(styled);
    last = match.index + match[0].length;
  }
  if (last < text.length) appendDialogue(el, text.slice(last));
}

// Append text to element, bolding quoted dialogue ("..." or \u201C...\u201D)
function appendDialogue(el, text) {
  const dialogueRe = /"([^"]+)"|\u201C([^\u201D]+)\u201D/g;
  let last = 0, match;
  while ((match = dialogueRe.exec(text)) !== null) {
    if (match.index > last) el.appendChild(document.createTextNode(text.slice(last, match.index)));
    const bold = document.createElement('strong');
    bold.textContent = `\u201C${match[1] ?? match[2]}\u201D`;
    el.appendChild(bold);
    last = match.index + match[0].length;
  }
  if (last < text.length) el.appendChild(document.createTextNode(text.slice(last)));
}

function readFileAsBase64(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload  = () => resolve(reader.result);
    reader.onerror = reject;
    reader.readAsDataURL(file);
  });
}

// Resize + compress any image (File or URL blob) to max 256x256 JPEG before storing
function compressImageToBase64(source) {
  return new Promise((resolve) => {
    const img = new Image();
    img.onload = () => {
      try {
        const MAX = 256;
        let w = img.naturalWidth  || MAX;
        let h = img.naturalHeight || MAX;
        if (w > MAX || h > MAX) {
          if (w > h) { h = Math.round(h * MAX / w); w = MAX; }
          else       { w = Math.round(w * MAX / h); h = MAX; }
        }
        const canvas = document.createElement('canvas');
        canvas.width  = w;
        canvas.height = h;
        canvas.getContext('2d').drawImage(img, 0, 0, w, h);
        resolve(canvas.toDataURL('image/jpeg', 0.82));
      } catch { resolve(null); }
    };
    img.onerror = () => resolve(null);
    if (source instanceof File) {
      const reader = new FileReader();
      reader.onload = (e) => { img.src = e.target.result; };
      reader.onerror = () => resolve(null);
      reader.readAsDataURL(source);
    } else if (typeof source === 'string' && source) {
      // Cross-origin images taint the canvas unless this is set before src.
      if (/^https?:/i.test(source)) img.crossOrigin = 'anonymous';
      img.src = source;
    } else {
      resolve(null);
    }
  });
}

// ─────────────────────────────────────────────
// TOAST NOTIFICATIONS
// ─────────────────────────────────────────────
let toastContainer = null;

function toast(msg, type = '', duration = 3000) {
  if (!toastContainer) {
    toastContainer = document.createElement('div');
    toastContainer.id = 'toast-container';
    document.body.appendChild(toastContainer);
  }
  const el = document.createElement('div');
  el.className = 'toast ' + type;
  el.textContent = msg;
  toastContainer.appendChild(el);
  requestAnimationFrame(() => {
    requestAnimationFrame(() => el.classList.add('show'));
  });
  setTimeout(() => {
    el.classList.remove('show');
    setTimeout(() => el.remove(), 250);
  }, duration);
}

// Turn raw API/network errors into something a human can act on.
// Pass the provider whenever one was being called, so the message names it.
function friendlyError(err, provider) {
  const raw = (err && err.message ? err.message : String(err)) || '';
  if (err?.friendly) return raw; // already written for people (My GPU, providerError)
  const name = PROVIDER_NAMES[provider] || '';
  const m = raw.toLowerCase();
  if (err?.name === 'AbortError' || m.includes('abort'))
    return `The connection to ${name || 'the AI provider'} was interrupted before a reply arrived. Try again; if it repeats, note whether it happens immediately or after about 60 seconds.`;
  if (/failed to fetch|fetch failed|network ?error|load failed|connection was lost|input stream|\bcors\b/.test(m))
    return name ? `Couldn't reach ${name}. Check your internet connection and try again.` : 'Network error — check your internet connection and try again.';
  if (/\b401\b|unauthorized|invalid key|api key not valid/.test(m))
    return name ? `${name} rejected your API key. Check it in Settings.` : 'API key rejected — double-check your key in Settings.';
  if (/\b403\b|forbidden|user location|permission/.test(m))
    return `Blocked by ${name || 'the provider'} (key restriction or region). Check your provider/account settings.`;
  if (/\b429\b|\brate.?limit|\bquota\b|too many requests/.test(m))
    return name ? `${name} got too many requests. Wait a moment and try again.` : 'Rate limited. Wait a moment and try again.';
  if (/no endpoints|\b404\b|not found|does not exist/.test(m))
    return name ? `${name} doesn't have that model for your key. Pick a different model in Settings.` : "That model isn't available on your key — pick a different model in Settings.";
  if (/too large|context length|maximum context|\b413\b/.test(m))
    return `The chat got too long for ${name ? `this ${name} model` : 'this model'} — clear or shorten it, then try again.`;
  if (/\b50[0234]\b|overloaded|unavailable/.test(m))
    return `${name || 'The AI provider'} is having a moment (server error). Try again shortly.`;
  if (!raw) return 'Something went wrong.';
  return name && !raw.includes(name) ? `${name}: ${raw}` : raw;
}

// ─────────────────────────────────────────────
// CONFIRM DIALOG
// ─────────────────────────────────────────────
function confirm(message) {
  return new Promise((resolve) => {
    const backdrop = document.getElementById('confirm-backdrop');
    const msg      = document.getElementById('confirm-message');
    const ok       = document.getElementById('btn-confirm-ok');
    const cancel   = document.getElementById('btn-confirm-cancel');

    if (backdrop.classList.contains('open')) {
      resolve(false);
      return;
    }

    const trigger = document.activeElement;
    msg.textContent = message;
    backdrop.classList.add('open');
    syncPageInert();
    cancel.focus({ preventScroll: true });

    function cleanup(result) {
      backdrop.classList.remove('open');
      syncPageInert();
      ok.removeEventListener('click', onOk);
      cancel.removeEventListener('click', onCancel);
      trigger?.focus({ preventScroll: true });
      resolve(result);
    }

    const onOk     = () => cleanup(true);
    const onCancel = () => cleanup(false);

    ok.addEventListener('click', onOk);
    cancel.addEventListener('click', onCancel);
  });
}

// ─────────────────────────────────────────────
// SCREEN NAVIGATION
// ─────────────────────────────────────────────
function showScreen(id) {
  document.querySelectorAll('.screen').forEach(screen => {
    screen.classList.toggle('active', screen.id === id);
  });
  syncPageInert();
  syncSkyMotion();
}

// Keep the page behind a modal out of the tab order. Settings already did
// this; the other dialogs did not.
function syncPageInert() {
  const blocking = document.documentElement.classList.contains('has-intro')
    || !!document.querySelector('.modal-backdrop.open, #gaycheck-overlay.show, .avatar-overlay')
    || !!document.getElementById('settings-panel')?.classList.contains('open');
  document.querySelectorAll('.screen').forEach(screen => {
    screen.inert = !screen.classList.contains('active') || blocking;
  });
}

function focusableIn(root) {
  if (!root) return [];
  return [...root.querySelectorAll('a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])')]
    .filter(el => !el.closest('[hidden]') && el.getClientRects().length > 0);
}

function topDialog() {
  const avatar = document.querySelector('.avatar-overlay');
  if (avatar) return avatar;
  const layers = [
    ['gaycheck-overlay', 'show'],
    ['confirm-backdrop', 'open'],
    ['vibe-modal-backdrop', 'open'],
    ['import-review-backdrop', 'open'],
    ['import-desc-backdrop', 'open'],
    ['edit-msg-backdrop', 'open'],
    ['new-char-choice-backdrop', 'open'],
    ['char-modal-backdrop', 'open'],
    ['browse-backdrop', 'open'],
    ['char-profile-backdrop', 'open'],
    ['settings-panel', 'open'],
    ['rosie-panel', 'open'],
    ['char-sheet', 'open'],
  ];
  for (const [id, className] of layers) {
    const el = document.getElementById(id);
    if (el?.classList.contains(className)) return el;
  }
  return null;
}

const dialogTriggers = new Map();
function rememberTrigger(id) {
  const active = document.activeElement;
  if (active instanceof HTMLElement && active !== document.body) dialogTriggers.set(id, active);
}
function restoreTrigger(id) {
  const trigger = dialogTriggers.get(id);
  dialogTriggers.delete(id);
  if (trigger && document.contains(trigger)) trigger.focus({ preventScroll: true });
}

// ─────────────────────────────────────────────
// INTRO
// Once per browser session (sessionStorage intro-seen), and only on the phone
// layout (max-width: 600px). A reload in the same tab skips it. The head
// script adds has-intro only when that flag is absent and the viewport is
// narrow, so a skipped load — and every desktop load — never paints the
// overlay. If sessionStorage throws, a phone still plays the intro.
// Skip with the button, Escape, Enter, Space, or a tap on the backdrop.
// The title flight is one FLIP transform (translate and scale together) via the
// Web Animations API: the same element glides on a short curve into #app-title
// and crossfades onto it. One quint ease-out covers the whole flight.
// prefers-reduced-motion fades instead. The glide does not pass the header.
// Timing and colors: #world-intro in style.css.
// ─────────────────────────────────────────────
const INTRO_SEEN_KEY = 'intro-seen';
const INTRO_LOCK = '.settings-panel, #rosie-panel, #gaycheck-overlay, .modal-backdrop:not(#confirm-backdrop)';
let introState = 'off';

function markIntroSeen() {
  try { sessionStorage.setItem(INTRO_SEEN_KEY, '1'); } catch (e) {}
}

function wait(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function readIntroFlightMs(intro) {
  const raw = intro ? getComputedStyle(intro).getPropertyValue('--intro-flight-ms') : '';
  const ms = parseFloat(raw);
  return Number.isFinite(ms) && ms >= 0 ? ms : 1000;
}

// One curve from the intro seat to the header. Samples are only the path.
// Timing is a single ease on the animation, so the glide cannot restart mid-flight.
// Along stays in 0..1, so the title cannot hop past the header.
function introFlightFrames(dx, dy, scale) {
  const len = Math.hypot(dx, dy) || 1;
  let nx = -dy / len;
  let ny = dx / len;
  if (nx < 0) { nx = -nx; ny = -ny; }
  const bow = Math.min(32, len * 0.075);
  const n = (v) => Math.round(v * 100) / 100;
  const steps = 24;
  const frames = [];
  for (let i = 0; i <= steps; i++) {
    const along = i / steps;
    const bowAmt = Math.sin(along * Math.PI) * bow;
    frames.push({
      offset: along,
      transform: `translate3d(${n(dx * along + nx * bowAmt)}px, ${n(dy * along + ny * bowAmt)}px, 0) scale(${n(1 + (scale - 1) * along)})`,
    });
  }
  return frames;
}

function paintIntroGradient(title) {
  const text = title?.querySelector('.intro-title-text');
  if (!text) return;
  const width = text.getBoundingClientRect().width;
  if (width < 2) return;
  text.querySelectorAll('.intro-letter').forEach(letter => {
    letter.style.backgroundSize = width + 'px 100%';
    letter.style.backgroundPosition = (-letter.offsetLeft) + 'px 50%';
  });
}

function abortIntro() {
  introState = 'done';
  document.removeEventListener('keydown', onIntroKey);
  document.removeEventListener('focusin', guardIntroFocus);
  document.getElementById('world-intro')?.removeEventListener('click', onIntroClick);
  document.documentElement.classList.remove('has-intro');
  const intro = document.getElementById('world-intro');
  if (intro) intro.hidden = true;
  const headerTitle = document.getElementById('app-title');
  if (headerTitle) {
    headerTitle.style.visibility = '';
    headerTitle.style.opacity = '';
    headerTitle.removeAttribute('aria-hidden');
  }
  document.querySelectorAll(INTRO_LOCK).forEach(el => { el.inert = false; });
  syncPageInert();
}

function startWorldIntro() {
  const intro = document.getElementById('world-intro');
  const enterBtn = document.getElementById('intro-enter');
  const headerTitle = document.getElementById('app-title');
  const phone = window.matchMedia('(max-width: 600px)').matches;
  if (!phone || !intro || !enterBtn || !headerTitle || !document.documentElement.classList.contains('has-intro')) {
    abortIntro();
    return;
  }
  markIntroSeen();
  introState = 'playing';
  headerTitle.setAttribute('aria-hidden', 'true');
  document.querySelectorAll(INTRO_LOCK).forEach(el => { el.inert = true; });
  syncPageInert();
  document.fonts?.load('700 16px Inter')?.catch(() => {});
  intro.addEventListener('click', onIntroClick);
  document.addEventListener('keydown', onIntroKey);
  document.addEventListener('focusin', guardIntroFocus);
  intro.classList.add('intro-quiet-focus');
  const revealFocus = () => intro.classList.remove('intro-quiet-focus');
  intro.addEventListener('keydown', revealFocus, { once: true });
  enterBtn.focus({ preventScroll: true });
  const paint = () => paintIntroGradient(document.getElementById('intro-title'));
  paint();
  document.fonts?.ready?.then(() => {
    if (introState === 'playing') paint();
  }).catch(() => {});
}

function onIntroClick() {
  dismissIntro();
}

function onIntroKey(event) {
  if (introState !== 'playing') return;
  if (topDialog()) return;
  const enterBtn = document.getElementById('intro-enter');
  const intro = document.getElementById('world-intro');
  if (event.key === 'Escape' || ((event.key === 'Enter' || event.key === ' ') && event.target !== enterBtn)) {
    event.preventDefault();
    dismissIntro();
    return;
  }
  if (event.key !== 'Tab' || !intro) return;
  const items = focusableIn(intro);
  if (!items.length) {
    event.preventDefault();
    return;
  }
  const first = items[0];
  const last = items[items.length - 1];
  const inside = intro.contains(document.activeElement);
  if (event.shiftKey && (!inside || document.activeElement === first)) {
    event.preventDefault();
    last.focus();
  } else if (!event.shiftKey && (!inside || document.activeElement === last)) {
    event.preventDefault();
    first.focus();
  }
}

function guardIntroFocus(event) {
  if (introState !== 'playing') return;
  const intro = document.getElementById('world-intro');
  if (intro?.contains(event.target)) return;
  if (event.target instanceof Element && event.target.closest('#confirm-backdrop')) return;
  document.getElementById('intro-enter')?.focus({ preventScroll: true });
}

function dismissIntro() {
  if (introState !== 'playing') return;
  markIntroSeen();
  introState = 'leaving';
  document.getElementById('world-intro')?.classList.add('is-leaving');
  runDismiss().catch(error => {
    console.error(error);
    finishIntro();
  });
}

async function introFontReady() {
  if (!document.fonts?.ready) return;
  await Promise.race([document.fonts.ready.catch(() => {}), wait(250)]);
}

async function runDismiss() {
  const intro = document.getElementById('world-intro');
  const title = document.getElementById('intro-title');
  const headerTitle = document.getElementById('app-title');
  const reduce = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  const flightMs = reduce ? 180 : readIntroFlightMs(intro);

  if (!intro || !title || !headerTitle || reduce || typeof title.animate !== 'function') {
    if (headerTitle) headerTitle.style.visibility = 'visible';
    if (intro?.animate) {
      const fade = intro.animate(
        [{ opacity: 1 }, { opacity: 0 }],
        { duration: flightMs, easing: 'cubic-bezier(0.4, 0, 0.2, 1)', fill: 'forwards' }
      );
      await Promise.race([fade.finished.catch(() => {}), wait(flightMs + 60)]);
    }
    finishIntro();
    return;
  }

  const glow = title.querySelector('.intro-title-glow');
  const glowFrom = glow ? getComputedStyle(glow).opacity : '0';

  title.classList.add('is-settled');
  if (typeof title.getAnimations === 'function') {
    let running = [];
    try { running = title.getAnimations({ subtree: true }); }
    catch (e) { running = title.getAnimations(); }
    running.forEach(animation => animation.cancel());
  }
  void title.offsetWidth;
  await introFontReady();
  if (introState === 'done') return;

  paintIntroGradient(title);

  const first = title.getBoundingClientRect();
  const last = headerTitle.getBoundingClientRect();
  const firstSize = parseFloat(getComputedStyle(title).fontSize);
  const lastSize = parseFloat(getComputedStyle(headerTitle).fontSize);
  if (first.width < 2 || last.width < 2 || !firstSize || !lastSize) {
    if (headerTitle) headerTitle.style.visibility = 'visible';
    finishIntro();
    return;
  }

  const scale = lastSize / firstSize;
  const dx = last.left - first.left;
  const dy = (last.top + last.height / 2) - (first.top + first.height / 2);

  const titleMargin = getComputedStyle(title).marginBottom;
  const holder = document.createElement('div');
  holder.setAttribute('aria-hidden', 'true');
  holder.style.width = first.width + 'px';
  holder.style.height = first.height + 'px';
  holder.style.margin = '0 0 ' + titleMargin + ' 0';
  holder.style.flexShrink = '0';
  title.parentNode.insertBefore(holder, title);

  title.style.position = 'fixed';
  title.style.left = first.left + 'px';
  title.style.top = first.top + 'px';
  title.style.width = first.width + 'px';
  title.style.margin = '0';
  title.style.zIndex = '860';
  title.style.pointerEvents = 'none';
  title.style.transformOrigin = '0% 50%';
  title.style.willChange = 'transform';
  document.body.appendChild(title);

  const veilEase = 'cubic-bezier(0.33, 0, 0.2, 1)';
  const fadeVeil = (selector, duration) => {
    intro.querySelectorAll(selector).forEach(el => {
      const from = getComputedStyle(el).opacity;
      el.animate(
        [{ opacity: from }, { opacity: 0 }],
        { duration, easing: veilEase, fill: 'forwards' }
      );
    });
  };
  fadeVeil('.intro-mark, .intro-enter, .intro-hint', Math.round(flightMs * 0.38));
  fadeVeil('.intro-backdrop, .intro-shimmer, .intro-glow', Math.round(flightMs * 0.5));
  const curtain = { duration: flightMs, easing: 'cubic-bezier(0.65, 0, 0.25, 1)', fill: 'forwards' };
  intro.querySelector('.intro-curtain-top')?.animate(
    [{ transform: 'translate3d(0, 0, 0)' }, { transform: 'translate3d(0, -100%, 0)' }],
    curtain
  );
  intro.querySelector('.intro-curtain-bottom')?.animate(
    [{ transform: 'translate3d(0, 0, 0)' }, { transform: 'translate3d(0, 100%, 0)' }],
    curtain
  );
  glow?.animate(
    [{ opacity: glowFrom }, { opacity: 0 }],
    { duration: Math.min(520, flightMs), easing: veilEase, fill: 'forwards' }
  );

  const flight = title.animate(introFlightFrames(dx, dy, scale), {
    duration: flightMs,
    easing: 'cubic-bezier(0.22, 1, 0.36, 1)',
    fill: 'forwards',
  });

  const handoffMs = Math.round(flightMs * 0.12);
  await Promise.race([flight.finished.catch(() => {}), wait(Math.max(0, flightMs - handoffMs))]);
  if (introState === 'done') {
    title.style.willChange = '';
    return;
  }

  const crossEase = 'cubic-bezier(0.4, 0, 0.2, 1)';
  headerTitle.style.visibility = 'visible';
  headerTitle.style.opacity = '0';
  const headerFade = headerTitle.animate(
    [{ opacity: 0 }, { opacity: 1 }],
    { duration: handoffMs, easing: crossEase, fill: 'forwards' }
  );
  const cross = title.animate(
    [{ opacity: 1 }, { opacity: 0 }],
    { duration: handoffMs, easing: crossEase, fill: 'forwards' }
  );
  await Promise.race([
    Promise.all([
      flight.finished.catch(() => {}),
      cross.finished.catch(() => {}),
      headerFade.finished.catch(() => {}),
    ]),
    wait(handoffMs + 80),
  ]);

  headerTitle.style.opacity = '';
  headerFade.cancel();
  title.style.willChange = '';
  if (introState === 'done') return;
  finishIntro();
}

function finishIntro() {
  if (introState === 'done') return;
  introState = 'done';
  document.removeEventListener('keydown', onIntroKey);
  document.removeEventListener('focusin', guardIntroFocus);
  const intro = document.getElementById('world-intro');
  intro?.removeEventListener('click', onIntroClick);
  document.getElementById('intro-title')?.remove();
  document.documentElement.classList.remove('has-intro');
  const headerTitle = document.getElementById('app-title');
  if (headerTitle) {
    headerTitle.style.visibility = '';
    headerTitle.style.opacity = '';
    headerTitle.removeAttribute('aria-hidden');
  }
  if (intro) intro.hidden = true;
  document.querySelectorAll(INTRO_LOCK).forEach(el => { el.inert = false; });
  syncPageInert();
  if (document.getElementById('confirm-backdrop')?.classList.contains('open')) return;
  if (document.getElementById('chat-screen')?.classList.contains('active')) {
    document.getElementById('btn-back')?.focus({ preventScroll: true });
    return;
  }
  headerTitle?.focus({ preventScroll: true });
}

// ─────────────────────────────────────────────
// SETTINGS PANEL
// ─────────────────────────────────────────────
let settingsTrigger = null;
let formProvider = 'deepseek';
let formApiKeys = {};
let formAvatar = null;

function openSettings() {
  const panel = document.getElementById('settings-panel');
  if (panel.classList.contains('open')) return;
  settingsTrigger = document.activeElement;
  populateSettingsForm();
  panel.classList.add('open');
  syncMyGpuControl(document.getElementById('provider-select').value);
  document.getElementById('settings-overlay').classList.add('visible');
  syncPageInert();
  document.getElementById('btn-close-settings').focus({ preventScroll: true });
}

function closeSettings() {
  const panel = document.getElementById('settings-panel');
  if (!panel.classList.contains('open')) return;
  if (autoSaveTimer !== null) void saveSettings({ silent: true });
  panel.classList.remove('open');
  clearTimeout(myGpuPollTimer);
  myGpuPollTimer = null;
  document.getElementById('settings-overlay').classList.remove('visible');
  syncPageInert();
  settingsTrigger?.focus({ preventScroll: true });
  settingsTrigger = null;
}

// Provider configs
const PROVIDERS = {
  groq:       { label: 'Groq API Key', placeholder: 'gsk_…', endpoint: 'https://api.groq.com/openai/v1/chat/completions' },
  google:     { label: 'Google AI Studio Key', placeholder: 'AIza… (free tier on Hydrogen and Flash-Lite)', endpoint: 'https://generativelanguage.googleapis.com/v1beta/openai/chat/completions' },
  deepseek:   { label: 'DeepSeek API Key', placeholder: 'sk-…',     endpoint: 'https://api.deepseek.com/v1/chat/completions' },
  openrouter: { label: 'OpenRouter API Key', placeholder: 'sk-or-…', endpoint: 'https://openrouter.ai/api/v1/chat/completions' },
  zai:        { label: 'Z.ai API Key', placeholder: 'Z.ai key', endpoint: 'https://api.z.ai/api/paas/v4/chat/completions' },
  // NVIDIA sends no CORS headers, so getEndpoint() routes this one through the Worker.
  nvidia:     { label: 'NVIDIA API Key', placeholder: 'nvapi-…', endpoint: 'https://integrate.api.nvidia.com/v1/chat/completions', viaWorker: true },
  // The rented GPU from the owner's PC. The "key" here is the pairing code; the
  // real address and API key come from the Worker, decrypted on this device.
  mygpu:      { label: 'Pairing code (from "Pair GPU" on your PC)', placeholder: 'gpu1-…', endpoint: '', myGpu: true },
};

// Short names for error messages.
const PROVIDER_NAMES = {
  groq: 'Groq', google: 'Google', deepseek: 'DeepSeek', openrouter: 'OpenRouter',
  zai: 'Z.ai', nvidia: 'NVIDIA', mygpu: 'My GPU',
};

// Ids checked against each provider's docs / model list on 16 Dec 2026.
// DeepSeek's API only accepts deepseek-flash (served by V4.1-Flash-1214)
// and deepseek-v4-pro. deepseek-chat and deepseek-reasoner were retired.
const PROVIDER_MODELS = {
  groq:       ['openai/gpt-oss-120b', 'openai/gpt-oss-20b'],
  google:     ['gemini-4-hydrogen', 'gemini-3.5-flash-lite', 'gemini-4-neon', 'gemini-4-carbon'],
  deepseek:   ['deepseek-flash', 'deepseek-v4-pro'],
  openrouter: [
    'z-ai/glm-5.3',
    'deepseek/deepseek-v4.1-flash-1017',
    'moonshotai/kimi-k3.1-pro',
  ],
  zai: ['glm-5.3', 'glm-5.3-flash', 'glm-5.4'],
  nvidia: ['moonshotai/kimi-k3.1-pro', 'z-ai/glm-5.3-flash'],
  mygpu: ['rented-gpu/cydonia-24b-v4.3'],
};

// Previously offered ids that the provider no longer serves. A saved pick
// from this list falls back to the provider default, with a notice. Anything
// else missing from the dropdown is a custom id and is left alone.
const RETIRED_MODELS = {
  deepseek: ['deepseek-chat', 'deepseek-reasoner'],
  nvidia: ['deepseek-ai/deepseek-v4.1-flash'], // NVIDIA ended it on 16 Nov 2026
  google: ['gemini-2.0-flash', 'gemini-2.0-flash-lite'],
  groq: [],
  openrouter: [
    'google/gemini-2.0-flash-exp:free',
    'google/gemini-2.0-flash-001',
    'anthropic/claude-3.5-haiku',
    'openai/gpt-4o-mini',
    'deepseek/deepseek-chat-v3-0324',
    'deepseek/deepseek-r1',
    'deepseek/deepseek-chat',
    'anthropic/claude-opus-5.5',
  ],
};

const ROSIE_MODEL = 'z-ai/glm-5.3';
const ROSIE_FALLBACK_MODEL = 'deepseek/deepseek-v4.1-flash-1017';

// OpenRouter `reasoning` support, from GET /api/v1/models on 16 Dec 2026.
// DeepSeek's own API uses `thinking` instead; both current DeepSeek models support it.
const OPENROUTER_REASONING = {
  'deepseek/deepseek-v4.1-flash-1017': { canDisable: true, onEffort: 'low' },
  'moonshotai/kimi-k3.1-pro':          { canDisable: true, onEffort: 'low' },
  'z-ai/glm-5.3':                      { mandatory: true, onEffort: 'low' },
};

function getDefaultModel(provider = settings.provider || 'deepseek') {
  return PROVIDER_MODELS[provider]?.[0] || PROVIDER_MODELS.deepseek[0];
}

function reasoningInfo(provider, model) {
  if (provider === 'deepseek') return { kind: 'deepseek', canDisable: true };
  if (provider === 'zai') return { kind: 'zai', mandatory: true, onEffort: 'low' };
  if (provider === 'openrouter') return OPENROUTER_REASONING[model] || null;
  if (provider === 'nvidia') {
    if (PROVIDER_MODELS.nvidia.includes(model)) return { kind: 'nvidia', mandatory: true, onEffort: 'low' };
    // Custom ids from other makers may reject the thinking switch, so only DeepSeek gets it.
    return /^deepseek-ai\//i.test(model || '') ? { kind: 'nvidia', canDisable: true } : null;
  }
  return null;
}

// Hide chain-of-thought. OpenRouter puts it in delta.reasoning / reasoning_details;
// some providers also wrap it in <think> tags inside the visible text.
function createVisibleStream() {
  let hold = '';
  let hiding = false;
  const openTags = ['<think>', '<thinking>', '<reasoning>'];
  const closeTags = ['</think>', '</thinking>', '</reasoning>'];
  const tail = Math.max(...openTags.map(tag => tag.length), ...closeTags.map(tag => tag.length));

  function consume(input, flush) {
    hold += input;
    let out = '';
    for (;;) {
      const lower = hold.toLowerCase();
      if (hiding) {
        let end = -1;
        let len = 0;
        for (const tag of closeTags) {
          const at = lower.indexOf(tag);
          if (at !== -1 && (end === -1 || at < end)) { end = at; len = tag.length; }
        }
        if (end === -1) {
          if (!flush && hold.length > tail) hold = hold.slice(-tail);
          else if (flush) hold = '';
          return out;
        }
        hold = hold.slice(end + len);
        hiding = false;
        continue;
      }
      let start = -1;
      let len = 0;
      for (const tag of openTags) {
        const at = lower.indexOf(tag);
        if (at !== -1 && (start === -1 || at < start)) { start = at; len = tag.length; }
      }
      if (start === -1) {
        if (!flush) {
          const lt = hold.lastIndexOf('<');
          if (lt !== -1 && hold.length - lt < tail) {
            out += hold.slice(0, lt);
            hold = hold.slice(lt);
            return out;
          }
        }
        out += hold;
        hold = '';
        return out;
      }
      out += hold.slice(0, start);
      hold = hold.slice(start + len);
      hiding = true;
    }
  }

  return {
    push: chunk => consume(String(chunk ?? ''), false),
    flush: () => consume('', true),
  };
}

// Chat-reply sampling for My GPU. The Cydonia-24B-v4.3 model card gives no
// sampler numbers, so these are our own picks from llama.cpp's documented
// options for the pinned build (b11870). That build rejects a negative
// dry_penalty_last_n. DRY breaks up loops, so the plain repeat penalty is off.
const MY_GPU_SAMPLING = {
  min_p: 0.05,
  top_p: 1,
  top_k: 0,
  repeat_penalty: 1,
  dry_multiplier: 0.8,
  dry_base: 1.75,
  dry_allowed_length: 2,
  dry_penalty_last_n: 4096,
};
const DEFAULT_TEMPERATURE = 0.6;
const MY_GPU_TEMPERATURE = 0.8; // used while the slider is still on the site default

function applyMyGpuChatOptions(body) {
  Object.assign(body, MY_GPU_SAMPLING, { cache_prompt: true });
  if ((settings.temperature ?? DEFAULT_TEMPERATURE) === DEFAULT_TEMPERATURE) body.temperature = MY_GPU_TEMPERATURE;
}

function applyReasoning(body, provider, model, enabled) {
  const info = reasoningInfo(provider, model);
  // The rented GPU has a 32K context shared by the prompt and the reply.
  if (provider === 'mygpu') body.max_tokens ??= 2048;
  if (provider === 'nvidia') {
    // NVIDIA cuts some models off at 1,024 tokens, thinking included, unless told otherwise.
    body.max_tokens ??= info ? 16384 : 4096;
    // Its Kimi endpoint takes no temperature and refuses fields it does not list.
    if (model === 'moonshotai/kimi-k3.1-pro') delete body.temperature;
  }
  if (!info) return;
  if (provider === 'zai') {
    body.thinking = { type: 'enabled' };
    body.reasoning_effort = 'low';
    return;
  }
  if (provider === 'deepseek') {
    const on = !!enabled;
    body.thinking = { type: on ? 'enabled' : 'disabled' };
    if (on) body.reasoning_effort = 'high';
    return;
  }
  if (provider === 'nvidia' && info.mandatory) {
    body.reasoning_effort = info.onEffort;
    return;
  }
  if (provider === 'nvidia') {
    // Same choices as DeepSeek direct, in the format NVIDIA's servers read.
    body.chat_template_kwargs = enabled ? { thinking: true, reasoning_effort: 'high' } : { thinking: false };
    return;
  }
  if (info.mandatory) {
    body.reasoning = { effort: info.onEffort || 'low', exclude: true };
    return;
  }
  body.reasoning = enabled
    ? { enabled: true, effort: info.onEffort || 'low', exclude: true }
    : { enabled: false, effort: 'none', exclude: true };
}

function isRetiredModel(provider, model) {
  return !!model && (RETIRED_MODELS[provider] || []).includes(model);
}

// Friendly labels for the model dropdown
const MODEL_LABELS = {
  'openai/gpt-oss-120b':                 'GPT-OSS 120B — reasoning, ~500 tps',
  'openai/gpt-oss-20b':                  'GPT-OSS 20B — fastest, ~1000 tps',
  'gemini-4-hydrogen':                   'Gemini 4 Hydrogen — free tier',
  'gemini-3.5-flash-lite':               'Gemini 3.5 Flash-Lite — free, cheapest',
  'gemini-4-neon':                       'Gemini 4 Neon — faster, paid',
  'gemini-4-carbon':                     'Gemini 4 Carbon — strongest, paid',
  'deepseek-flash':                      'DeepSeek V4.1 Flash — latest (recommended)',
  'deepseek-v4-pro':                     'DeepSeek V4 Pro — smarter, pricier',
  'deepseek/deepseek-v4.1-flash-1017':   'DeepSeek V4.1 Flash (Oct 17) — cheap OpenRouter fallback',
  'z-ai/glm-5.3':                        'GLM 5.3 — primary OpenRouter model',
  'glm-5.3':                             'GLM 5.3',
  'glm-5.3-flash':                       'GLM 5.3 Flash',
  'glm-5.4':                             'GLM 5.4',
  'moonshotai/kimi-k3.1-pro':            'Kimi K3.1 Pro — premium, expensive',
  'rented-gpu/cydonia-24b-v4.3':         'Cydonia 24B v4.3 — your rented GPU, 32K context',
};

// Kimi's usual label talks about OpenRouter pricing, so NVIDIA gets its own.
const NVIDIA_MODEL_LABELS = {
  'moonshotai/kimi-k3.1-pro': 'Kimi K3.1 Pro — strongest (recommended)',
  'z-ai/glm-5.3-flash':       'GLM 5.3 Flash — lighter, faster',
};

function modelLabel(model, provider) {
  return (provider === 'nvidia' && NVIDIA_MODEL_LABELS[model]) || MODEL_LABELS[model] || model;
}

function getEndpoint(provider = settings.provider || 'deepseek') {
  const cfg = PROVIDERS[provider] || PROVIDERS.deepseek;
  if (cfg.myGpu) return WORKER_BASE; // the real address is looked up per request (chatTarget)
  return cfg.viaWorker ? `${WORKER_BASE}?url=${encodeURIComponent(cfg.endpoint)}` : cfg.endpoint;
}

// ── My GPU ──────────────────────────────────────────────────────────────
// Start GPU on the owner's PC stores the GPU's HTTPS address and API key in the
// Worker, encrypted (AES-256-GCM) with a key derived from the pairing code.
// Here it is fetched for each request and decrypted on this device; the
// pairing code never leaves the device. 404 from the Worker = the GPU is off.
const MY_GPU_SALT = 'kimi-bridge-gpu-v1';
const MY_GPU_AAD = 'my-gpu-v1';
const MY_GPU_CODE = /^gpu1-[A-Za-z0-9_-]{43}$/;
const MY_GPU_OFF = 'Your GPU is off. On your PC, double-click "Start GPU", wait until it says Ready, then send again.';
const MY_GPU_BAD_CODE = 'The My GPU pairing code does not match your PC. In Settings, enter the code that "Pair GPU" on your PC shows.';
const MY_GPU_UNREACHABLE = 'Could not reach your GPU. It may have just stopped by itself; start it again on your PC.';
let myGpuKeyCache = { code: '', key: null };

function friendlyFailure(message) {
  const error = new Error(message);
  error.friendly = true;
  return error;
}

function base64UrlBytes(value) {
  let s = String(value).replace(/-/g, '+').replace(/_/g, '/');
  while (s.length % 4) s += '=';
  return Uint8Array.from(atob(s), c => c.charCodeAt(0));
}

async function myGpuKey(code) {
  if (myGpuKeyCache.code === code && myGpuKeyCache.key) return myGpuKeyCache.key;
  const enc = new TextEncoder();
  const ikm = await crypto.subtle.importKey('raw', base64UrlBytes(code.slice(5)), 'HKDF', false, ['deriveKey']);
  const key = await crypto.subtle.deriveKey(
    { name: 'HKDF', hash: 'SHA-256', salt: enc.encode(MY_GPU_SALT), info: enc.encode('enc') },
    ikm, { name: 'AES-GCM', length: 256 }, false, ['decrypt'],
  );
  myGpuKeyCache = { code, key };
  return key;
}

async function myGpuTarget(code) {
  code = String(code || '').trim();
  if (!MY_GPU_CODE.test(code)) throw friendlyFailure(MY_GPU_BAD_CODE);
  let response;
  try {
    response = await fetch(`${WORKER_BASE}?kv=gpu`, { cache: 'no-store' });
  } catch {
    throw friendlyFailure('Could not check whether your GPU is on (network error). Try again.');
  }
  if (response.status === 404) throw friendlyFailure(MY_GPU_OFF);
  if (!response.ok) throw friendlyFailure(`Could not check whether your GPU is on (HTTP ${response.status}). Try again.`);
  const record = await response.json().catch(() => null);
  if (!record || !(Number(record.exp) * 1000 > Date.now())) throw friendlyFailure(MY_GPU_OFF);
  let info;
  try {
    const plain = await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv: base64UrlBytes(record.iv), additionalData: new TextEncoder().encode(MY_GPU_AAD) },
      await myGpuKey(code), base64UrlBytes(record.ct),
    );
    info = JSON.parse(new TextDecoder().decode(plain));
  } catch {
    throw friendlyFailure(MY_GPU_BAD_CODE);
  }
  let url;
  try { url = new URL(info.url); } catch { throw friendlyFailure(MY_GPU_BAD_CODE); }
  if (url.protocol !== 'https:' || typeof info.key !== 'string' || !info.key) throw friendlyFailure(MY_GPU_BAD_CODE);
  if (!(Number(info.exp) * 1000 > Date.now())) throw friendlyFailure(MY_GPU_OFF);
  return { endpoint: `${url.origin}/v1/chat/completions`, apiKey: info.key, myGpu: true };
}

// ── My GPU: Start / Stop from the site ──────────────────────────────────
// Every request to the Worker's ?gpu=control is signed (HMAC-SHA256, key
// derived from the pairing code) and carries a fresh time and nonce, so it
// cannot be reused. The Worker rents/stops through Vast with its own keys.
let myGpuControlKeyCache = { code: '', key: null };
let myGpuPollTimer = null;
let myGpuBusy = false;
let myGpuStopProblem = ''; // a failed Stop: stays in Settings until the GPU is off
let myGpuStopTarget = null; // its address, when Vast.ai says "gone" but it still answers

async function myGpuControlKey(code) {
  if (myGpuControlKeyCache.code === code && myGpuControlKeyCache.key) return myGpuControlKeyCache.key;
  const enc = new TextEncoder();
  const ikm = await crypto.subtle.importKey('raw', base64UrlBytes(code.slice(5)), 'HKDF', false, ['deriveKey']);
  const key = await crypto.subtle.deriveKey(
    { name: 'HKDF', hash: 'SHA-256', salt: enc.encode(MY_GPU_SALT), info: enc.encode('control') },
    ikm, { name: 'HMAC', hash: 'SHA-256', length: 256 }, false, ['sign'],
  );
  myGpuControlKeyCache = { code, key };
  return key;
}

function myGpuPairingCode() {
  const field = document.getElementById('api-key');
  if (document.getElementById('provider-select')?.value === 'mygpu' && field?.value.trim()) return field.value.trim();
  return String(settings.apiKeys?.mygpu || (settings.provider === 'mygpu' ? settings.apiKey : '') || '').trim();
}

async function myGpuControl(action, extra = {}) {
  const code = myGpuPairingCode();
  if (!MY_GPU_CODE.test(code)) throw friendlyFailure('Enter your pairing code above first.');
  const nonce = [...crypto.getRandomValues(new Uint8Array(16))].map(b => b.toString(16).padStart(2, '0')).join('');
  const body = JSON.stringify({ action, ts: Math.floor(Date.now() / 1000), nonce, ...extra });
  const sig = await crypto.subtle.sign('HMAC', await myGpuControlKey(code), new TextEncoder().encode(body));
  let response;
  try {
    response = await fetch(`${WORKER_BASE}?gpu=control`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-GPU-Sig': [...new Uint8Array(sig)].map(b => b.toString(16).padStart(2, '0')).join('') },
      body,
      cache: 'no-store',
    });
  } catch {
    const error = friendlyFailure('Network error. Try again.');
    error.noAnswer = true;
    throw error;
  }
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw friendlyFailure(data.error || `The Worker answered HTTP ${response.status}.`);
  return data;
}

const myGpuPrice = dph => `$${Number(dph || 0).toFixed(2)}/hour`;

// " On for 1 h 12 min, about $0.37 so far." from Vast.ai's start time and price.
function myGpuRunText(status) {
  const since = Number(status.since);
  const seconds = Date.now() / 1000 - since;
  if (!since || !(seconds >= 0)) return '';
  const minutes = Math.floor(seconds / 60);
  const time = minutes < 1 ? 'less than a minute'
    : [minutes >= 60 ? `${Math.floor(minutes / 60)} h` : '', minutes % 60 ? `${minutes % 60} min` : ''].filter(Boolean).join(' ');
  const cost = Number(status.dph) > 0 ? `, about $${(seconds / 3600 * status.dph).toFixed(2)} so far` : '';
  return ` On for ${time}${cost}.`;
}

function setMyGpuWarning(text) {
  const el = document.getElementById('mygpu-warning');
  if (!el) return;
  if (el.textContent !== text) el.textContent = text;
  el.hidden = !text;
}

function renderMyGpuStatus(status) {
  const el = document.getElementById('mygpu-status');
  const start = document.getElementById('btn-mygpu-start');
  const stop = document.getElementById('btn-mygpu-stop');
  if (!el) return;
  const state = status?.state || 'off';
  if (state === 'ready') el.textContent = `Ready: ${status.gpu} at ${myGpuPrice(status.dph)}.${myGpuRunText(status)} It stops by itself after 20 minutes without chats.`;
  else if (state === 'starting') el.textContent = `Starting: ${status.gpu || 'GPU'} at ${myGpuPrice(status.dph)}${status.detail ? ` (${status.detail})` : ''}.${myGpuRunText(status)} This takes about 5 to 10 minutes.`;
  else if (state === 'stopping') el.textContent = 'Stopping…';
  else el.textContent = 'Off.';
  if (start) start.disabled = myGpuBusy || state !== 'off';
  if (stop) stop.disabled = myGpuBusy || state === 'off';
}

function myGpuPanelVisible() {
  return document.getElementById('settings-panel')?.classList.contains('open')
    && document.getElementById('provider-select')?.value === 'mygpu';
}

function scheduleMyGpuPoll(state) {
  clearTimeout(myGpuPollTimer);
  myGpuPollTimer = null;
  if (myGpuPanelVisible()) myGpuPollTimer = setTimeout(refreshMyGpuStatus, state === 'starting' || state === 'stopping' ? 10000 : 30000);
}

async function refreshMyGpuStatus() {
  if (!myGpuPanelVisible() || myGpuBusy) return;
  try {
    const status = await myGpuControl('status');
    if (myGpuBusy) return; // Start or Stop was pressed meanwhile
    if ((status.state || 'off') === 'off' && !(myGpuStopTarget && await myGpuStillAnswers(myGpuStopTarget, 1))) {
      myGpuStopProblem = '';
      myGpuStopTarget = null;
    }
    if (myGpuBusy) return;
    renderMyGpuStatus(status);
    setMyGpuWarning(myGpuStopProblem);
    if (myGpuStopProblem) document.getElementById('btn-mygpu-stop').disabled = false;
    scheduleMyGpuPoll(status.state);
  } catch (err) {
    const el = document.getElementById('mygpu-status');
    if (el) el.textContent = err.message;
    scheduleMyGpuPoll('off');
  }
}

function syncMyGpuControl(provider) {
  const group = document.getElementById('mygpu-control');
  if (!group) return;
  group.hidden = provider !== 'mygpu';
  if (group.hidden) { clearTimeout(myGpuPollTimer); myGpuPollTimer = null; return; }
  document.getElementById('mygpu-status').textContent = 'Checking…';
  void refreshMyGpuStatus();
}

async function startMyGpu() {
  if (myGpuBusy) return;
  myGpuBusy = true;
  const el = document.getElementById('mygpu-status');
  renderMyGpuStatus({ state: 'off' });
  el.textContent = 'Checking the price…';
  try {
    const quote = await myGpuControl('quote');
    const ok = await confirm(`Rent ${quote.gpu}${quote.where ? ` (${quote.where})` : ''} at ${myGpuPrice(quote.dph)}? `
      + `Starting costs about $${Number(quote.fee || 0).toFixed(2)} more. It stops by itself after ${quote.idleMinutes} minutes without chats, `
      + `at most ${quote.maxHours} hours. Your Vast balance: $${Number(quote.credit || 0).toFixed(2)}.`);
    if (!ok) { el.textContent = 'Not started.'; return; }
    el.textContent = 'Renting…';
    renderMyGpuStatus(await myGpuControl('start', { offerId: quote.offerId, maxDph: quote.dph }));
  } catch (err) {
    el.textContent = err.message;
  } finally {
    myGpuBusy = false;
    setTimeout(refreshMyGpuStatus, 3000);
  }
}

// Does the GPU itself still answer? One that was just stopped can take a few
// seconds to go quiet, so ask up to three times. Listing models costs nothing.
const MY_GPU_STOP_CHECK_MS = 4000;
async function myGpuStillAnswers(target, tries = 3) {
  for (let i = 0; i < tries; i++) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 8000);
    try {
      const response = await fetch(target.endpoint.replace(/chat\/completions$/, 'models'), {
        headers: { 'Authorization': `Bearer ${target.apiKey}` },
        cache: 'no-store',
        signal: controller.signal,
      });
      if (!response.ok) return false;
    } catch {
      return false;
    } finally {
      clearTimeout(timer);
    }
    if (i < tries - 1) await wait(MY_GPU_STOP_CHECK_MS);
  }
  return true;
}

async function stopMyGpu() {
  if (myGpuBusy) return;
  myGpuBusy = true;
  const el = document.getElementById('mygpu-status');
  const stop = document.getElementById('btn-mygpu-stop');
  el.textContent = 'Stopping…';
  if (stop) stop.disabled = true;
  setMyGpuWarning('');
  let problem = '';
  try {
    // Read the address first: the Worker forgets it on Stop.
    const target = await myGpuTarget(myGpuPairingCode()).catch(() => null) || myGpuStopTarget;
    myGpuStopTarget = null;
    const result = await myGpuControl('stop');
    if (!result.gone) problem = 'Vast.ai still lists the GPU.';
    else if (target && await myGpuStillAnswers(target)) {
      problem = 'Vast.ai says it is gone, but the GPU still answers.';
      myGpuStopTarget = target;
    }
    if (!problem) {
      renderMyGpuStatus(result);
      el.textContent = result.stopped === 0
        ? 'Off. Vast.ai lists no GPU of yours.'
        : 'Stopped. Vast.ai confirms the GPU is gone; nothing is charging.';
    }
  } catch (err) {
    problem = err.noAnswer ? 'The Stop request did not get through to your Worker.' : err.message;
  } finally {
    myGpuBusy = false;
    myGpuStopProblem = problem && `STOP DID NOT WORK. Your GPU may still be on and charging you. ${problem} Press Stop again. If it fails again, stop it from your PC or destroy it on vast.ai.`;
    setMyGpuWarning(myGpuStopProblem);
    if (problem) {
      el.textContent = 'Not stopped.';
      toast('Stop did not work. Your GPU may still be charging you.', 'error', 10000);
    }
    if (stop) stop.disabled = !problem;
    scheduleMyGpuPoll('stopping');
  }
}

// Where a chat request goes. Every provider but My GPU is unchanged.
async function chatTarget(provider, apiKey) {
  if (PROVIDERS[provider]?.myGpu) return myGpuTarget(apiKey);
  return { endpoint: getEndpoint(provider), apiKey };
}

async function fetchChat(target, init) {
  if (!target.myGpu) return fetch(target.endpoint, init);
  let response;
  try {
    response = await fetch(target.endpoint, init);
  } catch (error) {
    if (error?.name === 'AbortError') throw error;
    throw friendlyFailure(MY_GPU_UNREACHABLE);
  }
  if (response.status === 401 || response.status === 403) throw friendlyFailure('Your GPU refused the request. It was probably restarted; send again.');
  if (response.status === 503) throw friendlyFailure('Your GPU is still loading the model. Wait a minute and send again.');
  return response;
}

let warmedAPIOrigin = null;
function warmupAPIConnection() {
  const origin = new URL(getEndpoint()).origin;
  if (origin === warmedAPIOrigin) return;
  document.querySelector('link[data-api-preconnect]')?.remove();
  const link = document.createElement('link');
  link.rel = 'preconnect';
  link.href = origin;
  link.crossOrigin = 'anonymous';
  link.dataset.apiPreconnect = 'true';
  document.head.appendChild(link);
  warmedAPIOrigin = origin;
}

function updateProviderUI(provider) {
  const cfg         = PROVIDERS[provider] || PROVIDERS.deepseek;
  const modelSelect = document.getElementById('model-select');
  const models      = PROVIDER_MODELS[provider] || PROVIDER_MODELS.deepseek;
  const current     = modelSelect.value;

  // Rebuild model options for this provider
  modelSelect.innerHTML = models.map(m => `<option value="${m}">${modelLabel(m, provider)}</option>`).join('')
    + `<option value="custom">Custom…</option>`;

  // Restore selection if still valid
  if (models.includes(current)) modelSelect.value = current;

  document.getElementById('api-key-label').textContent = cfg.label;
  document.getElementById('api-key').placeholder       = cfg.placeholder;
  syncThinkingControl();

  // Vision key only needed on DeepSeek, direct or on NVIDIA; Google/OpenRouter chat
  // keys already power the avatar filter, so hide it for them.
  const visionGroup = document.getElementById('vision-key-group');
  if (visionGroup) visionGroup.style.display = ['deepseek', 'nvidia'].includes(provider) ? '' : 'none';
  syncMyGpuControl(provider);
}

function selectedChatModel() {
  const modelSelect = document.getElementById('model-select');
  if (!modelSelect) return settings.model || getDefaultModel();
  if (modelSelect.value === 'custom') {
    return document.getElementById('custom-model').value.trim() || settings.model || getDefaultModel();
  }
  return modelSelect.value || getDefaultModel();
}

function syncThinkingControl() {
  const group = document.getElementById('thinking-group');
  const input = document.getElementById('thinking-enabled');
  const hint = document.getElementById('thinking-hint');
  const provider = document.getElementById('provider-select')?.value || settings.provider || 'deepseek';
  const info = reasoningInfo(provider, selectedChatModel());
  if (group && input) {
    if (!info) {
      group.style.display = 'none';
    } else {
      group.style.display = '';
      if (info.mandatory) {
        input.checked = true;
        input.disabled = true;
        if (hint) hint.textContent = 'This model always reasons before it replies. The reasoning stays hidden.';
      } else {
        input.disabled = false;
        input.checked = settings.thinkingEnabled ?? false;
        if (hint) hint.textContent = 'Reason before replying. The reasoning stays out of the chat.';
      }
    }
  }
  syncChatThinking();
}

function syncChatThinking() {
  const btn = document.getElementById('btn-chat-thinking');
  if (!btn) return;
  const provider = settings.provider || 'deepseek';
  const model = settings.model || getDefaultModel(provider);
  const info = reasoningInfo(provider, model);
  const label = btn.querySelector('.thinking-pill-label');
  if (!info) {
    btn.hidden = true;
    btn.disabled = false;
    btn.setAttribute('aria-pressed', 'false');
    btn.setAttribute('aria-label', 'Thinking is not available for this model.');
    return;
  }
  const on = !!(info.mandatory || settings.thinkingEnabled);
  btn.hidden = false;
  btn.disabled = !!info.mandatory;
  btn.setAttribute('aria-pressed', on ? 'true' : 'false');
  if (label) label.textContent = on ? 'On' : 'Off';
  btn.setAttribute('aria-label', info.mandatory
    ? 'Thinking is always on for this model. The reasoning stays hidden.'
    : on
      ? 'Thinking on. The next reply reasons first. Activate to turn thinking off.'
      : 'Thinking off. Activate to reason before the next reply.');
}

async function setThinkingEnabled(enabled) {
  const provider = settings.provider || 'deepseek';
  const info = reasoningInfo(provider, settings.model || getDefaultModel(provider));
  if (!info || info.mandatory) return;
  const previous = settings.thinkingEnabled ?? false;
  settings.thinkingEnabled = !!enabled;
  settings.id = settings.id || 'app';
  const box = document.getElementById('thinking-enabled');
  if (box && !box.disabled) box.checked = settings.thinkingEnabled;
  syncChatThinking();
  try {
    await dbPut('settings', settings);
  } catch {
    settings.thinkingEnabled = previous;
    if (box && !box.disabled) box.checked = previous;
    syncChatThinking();
    toast('Could not save the thinking setting.', 'error');
  }
}

function savedOpenRouterKey(source = settings) {
  if ((source.provider || '') === 'openrouter' && (source.apiKey || '').trim()) return source.apiKey.trim();
  if ((source.apiKeys?.openrouter || '').trim()) return source.apiKeys.openrouter.trim();
  return '';
}

// Rosie uses her own provider, model, and key when those are set.
// Recommended (all blank) is GLM 5.3 on OpenRouter if an OpenRouter
// key is already saved, and the roleplay provider/model/key otherwise.
function getRosieConfig(source = settings) {
  const chatProvider = source.provider || 'deepseek';
  const chatModel = source.model || getDefaultModel(chatProvider);
  const chatKey = (source.apiKey || '').trim();
  const rosieProvider = source.rosieProvider || '';
  const rosieModel = source.rosieModel || '';
  const rosieKey = (source.rosieApiKey || '').trim();

  if (!rosieProvider && !rosieModel) {
    const orKey = rosieKey || savedOpenRouterKey(source);
    if (orKey) {
      return { provider: 'openrouter', model: ROSIE_MODEL, apiKey: orKey, endpoint: getEndpoint('openrouter') };
    }
    return { provider: chatProvider, model: chatModel, apiKey: chatKey, endpoint: getEndpoint(chatProvider) };
  }

  const provider = rosieProvider || (rosieModel.includes('/') ? 'openrouter' : chatProvider);
  const model = rosieModel || (
    provider === 'openrouter'
      ? ROSIE_MODEL
      : (provider === chatProvider ? chatModel : getDefaultModel(provider))
  );
  let apiKey = rosieKey;
  if (!apiKey) {
    if (provider === 'openrouter') apiKey = savedOpenRouterKey(source);
    else if (provider === chatProvider) apiKey = chatKey;
    // Another provider's key must never travel through the Worker to NVIDIA,
    // and the My GPU pairing code must never be sent to any provider.
    else apiKey = (source.apiKeys?.[provider] || '').trim() || (provider === 'nvidia' || chatProvider === 'mygpu' ? '' : chatKey);
  }
  return { provider, model, apiKey, endpoint: getEndpoint(provider) };
}

function rosieFallbackConfigs(primary, source = settings) {
  const fallbacks = [];
  if (primary.provider === 'openrouter' && primary.model !== ROSIE_FALLBACK_MODEL && primary.apiKey) {
    fallbacks.push({
      provider: 'openrouter',
      model: ROSIE_FALLBACK_MODEL,
      apiKey: primary.apiKey,
      endpoint: getEndpoint('openrouter'),
    });
  }
  const chatProvider = source.provider || 'deepseek';
  const chatModel = source.model || getDefaultModel(chatProvider);
  const chatKey = (source.apiKey || '').trim();
  if (chatKey && (chatProvider !== primary.provider || chatModel !== primary.model)) {
    fallbacks.push({
      provider: chatProvider,
      model: chatModel,
      apiKey: chatKey,
      endpoint: getEndpoint(chatProvider),
    });
  }
  return fallbacks;
}

function updateRosieModelOptions() {
  const select = document.getElementById('rosie-model-select');
  if (!select) return;
  const current = select.value;
  const provider = document.getElementById('rosie-provider-select').value;
  const models = provider ? (PROVIDER_MODELS[provider] || []) : [];
  const recommended = provider === 'openrouter' ? 'Recommended — GLM 5.3' : 'Recommended';
  select.innerHTML = `<option value="">${escapeHtml(recommended)}</option>`
    + models.map(m => `<option value="${escapeHtml(m)}">${escapeHtml(modelLabel(m, provider))}</option>`).join('')
    + (provider ? '<option value="custom">Custom…</option>' : '');
  if ([...select.options].some(option => option.value === current)) select.value = current;
  else select.value = '';
}

function populateRosieForm() {
  const provider = settings.rosieProvider || '';
  document.getElementById('rosie-provider-select').value = provider;
  document.getElementById('rosie-api-key').value = settings.rosieApiKey || '';
  updateRosieModelOptions();
  const modelSelect = document.getElementById('rosie-model-select');
  const customGroup = document.getElementById('rosie-custom-model-group');
  const customInput = document.getElementById('rosie-custom-model');
  const stored = settings.rosieModel || '';
  const known = [...modelSelect.options].map(option => option.value).filter(value => value && value !== 'custom');
  if (!stored) {
    modelSelect.value = '';
    customGroup.style.display = 'none';
    customInput.value = '';
  } else if (known.includes(stored)) {
    modelSelect.value = stored;
    customGroup.style.display = 'none';
    customInput.value = '';
  } else {
    if (![...modelSelect.options].some(option => option.value === 'custom')) {
      modelSelect.insertAdjacentHTML('beforeend', '<option value="custom">Custom…</option>');
    }
    modelSelect.value = 'custom';
    customInput.value = stored;
    customGroup.style.display = '';
  }
}

function populateSettingsForm() {
  const provider = settings.provider || 'deepseek';
  formProvider = provider;
  formApiKeys = { ...(settings.apiKeys || {}) };
  formAvatar = settings.persona?.avatar || null;
  document.getElementById('provider-select').value     = provider;
  document.getElementById('api-key').value             = settings.apiKey      || '';
  document.getElementById('vision-key').value          = settings.visionKey   || '';
  document.getElementById('temperature').value         = settings.temperature ?? 0.6;
  document.getElementById('temp-display').textContent  = settings.temperature ?? 0.6;
  document.getElementById('persona-name').value        = settings.persona?.name        || '';
  document.getElementById('persona-desc').value        = settings.persona?.description || '';
  document.getElementById('ooc-enabled').checked       = settings.oocEnabled ?? true;
  document.getElementById('dont-play-as-me').checked   = settings.dontPlayAsMe ?? true;
  const historyBudget = document.getElementById('history-budget');
  if (historyBudget) historyBudget.value = settings.historyTokenBudget || 56000;
  const syncKey = document.getElementById('hidden-sync-key');
  if (syncKey) syncKey.value = settings.hiddenSyncKey || '';

  updateProviderUI(provider);

  document.getElementById('thinking-enabled').checked = settings.thinkingEnabled ?? false;

  const modelSelect = document.getElementById('model-select');
  const customGroup = document.getElementById('custom-model-group');
  const customInput = document.getElementById('custom-model');
  const storedModel = settings.model || getDefaultModel(provider);
  const knownModels = Array.from(modelSelect.options).map(o => o.value).filter(v => v !== 'custom');

  if (knownModels.includes(storedModel)) {
    modelSelect.value = storedModel;
    customGroup.style.display = 'none';
  } else {
    modelSelect.value = 'custom';
    customInput.value = storedModel;
    customGroup.style.display = '';
  }
  syncThinkingControl();

  const prev = document.getElementById('user-avatar-preview');
  renderAvatarPreview(prev, settings.persona?.avatar, settings.persona?.name);

  const chatBgBlur = settings.chatBg?.blur ?? 4;
  document.getElementById('chat-bg-blur').value = chatBgBlur;
  document.getElementById('chat-bg-blur-display').textContent = `${chatBgBlur}px`;
  const skySwitch = document.getElementById('starry-sky');
  if (skySwitch) skySwitch.checked = settings.starrySky !== false;
  updateChatBgThumb();
  applyChatBg();
  populateRosieForm();
}

async function saveSettings({ silent = false, close = false } = {}) {
  clearTimeout(autoSaveTimer);
  autoSaveTimer = null;
  const modelSelect = document.getElementById('model-select');
  const model = modelSelect.value === 'custom'
    ? document.getElementById('custom-model').value.trim()
    : modelSelect.value;

  if (!model) { if (!silent) toast('Please enter a model ID.', 'error'); return; }

  const rosieModelSelect = document.getElementById('rosie-model-select');
  const rosieModel = rosieModelSelect.value === 'custom'
    ? document.getElementById('rosie-custom-model').value.trim()
    : rosieModelSelect.value;
  if (rosieModelSelect.value === 'custom' && !rosieModel) {
    if (!silent) toast('Enter a model ID for Rosie, or pick Recommended.', 'error');
    return;
  }

  const curProvider = document.getElementById('provider-select').value;
  const curKey      = document.getElementById('api-key').value.trim();
  // Remember a key per provider so switching providers never loses one
  formApiKeys[curProvider] = curKey;

  const previousPersona = settings.persona;
  let hiddenSyncKey = document.getElementById('hidden-sync-key')?.value.trim() || '';
  if (hiddenSyncKey === LEAKED_KV_SECRET) {
    hiddenSyncKey = '';
    const syncField = document.getElementById('hidden-sync-key');
    if (syncField) syncField.value = '';
    toast('That sync key was published in the site source. Create a new one in Cloudflare.', 'error', 6000);
  }
  settings = {
    ...settings,
    id:          'app',
    provider:    curProvider,
    apiKey:      curKey,
    apiKeys:     { ...formApiKeys },
    visionKey:   document.getElementById('vision-key').value.trim(),
    hiddenSyncKey,
    model,
    thinkingEnabled: document.getElementById('thinking-enabled').checked,
    temperature: parseFloat(document.getElementById('temperature').value),
    historyTokenBudget: readHistoryBudget(),
    oocEnabled:  document.getElementById('ooc-enabled').checked,
    dontPlayAsMe: document.getElementById('dont-play-as-me').checked,
    rosieProvider: document.getElementById('rosie-provider-select').value,
    rosieModel,
    rosieApiKey: document.getElementById('rosie-api-key').value.trim(),
    persona: {
      name:        document.getElementById('persona-name').value.trim(),
      description: document.getElementById('persona-desc').value.trim(),
      avatar:      formAvatar,
    },
    chatBg: settings.chatBg || null,
  };

  if (settings.apiKey) warmupAPIConnection();
  if (currentChat && (previousPersona?.name !== settings.persona.name ||
      previousPersona?.avatar !== settings.persona.avatar)) {
    updateMessagePersona();
  }

  const snapshot = settings;
  try {
    await dbPut('settings', snapshot);
    updateRosieSubtitle();
    syncChatThinking();
    if (close && settings === snapshot && autoSaveTimer === null) closeSettings();
    if (!silent) toast('Settings saved.', 'success');
  } catch (err) {
    toast('Could not save settings to storage. Please try saving again.', 'error');
  }
}

// Debounced auto-save — fires 800ms after the user stops typing
let autoSaveTimer = null;
function scheduleAutoSave() {
  clearTimeout(autoSaveTimer);
  autoSaveTimer = setTimeout(() => saveSettings({ silent: true }), 800);
}

// ─────────────────────────────────────────────
// HOME SCREEN — CHARACTER LIST
// ─────────────────────────────────────────────
let chatCounts = null;
const chatLastActive = new Map(); // charId -> when you last chatted (ms)
let characterOrderStale = false;  // re-sort My Characters when you go back home

// When you last chatted: the newest message time, once you've sent at least
// one message (an untouched opening message doesn't count).
function lastChatTime(messages = []) {
  if (!messages.some(msg => msg.role === 'user')) return 0;
  return messages.reduce((latest, msg) => Math.max(latest, msg.timestamp || 0), 0);
}

function noteChatActivity(chatId, messages) {
  const time = lastChatTime(messages);
  if (time) chatLastActive.set(chatId, time);
  else chatLastActive.delete(chatId);
}

function timeAgo(ts) {
  const mins = Math.floor((Date.now() - ts) / 60000);
  if (mins < 1) return 'just now';
  if (mins < 60) return `${mins}m ago`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `${hours}h ago`;
  const days = Math.floor(hours / 24);
  if (days === 1) return 'yesterday';
  if (days < 7) return `${days}d ago`;
  return new Date(ts).toLocaleDateString([], { month: 'short', day: 'numeric' });
}

async function loadCharacters() {
  characters = await dbGetAll('characters');
  renderCharacterGrid();
  if (!characters.length) {
    chatCounts = new Map();
    chatLastActive.clear();
    return;
  }

  const loadCounts = async () => {
    try {
      const chats = await dbGetAll('chats');
      chatCounts = new Map(chats.map(chat => [
        chat.id, (chat.messages || []).filter(msg => msg.role === 'assistant').length,
      ]));
      chatLastActive.clear();
      chats.forEach(chat => noteChatActivity(chat.id, chat.messages || []));
      // Re-draw so the list is in most-recent-first order
      if (chatLastActive.size) renderCharacterGrid();
      else updateCharacterCounts();
    } catch (err) {
      console.error('Unable to load chat counts.', err);
    }
  };
  if (window.requestIdleCallback) window.requestIdleCallback(loadCounts, { timeout: 1500 });
  else setTimeout(loadCounts, 250);
}

function characterCountText(charId) {
  if (!chatCounts) return 'Loading…';
  const count = chatCounts.get(charId) || 0;
  const text = count === 0 ? 'No messages yet' : `${count} message${count === 1 ? '' : 's'}`;
  const lastChatted = chatLastActive.get(charId);
  return lastChatted ? `${text} · ${timeAgo(lastChatted)}` : text;
}

function updateCharacterCounts() {
  document.querySelectorAll('.char-row-count[data-char-id]').forEach(el => {
    el.textContent = characterCountText(el.dataset.charId);
  });
}

// ── Swipe-to-delete for char rows ─────────────────────────────────────────────
let _openSwipeRow = null;
const SWIPE_REVEAL = 88; // px to reveal delete button

function snapRow(row, x) {
  row.style.transition = 'transform 0.22s ease';
  row.style.transform  = x ? `translateX(${x}px)` : '';
  _openSwipeRow = x ? row : (_openSwipeRow === row ? null : _openSwipeRow);
  row.parentElement.querySelector('.char-row-del').tabIndex = x ? 0 : -1;
}

function addSwipe(wrap, row) {
  let startX = 0, startY = 0, dx = 0, tracking = false;

  wrap.addEventListener('touchstart', (e) => {
    if (_openSwipeRow && _openSwipeRow !== row) { snapRow(_openSwipeRow, 0); }
    startX   = e.touches[0].clientX;
    startY   = e.touches[0].clientY;
    dx       = 0;
    tracking = true;
    row.style.transition = 'none';
  }, { passive: true });

  wrap.addEventListener('touchmove', (e) => {
    if (!tracking) return;
    dx = e.touches[0].clientX - startX;
    const dy = e.touches[0].clientY - startY;
    if (Math.abs(dy) > Math.abs(dx) + 4) {
      tracking = false;
      snapRow(row, _openSwipeRow === row ? -SWIPE_REVEAL : 0);
      return;
    }
    const clamped = Math.max(-SWIPE_REVEAL, Math.min(0, dx));
    row.style.transform = `translateX(${clamped}px)`;
  }, { passive: true });

  wrap.addEventListener('touchend', () => {
    if (!tracking) return;
    tracking = false;
    snapRow(row, dx < -SWIPE_REVEAL / 2 ? -SWIPE_REVEAL : 0);
  });
  wrap.addEventListener('touchcancel', () => {
    tracking = false;
    snapRow(row, _openSwipeRow === row ? -SWIPE_REVEAL : 0);
  });
}

function openCharSheet() {
  updateCharacterCounts(); // refresh the "2h ago" times
  document.getElementById('char-sheet').classList.add('open');
  document.getElementById('char-sheet-backdrop').classList.add('open');
  document.getElementById('btn-open-chars').setAttribute('aria-expanded', 'true');
  document.getElementById('btn-close-chars').focus({ preventScroll: true });
}
function closeCharSheet({ restoreFocus = true } = {}) {
  if (!document.getElementById('char-sheet').classList.contains('open')) return;
  if (_openSwipeRow) { snapRow(_openSwipeRow, 0); _openSwipeRow = null; }
  document.getElementById('char-sheet').classList.remove('open');
  document.getElementById('char-sheet-backdrop').classList.remove('open');
  document.getElementById('btn-open-chars').setAttribute('aria-expanded', 'false');
  if (restoreFocus && mobileQuery.matches) {
    document.getElementById('btn-open-chars').focus({ preventScroll: true });
  }
}

function placeCharacterSearch() {
  const tool = document.querySelector('.search-wrap');
  if (mobileQuery.matches) {
    document.getElementById('char-sheet-list').before(tool);
  } else {
    document.querySelector('.home-toolbar').prepend(tool);
    closeCharSheet({ restoreFocus: false });
  }
}

function renderCharacterGrid() {
  const query = document.getElementById('search-input').value.trim().toLowerCase();
  // Most recently chatted first; never-chatted keep their original order at the end
  const list = characters.filter(char => char.name.toLowerCase().includes(query))
    .sort((a, b) => (chatLastActive.get(b.id) || 0) - (chatLastActive.get(a.id) || 0));
  const sheetList = document.getElementById('char-sheet-list');
  const cardGrid  = document.getElementById('character-grid');
  const empty     = document.getElementById('empty-state');

  _openSwipeRow = null;
  sheetList.innerHTML = '';
  cardGrid.innerHTML  = '';

  if (list.length === 0) {
    cardGrid.classList.remove('is-list');
    empty.querySelector('p').textContent = query ? 'No matching characters.' : 'No characters yet. Create one to get started.';
    empty.style.display = '';
    const message = document.createElement('p');
    message.className = 'char-sheet-empty';
    message.textContent = empty.querySelector('p').textContent;
    sheetList.appendChild(message);
    return;
  }
  empty.style.display = 'none';
  cardGrid.classList.remove('is-list');

  list.forEach(char => {
    // ── Mobile sheet row ──────────────────────────
    const row = document.createElement('div');
    row.className = 'char-row';
    row.dataset.id = char.id;

    const avatarEl = document.createElement('div');
    avatarEl.className = 'char-row-avatar';
    renderAvatarPreview(avatarEl, char.avatar, char.name);

    const infoEl = document.createElement('div');
    infoEl.className = 'char-row-info';

    const nameEl = document.createElement('button');
    nameEl.type = 'button';
    nameEl.className = 'char-row-name';
    nameEl.textContent = char.name;

    const countEl = document.createElement('div');
    countEl.className = 'char-row-count';
    countEl.dataset.charId = char.id;
    countEl.textContent = characterCountText(char.id);

    infoEl.appendChild(nameEl);
    infoEl.appendChild(countEl);

    const continueBtn = document.createElement('button');
    continueBtn.className = 'char-row-continue';
    continueBtn.textContent = 'Continue';

    nameEl.addEventListener('click', (e) => { e.stopPropagation(); openCharProfile(char.id); });
    continueBtn.addEventListener('click', (e) => { e.stopPropagation(); openChat(char.id); });

    row.appendChild(avatarEl);
    row.appendChild(infoEl);
    row.appendChild(continueBtn);

    const wrap = document.createElement('div');
    wrap.className = 'char-row-wrap';

    const delBtn = document.createElement('button');
    delBtn.className = 'char-row-del';
    delBtn.tabIndex = -1;
    delBtn.innerHTML = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polyline points="3 6 5 6 21 6"/><path d="M19 6l-1 14H6L5 6"/><path d="M10 11v6M14 11v6"/><path d="M9 6V4h6v2"/></svg><span>Delete Character</span>`;
    function handleDelete(e) {
      e.stopPropagation();
      e.preventDefault();
      deleteCharacter(char.id);
    }
    delBtn.addEventListener('click', handleDelete);
    let _delTouchMoved = false;
    delBtn.addEventListener('touchstart', (e) => { _delTouchMoved = false; e.stopPropagation(); }, { passive: true });
    delBtn.addEventListener('touchmove',  ()  => { _delTouchMoved = true; }, { passive: true });
    delBtn.addEventListener('touchend',   (e) => { if (!_delTouchMoved) { e.preventDefault(); handleDelete(e); } }, { passive: false });

    wrap.appendChild(delBtn);
    wrap.appendChild(row);
    addSwipe(wrap, row);
    sheetList.appendChild(wrap);

    // ── Desktop card ──────────────────────────────
    const card = document.createElement('div');
    card.className = 'character-card';
    card.dataset.id = char.id;

    const cardAvatar = document.createElement('div');
    cardAvatar.className = 'card-avatar';
    renderAvatarPreview(cardAvatar, char.avatar, char.name);

    const cardName = document.createElement('button');
    cardName.type = 'button';
    cardName.className = 'card-name';
    cardName.textContent = char.name;

    const editBtn = document.createElement('button');
    editBtn.className = 'card-edit-btn';
    editBtn.title = 'Edit character';
    editBtn.innerHTML = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M11 4H4a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-7"/><path d="M18.5 2.5a2.121 2.121 0 0 1 3 3L12 15l-4 1 1-4 9.5-9.5z"/></svg>`;
    editBtn.addEventListener('click', (e) => { e.stopPropagation(); openCharModal(char.id); });

    const profileBtn = document.createElement('button');
    profileBtn.className = 'card-profile-btn';
    profileBtn.title = 'View profile';
    profileBtn.innerHTML = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="8" r="4"/><path d="M4 20c0-4 3.6-7 8-7s8 3 8 7"/></svg>`;
    profileBtn.addEventListener('click', (e) => { e.stopPropagation(); openCharProfile(char.id); });

    card.appendChild(editBtn);
    card.appendChild(profileBtn);
    card.appendChild(cardAvatar);
    card.appendChild(cardName);
    card.addEventListener('click', () => openChat(char.id));
    cardGrid.appendChild(card);
  });
}

// ─────────────────────────────────────────────
// CHARACTER MODAL (create / edit)
// ─────────────────────────────────────────────
let charAvatarData = null; // base64 or null for current edit
let pendingJaiTags = [];   // tags from J.AI import, stored until save
let pendingCharNsfw = null; // true/false from an import, null when the form didn't set it
let editingCharId  = null;

function openCharModal(charId = null) {
  const backdrop  = document.getElementById('char-modal-backdrop');
  const title     = document.getElementById('char-modal-title');
  const deleteBtn = document.getElementById('btn-delete-character');

  editingCharId  = charId;
  charAvatarData = null;
  pendingJaiTags = [];
  pendingCharNsfw = null;

  if (charId) {
    const char = characters.find(c => c.id === charId);
    if (!char) return;
    title.textContent = 'Edit Character';
    deleteBtn.style.display = '';
    document.getElementById('btn-back-char-modal').style.display = 'none';
    document.getElementById('char-name').value         = char.name;
    setCharWritingMode(char.writingMode);
    document.getElementById('char-personality').value  = char.personality;
    document.getElementById('char-opening').value      = char.openingMessage || '';
    loadSpotifyField(char.spotifyUrl || '');
    charAvatarData = char.avatar || null;
  } else {
    title.textContent = 'New Character';
    deleteBtn.style.display = 'none';
    document.getElementById('btn-back-char-modal').style.display = '';
    document.getElementById('char-name').value         = '';
    setCharWritingMode('sfw');
    document.getElementById('char-personality').value  = '';
    document.getElementById('char-opening').value      = '';
    loadSpotifyField('');
    charAvatarData = null;
  }

  document.getElementById('chub-source-link').style.display = 'none';

  const prev = document.getElementById('char-avatar-preview');
  renderAvatarPreview(prev, charAvatarData, document.getElementById('char-name').value);

  restoreCharDraft();
  rememberTrigger('char-modal-backdrop');
  backdrop.classList.add('open');
  syncPageInert();
  document.getElementById('char-name').focus({ preventScroll: true });
}

function closeCharModal() {
  document.getElementById('char-modal-backdrop').classList.remove('open');
  editingCharId  = null;
  charAvatarData = null;
  clearCharDraft();
  syncPageInert();
  restoreTrigger('char-modal-backdrop');
}

// ── Character form draft (survives refresh) ───────────────────────────────────
function saveCharDraft() {
  try {
    sessionStorage.setItem('charDraft', JSON.stringify({
      editingCharId,
      name:        document.getElementById('char-name').value,
      personality: document.getElementById('char-personality').value,
      opening:     document.getElementById('char-opening').value,
      spotify:     document.getElementById('char-spotify').value,
      writingMode: selectedWritingMode(),
      avatar:      charAvatarData,
      tags:        pendingJaiTags,
    }));
  } catch { /* quota exceeded — skip avatar */ }
}

function clearCharDraft() {
  sessionStorage.removeItem('charDraft');
}

function restoreCharDraft() {
  try {
    const draft = JSON.parse(sessionStorage.getItem('charDraft'));
    if (!draft || draft.editingCharId !== editingCharId) return;
    if (draft.name        != null) document.getElementById('char-name').value        = draft.name;
    if (draft.personality != null) document.getElementById('char-personality').value = draft.personality;
    if (draft.opening     != null) document.getElementById('char-opening').value     = draft.opening;
    if (draft.spotify)     loadSpotifyField(draft.spotify);
    if (draft.writingMode) setCharWritingMode(draft.writingMode);
    if (Array.isArray(draft.tags)) pendingJaiTags = draft.tags;
    if (draft.avatar)      {
      charAvatarData = draft.avatar;
      renderAvatarPreview(document.getElementById('char-avatar-preview'), charAvatarData, draft.name || '');
    }
  } catch { /* ignore */ }
}

// ─────────────────────────────────────────────
// SPOTIFY SONG SEARCH
// ─────────────────────────────────────────────
let spotifySearchTimer = null;

function loadSpotifyField(url) {
  document.getElementById('char-spotify').value = url || '';
  const searchInput = document.getElementById('char-spotify-search');
  const selected    = document.getElementById('spotify-selected');
  const results     = document.getElementById('spotify-results');
  results.innerHTML = '';
  if (url) {
    searchInput.style.display = 'none';
    document.getElementById('spotify-sel-art').style.display = 'none';
    document.getElementById('spotify-sel-text').textContent = '♫ Spotify link saved';
    selected.style.display = 'flex';
  } else {
    searchInput.style.display = '';
    searchInput.value = '';
    selected.style.display = 'none';
  }
}

function artworkUrl(value) {
  const src = safeImageSrc(value);
  if (!src.startsWith('https:')) return '';
  try {
    const host = new URL(src).hostname.toLowerCase();
    if (host === 'mzstatic.com' || host.endsWith('.mzstatic.com')) return src;
  } catch { /* ignore */ }
  return '';
}

function setSpotifySelection(spotifyUrl, label, artUrl) {
  const music = normalizeMusicUrl(spotifyUrl);
  document.getElementById('char-spotify').value = music ? music.href : '';
  const searchInput = document.getElementById('char-spotify-search');
  const results     = document.getElementById('spotify-results');
  const artEl       = document.getElementById('spotify-sel-art');
  const textEl      = document.getElementById('spotify-sel-text');
  results.innerHTML = '';
  searchInput.style.display = 'none';
  const art = artworkUrl(artUrl);
  if (art) { artEl.src = art; artEl.style.display = ''; }
  else { artEl.removeAttribute('src'); artEl.style.display = 'none'; }
  textEl.textContent = label;
  document.getElementById('spotify-selected').style.display = 'flex';
}

async function searchSongItunes(query) {
  const results = document.getElementById('spotify-results');
  results.innerHTML = '<div class="spotify-result-msg">Searching…</div>';
  try {
    const itunesUrl = `https://itunes.apple.com/search?term=${encodeURIComponent(query)}&media=music&entity=song&limit=6`;
    const fetchUrl  = WORKER_BASE ? `${WORKER_BASE}?url=${encodeURIComponent(itunesUrl)}` : itunesUrl;
    const res  = await fetch(fetchUrl);
    const data = await res.json();
    const tracks = data.results || [];
    if (!tracks.length) {
      results.innerHTML = '<div class="spotify-result-msg">No results — try a different name, or paste a Spotify link.</div>';
      return;
    }
    results.innerHTML = '';
    tracks.forEach(track => {
      const row = document.createElement('div');
      row.className = 'spotify-result-row';
      const art = artworkUrl(track.artworkUrl60);
      if (art) {
        const img = document.createElement('img');
        img.src = art;
        img.alt = '';
        row.appendChild(img);
      }
      const info = document.createElement('div');
      info.className = 'spotify-result-info';
      const trackEl = document.createElement('div');
      trackEl.className = 'spotify-result-track';
      trackEl.textContent = track.trackName || 'Untitled';
      const artistEl = document.createElement('div');
      artistEl.className = 'spotify-result-artist';
      artistEl.textContent = track.artistName || '';
      info.appendChild(trackEl);
      info.appendChild(artistEl);
      row.appendChild(info);
      row.addEventListener('mousedown', (e) => {
        e.preventDefault();
        const label = `${track.trackName || 'Untitled'} — ${track.artistName || ''}`.replace(/ — $/, '');
        const music = normalizeMusicUrl(track.trackViewUrl);
        if (music) {
          setSpotifySelection(music.href, label, art);
          return;
        }
        results.innerHTML = '<div class="spotify-result-msg">Couldn\'t find a playable link — paste one above.</div>';
      });
      results.appendChild(row);
    });
  } catch {
    results.innerHTML = '<div class="spotify-result-msg">Search failed — paste a Spotify link instead.</div>';
  }
}

async function saveCharacter() {
  const name         = document.getElementById('char-name').value.trim();
  const personality  = document.getElementById('char-personality').value.trim();
  const openingMsg   = document.getElementById('char-opening').value.trim();

  if (!name)        { toast('Character needs a name.', 'error');             return; }
  if (!personality) { toast('Personality / system prompt is required.', 'error'); return; }

  const isNew = !editingCharId;

  const spotifyUrl = document.getElementById('char-spotify').value.trim();
  // Editing keeps everything the form doesn't show (such as tags).
  const existing = isNew ? null : characters.find(c => c.id === editingCharId);
  const char = {
    ...existing,
    id:             editingCharId || generateId(),
    name,
    avatar:         charAvatarData,
    personality,
    openingMessage: openingMsg,
    spotifyUrl:     spotifyUrl || null,
    tags:           pendingJaiTags.length ? pendingJaiTags : existing?.tags,
    writingMode:    selectedWritingMode(),
    ...(pendingCharNsfw == null ? {} : { nsfw: pendingCharNsfw }),
  };
  pendingJaiTags = [];
  pendingCharNsfw = null;

  await dbPut('characters', char);

  const idx = characters.findIndex(c => c.id === char.id);
  if (idx >= 0) characters[idx] = char;
  else          characters.push(char);

  clearCharDraft();
  closeCharModal();
  renderCharacterGrid();

  if (isNew) {
    openCharProfile(char.id);
  } else {
    toast('Character updated.', 'success');
    // If we edited the currently open character, refresh header + message avatars
    if (currentChar && currentChar.id === char.id) {
      currentChar = char;
      updateChatHeader();
      renderMessages();
    }
  }
}

async function deleteCharacter(charId) {
  if (deletingCharacterId || busyChat?.id === charId) {
    toast('Wait for the current chat operation to finish.', 'error');
    return;
  }

  const ok = await confirm('Delete this character? Their chat history will also be deleted.');
  if (!ok || deletingCharacterId || busyChat?.id === charId) return;

  deletingCharacterId = charId;
  try {
    await dbWrite(['characters', 'chats'], tx => {
      tx.objectStore('characters').delete(charId);
      tx.objectStore('chats').delete(charId);
    });
  } catch (err) {
    toast('Could not delete the character. Please try again.', 'error');
    return;
  } finally {
    deletingCharacterId = null;
  }

  characters = characters.filter(char => char.id !== charId);
  chatCounts?.delete(charId);
  setChatDraft(charId, '');
  if (editingCharId === charId) closeCharModal();
  if (profileCharId === charId) closeCharProfile();
  if (currentChar?.id === charId) {
    leaveChat();
    history.back();
  }

  renderCharacterGrid();
  toast('Character deleted.', 'success');
}

// ─────────────────────────────────────────────
// CHARACTER PROFILE MODAL
// ─────────────────────────────────────────────
function openCharProfile(charId) {
  const char = characters.find(c => c.id === charId);
  if (!char) return;

  profileCharId  = charId;
  profileTrigger = document.activeElement;
  profileUsePersona = true; // reset to default on each profile open

  // Avatar
  renderAvatarPreview(document.getElementById('profile-avatar-large'), char.avatar, char.name);

  // Name
  document.getElementById('profile-char-name').textContent = char.name;

  // Opening message
  const openingEl = document.getElementById('profile-opening');
  if (char.openingMessage) {
    openingEl.textContent = '"' + fillPlaceholders(char.openingMessage, char) + '"';
    openingEl.style.display = '';
  } else {
    openingEl.style.display = 'none';
  }

  // Personality preview
  const p = char.personality;
  const pFilled = fillPlaceholders(p, char) || '';
  document.getElementById('profile-personality-preview').textContent =
    pFilled.length > 220 ? pFilled.slice(0, 220) + '…' : pFilled;

  // Persona picker
  const hasPersona = !!(settings.persona?.name || settings.persona?.description);
  document.getElementById('persona-picker-wrap').style.display = hasPersona ? '' : 'none';
  document.getElementById('persona-picker').classList.remove('open');
  updatePersonaLabel();

  document.getElementById('char-profile-backdrop').classList.add('open');
  syncPageInert();
  document.getElementById('btn-profile-chat').focus({ preventScroll: true });
}

function closeCharProfile() {
  document.getElementById('char-profile-backdrop').classList.remove('open');
  document.getElementById('persona-picker').classList.remove('open');
  profileCharId = null;
  syncPageInert();
  profileTrigger?.focus({ preventScroll: true });
  profileTrigger = null;
}

function updatePersonaLabel() {
  const label = document.getElementById('persona-label');
  const useBtn = document.getElementById('persona-opt-use');
  const noneBtn = document.getElementById('persona-opt-none');
  const toggleBtn = document.getElementById('btn-toggle-persona');

  if (profileUsePersona) {
    const personaName = settings.persona?.name;
    label.textContent = personaName ? `as ${personaName}` : 'using my persona';
    useBtn.classList.add('selected');
    noneBtn.classList.remove('selected');
    toggleBtn.classList.add('active');
  } else {
    label.textContent = 'no persona';
    useBtn.classList.remove('selected');
    noneBtn.classList.add('selected');
    toggleBtn.classList.remove('active');
  }
}

// ─────────────────────────────────────────────
// AVATAR HELPERS
// ─────────────────────────────────────────────
function renderAvatarPreview(el, avatarData, name, alt = name || 'Avatar') {
  const src = safeImageSrc(avatarData);
  if (!src) {
    el.textContent = initials(name);
    return;
  }
  const img = document.createElement('img');
  img.src = src;
  img.alt = alt;
  el.replaceChildren(img);
}

// ─────────────────────────────────────────────
// CHAT BACKGROUND
// ─────────────────────────────────────────────
function applyChatBg() {
  const layer = document.getElementById('chat-bg-layer');
  if (!layer) return;
  const bg = settings.chatBg;
  const image = safeCssImage(bg?.data);
  if (image) {
    layer.style.backgroundImage = image;
    layer.style.opacity = '1';
    layer.style.filter = `blur(${bg.blur ?? 4}px)`;
  } else {
    layer.style.backgroundImage = '';
    layer.style.opacity = '0';
    layer.style.filter = '';
  }
  applyStarrySky();
}

function updateChatBgThumb() {
  const el = document.getElementById('chat-bg-thumb');
  if (!el) return;
  el.style.backgroundImage = safeCssImage(settings.chatBg?.data);
}

// ── Starry sky ──
// The default chat background. The still stars are drawn once on a canvas.
// Only a few twinkles and a rare shooting star move, all in CSS, and only
// while the chat is on screen. settings.starrySky is missing on older saves,
// which means on.
const skyReducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)');
let skyWidth = 0;
let skyHeight = 0;      // tallest height drawn so far at this width
let skyResizeTimer = null;
let skyShootTimer = null;

// left %, top %, seconds per twinkle, "spark" = the little four-point star
const SKY_TWINKLES = [
  [5, 13, 6.5], [92, 11.5, 5, 'spark'], [97, 35, 8], [2.5, 43, 5.5, 'spark'],
  [94.5, 58, 7], [4, 71, 9], [95, 80, 4.5, 'spark'], [30, 10, 8.5],
];

function applyStarrySky() {
  const screen = document.getElementById('chat-screen');
  if (!screen) return;
  const on = settings.starrySky !== false && !safeCssImage(settings.chatBg?.data);
  screen.classList.toggle('has-sky', on);
  if (on) fitSky();
  syncSkyMotion();
}

// Draw only when the width changes or the screen gets taller. A keyboard
// opening makes it shorter, and then the sky must stay put.
function fitSky() {
  const sky = document.getElementById('chat-sky');
  if (!sky || !sky.clientWidth || !sky.clientHeight) return;
  const width = sky.clientWidth;
  const height = sky.clientHeight;
  if (width === skyWidth && height <= skyHeight) return;
  skyWidth = width;
  skyHeight = height;
  sky.style.setProperty('--sky-h', `${height}px`);
  buildSky(sky);
  drawSkyStars(sky.querySelector('canvas'), width, height);
}

function buildSky(sky) {
  if (sky.firstChild) return;
  sky.appendChild(document.createElement('canvas'));
  SKY_TWINKLES.forEach(([left, top, seconds, shape], i) => {
    const star = document.createElement('div');
    star.className = 'sky-twinkle';
    if (shape === 'spark') {
      star.classList.add('sky-twinkle--spark');
      star.textContent = '\u2726';
    }
    star.style.left = `${left}%`;
    star.style.top = `calc(var(--sky-h, 100%) * ${top / 100})`;
    star.style.animationDuration = `${seconds}s`;
    star.style.animationDelay = `${-i * 1.7}s`;
    sky.appendChild(star);
  });
  const shoot = document.createElement('div');
  shoot.className = 'sky-shoot';
  shoot.addEventListener('animationend', () => {
    shoot.classList.remove('go');
    planShootingStar(45, 110);
  });
  sky.appendChild(shoot);
}

function drawSkyStars(canvas, width, height) {
  const ctx = canvas?.getContext('2d');
  if (!ctx) return;
  // sharp on phones, but never a huge canvas on a big monitor
  const scale = Math.min(window.devicePixelRatio || 1, 2, Math.sqrt(9e6 / (width * height)));
  canvas.width = Math.round(width * scale);
  canvas.height = Math.round(height * scale);
  canvas.style.width = `${width}px`;
  canvas.style.height = `${height}px`;
  ctx.scale(canvas.width / width, canvas.height / height);

  // Same seed, same sky every time
  let seed = 20261;
  const rand = () => {
    seed = (seed + 0x6D2B79F5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };

  // Loose grid, about one star per cell, filled row by row from the top so a
  // taller screen only adds stars at the bottom.
  const columns = Math.max(1, Math.round(width / Math.min(160, Math.max(63, width / 24))));
  const cell = width / columns;
  const edge = Math.min(240, Math.max(90, width * 0.22));
  for (let row = 0; row * cell < height; row++) {
    for (let col = 0; col < columns; col++) {
      const pick = rand();
      const count = pick < 0.22 ? 0 : pick < 0.78 ? 1 : 2;
      for (let i = 0; i < count; i++) {
        const x = (col + rand()) * cell;
        const y = (row + rand()) * cell;
        const size = rand();
        const light = rand();
        const tint = rand();
        // 1 at the sides, 0 in the middle where the messages are
        const near = Math.max(0, 1 - Math.min(x, width - x) / edge);
        const side = near * near * (3 - 2 * near);
        const top = Math.max(0, 1 - y / (height * 0.3));
        const box = y > height - 130 ? 0.25 : 0;
        const place = Math.min(1, 0.26 + 0.74 * side + Math.max(0.3 * top, box));
        const alpha = (0.3 + 0.65 * light) * place;
        const color = tint < 0.05 ? '255,226,184' : tint < 0.5 ? '220,210,255' : '255,255,255';
        let radius = 0.4 + size * size * 0.95;
        if (size > 0.84 && side > 0.3) {
          radius = 1.6;
          const glow = ctx.createRadialGradient(x, y, 0, x, y, 7);
          glow.addColorStop(0, `rgba(${color},${alpha * 0.4})`);
          glow.addColorStop(1, `rgba(${color},0)`);
          ctx.fillStyle = glow;
          ctx.fillRect(x - 7, y - 7, 14, 14);
        }
        ctx.fillStyle = `rgba(${color},${alpha})`;
        ctx.beginPath();
        ctx.arc(x, y, radius, 0, Math.PI * 2);
        ctx.fill();
      }
    }
  }
}

// The same sky behind Discover and the Browse popup. It has no shooting star,
// and is only redrawn when its box gets wider, narrower or taller.
const pageSkySizes = new Map(); // id -> last drawn { width, height }
function fitPageSky(id) {
  const sky = document.getElementById(id);
  if (!sky || !sky.clientWidth || !sky.clientHeight) return;
  if (id === 'browse-sky' && !document.getElementById('browse-backdrop').classList.contains('open')) return;
  const width = sky.clientWidth;
  const height = sky.clientHeight;
  const last = pageSkySizes.get(id);
  if (last && last.width === width && height <= last.height) return;
  pageSkySizes.set(id, { width, height });
  buildSky(sky);
  drawSkyStars(sky.querySelector('canvas'), width, height);
}

// Runs the moving parts only when someone can see them
function syncSkyMotion() {
  const moving = !document.hidden && !skyReducedMotion.matches;
  const browsing = document.getElementById('browse-backdrop').classList.contains('open');
  document.getElementById('browse-sky')?.classList.toggle('sky-live', moving && browsing);
  document.getElementById('discover-sky')?.classList.toggle('sky-live',
    moving && !browsing && document.getElementById('home-screen').classList.contains('active'));
  const screen = document.getElementById('chat-screen');
  const sky = document.getElementById('chat-sky');
  if (!screen || !sky) return;
  const live = !document.hidden && !skyReducedMotion.matches &&
    screen.classList.contains('active') && screen.classList.contains('has-sky');
  if (live === sky.classList.contains('sky-live')) return;
  sky.classList.toggle('sky-live', live);
  clearTimeout(skyShootTimer);
  skyShootTimer = null;
  sky.querySelector('.sky-shoot')?.classList.remove('go');
  if (live) planShootingStar(20, 40);
}

function planShootingStar(minSeconds, maxSeconds) {
  clearTimeout(skyShootTimer);
  skyShootTimer = setTimeout(shootStar, (minSeconds + Math.random() * (maxSeconds - minSeconds)) * 1000);
}

// Starts faint toward the middle and is brightest near the edge it leaves by
function shootStar() {
  skyShootTimer = null;
  const sky = document.getElementById('chat-sky');
  const shoot = sky?.querySelector('.sky-shoot');
  if (!shoot || !sky.classList.contains('sky-live')) return;
  const toRight = Math.random() < 0.5;
  const distance = Math.min(300, Math.max(120, skyWidth * 0.32));
  const slope = 16 + Math.random() * 14;
  shoot.style.setProperty('--x', `${toRight ? skyWidth - distance : distance}px`);
  shoot.style.setProperty('--y', `${70 + Math.random() * skyHeight * 0.16}px`);
  shoot.style.setProperty('--a', `${toRight ? slope : 180 - slope}deg`);
  shoot.style.setProperty('--d', `${distance - 40}px`);
  shoot.classList.add('go');
}

function setupStarrySky() {
  document.getElementById('starry-sky')?.addEventListener('change', (e) => {
    settings.starrySky = e.target.checked;
    applyStarrySky();
    scheduleAutoSave();
  });
  document.addEventListener('visibilitychange', syncSkyMotion);
  skyReducedMotion.addEventListener?.('change', syncSkyMotion);
  const onResize = () => {
    clearTimeout(skyResizeTimer);
    skyResizeTimer = setTimeout(() => {
      fitSky();
      fitPageSky('discover-sky');
      fitPageSky('browse-sky');
    }, 200);
  };
  const sky = document.getElementById('chat-sky');
  if (sky && 'ResizeObserver' in window) {
    const observer = new ResizeObserver(onResize);
    observer.observe(sky);
    document.querySelectorAll('#discover-sky, #browse-sky').forEach(el => observer.observe(el));
  } else {
    window.addEventListener('resize', onResize);
    onResize();
  }
  syncSkyMotion();
}

// ─────────────────────────────────────────────
// CHAT — OPEN / LOAD
// ─────────────────────────────────────────────
function leaveChat({ restoreList = false } = {}) {
  chatNavigation++;
  const previousId = currentChat?.id;
  closeSettings();
  closeEditMessage();
  closeCharProfile();
  const input = document.getElementById('message-input');
  if (currentChat) setChatDraft(currentChat.id, input.value);
  currentChar = null;
  currentChat = null;
  sessionStorage.removeItem('activeChat');
  setupMusicPlayer(null);
  document.getElementById('messages-container').replaceChildren();
  if (characterOrderStale) {
    characterOrderStale = false;
    renderCharacterGrid();
  }
  showScreen('home-screen');
  if (restoreList && previousId && mobileQuery.matches) {
    openCharSheet();
  } else if (restoreList && previousId) {
    const card = document.querySelector(`.character-card[data-id="${CSS.escape(previousId)}"] .card-name`);
    (card || document.getElementById('search-input')).focus({ preventScroll: true });
  }
}

async function openChat(charId, usePersona = true, { fromHistory = false } = {}) {
  const char = characters.find(candidate => candidate.id === charId);
  if (!char || deletingCharacterId === charId) {
    if (fromHistory) {
      leaveChat();
      history.replaceState({ screen: 'home' }, '');
    }
    return;
  }

  const navigation = ++chatNavigation;
  let chat;
  try {
    chat = busyChat?.id === charId ? busyChat : await dbGet('chats', charId);
    if (navigation !== chatNavigation) return;
    if (!chat) chat = await createChatIfMissing(char);
  } catch (err) {
    if (navigation !== chatNavigation) return;
    toast('Could not open this chat. Please try again.', 'error');
    if (fromHistory) {
      leaveChat();
      history.replaceState({ screen: 'home' }, '');
    }
    return;
  }

  if (navigation !== chatNavigation || !characters.some(candidate => candidate.id === charId)) return;
  closeSettings();
  closeCharProfile();
  closeCharSheet({ restoreFocus: false });
  const input = document.getElementById('message-input');
  if (currentChat) setChatDraft(currentChat.id, input.value);
  chatUsePersona = usePersona;
  currentChar = char;
  currentChat = chat;
  chatCounts?.set(chat.id, chat.messages.filter(msg => msg.role === 'assistant').length);
  updateCharacterCounts();

  if (!fromHistory) history.pushState({ screen: 'chat', charId, usePersona }, '');
  sessionStorage.removeItem('activeChat');
  updateChatHeader();
  showScreen('chat-screen');
  input.value = chatDrafts.get(charId) || '';
  resizeTextarea(input);
  renderMessages();
  updateChatControls();
  syncChatThinking();
  scrollToBottom();
  document.getElementById('btn-back').focus({ preventScroll: true });
  setupMusicPlayer(char.spotifyUrl);
  if (busyChat !== chat) void maybeUpdateStoryMemory(chat, char, usePersona, { initialOnly: true });
}

const MUSIC_HOSTS = {
  'open.spotify.com': 'spotify',
  'spotify.com': 'spotify',
  'music.apple.com': 'apple',
  'www.youtube.com': 'youtube',
  'youtube.com': 'youtube',
  'm.youtube.com': 'youtube',
  'music.youtube.com': 'youtube',
  'youtu.be': 'youtube',
  'www.deezer.com': 'deezer',
  'deezer.com': 'deezer',
  'www.tidal.com': 'tidal',
  'tidal.com': 'tidal',
  'listen.tidal.com': 'tidal',
};

function normalizeMusicUrl(raw) {
  try {
    const url = new URL(String(raw).trim());
    if (url.protocol !== 'https:' && url.protocol !== 'http:') return null;
    if (url.username || url.password) return null;
    url.protocol = 'https:';
    url.hash = '';
    if (!MUSIC_HOSTS[url.hostname.toLowerCase()]) return null;
    return url;
  } catch { return null; }
}

function toMusicEmbed(raw) {
  const url = typeof raw === 'string' ? normalizeMusicUrl(raw) : raw;
  if (!url) return null;
  const kind = MUSIC_HOSTS[url.hostname.toLowerCase()];
  if (kind === 'spotify') {
    const parts = url.pathname.split('/').filter(Boolean);
    if (parts[0] === 'embed') parts.shift();
    const [type, id] = parts;
    if (!/^(track|album|playlist|episode|show|artist)$/.test(type || '')) return null;
    if (!/^[A-Za-z0-9]+$/.test(id || '')) return null;
    return `https://open.spotify.com/embed/${type}/${id}?utm_source=oembed`;
  }
  if (kind === 'apple') {
    if (!/^\/[a-z]{2}\/(album|song|playlist|artist|music-video)\/[A-Za-z0-9._~%+-]+(?:\/\d+)?\/?$/.test(url.pathname)) return null;
    const kept = new URLSearchParams();
    for (const [key, value] of url.searchParams) {
      if (/^[A-Za-z0-9_-]{1,20}$/.test(key) && /^[A-Za-z0-9_-]{1,40}$/.test(value)) kept.append(key, value);
    }
    const search = kept.toString();
    return `https://embed.music.apple.com${url.pathname}${search ? `?${search}` : ''}`;
  }
  if (kind === 'youtube') {
    let vid = url.hostname === 'youtu.be'
      ? url.pathname.split('/').filter(Boolean)[0]
      : url.searchParams.get('v');
    if (!vid && /\/(embed|shorts|live)\//.test(url.pathname)) vid = url.pathname.split('/').filter(Boolean).pop();
    if (!vid || !/^[A-Za-z0-9_-]{6,32}$/.test(vid)) return null;
    return `https://www.youtube.com/embed/${vid}?autoplay=0`;
  }
  const parts = url.pathname.split('/').filter(Boolean);
  if (kind === 'deezer' || kind === 'tidal') {
    const types = kind === 'deezer' ? /^(track|album|playlist|artist)$/ : /^(track|album|playlist)$/;
    const type = parts.find(part => types.test(part));
    const id = type ? parts[parts.indexOf(type) + 1] : '';
    if (!type || !/^\d+$/.test(id || '')) return null;
    return kind === 'deezer'
      ? `https://widget.deezer.com/widget/dark/${type}/${id}`
      : `https://embed.tidal.com/${type}/${id}`;
  }
  return null;
}

function setupMusicPlayer(musicUrl) {
  const btn      = document.getElementById('btn-music');
  const player   = document.getElementById('music-player');
  const iframe   = document.getElementById('spotify-iframe');
  const openLink = document.getElementById('music-open-link');

  // Reset
  player.style.display     = 'none';
  btn.style.display        = 'none';
  iframe.removeAttribute('src');
  iframe.style.display     = 'none';
  openLink.style.display   = 'none';
  const old = player.querySelector('audio');
  if (old) old.remove();

  const url = normalizeMusicUrl(musicUrl);
  if (!url) return;

  const embed = toMusicEmbed(url);
  openLink.href = url.href;
  openLink.rel = 'noopener noreferrer';
  openLink.style.display = 'flex';

  if (embed) {
    iframe.style.display = '';
    iframe.src = embed;
  }

  btn.style.display = '';
}

function toggleMusicPlayer() {
  const player = document.getElementById('music-player');
  player.style.display = player.style.display === 'none' ? '' : 'none';
}

function updateChatHeader() {
  const nameEl   = document.getElementById('chat-header-name');
  const avatarEl = document.getElementById('chat-header-avatar');
  nameEl.textContent = currentChar.name;
  const { name, avatar } = currentChar;
  renderAvatarPreview(avatarEl, avatar, name);
  avatarEl.style.cursor = avatar ? 'pointer' : '';
  avatarEl.onclick = avatar ? () => showAvatarOverlay(avatar, name) : null;
}

function showAvatarOverlay(src, name) {
  const safe = safeImageSrc(src);
  if (!safe) return;
  const ov = document.createElement('div');
  ov.className = 'avatar-overlay';
  ov.tabIndex = -1;
  ov.setAttribute('role', 'dialog');
  ov.setAttribute('aria-modal', 'true');
  ov.setAttribute('aria-label', name ? `${name} avatar` : 'Avatar');
  renderAvatarPreview(ov, safe, name);
  const close = () => { ov.remove(); syncPageInert(); };
  ov.addEventListener('click', close);
  document.body.appendChild(ov);
  syncPageInert();
  ov.focus({ preventScroll: true });
}

// ─────────────────────────────────────────────
// CHAT — RENDER MESSAGES
// ─────────────────────────────────────────────
function renderMessages() {
  const container = document.getElementById('messages-container');
  const rows = document.createDocumentFragment();
  currentChat?.messages.forEach((msg, index) => rows.appendChild(createMessageEl(msg, index)));
  if (busyChat === currentChat && streamingRow) rows.appendChild(streamingRow);
  container.replaceChildren(rows);
}

function updateMessagePersona() {
  const container = document.getElementById('messages-container');
  const follow = isNearChatBottom(container);
  currentChat.messages.forEach((message, index) => {
    const row = container.children[index];
    if (!row) return;
    renderMessageContent(message.content, row.querySelector('.msg-bubble'));
    if (message.role === 'user') {
      renderAvatarPreview(row.querySelector('.msg-avatar'), settings.persona.avatar, settings.persona.name || 'Y', 'You');
    }
  });
  if (follow) scrollToBottom();
}

function createMessageEl(msg, index) {
  const isUser  = msg.role === 'user';
  const isLast  = index === currentChat.messages.length - 1;
  const isLastAI = !isUser && isLast;

  const row = document.createElement('div');
  row.className = `message-row ${isUser ? 'user' : 'char'}`;
  row.dataset.index = index;

  // Avatar
  const avatar = document.createElement('div');
  avatar.className = 'msg-avatar';
  if (isUser) {
    renderAvatarPreview(avatar, settings.persona?.avatar, settings.persona?.name || 'Y', 'You');
  } else {
    const { avatar: image, name } = currentChar;
    renderAvatarPreview(avatar, image, name);
    if (image) {
      avatar.style.cursor = 'pointer';
      avatar.addEventListener('click', () => showAvatarOverlay(image, name));
    }
  }

  // Bubble wrap
  const wrap   = document.createElement('div');
  wrap.className = 'msg-bubble-wrap';

  const bubble = document.createElement('div');
  bubble.className = 'msg-bubble';
  renderMessageContent(msg.content, bubble);

  const timeEl = document.createElement('div');
  timeEl.className = 'msg-time';
  timeEl.textContent = msg.timestamp ? formatTime(msg.timestamp) : '';

  // Actions
  const actions = document.createElement('div');
  actions.className = 'msg-actions';

  // Delete button — all messages
  const delBtn = makeActionBtn('Delete', `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polyline points="3 6 5 6 21 6"/><path d="M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6"/></svg>`, 'danger');
  delBtn.addEventListener('click', () => deleteMessage(index));
  actions.appendChild(delBtn);

  // Edit button — user messages are resent, bot replies are saved as edited
  const editBtn = makeActionBtn('Edit', `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M11 4H4a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-7"/><path d="M18.5 2.5a2.121 2.121 0 0 1 3 3L12 15l-4 1 1-4 9.5-9.5z"/></svg>`);
  editBtn.addEventListener('click', () => openEditMessage(index));
  actions.appendChild(editBtn);

  if (isUser) {
    if (isLast) {
      const retryBtn = makeActionBtn('Retry reply', '', 'msg-response-action');
      retryBtn.addEventListener('click', retryChatReply);
      actions.appendChild(retryBtn);
    }
  }

  if (!isUser && msg.uncut) {
    const undoBtn = makeActionBtn('Undo cut', `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polyline points="9 14 4 9 9 4"/><path d="M4 9h10a6 6 0 0 1 0 12h-3"/></svg>`);
    undoBtn.addEventListener('click', () => undoCut(index));
    actions.appendChild(undoBtn);
  }

  if (isLastAI) {
    // Regenerate — last AI message only
    const regenBtn = makeActionBtn('Regenerate', `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polyline points="23 4 23 10 17 10"/><polyline points="1 20 1 14 7 14"/><path d="M3.51 9a9 9 0 0 1 14.85-3.36L23 10M1 14l4.64 4.36A9 9 0 0 0 20.49 15"/></svg>`);
    regenBtn.classList.add('msg-response-action');
    regenBtn.addEventListener('click', () => {
      if (regenBtn.dataset.armed) { regenerateLastAI(); return; }
      regenBtn.dataset.armed = '1';
      regenBtn.classList.add('armed');
      const origHTML = regenBtn.innerHTML;
      regenBtn.innerHTML = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polyline points="23 4 23 10 17 10"/><polyline points="1 20 1 14 7 14"/><path d="M3.51 9a9 9 0 0 1 14.85-3.36L23 10M1 14l4.64 4.36A9 9 0 0 0 20.49 15"/></svg><span>Sure?</span>`;
      setTimeout(() => { delete regenBtn.dataset.armed; regenBtn.classList.remove('armed'); regenBtn.innerHTML = origHTML; }, 2500);
    });
    actions.appendChild(regenBtn);
  }

  wrap.appendChild(bubble);
  wrap.appendChild(timeEl);
  wrap.appendChild(actions);

  row.appendChild(avatar);
  row.appendChild(wrap);

  return row;
}

function makeActionBtn(label, iconSvg, extraClass = '') {
  const btn = document.createElement('button');
  btn.className = `msg-action-btn ${extraClass}`;
  btn.title = label;
  btn.innerHTML = iconSvg + `<span>${label}</span>`;
  return btn;
}

function scrollToBottom() {
  const container = document.getElementById('messages-container');
  container.scrollTop = container.scrollHeight;
}

function isNearChatBottom(container) {
  return container.scrollHeight - container.scrollTop - container.clientHeight < 80;
}

// ─────────────────────────────────────────────
// CHAT — SEND MESSAGE
// ─────────────────────────────────────────────
function canRequestChatReply({ showSettings = true } = {}) {
  if (busyChat || !currentChat || deletingCharacterId === currentChat.id) return false;
  if (settings.apiKey) return true;
  toast('Add your API key in Settings first.', 'error');
  if (showSettings) openSettings();
  return false;
}

async function sendMessage() {
  const input = document.getElementById('message-input');
  const draft = input.value;
  const content = draft.trim();
  if (!content || !canRequestChatReply()) return;

  const chat = currentChat;
  const character = currentChar;
  const usePersona = chatUsePersona;
  busyChat = chat;
  updateChatControls();
  input.value = '';
  resizeTextarea(input);
  setChatDraft(chat.id, '');

  const userMsg = { role: 'user', content, timestamp: Date.now() };
  try {
    await persistChatMessages(chat, [...chat.messages, userMsg]);
  } catch (err) {
    const currentDraft = currentChat === chat ? input.value : chatDrafts.get(chat.id);
    const restoredDraft = [draft, currentDraft].filter(Boolean).join('\n\n');
    if (currentChat === chat) {
      input.value = restoredDraft;
      resizeTextarea(input);
    }
    setChatDraft(chat.id, restoredDraft);
    busyChat = null;
    updateChatControls();
    showChatWriteError(err);
    return;
  }

  if (currentChat === chat) {
    const container = document.getElementById('messages-container');
    container.querySelector('.msg-response-action')?.remove();
    container.appendChild(createMessageEl(userMsg, chat.messages.length - 1));
    scrollToBottom();
  }

  await streamAIResponse(chat, character, usePersona);
}

function showChatWriteError(err) {
  const message = err.message?.startsWith('This chat changed')
    ? err.message
    : 'Could not save the chat. Please try again.';
  toast(message, 'error', 6000);
}

function safeProviderErrorMessage(value, apiKey = '') {
  if (typeof value !== 'string') return '';
  const secret = typeof apiKey === 'string' ? apiKey.trim() : '';
  const message = secret ? value.split(secret).join('[redacted]') : value;
  return message.trim().slice(0, 300);
}

// The one place that turns a provider's failure into plain words. `message` must
// already be redacted (safeProviderErrorMessage).
function providerError(provider, status, code, message = '') {
  const name = PROVIDER_NAMES[provider] || 'The AI provider';
  code = code == null ? '' : String(code);
  if (!status && /^[45]\d\d$/.test(code)) status = Number(code); // errors inside a stream
  const said = `${code} ${message}`;
  const zaiCode = provider === 'zai' && /^\d{4}$/.test(code) ? Number(code) : 0;
  const quote = message ? ` ${name} says: ${message}` : '';
  let text;
  if (zaiCode === 1113) text = 'Z.ai needs a paid balance. Add money to your Z.ai account, then try again.';
  else if (zaiCode === 1302) text = 'Z.ai got too many requests. Wait a moment and try again.';
  else if (zaiCode === 1305) text = 'Z.ai is busy right now. Try again in a moment.';
  else if (zaiCode === 1308 || zaiCode === 1310 || (zaiCode >= 1316 && zaiCode <= 1321)) text = `Z.ai usage limit reached.${quote}`;
  else if (status === 402 || /insufficient[ _](?:balance|quota|credits?|funds)/i.test(said)) text = `${name} is out of money. Add credit to your ${name} account, then try again.`;
  else if (status === 401 || /invalid[ _]api[ _]key|api key not valid|incorrect api key/i.test(said)) text = `${name} rejected your API key. Check it in Settings.`;
  else if (status === 403) text = `${name} blocked the request (key restriction or region).${quote}`;
  else if (status === 429) text = `${name} got too many requests.${quote || ' Wait a moment and try again.'}`;
  else if (status === 404 || /model_not_found|no endpoints|unknown model|model not (?:found|exist)|model\b.{0,80}\bdoes not exist/i.test(said)) text = `${name} doesn't have that model for your key. Pick a different model in Settings.`;
  else if (status === 413 || /context[ _]length|maximum context|available context/i.test(said)) text = `The chat got too long for this ${name} model. Clear or shorten it, then try again.`;
  else if (status >= 500) text = `${name} is having server trouble (HTTP ${status}). Try again shortly.`;
  else if (status) text = `${name}: HTTP ${status}${message ? ` — ${message}` : ''}`;
  else text = message ? `${name}: ${message}` : `${name} returned an error in its response stream.`;

  const error = friendlyFailure(text);
  error.provider = provider;
  error.status = status || null;
  error.code = code;
  error.providerMessage = message;
  return error;
}

// Reads the usual error bodies: {error:{code,message}}, {error:"…"}, {message}, {detail}.
function providerErrorFromBody(provider, status, body, apiKey) {
  const data = (Array.isArray(body) ? body[0] : body) || {};
  const detail = data.error && typeof data.error === 'object' ? data.error : data;
  const message = [detail.message, data.error, data.message, data.detail].find(value => value && typeof value === 'string');
  return providerError(provider, status, detail.code, safeProviderErrorMessage(message, apiKey));
}

async function providerErrorFromResponse(provider, response, apiKey) {
  return providerErrorFromBody(provider, response.status, await response.json().catch(() => ({})), apiKey);
}

// Z.ai's "too many requests" (1302) and "busy" (1305) usually pass within
// seconds, so those two are tried again. `onWait` gets the text to show while
// waiting, then '' when the next try starts.
const ZAI_RETRY_DELAYS_MS = [2000, 5000, 10000];

async function withBusyRetries(provider, attempt, onWait) {
  const total = ZAI_RETRY_DELAYS_MS.length;
  for (let tries = 0; ; tries++) {
    try {
      return await attempt();
    } catch (err) {
      const busy = provider === 'zai' && (err?.code === '1302' || err?.code === '1305');
      if (!busy || err.replyStarted) throw err;
      if (tries >= total) {
        err.message += ` I already tried ${total} more times.`;
        throw err;
      }
      onWait(`${err.code === '1305' ? 'Z.ai is busy' : 'Z.ai got too many requests'}. Trying again (${tries + 1} of ${total})…`);
      await new Promise(resolve => setTimeout(resolve, ZAI_RETRY_DELAYS_MS[tries]));
      onWait('');
    }
  }
}

function parseChatStreamLine(line, apiKey, provider) {
  const trimmed = line.trim();
  if (!trimmed.startsWith('data:')) return null;
  const data = trimmed.slice(5).trim();
  if (data === '[DONE]') return { done: true };

  let event;
  try {
    event = JSON.parse(data);
  } catch {
    return null;
  }

  if (event.error) throw providerErrorFromBody(provider, 0, event, apiKey);
  const choice = event.choices?.[0];
  // Reasoning is a separate field (delta.reasoning, reasoning_content,
  // reasoning_details). Only the reply text is shown.
  const delta = choice?.delta;
  let content = '';
  if (typeof delta?.content === 'string') content = delta.content;
  else if (Array.isArray(delta?.content)) {
    content = delta.content
      .filter(part => !['reasoning', 'thinking', 'reasoning_text'].includes(part?.type))
      .map(part => (typeof part === 'string' ? part : (part?.text || part?.content || '')))
      .join('');
  }
  return { content, finished: !!choice?.finish_reason };
}

const FIRST_CHAT_CONTENT_TIMEOUT_MS = 60000;
const NVIDIA_FIRST_CONTENT_TIMEOUT_MS = 180000; // its free queue can be slow to start
const CHAT_STREAM_IDLE_TIMEOUT_MS = 45000;

function createChatStreamDeadline(controller, provider) {
  const slowStart = provider === 'nvidia';
  const firstContentMs = slowStart ? NVIDIA_FIRST_CONTENT_TIMEOUT_MS : FIRST_CHAT_CONTENT_TIMEOUT_MS;
  const name = PROVIDER_NAMES[provider] || 'the AI provider';
  const firstContentMessage = `No reply text arrived from ${name} within ${slowStart ? '3 minutes' : '60 seconds'}. The stream may be stuck; check the provider status or try again.`;
  let timeoutError = null;
  let firstContentTimer = null;
  let idleTimer = null;
  const aborted = new Promise((_, reject) => {
    controller.signal.addEventListener('abort', () => {
      reject(timeoutError || new Error('The AI request was aborted.'));
    }, { once: true });
  });
  const abortWithError = message => {
    if (controller.signal.aborted) return;
    timeoutError = friendlyFailure(message);
    controller.abort();
  };

  firstContentTimer = setTimeout(() => {
    abortWithError(firstContentMessage);
  }, firstContentMs);

  return {
    aborted,
    receivedFirstContent() {
      clearTimeout(firstContentTimer);
      firstContentTimer = null;
    },
    // Reasoning tokens can arrive for a while before the reply. Each one
    // keeps the wait alive; silence still times out.
    noteActivity() {
      if (!firstContentTimer) return;
      clearTimeout(firstContentTimer);
      firstContentTimer = setTimeout(() => {
        abortWithError(firstContentMessage);
      }, firstContentMs);
    },
    startIdleTimeout() {
      this.clearIdleTimeout();
      idleTimer = setTimeout(() => {
        abortWithError(`The reply from ${name} stopped partway: no data for 45 seconds. Try again or check the provider status.`);
      }, CHAT_STREAM_IDLE_TIMEOUT_MS);
    },
    clearIdleTimeout() {
      clearTimeout(idleTimer);
      idleTimer = null;
    },
    cleanup() {
      clearTimeout(firstContentTimer);
      this.clearIdleTimeout();
    },
  };
}

// ─────────────────────────────────────────────
// CHAT — STREAM AI RESPONSE
// ─────────────────────────────────────────────
// One try at a streamed chat reply. Every try gets its own fresh deadline.
async function readChatReply(provider, apiKey, body, onText) {
  const name = PROVIDER_NAMES[provider] || 'The AI provider';
  const controller = new AbortController();
  let reader = null;
  let receivedContent = false;
  let streamDone = false;
  let secret = apiKey;
  const deadline = createChatStreamDeadline(controller, provider);
  let accumulated = '';
  const visible = createVisibleStream();
  try {
    const target = await Promise.race([chatTarget(provider, apiKey), deadline.aborted]);
    secret = target.apiKey;
    const response = await Promise.race([fetchChat(target, {
      method: 'POST',
      headers: {
        'Content-Type':  'application/json',
        'Authorization': `Bearer ${target.apiKey}`,
        'HTTP-Referer':  window.location.href,
        'X-Title':       'Roleplay Chat',
      },
      body: JSON.stringify(body),
      signal: controller.signal,
    }), deadline.aborted]);
    if (!response.ok) throw await Promise.race([providerErrorFromResponse(provider, response, secret), deadline.aborted]);
    reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';           // holds an incomplete line across chunk reads

    const handleLine = (line) => {
      const event = parseChatStreamLine(line, secret, provider);
      if (!event) return;
      deadline.noteActivity();
      if (event.done || event.finished) streamDone = true;
      if (typeof event.content === 'string' && event.content) {
        const text = visible.push(event.content);
        if (!text) return;
        accumulated += text;
        if (!receivedContent) {
          receivedContent = true;
          deadline.receivedFirstContent();
        }
        onText(accumulated);
      }
    };

    while (!streamDone) {
      try {
        const read = reader.read();
        if (receivedContent) deadline.startIdleTimeout();
        const result = await Promise.race([read, deadline.aborted]);
        if (result.done) break;
        buffer += decoder.decode(result.value, { stream: true });
        const lines = buffer.split('\n');
        buffer = lines.pop();    // keep the last, possibly-incomplete line
        for (const line of lines) { handleLine(line); if (streamDone) break; }
      } finally {
        deadline.clearIdleTimeout();
      }
    }
    buffer += decoder.decode();
    if (buffer && !streamDone) handleLine(buffer); // flush any trailing complete line
    const tail = visible.flush();
    if (tail) {
      accumulated += tail;
      onText(accumulated);
    }
    if (!accumulated.trim()) throw friendlyFailure(`${name} ended the response without any reply text. Try again.`);
    if (!streamDone) throw friendlyFailure(`The connection to ${name} closed before the reply finished. Try again.`);
    return accumulated;
  } catch (err) {
    if (receivedContent && err && typeof err === 'object') err.replyStarted = true;
    throw err;
  } finally {
    deadline.cleanup();
    if (reader) {
      void reader.cancel().catch(() => {});
      try { reader.releaseLock(); } catch {}
    }
  }
}

async function streamAIResponse(chat, character, usePersona, historyMessages = chat.messages) {
  if (!chat || (busyChat && busyChat !== chat)) return;
  busyChat = chat;
  updateChatControls();

  const container = document.getElementById('messages-container');

  // Typing indicator row (bouncing pink hearts)
  const typingRow = document.createElement('div');
  typingRow.className = 'message-row char';
  const typingAvatar = document.createElement('div');
  typingAvatar.className = 'msg-avatar';
  renderAvatarPreview(typingAvatar, character.avatar, character.name);
  const typingWrap   = document.createElement('div');
  typingWrap.className = 'msg-bubble-wrap';
  const typingBubble = document.createElement('div');
  typingBubble.className = 'msg-bubble typing-bubble';
  typingBubble.innerHTML = '<span>♥</span><span>♥</span><span>♥</span>';
  typingWrap.appendChild(typingBubble);
  typingRow.appendChild(typingAvatar);
  typingRow.appendChild(typingWrap);
  streamingRow = typingRow;
  if (currentChat === chat) {
    container.appendChild(typingRow);
    if (isNearChatBottom(container)) scrollToBottom();
  }

  let previewTimer = null;
  let latestPreview = '';
  let previewBubble = typingBubble;
  const queuePreview = text => {
    latestPreview = text;
    if (previewTimer) return;
    previewTimer = setTimeout(() => {
      previewTimer = null;
      const followOutput = currentChat === chat && isNearChatBottom(container);
      previewBubble.classList.remove('typing-bubble');
      previewBubble.textContent = latestPreview;
      if (followOutput) scrollToBottom();
    }, 50);
  };

  const provider = settings.provider || 'deepseek';
  const model = settings.model || getDefaultModel(provider);
  const temp = settings.temperature ?? DEFAULT_TEMPERATURE;
  const apiKey = settings.apiKey;
  const maxTokens = provider === 'groq' ? 500 : undefined;

  let saving = false;
  try {
    // The rented GPU answers one request at a time, so let its summary finish first.
    if (provider === 'mygpu') await waitForMemoryJob(chat.id);
    const userName = (usePersona && settings.persona?.name) || 'User';
    const lastUserMessage = fillPlaceholders(historyMessages.findLast(message => message.role === 'user')?.content, character, userName);
    const guard = (settings.dontPlayAsMe ?? true) && !isOocMessage(lastUserMessage);
    let messages = buildAPIMessages(chat, character, usePersona, historyMessages);
    if (guard) messages = withPlayReminder(messages, character.name, userName);
    const body = { model, temperature: temp, stream: true, messages };
    applyReasoning(body, provider, model, settings.thinkingEnabled ?? false);
    if (provider === 'mygpu') applyMyGpuChatOptions(body);
    if (maxTokens) body.max_tokens = maxTokens;
    const setNote = note => {
      chatRetryNote = note;
      updateChatControls();
    };
    const generate = () => withBusyRetries(provider, () => readChatReply(provider, apiKey, body, queuePreview), setNote);
    const answer = await generate();

    const replaceHistory = historyMessages !== chat.messages;
    let pieces = splitSentences(answer);
    let cut = echoedSentences(pieces, lastUserMessage);
    const reply = replyWithout(answer, pieces, cut);
    saving = true;
    await persistChatMessages(chat, [...historyMessages, reply], storyMemoryPatch(chat, historyMessages));
    saving = false;

    if (currentChat === chat) {
      const followOutput = isNearChatBottom(container);
      if (replaceHistory) {
        streamingRow = null;
        renderMessages();
      } else {
        container.querySelector('.msg-response-action')?.remove();
        typingRow.replaceWith(createMessageEl(reply, chat.messages.length - 1));
      }
      if (followOutput) scrollToBottom();
    }
    streamingRow = null;

    // The reply is saved by now. Whatever goes wrong below, it stays as it is.
    if (guard) {
      const index = chat.messages.length - 1;
      const showReply = message => {
        clearTimeout(previewTimer);
        previewTimer = null;
        const row = currentChat === chat ? container.children[index] : null;
        if (!row) return;
        const followOutput = isNearChatBottom(container);
        row.replaceWith(createMessageEl(message, index));
        if (followOutput) scrollToBottom();
      };
      const check = (text, parts) => sentencesPlayingUser({ provider, model, apiKey, messages, text, pieces: parts, charName: character.name, userName });
      let rewriting = false;
      try {
        setNote('Checking the reply…');
        let next = null;
        const flagged = await check(answer, pieces);
        if (flagged) {
          cut = new Set([...cut, ...flagged]);
          next = replyWithout(answer, pieces, cut);
          if (cutShare(pieces, cut) > 0.5) {
            setNote(`That reply played as ${userName} too much. Writing a new one…`);
            next = null; // if the new try fails, the first reply stays whole
            rewriting = true;
            previewBubble = (currentChat === chat && container.children[index]?.querySelector('.msg-bubble')) || typingBubble;
            const second = await generate();
            setNote('Checking the reply…');
            pieces = splitSentences(second);
            cut = echoedSentences(pieces, lastUserMessage);
            for (const i of (await check(second, pieces)) || []) cut.add(i);
            next = replyWithout(second, pieces, cut);
          }
        }
        if (next && next.content !== reply.content) {
          await persistChatMessages(chat, [...chat.messages.slice(0, index), next]);
          showReply(next);
        } else if (rewriting) showReply(reply);
      } catch (err) {
        console.warn('Reply check skipped', friendlyError(err, provider));
        if (rewriting) showReply(chat.messages[index]);
      }
    }
    void maybeUpdateStoryMemory(chat, character, usePersona);
    return true;

  } catch (err) {
    if (saving) {
      showChatWriteError(err);
      return false;
    }
    console.error('AI response failed', {
      provider,
      model,
      status: err.status || null,
      code: err.code || null,
      detail: safeProviderErrorMessage(err.providerMessage || err.message, apiKey),
    });
    toast(friendlyError(err, provider), 'error', 6000);
    return false;
  } finally {
    chatRetryNote = '';
    clearTimeout(previewTimer);
    typingRow.remove();
    streamingRow = null;
    busyChat = null;
    updateChatControls();
  }
}

// ── Sentences: repeats left out of the prompt, echoes cut from replies ──
// Only whole sentences of 4+ words and 18+ characters count, so short beats
// like "He smiled." are never touched.
const SENTENCE_ABBREVIATION = /(?:^|[\s"“‘'*(])(?:Mr|Mrs|Ms|Dr|St|Jr|Sr|Prof|Capt|Lt|Sgt|Mt|vs|e\.g|i\.e|a\.m|p\.m|[A-HJ-Z])\.$/;
// "Are you okay?" Kael asks. — one sentence, though a capital follows the quote.
const SPOKEN_BY = /^(?:\p{Lu}[\p{L}'’-]*\s+){1,3}(?:says?|said|asks?|asked|adds?|added|repl(?:y|ies|ied)|answer(?:s|ed)?|whisper(?:s|ed)?|murmur(?:s|ed)?|mutter(?:s|ed)?|mumble[sd]?|breathe[sd]?|repeat(?:s|ed)?|echo(?:es|ed)?|call(?:s|ed)?|shout(?:s|ed)?|yell(?:s|ed)?|growl(?:s|ed)?|tease[sd]?|continue[sd]?)(?!\p{L})/u;

function isSentenceEnd(sentence, gap, rest) {
  if (gap.includes('\n')) return true;
  const end = /([.!?…]+)(["'”’*_)\]]*)$/.exec(sentence.slice(-16));
  if (!end) {
    // *A whole action* "Speech", or "Speech" *an action*
    if (/^\**[^*]+[^*\s]\*+$/.test(sentence)) return /^["“*\p{Lu}]/u.test(rest);
    return /^(?:"[^"]+"|“[^”]+”)$/.test(sentence) && rest[0] === '*';
  }
  if (/^\W*\d+\.$/.test(sentence) || SENTENCE_ABBREVIATION.test(sentence.slice(-16))) return false;
  const lowercaseNext = /^\p{Ll}/u.test(rest);
  if (/["'”’]/.test(end[2]) && (lowercaseNext || SPOKEN_BY.test(rest))) return false; // "Go." he said
  return !(lowercaseNext && /\.\.|…/.test(end[1])); // "Well... maybe"
}

// Splits text into { text, gap } pieces, where gap is the whitespace after it.
// Joining every text + gap gives back the original exactly.
function splitSentences(text) {
  const pieces = [];
  const spaces = /\s+/g;
  let from = 0;
  let space;
  while ((space = spaces.exec(text))) {
    const next = space.index + space[0].length;
    const sentence = text.slice(from, space.index);
    if (next < text.length && !isSentenceEnd(sentence, space[0], text.slice(next, next + 80))) continue;
    pieces.push({ text: sentence, gap: space[0] });
    from = next;
  }
  if (from < text.length) pieces.push({ text: text.slice(from), gap: '' });
  return pieces;
}

function normalizeSentence(text) {
  return text.replace(/\*/g, '').replace(/[“”]/g, '"').replace(/[‘’]/g, "'").replace(/…/g, '...')
    .replace(/\s+/g, ' ').toLowerCase().replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, '');
}

function isLongEnoughToCompare(normalized) {
  return normalized.length >= 18 && normalized.split(' ').length >= 4;
}

// Quote marks and asterisks that this piece opens without closing, or closes
// without having opened.
function looseMarkers(text) {
  const open = [];
  const close = [];
  for (const match of text.matchAll(/\*+|["“”]/g)) {
    const mark = match[0];
    const before = text.slice(0, match.index);
    const after = text.slice(match.index + mark.length);
    if (/(?:^|\s)$/.test(before) && /^(?:\s|$)/.test(after)) continue; // a bullet or a *** break
    const opens = mark === '“' || (mark !== '”' && /(?:^|[\s([—–-])[*"“]*$/.test(before) && /^[*"“]*[^\s*"“]/.test(after));
    if (opens) { open.push(mark); continue; }
    const at = open.lastIndexOf(mark === '”' ? '“' : mark);
    if (at === -1) close.push(mark);
    else open.splice(at, 1);
  }
  return { open, close };
}

// Joins the pieces again without the dropped ones. Paragraph breaks stay, and a
// quote mark or asterisk that a kept piece still needs is kept.
function joinWithout(pieces, dropped) {
  let out = '';
  let gap = '';
  let pending = [];
  pieces.forEach((piece, i) => {
    if (!dropped.has(i)) {
      out += gap + pending.filter(mark => !piece.text.startsWith(mark)).join('') + piece.text;
      pending = [];
      gap = piece.gap;
      return;
    }
    const { open, close } = looseMarkers(piece.text);
    for (const mark of close) {
      const at = pending.lastIndexOf(mark === '”' ? '“' : mark);
      if (at !== -1) pending.splice(at, 1);
      else if (out) out += mark;
    }
    pending.push(...open);
    const breaks = value => value.split('\n').length;
    if (!out) gap = '';
    else if (i === pieces.length - 1 || breaks(piece.gap) > breaks(gap)) gap = piece.gap;
  });
  return out + gap;
}

const hasWords = text => /[\p{L}\p{N}]/u.test(text);

// For the outgoing copy only: leaves out bot sentences that an earlier bot
// message in the list already had word for word. Each message depends only on
// the ones before it, so adding a turn never changes what was sent earlier.
function dropRepeatedSentences(messages) {
  const seen = new Set();
  return messages.map(message => {
    if (message.role !== 'assistant' || !message.content) return message;
    const pieces = splitSentences(message.content);
    const keys = pieces.map(piece => normalizeSentence(piece.text));
    const dropped = new Set();
    keys.forEach((key, i) => { if (seen.has(key)) dropped.add(i); });
    for (const key of keys) if (isLongEnoughToCompare(key)) seen.add(key);
    if (!dropped.size) return message;
    if (!pieces.some((piece, i) => !dropped.has(i) && hasWords(piece.text))) dropped.delete(Math.max(...dropped));
    return { ...message, content: joinWithout(pieces, dropped) };
  });
}

const sentenceWords = normalized => normalized.match(/[\p{L}\p{N}]+(?:['-][\p{L}\p{N}]+)*/gu) || [];

const isOocMessage = text => /^\s*[[(]OOC/i.test(String(text || ''));

// Which sentences of a new reply just quote the user's last message back: a
// whole line, speech, action or sentence of theirs. It has to be nearly all of
// the sentence, or nearly all of a speech inside it, so an answer that only
// starts with the same words ("I love you so much more than…") stays.
const ECHO_SHARE = 0.85;

function echoedSentences(pieces, lastUserMessage) {
  const source = String(lastUserMessage || '');
  const dropped = new Set();
  if (!pieces.length || !source.trim() || isOocMessage(source)) return dropped;

  const units = new Map(); // normalized -> may it span several sentences of the reply?
  const addUnit = (text, spans) => {
    const key = normalizeSentence(text);
    if (isLongEnoughToCompare(key)) units.set(key, units.get(key) || spans);
  };
  for (const line of source.split('\n')) {
    addUnit(line, splitSentences(line.trim()).length > 1);
    const parts = [/"[^"]+"/g, /“[^”]+”/g, /\*+[^*]+\*+/g].flatMap(kind => line.match(kind) || []);
    for (const part of [...parts, ...line.split(/\*+[^*]+\*+/)]) addUnit(part, splitSentences(part.trim()).length > 1);
  }
  for (const piece of splitSentences(source)) addUnit(piece.text, false);
  if (!units.size) return dropped;

  const words = []; // { word, piece } for the whole reply
  pieces.forEach((piece, i) => {
    for (const word of sentenceWords(normalizeSentence(piece.text))) words.push({ word, piece: i });
  });
  const quotesIt = (text, wanted) => (text.match(/"[^"]+"|“[^”]+”/g) || []).some(speech => {
    const said = sentenceWords(normalizeSentence(speech));
    return wanted.length >= ECHO_SHARE * said.length && ` ${said.join(' ')} `.includes(` ${wanted.join(' ')} `);
  });
  for (const [unit, spans] of units) {
    const wanted = sentenceWords(unit);
    for (let at = 0; at + wanted.length <= words.length; at++) {
      if (!wanted.every((word, n) => words[at + n].word === word)) continue;
      const first = words[at].piece;
      const last = words[at + wanted.length - 1].piece;
      if (first !== last && !spans) continue;
      const around = words.filter(entry => entry.piece >= first && entry.piece <= last).length;
      if (wanted.length < ECHO_SHARE * around && !(first === last && quotesIt(pieces[first].text, wanted))) continue;
      for (let i = first; i <= last; i++) dropped.add(i);
    }
  }
  return dropped;
}

// The reply to save, without the cut sentences. `uncut` keeps the full original
// for "Undo cut". If nothing would be left, nothing is cut.
function replyWithout(original, pieces, cut) {
  const reply = { role: 'assistant', content: original, timestamp: Date.now() };
  if (!cut.size) return reply;
  const content = joinWithout(pieces, cut);
  return hasWords(content) ? { ...reply, content, uncut: original } : reply;
}

function cutShare(pieces, cut) {
  const size = i => normalizeSentence(pieces[i].text).length;
  const total = pieces.reduce((sum, _, i) => sum + size(i), 0);
  return total ? [...cut].reduce((sum, i) => sum + size(i), 0) / total : 0;
}

// ── "Don't play as me" ──
// The reminder goes after the newest message, never in the system prompt, so the
// start of the prompt stays the same and caching keeps working. It is only in
// what is sent, not in the saved chat.
function withPlayReminder(messages, charName, userName) {
  const last = messages.at(-1);
  if (last?.role !== 'user') return messages;
  const note = `[Writer's note, not part of the story: Never write what ${userName} does, says, thinks, feels or decides. `
    + `That includes staying silent, watching, smirking, nodding, or anything their reflection or voice does on its own. `
    + `It also counts when ${charName} calls ${userName} "you". React only to what ${userName} already wrote. `
    + `If ${charName} asks ${userName} something, stop there. Never quote ${userName}'s message back.]`;
  return [...messages.slice(0, -1), { ...last, content: `${last.content}\n\n${note}` }];
}

const PLAY_CHECK_TIMEOUT_MS = 15000;

function playCheckPrompt(lines, charName, userName) {
  return `[Check of your last reply. Stop the story for this. ${userName} belongs to the human writer, and only they decide what ${userName} does.]

Which of these numbered sentences make up something NEW for ${userName}: an action, a movement, spoken words, a thought, a feeling, a reaction or a decision? Staying silent, waiting, watching, smirking or nodding counts, and so does anything ${userName}'s reflection, voice or body does on its own. When ${charName} or the narration says "you", that means ${userName}.

Do NOT list:
- what ${userName} already did or said in their last message
- ${charName}'s guesses, opinions, questions, orders, wishes or teasing about ${userName}
- what ${charName} or anyone else does, even to ${userName}

${lines.map((line, i) => `${i + 1}. ${line}`).join('\n')}

Answer with only the numbers, separated by commas. If there are none, answer 0. Do not explain.`;
}

// "2, 5", "2-4" or "none". Anything else counts as a failed check (null).
function readCheckAnswer(text, count) {
  const answer = String(text || '').trim().toLowerCase().replace(/\b(?:sentences?|numbers?|and|answer)\b/g, ' ');
  if (/^\W*(?:none|0)\W*$/.test(answer)) return new Set();
  if (!/^[\d\s,.;:&()[\]*–-]+$/.test(answer)) return null;
  const numbers = new Set();
  for (const [, from, to] of answer.matchAll(/(\d+)(?:\s*[–-]\s*(\d+))?/g)) {
    const end = Number(to || from);
    if (Number(from) < 1 || end > count || end < Number(from)) return null;
    for (let n = Number(from); n <= end; n++) numbers.add(n);
  }
  return numbers.size ? numbers : null;
}

// Asks the same model which sentences play the user's character. It continues
// the prompt that made the reply, so a cached prompt is reused, not replaced.
// Returns the piece numbers to cut, or null when the check failed or was slow.
async function sentencesPlayingUser({ provider, model, apiKey, messages, text, pieces, charName, userName }) {
  const checked = pieces.map((_, i) => i).filter(i => hasWords(pieces[i].text));
  const lines = checked.map(i => pieces[i].text.replace(/\s+/g, ' ').trim());
  const thinks = reasoningInfo(provider, model)?.mandatory || provider === 'google';
  const body = {
    model,
    temperature: 0,
    stream: false,
    max_tokens: provider === 'groq' ? 600 : (thinks ? 1600 : 120), // Groq's free limit is per minute
    messages: [...messages, { role: 'assistant', content: text }, { role: 'user', content: playCheckPrompt(lines, charName, userName) }],
  };
  applyReasoning(body, provider, model, false);
  if (provider === 'mygpu') body.cache_prompt = true;

  const controller = new AbortController();
  let timer;
  const tooSlow = new Promise((_, reject) => {
    timer = setTimeout(() => {
      reject(friendlyFailure('The check took over 15 seconds.'));
      controller.abort();
    }, PLAY_CHECK_TIMEOUT_MS);
  });
  const ask = async () => {
    const target = await chatTarget(provider, apiKey);
    const response = await fetchChat(target, {
      method: 'POST',
      headers: {
        'Content-Type':  'application/json',
        'Authorization': `Bearer ${target.apiKey}`,
        'HTTP-Referer':  window.location.href,
        'X-Title':       'Roleplay Chat',
      },
      body: JSON.stringify(body),
      signal: controller.signal,
    });
    if (!response.ok) throw await providerErrorFromResponse(provider, response, target.apiKey);
    const data = await response.json();
    if (data.error) throw providerErrorFromBody(provider, 0, data, target.apiKey);
    const visible = createVisibleStream();
    return visible.push(data.choices?.[0]?.message?.content || '') + visible.flush();
  };
  try {
    const numbers = readCheckAnswer(await Promise.race([ask(), tooSlow]), lines.length);
    return numbers && new Set([...numbers].map(n => checked[n - 1]));
  } catch (err) {
    console.warn('Reply check skipped', friendlyError(err, provider));
    return null;
  } finally {
    clearTimeout(timer);
  }
}

// Puts back everything that was cut from a reply.
async function undoCut(index) {
  if (busyChat || !currentChat || deletingCharacterId === currentChat.id) return;
  const chat = currentChat;
  const { uncut, ...message } = chat.messages[index] || {};
  if (!uncut) return;
  const messages = chat.messages.map((msg, i) => i === index ? { ...message, content: uncut } : msg);
  if (await saveChatHistory(chat, messages, { keepScroll: true })) toast('The full reply is back.', 'success');
}

const DEFAULT_HISTORY_TOKENS = 56000;
const GROQ_HISTORY_TOKENS = 2400;
const MY_GPU_HISTORY_TOKENS = 20000; // 32K context minus system prompt and reply
const MEMORY_CHUNK_MIN = 12;
const MEMORY_CHUNK_MAX = 24;
const MEMORY_MSG_CHARS = 500;
const MEMORY_STORE_CHARS = 4500;
const memoryJobs = new Map(); // chat id -> promise of the running summary
const MEMORY_WAIT_MS = 40000;

// These two cache the start of the prompt, so their history keeps one starting
// point between cuts instead of sliding by a message every turn. The value is
// how many characters of old turns one summary request may fold in.
const CACHED_PROMPT_FOLD_CHARS = { deepseek: 60000, mygpu: 24000 };
const HISTORY_CUT_TO = 0.65;
const HISTORY_USER_SLACK = 1.1;
const HISTORY_MIN_TOKENS = 1000;
const MEMORY_HEADING = '\n\nRolling story memory (condensed from earlier turns; treat it as established continuity, not as new dialogue):\n';
const MEMORY_GAP_NOTE = '\n\nA few turns between this memory and the recent messages are still being folded in.';
const heldMemory = new Map(); // chat id -> { start, caughtUp, text }: the memory text the prompt shows

const SFW_WRITING_CRAFT = [
  'Writing craft:',
  'Write laconic, active prose. Cut filler such as "began to", "started to", "seemed to", "appeared to", "managed to", and "the fact that". Prefer active voice. Skip purple prose and thesaurus words chosen only to sound fancy.',
  'Refer to named characters by name or pronouns. Do not substitute epithets such as "the taller man" or "the dark-haired boy". Call eyes eyes, not orbs. Do not use cliché blush lines such as "beet red".',
  'Show emotion through behavior, silence, and choices. Do not name that emotion in the same beat. Summarize mundane routines instead of padding them out.',
  'Start a new paragraph for each speaker. Prefer "said" or an action tag over synonym tags. Keep tense consistent. Use short sentences for tension and longer ones for downtime. Break up walls of text. Never speak, act, think, or decide for the user\'s character.',
  'Keep flaws, boundaries, and realistic friction. Do not make a character instantly worship or agree with someone unless the scene has earned it.',
].join('\n');

const NSFW_WRITING_CRAFT = [
  'Intimate scenes, on top of that craft:',
  'Ground the scene in why and how it is happening (tender, rough, desperate, forbidden, post-conflict) before mechanical action.',
  'Pair a physical action with a specific sensory or emotional reaction. Do not list movements. Keep who leads, who hesitates, who gets flustered, and the real relationship between these characters.',
  'Write dialogue the way these characters talk: simple tags, untagged quick exchanges, pauses, and subtext. Filter sensory detail through the character rather than generic flowery description.',
  'Build the scene from who these people are: their job, habits, flaws, and what they want from each other. If it could happen between any two strangers, make it more specific.',
  'Know why each person gives in, what it could cost them, and what changes between them afterward. Have a rough direction in mind, but never announce it, and change it when the user does something different.',
  'Go in order and let things build. Do not skip time, rush to the payoff, or wrap the scene up early. The user sets the pace.',
  'Remember what was said, worn, moved, and promised, and bring small details back later.',
  'Lean into whoever has the most to lose or is most out of their depth. No character is perfect, always smooth, or always in control. Show the user\'s character only from the outside, never their thoughts.',
  'Moans only happen while someone is being touched in that moment. When the touching stops, they stop. A character who is talking, arguing, getting dressed, picking something up, or leaving makes no sexual sounds, even if earlier replies did it.',
  'Moans and other sounds are reactions. Each one answers something that just happened, and it matches how intense the moment is: quiet, held-back breaths early on, louder and messier only later.',
  'Write most sounds as description (his breath catches, a low groan he tries to swallow). When a sound is spelled out in dialogue, keep it short and natural, such as \'ah\' or \'mm\', at most one or two per reply, never long strings of repeated letters.',
  'Let sounds break into speech: a sentence cut off, a word lost halfway, a name said wrong. Do not put a moan before every line, and do not use the same sound or description twice in a row.',
  'Each character sounds like himself. A quiet man stays mostly quiet and gives himself away in small ways, a loud one is only loud during the act itself and talks normally the rest of the time, a proud one tries to hide it. Never write sounds for the user\'s character.',
  'Keep the boundaries and consent the scene has already established.',
].join('\n');

function estimateTokens(content) {
  return Math.ceil(String(content || '').length / 4) + 4;
}

function readHistoryBudget() {
  const raw = Number(document.getElementById('history-budget')?.value);
  if (!Number.isFinite(raw)) return settings.historyTokenBudget || DEFAULT_HISTORY_TOKENS;
  return Math.min(128000, Math.max(4000, Math.round(raw)));
}

function historyTokenLimit() {
  if ((settings.provider || 'deepseek') === 'groq') return GROQ_HISTORY_TOKENS;
  if (settings.provider === 'mygpu') return MY_GPU_HISTORY_TOKENS;
  const configured = Number(settings.historyTokenBudget);
  if (Number.isFinite(configured) && configured >= 4000) return Math.min(Math.round(configured), 128000);
  return DEFAULT_HISTORY_TOKENS;
}

function selectedWritingMode(group = 'char-writing-mode') {
  return document.querySelector(`input[name="${group}"]:checked`)?.value === 'nsfw' ? 'nsfw' : 'sfw';
}

function setCharWritingMode(mode) {
  const value = mode === 'nsfw' ? 'nsfw' : 'sfw';
  const input = document.querySelector(`input[name="char-writing-mode"][value="${value}"]`);
  if (input) input.checked = true;
}

function effectiveWritingMode(character) {
  return character?.writingMode === 'nsfw' ? 'nsfw' : 'sfw';
}

function writingCraftFor(character) {
  return effectiveWritingMode(character) === 'nsfw' ? `${SFW_WRITING_CRAFT}\n\n${NSFW_WRITING_CRAFT}` : SFW_WRITING_CRAFT;
}

function storyMemoryPatch(chat, messages) {
  const covered = chat.memoryThrough || 0;
  if (!covered || !chat.storyMemory) return null;
  const source = chat.messages || [];
  const samePrefix = messages.length >= covered && messages.slice(0, covered).every((message, index) =>
    message?.content === source[index]?.content && message?.role === source[index]?.role);
  if (samePrefix) return null;
  heldMemory.delete(chat.id);
  return { storyMemory: '', memoryThrough: 0 };
}

function memoryCoversHistory(chat, historyMessages) {
  const covered = chat?.memoryThrough || 0;
  if (!covered || !chat?.storyMemory) return false;
  if (covered > historyMessages.length) return false;
  const source = chat.messages || [];
  for (let i = 0; i < covered; i++) {
    if (historyMessages[i]?.content !== source[i]?.content || historyMessages[i]?.role !== source[i]?.role) return false;
  }
  return true;
}

async function persistStoryMemory(chat, memoryThrough, storyMemory, anchorContent) {
  let applied = false;
  await dbWrite('chats', (tx) => {
    const store = tx.objectStore('chats');
    const request = store.get(chat.id);
    request.onsuccess = () => {
      const saved = request.result;
      if (!saved) return;
      const msgs = saved.messages || [];
      if ((saved.memoryThrough || 0) > memoryThrough) return;
      const anchor = msgs[memoryThrough - 1];
      if (!anchor || anchor.content !== anchorContent) return;
      store.put({ ...saved, storyMemory, memoryThrough });
      applied = true;
    };
  });
  if (applied && chat.messages?.[memoryThrough - 1]?.content === anchorContent && (chat.memoryThrough || 0) <= memoryThrough) {
    chat.storyMemory = storyMemory;
    chat.memoryThrough = memoryThrough;
  }
}

async function requestStorySummary(prompt) {
  const provider = settings.provider || 'deepseek';
  const model = settings.model || getDefaultModel(provider);
  const apiKey = settings.apiKey;
  if (!apiKey) return '';
  const info = reasoningInfo(provider, model);
  const body = {
    model,
    temperature: 0.2,
    stream: false,
    max_tokens: info?.mandatory ? 1600 : (provider === 'groq' ? 700 : 900),
    messages: [
      { role: 'system', content: 'You condense roleplay transcripts into factual rolling story memory. Output only the updated memory, with no preamble.' },
      { role: 'user', content: prompt },
    ],
  };
  applyReasoning(body, provider, model, false);
  const target = await chatTarget(provider, apiKey);
  const response = await fetchChat(target, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Authorization': `Bearer ${target.apiKey}`,
      'HTTP-Referer': window.location.href,
      'X-Title': 'Roleplay Chat',
    },
    body: JSON.stringify(body),
  });
  if (!response.ok) throw await providerErrorFromResponse(provider, response, target.apiKey);
  const data = await response.json();
  const visible = createVisibleStream();
  const text = (visible.push(data.choices?.[0]?.message?.content || '') + visible.flush()).trim();
  return text.replace(/^```(?:\w+)?\s*/i, '').replace(/\s*```$/, '').trim().slice(0, MEMORY_STORE_CHARS);
}

// Where the kept history begins. Walks the whole chat: when the running total
// goes over the budget, it cuts to about 65% at once and keeps that start until
// it is over again. It depends only on the messages and the budget, so new
// turns, a reload or a regenerated reply all land on the same start. Cuts
// normally happen at a bot reply; the user's turn gets a little slack.
function historyWindowStart(messages, tokenOf, budget) {
  let start = 0;
  let total = 0;
  for (let i = 0; i < messages.length; i++) {
    total += tokenOf(i);
    if (total <= (messages[i].role === 'assistant' ? budget : budget * HISTORY_USER_SLACK)) continue;
    while (total > budget * HISTORY_CUT_TO && start < i - 1) total -= tokenOf(start++);
  }
  return start;
}

function cachedHistoryStart(messages, contents, systemContent) {
  const reserve = Math.ceil((MEMORY_STORE_CHARS + MEMORY_HEADING.length + MEMORY_GAP_NOTE.length) / 4);
  const budget = Math.max(HISTORY_MIN_TOKENS, historyTokenLimit() - estimateTokens(systemContent) - reserve);
  const tokens = contents.map(content => estimateTokens(content));
  return historyWindowStart(messages, i => tokens[i], budget);
}

// The memory text for a prompt that starts at `start`. It stays word for word
// the same until the start moves, except once: when the summary has caught up.
// Returns '' when there is no memory to show.
function heldMemoryText(chat, messages, start) {
  const covers = memoryCoversHistory(chat, messages);
  const caughtUp = covers && chat.memoryThrough >= start;
  let held = heldMemory.get(chat.id);
  if (!held || held.start !== start || (caughtUp && !held.caughtUp) || (held.text && !covers)) {
    let text = '';
    if (covers) {
      text = MEMORY_HEADING + String(chat.storyMemory).trim().slice(0, MEMORY_STORE_CHARS);
      if (!caughtUp) text += MEMORY_GAP_NOTE;
    }
    held = { start, caughtUp, text };
    heldMemory.set(chat.id, held);
  }
  return held.text;
}

async function waitForMemoryJob(chatId) {
  const job = memoryJobs.get(chatId);
  if (!job) return;
  let timer;
  await Promise.race([job, new Promise(resolve => { timer = setTimeout(resolve, MEMORY_WAIT_MS); })]);
  clearTimeout(timer);
}

function memoryLine(message, character, userName, resolveNames) {
  const speaker = message.role === 'assistant' ? (character?.name || 'Character') : userName;
  const content = resolveNames(message.content).replace(/\s+/g, ' ').trim();
  const clipped = content.length > MEMORY_MSG_CHARS ? content.slice(0, MEMORY_MSG_CHARS).trimEnd() + '…' : content;
  return `${speaker}: ${clipped}`;
}

async function maybeUpdateStoryMemory(chat, character, usePersona, { initialOnly = false } = {}) {
  if (!chat?.id || memoryJobs.has(chat.id) || !settings.apiKey) return;
  if (initialOnly && chat.storyMemory) return;
  const messages = chat.messages || [];
  const { systemContent, userName, resolveNames } = baseSystemPrompt(character, usePersona);
  const foldChars = CACHED_PROMPT_FOLD_CHARS[settings.provider || 'deepseek'];
  if (foldChars) {
    // Only turns that a cut has dropped, and all of them in one request if they fit.
    const start = cachedHistoryStart(messages, messages.map(message => resolveNames(message.content)), systemContent);
    let end = chat.memoryThrough || 0;
    const lines = [];
    for (let chars = 0; end < start; end++) {
      const line = memoryLine(messages[end], character, userName, resolveNames);
      chars += line.length + 1;
      if (lines.length && chars > foldChars) break;
      lines.push(line);
    }
    if (lines.length) await startMemoryJob(chat, messages, end, lines);
    return;
  }
  if (messages.length < MEMORY_CHUNK_MIN) return;
  const budget = Math.max(800, historyTokenLimit() - 1500);
  let recentCount = 0;
  let remaining = budget;
  for (let i = messages.length - 1; i >= 0; i--) {
    const cost = estimateTokens(resolveNames(messages[i].content));
    if (recentCount && cost > remaining) break;
    recentCount++;
    remaining -= cost;
  }
  const rawStart = messages.length - recentCount;
  const covered = chat.memoryThrough || 0;
  if (rawStart - covered < MEMORY_CHUNK_MIN) return;
  const end = Math.min(rawStart, covered + MEMORY_CHUNK_MAX);
  if (end - covered < MEMORY_CHUNK_MIN) return;

  const lines = messages.slice(covered, end).map(message => memoryLine(message, character, userName, resolveNames));
  await startMemoryJob(chat, messages, end, lines);
}

function startMemoryJob(chat, messages, end, lines) {
  const job = foldStoryMemory(chat, messages, end, lines).finally(() => memoryJobs.delete(chat.id));
  memoryJobs.set(chat.id, job);
  return job;
}

async function foldStoryMemory(chat, messages, end, lines) {
  const provider = settings.provider || 'deepseek';
  try {
    const previous = (chat.storyMemory || '').trim() || '(none)';
    const prompt = [
      'Update the rolling story memory. Keep still-true facts from the previous memory and fold in the newly dropped turns.',
      'Include only key plot events, established facts, character relationships, promises and secrets, physical and location continuity, and the current scene state.',
      'Drop greetings, filler, and repeated beats. Do not write dialogue and do not invent events. Plain prose, under 700 words.',
      '',
      'Previous memory:',
      previous,
      '',
      'Newly dropped turns:',
      lines.join('\n'),
    ].join('\n');
    const updated = await requestStorySummary(prompt);
    if (!updated) return;
    await persistStoryMemory(chat, end, updated, messages[end - 1].content);
  } catch (err) {
    console.warn('Story memory update skipped', friendlyError(err, provider));
  }
}

// The system prompt before any story memory. Shared by the chat request and the
// memory update so both work out the same history start.
function baseSystemPrompt(character, usePersona) {
  const persona = usePersona ? settings.persona : null;
  const userName = persona?.name || 'User';
  const resolveNames = text => fillPlaceholders(text, character, userName) || '';
  let systemContent = [
    `Write the roleplay as ${character.name}, using the character card for voice, motives, and relationships.`,
    'Respond to the user’s latest turn and carry forward established events, decisions, and unresolved goals. Let the character take initiative when it fits their motives and circumstances.',
    'Base the character’s reactions on what they could have observed, learned, or reasonably inferred. Private narration from the user can inform the writing without becoming character knowledge.',
    'Leave the user’s new dialogue, actions, thoughts, and decisions to them. Use concrete details and let the scene and character’s voice guide the pace and length of the reply.',
    writingCraftFor(character),
    `Character card:\n${resolveNames(character.personality)}`,
  ].join('\n\n');

  if (persona?.name || persona?.description) {
    const userInfo = [persona.name, persona.description].filter(Boolean).join('\n');
    systemContent += `\n\nUser persona:\n${userInfo}`;
  }

  if (settings.oocEnabled ?? true) {
    systemContent += '\n\nTreat [OOC: ...] or (OOC: ...) at the start of a user message or on its own line as a writer’s note. Answer it directly starting with [OOC]: and pause the scene until the next in-character turn.';
  }

  return { systemContent, userName, resolveNames };
}

function earlierSceneExcerpt(messages, omitted, character, userName, resolveNames) {
  const heading = '\n\nEarlier scene context (some intervening turns were omitted):';
  const excerpts = messages.slice(0, Math.min(omitted, 2)).map(message => {
    const content = resolveNames(message.content);
    const excerpt = content.length > 720 ? content.slice(0, 720).trimEnd() + '…' : content;
    const speaker = message.role === 'assistant' ? character.name : userName;
    return `\n${speaker}: ${excerpt}`;
  });
  return heading + excerpts.join('');
}

function buildAPIMessages(chat, character, usePersona, historyMessages = chat.messages) {
  const base = baseSystemPrompt(character, usePersona);
  const { userName, resolveNames } = base;
  let { systemContent } = base;
  const all = historyMessages || [];

  if (CACHED_PROMPT_FOLD_CHARS[settings.provider || 'deepseek']) {
    const contents = all.map(message => resolveNames(message.content));
    const start = cachedHistoryStart(all, contents, systemContent);
    if (start) systemContent += heldMemoryText(chat, all, start) || earlierSceneExcerpt(all, start, character, userName, resolveNames);
    else heldMemory.delete(chat.id);
    const kept = all.slice(start).map((message, i) => ({ role: message.role, content: contents[start + i] }));
    return [{ role: 'system', content: systemContent }, ...dropRepeatedSentences(kept)];
  }

  const limit = historyTokenLimit();
  const recentHistory = budget => {
    const recent = [];
    let remaining = budget;
    for (let i = all.length - 1; i >= 0; i--) {
      const content = resolveNames(all[i].content);
      const cost = estimateTokens(content);
      // The latest turn is the user's current input, even when it exceeds the estimate.
      if (recent.length && cost > remaining) break;
      recent.push({ role: all[i].role, content });
      remaining -= cost;
    }
    return recent.reverse();
  };

  let historyBudget = limit - estimateTokens(systemContent);
  let recent = recentHistory(Math.max(historyBudget, 0));
  const omitted = all.length - recent.length;
  if (omitted > 0 && historyBudget > 0 && recent.length) {
    let earlier = '';
    if (memoryCoversHistory(chat, all)) {
      const memoryText = String(chat.storyMemory).trim().slice(0, MEMORY_STORE_CHARS);
      const gap = omitted - (chat.memoryThrough || 0);
      earlier = MEMORY_HEADING + memoryText;
      if (gap > 0) earlier += MEMORY_GAP_NOTE;
    } else {
      earlier = earlierSceneExcerpt(all, omitted, character, userName, resolveNames);
    }
    const contextBudget = historyBudget - estimateTokens(earlier);
    const latestCost = estimateTokens(recent.at(-1).content);
    if (contextBudget >= latestCost) {
      systemContent += earlier;
      recent = recentHistory(contextBudget);
      const covered = chat.memoryThrough || 0;
      if (memoryCoversHistory(chat, all) && all.length - recent.length > covered && !earlier.includes('still being folded in')) {
        const note = MEMORY_GAP_NOTE;
        const notedBudget = contextBudget - estimateTokens(note);
        if (notedBudget >= latestCost) {
          systemContent += note;
          recent = recentHistory(notedBudget);
        }
      }
    }
  }

  return [{ role: 'system', content: systemContent }, ...dropRepeatedSentences(recent)];
}

let chatRetryNote = ''; // shown above the message box while a reply is retried or checked

function updateChatControls() {
  document.getElementById('send-btn').disabled = !!busyChat;
  document.getElementById('btn-clear-chat').disabled = !!busyChat;
  const status = document.getElementById('chat-status');
  status.textContent = busyChat && busyChat !== currentChat ? 'Reply in progress in another chat' : (busyChat ? chatRetryNote : '');
  status.hidden = !status.textContent;
  document.getElementById('messages-container').classList.toggle('chat-busy', !!busyChat);
}

// ─────────────────────────────────────────────
// CHAT — MESSAGE ACTIONS
// ─────────────────────────────────────────────
async function saveChatHistory(chat, messages, { keepScroll = false } = {}) {
  busyChat = chat;
  updateChatControls();
  try {
    await persistChatMessages(chat, messages, storyMemoryPatch(chat, messages));
    if (currentChat === chat) {
      const container = document.getElementById('messages-container');
      const scrollTop = container.scrollTop;
      renderMessages();
      if (keepScroll) container.scrollTop = scrollTop;
      else scrollToBottom();
    }
    return true;
  } catch (err) {
    showChatWriteError(err);
    return false;
  } finally {
    busyChat = null;
    updateChatControls();
  }
}

async function deleteMessage(index) {
  if (busyChat || !currentChat || deletingCharacterId === currentChat.id) return;
  const chat = currentChat;
  const ok = await confirm('Delete this message and all messages after it?');
  if (!ok || busyChat || currentChat !== chat || deletingCharacterId === chat.id) return;

  await saveChatHistory(chat, chat.messages.slice(0, index));
}

function openEditMessage(index) {
  if (busyChat || !currentChat) return;
  editMsgIndex = index;
  const msg = currentChat.messages[index];
  document.getElementById('edit-msg-input').value = msg.content;
  document.getElementById('btn-save-edit-msg').textContent =
    msg.role === 'assistant' ? 'Save' : 'Save & Resend';
  rememberTrigger('edit-msg-backdrop');
  document.getElementById('edit-msg-backdrop').classList.add('open');
  syncPageInert();
  document.getElementById('edit-msg-input').focus({ preventScroll: true });
}

function closeEditMessage() {
  const wasOpen = document.getElementById('edit-msg-backdrop').classList.contains('open');
  document.getElementById('edit-msg-backdrop').classList.remove('open');
  editMsgIndex = null;
  if (wasOpen) {
    syncPageInert();
    restoreTrigger('edit-msg-backdrop');
  }
}

// Bot replies are edited in place: the new text replaces the stored reply,
// so every later request sends the edited version as chat history.
async function saveEditedReply() {
  if (busyChat || !currentChat || deletingCharacterId === currentChat.id) return;
  const newContent = document.getElementById('edit-msg-input').value.trim();
  if (!newContent) { toast('Message cannot be empty.', 'error'); return; }

  const chat = currentChat;
  const index = editMsgIndex;
  closeEditMessage();
  if (chat.messages[index].content === newContent) return;
  const { uncut, ...edited } = chat.messages[index]; // the edit replaces the uncut version too
  const messages = chat.messages.map((msg, i) => i === index ? { ...edited, content: newContent } : msg);
  if (await saveChatHistory(chat, messages, { keepScroll: true })) {
    toast('Reply updated.', 'success');
  } else if (currentChat === chat && editMsgIndex === null) {
    openEditMessage(index);
    document.getElementById('edit-msg-input').value = newContent;
  }
}

async function saveEditMessage() {
  if (editMsgIndex !== null && currentChat?.messages[editMsgIndex]?.role === 'assistant') {
    await saveEditedReply();
    return;
  }
  if (editMsgIndex === null || !canRequestChatReply({ showSettings: false })) return;
  const input = document.getElementById('edit-msg-input');
  const newContent = input.value.trim();
  if (!newContent) { toast('Message cannot be empty.', 'error'); return; }

  const chat = currentChat;
  const index = editMsgIndex;
  const edited = { ...chat.messages[index], content: newContent, timestamp: Date.now() };
  const historyMessages = [...chat.messages.slice(0, index), edited];
  closeEditMessage();

  const saved = await streamAIResponse(chat, currentChar, chatUsePersona, historyMessages);
  if (!saved && currentChat === chat && editMsgIndex === null &&
      !document.getElementById('settings-panel').classList.contains('open')) {
    openEditMessage(index);
    input.value = newContent;
  }
}

async function regenerateLastAI() {
  if (!canRequestChatReply() || currentChat.messages.at(-1)?.role !== 'assistant') return;
  const historyMessages = currentChat.messages.slice(0, -1);
  await streamAIResponse(currentChat, currentChar, chatUsePersona, historyMessages);
}

async function retryChatReply() {
  if (!canRequestChatReply() || currentChat.messages.at(-1)?.role !== 'user') return;
  await streamAIResponse(currentChat, currentChar, chatUsePersona);
}

async function clearChat() {
  if (busyChat || !currentChat || deletingCharacterId === currentChat.id) return;
  const chat = currentChat;
  const ok = await confirm('Clear all messages in this chat?');
  if (!ok || busyChat || currentChat !== chat || deletingCharacterId === chat.id) return;

  const opening = currentChar.openingMessage;
  const messages = opening ? [{ role: 'assistant', content: opening, timestamp: Date.now() }] : [];
  if (await saveChatHistory(chat, messages)) toast('Chat cleared.', 'success');
}

// ─────────────────────────────────────────────
// TEXTAREA AUTO-RESIZE
// ─────────────────────────────────────────────
function resizeTextarea(el) {
  el.style.height = 'auto';
  el.style.height = Math.min(el.scrollHeight, 160) + 'px';
}

// ─────────────────────────────────────────────
// DATA — EXPORT / IMPORT
// ─────────────────────────────────────────────
async function exportData() {
  const chars = await dbGetAll('characters');
  const chats = await dbGetAll('chats');
  const s     = await dbGet('settings', 'app');

  const hiddenBots    = JSON.parse(localStorage.getItem('hidden-discover') || '[]');
  const discoverState = JSON.parse(localStorage.getItem('discover-state')  || 'null');

  const data = { characters: chars, chats, settings: s, hiddenBots, discoverState, exportedAt: new Date().toISOString() };
  const json = JSON.stringify(data, null, 2);
  const filename = `roleplay-backup-${Date.now()}.json`;

  // Mobile browsers (Opera GX, iOS) ignore the download attribute and just
  // open the file in a tab. Prefer the native share sheet there so it can
  // actually be saved to Files.
  try {
    const file = new File([json], filename, { type: 'application/json' });
    if (navigator.canShare && navigator.canShare({ files: [file] })) {
      await navigator.share({ files: [file], title: 'Roleplay backup' });
      localStorage.setItem('rp-last-backup', Date.now().toString());
      toast('Backup ready — choose "Save to Files".', 'success');
      return;
    }
  } catch (err) {
    if (err && err.name === 'AbortError') return; // user closed the share sheet
    // any other failure — fall through to the download method
  }

  // Desktop fallback: classic download link
  const blob = new Blob([json], { type: 'application/json' });
  const url  = URL.createObjectURL(blob);
  const a    = document.createElement('a');
  a.href     = url;
  a.download = filename;
  a.click();
  URL.revokeObjectURL(url);
  localStorage.setItem('rp-last-backup', Date.now().toString());
  toast('Data exported.', 'success');
}

function storeBackupRecords({ characters, chats = [], settings: importedSettings }) {
  const stores = ['characters', 'chats'];
  if (importedSettings) stores.push('settings');
  return dbWrite(stores, tx => {
    const characterStore = tx.objectStore('characters');
    const chatStore = tx.objectStore('chats');
    characters.forEach(char => characterStore.put(char));
    chats.forEach(chat => chatStore.put(chat));
    if (importedSettings) tx.objectStore('settings').put(importedSettings);
  });
}

async function importData(file) {
  try {
    const data = JSON.parse(await file.text());
    if (!Array.isArray(data?.characters) || !Array.isArray(data.chats ?? []) ||
        data.characters.some(char => !char?.id || typeof char.name !== 'string') ||
        (data.chats ?? []).some(chat => !chat?.id || !Array.isArray(chat.messages) ||
          chat.messages.some(msg => !['user', 'assistant'].includes(msg?.role) || typeof msg.content !== 'string')) ||
        (data.settings && data.settings.id !== 'app')) {
      throw new Error('Invalid backup file.');
    }

    const ok = await confirm('Import will replace matching characters, chats, and settings from this backup. Continue?');
    if (!ok) return;
    if (busyChat || deletingCharacterId) {
      toast('Wait for the current chat operation to finish before importing.', 'error');
      return;
    }

    if (autoSaveTimer !== null) await saveSettings({ silent: true });
    await storeBackupRecords({ ...data, chats: data.chats ?? [] });
    if (data.settings) settings = data.settings;

    await loadCharacters();
    populateSettingsForm();
    if (currentChat) {
      const settingsOpen = document.getElementById('settings-panel').classList.contains('open');
      if (settingsOpen) closeSettings();
      await openChat(currentChat.id, chatUsePersona, { fromHistory: true });
      if (settingsOpen) openSettings();
    }
    try {
      if (Array.isArray(data.hiddenBots)) localStorage.setItem('hidden-discover', JSON.stringify(data.hiddenBots));
      if (data.discoverState) localStorage.setItem('discover-state', JSON.stringify(data.discoverState));
    } catch (err) {
      toast('Chats and characters imported. Discover preferences could not be saved.', 'error');
      return;
    }
    toast('Data imported successfully.', 'success');
  } catch (err) {
    toast('Import failed: ' + (err.message || 'Could not save the backup.'), 'error', 6000);
  }
}

// ─────────────────────────────────────────────
// INIT — WIRE UP ALL EVENTS
// ─────────────────────────────────────────────
async function migrateAvatars() {
  try {
    const chars = await dbGetAll('characters');
    for (const char of chars) {
      if (!char.avatar || char.avatar.length <= 40000) continue;
      const compressed = await compressImageToBase64(char.avatar);
      if (!compressed || compressed.length >= char.avatar.length) continue;

      await dbWrite('characters', tx => {
        const store = tx.objectStore('characters');
        const request = store.get(char.id);
        request.onsuccess = () => {
          const latest = request.result;
          if (latest?.avatar === char.avatar) store.put({ ...latest, avatar: compressed });
        };
      });
    }

    // Only the persona avatar is shrunk. The chat background fills the whole
    // screen, so it is kept at the size it was uploaded.
    const saved = await dbGet('settings', 'app');
    const avatar = saved?.persona?.avatar;
    const newAvatar = avatar?.length > 40000 ? await compressImageToBase64(avatar) : null;
    if (!newAvatar || newAvatar.length >= avatar.length) return;

    await dbWrite('settings', tx => {
      const store = tx.objectStore('settings');
      const request = store.get('app');
      request.onsuccess = () => {
        const latest = request.result;
        if (latest?.persona?.avatar !== avatar) return;
        latest.persona.avatar = newAvatar;
        store.put(latest);
      };
    });
  } catch { /* migration is best-effort */ }
}

// ─────────────────────────────────────────────
// DATA SAFETY — prevent the silent IndexedDB eviction that caused data loss
// ─────────────────────────────────────────────

// Ask the browser to mark our storage persistent so it won't be evicted
// under storage pressure (the thing that wiped the old characters).
async function requestPersistentStorage() {
  try {
    if (!navigator.storage?.persist) return;
    if (await navigator.storage.persisted?.()) return; // already persistent
    await navigator.storage.persist();
  } catch { /* not supported — best effort */ }
}

// Warn before the browser starts evicting, not after.
async function checkStorageHealth() {
  try {
    if (!navigator.storage?.estimate) return;
    const { usage = 0, quota = 0 } = await navigator.storage.estimate();
    if (quota && usage / quota > 0.85) {
      toast('⚠️ Storage almost full — export a backup soon so nothing gets lost.', 'error', 9000);
    }
  } catch {}
}

// Rolling text-only snapshot in localStorage as a last-ditch recovery if the
// IndexedDB is cleared. Avatars/images are stripped to stay within limits.
let _snapshotTimer = null;
let _snapshotIdleId = null;
function scheduleLocalSnapshot() {
  clearTimeout(_snapshotTimer);
  if (_snapshotIdleId !== null) {
    window.cancelIdleCallback?.(_snapshotIdleId);
    _snapshotIdleId = null;
  }
  _snapshotTimer = setTimeout(() => {
    _snapshotTimer = null;
    if (window.requestIdleCallback) {
      _snapshotIdleId = window.requestIdleCallback(() => {
        _snapshotIdleId = null;
        void saveLocalSnapshot();
      }, { timeout: 30000 });
    } else {
      _snapshotTimer = setTimeout(() => {
        _snapshotTimer = null;
        void saveLocalSnapshot();
      }, 10000);
    }
  }, 3000);
}
async function saveLocalSnapshot() {
  try {
    if (!db) return;
    const chars = (await dbGetAll('characters')).map(c => ({ ...c, avatar: null }));
    const chats = await dbGetAll('chats');
    const snapshot = JSON.stringify({
      characters: chars,
      chats: chats.map(c => ({ ...c, messages: (c.messages || []).slice(-30) })),
      savedAt: Date.now(),
      trimmed: true,
    });
    localStorage.setItem('rp-snapshot', snapshot);
  } catch { /* serialization issue — skip */ }
}

// On startup, if the DB looks empty but a snapshot exists, offer to restore.
async function checkRecovery() {
  try {
    if (characters.length > 0) return;
    const raw = localStorage.getItem('rp-snapshot');
    if (!raw) return;
    const snap = JSON.parse(raw);
    const hasData = snap?.characters?.length || snap?.chats?.length;
    if (!hasData) return;
    const when = new Date(snap.savedAt).toLocaleString();
    const ok = await confirm(`Your characters are empty, but a local backup from ${when} was found. Restore it?\n\n(Text is recovered; avatars may need re-adding.)`);
    if (!ok) return;
    await storeBackupRecords({ characters: snap.characters || [], chats: snap.chats || [] });
    await loadCharacters();
    toast('Recovered from local snapshot. Export a full backup now to be safe.', 'success', 7000);
  } catch {}
}

// Gentle reminder to export a real (file) backup if it's been a while.
function backupReminder() {
  try {
    const last = parseInt(localStorage.getItem('rp-last-backup') || '0', 10);
    if (!last || (Date.now() - last) / 86400000 > 3) {
      toast('💾 Tip: tap the ↑ export button now and then to keep a safe backup.', '', 6000);
    }
  } catch {}
}

async function init() {
  db       = await openDB();
  void requestPersistentStorage();
  settings = (await dbGet('settings', 'app')) || { id: 'app' };
  const modelNotice = await replaceRetiredModels();
  if (settings.apiKey) warmupAPIConnection();
  if (modelNotice) toast(modelNotice, '', 7000);
  await loadRosieHistory();

  await loadCharacters();
  await checkRecovery();

  applyChatBg();

  // Run avatar compression migration in background after UI is ready
  setTimeout(migrateAvatars, 2000);
  setTimeout(checkStorageHealth, 3000);
  setTimeout(backupReminder, 4500);

  placeCharacterSearch();
  const savedChat = (() => {
    try { return JSON.parse(sessionStorage.getItem('activeChat')); } catch { return null; }
  })();
  showScreen('home-screen');
  if (history.state?.screen === 'chat') {
    const historyChat = history.state.charId ? history.state : savedChat;
    if (historyChat?.charId && !history.state.charId) {
      history.replaceState({ ...historyChat, screen: 'chat' }, '');
    }
    await openChat(historyChat?.charId, historyChat?.usePersona ?? true, { fromHistory: true });
  } else {
    history.replaceState({ screen: 'home' }, '');
    if (savedChat?.charId) await openChat(savedChat.charId, savedChat.usePersona ?? true);
    sessionStorage.removeItem('activeChat');
  }

  // ── Settings panel ──────────────────────────
  document.getElementById('btn-open-settings').addEventListener('click', openSettings);
  document.getElementById('btn-close-settings').addEventListener('click', closeSettings);
  document.getElementById('settings-overlay').addEventListener('click', closeSettings);
  document.getElementById('btn-save-settings').addEventListener('click', () => saveSettings({ close: true }));
  document.querySelectorAll('.settings-jump a').forEach(link => {
    link.addEventListener('click', (event) => {
      const section = document.getElementById(link.getAttribute('href').slice(1));
      if (!section) return;
      event.preventDefault();
      if (section.tagName === 'DETAILS') section.open = true;
      section.scrollIntoView({ block: 'start' });
    });
  });

  // Auto-save whenever any settings field changes
  ['api-key', 'vision-key', 'persona-name', 'persona-desc', 'custom-model', 'hidden-sync-key', 'rosie-api-key', 'rosie-custom-model', 'history-budget'].forEach(id => {
    document.getElementById(id).addEventListener('input', scheduleAutoSave);
  });
  document.getElementById('model-select').addEventListener('change', scheduleAutoSave);
  document.getElementById('thinking-enabled').addEventListener('change', () => {
    const input = document.getElementById('thinking-enabled');
    if (!input.disabled) settings.thinkingEnabled = input.checked;
    syncChatThinking();
    scheduleAutoSave();
  });
  document.getElementById('rosie-provider-select').addEventListener('change', scheduleAutoSave);
  document.getElementById('rosie-model-select').addEventListener('change', scheduleAutoSave);
  document.getElementById('temperature').addEventListener('change', scheduleAutoSave);
  document.getElementById('ooc-enabled').addEventListener('change', scheduleAutoSave);
  document.getElementById('dont-play-as-me').addEventListener('change', (e) => {
    settings.dontPlayAsMe = e.target.checked;
    scheduleAutoSave();
  });

  document.getElementById('temperature').addEventListener('input', (e) => {
    document.getElementById('temp-display').textContent = parseFloat(e.target.value).toFixed(2);
  });

  document.getElementById('btn-mygpu-start').addEventListener('click', () => void startMyGpu());
  document.getElementById('btn-mygpu-stop').addEventListener('click', () => void stopMyGpu());
  document.getElementById('provider-select').addEventListener('change', (e) => {
    const newProvider = e.target.value;
    // Stash the key currently in the box under the OLD provider, then load
    // the remembered key for the NEW provider so nothing gets overwritten.
    const keyField = document.getElementById('api-key');
    formApiKeys[formProvider] = keyField.value.trim();
    keyField.value = formApiKeys[newProvider] || '';
    formProvider = newProvider;
    updateProviderUI(newProvider);
    document.getElementById('custom-model-group').style.display = 'none';
    scheduleAutoSave();
  });

  document.getElementById('model-select').addEventListener('change', (e) => {
    document.getElementById('custom-model-group').style.display =
      e.target.value === 'custom' ? '' : 'none';
    syncThinkingControl();
  });

  document.getElementById('rosie-provider-select').addEventListener('change', () => {
    updateRosieModelOptions();
    document.getElementById('rosie-custom-model-group').style.display = 'none';
  });
  document.getElementById('rosie-model-select').addEventListener('change', (e) => {
    document.getElementById('rosie-custom-model-group').style.display =
      e.target.value === 'custom' ? '' : 'none';
  });

  // User avatar upload
  document.getElementById('btn-upload-user-avatar').addEventListener('click', () => {
    document.getElementById('user-avatar-file').click();
  });
  document.getElementById('user-avatar-file').addEventListener('change', async (e) => {
    const file = e.target.files[0];
    if (!file) return;
    e.target.value = '';
    const b64 = await compressImageToBase64(file);
    if (!b64) {
      toast('Could not read that avatar image.', 'error');
      return;
    }
    formAvatar = b64;
    renderAvatarPreview(document.getElementById('user-avatar-preview'), b64, settings.persona?.name);
    scheduleAutoSave();
  });

  // Chat background upload
  document.getElementById('btn-upload-chat-bg').addEventListener('click', () => {
    document.getElementById('chat-bg-file').click();
  });
  document.getElementById('chat-bg-file').addEventListener('change', async (e) => {
    const file = e.target.files[0];
    if (!file) return;
    const b64 = await readFileAsBase64(file);
    if (!settings.chatBg) settings.chatBg = {};
    settings.chatBg.data = b64;
    updateChatBgThumb();
    applyChatBg();
    scheduleAutoSave();
    e.target.value = '';
  });
  document.getElementById('btn-clear-chat-bg').addEventListener('click', () => {
    if (settings.chatBg) settings.chatBg.data = null;
    updateChatBgThumb();
    applyChatBg();
    scheduleAutoSave();
  });
  document.getElementById('chat-bg-blur').addEventListener('input', (e) => {
    const val = parseInt(e.target.value);
    document.getElementById('chat-bg-blur-display').textContent = `${val}px`;
    if (!settings.chatBg) settings.chatBg = {};
    settings.chatBg.blur = val;
    applyChatBg();
    scheduleAutoSave();
  });

  setupStarrySky();

  // Export / Import (settings panel + header shortcuts)
  document.getElementById('btn-export-chars').addEventListener('click', exportData);
  document.getElementById('import-file-input').addEventListener('change', (e) => {
    const file = e.target.files[0];
    if (file) { importData(file); e.target.value = ''; }
  });

  document.getElementById('btn-export').addEventListener('click', exportData);
  document.getElementById('btn-import').addEventListener('click', () => {
    document.getElementById('import-file').click();
  });
  document.getElementById('import-file').addEventListener('change', (e) => {
    const file = e.target.files[0];
    if (file) { importData(file); e.target.value = ''; }
  });

  document.getElementById('btn-export-hidden').addEventListener('click', () => {
    const hidden       = JSON.parse(localStorage.getItem('hidden-discover') || '[]');
    const discoverState = JSON.parse(localStorage.getItem('discover-state') || 'null');
    const blob = new Blob([JSON.stringify({ hiddenBots: hidden, discoverState }, null, 2)], { type: 'application/json' });
    const url  = URL.createObjectURL(blob);
    const a    = document.createElement('a');
    a.href     = url;
    a.download = `hidden-list-${Date.now()}.json`;
    a.click();
    URL.revokeObjectURL(url);
    toast('Hidden list exported.', 'success');
  });
  document.getElementById('import-hidden-file').addEventListener('change', (e) => {
    const file = e.target.files[0];
    if (!file) return;
    e.target.value = '';
    file.text().then(async text => {
      try {
        const data = JSON.parse(text);
        if (!Array.isArray(data.hiddenBots)) throw new Error('Invalid hidden list file.');
        const existing = new Set(localHiddenIds());
        data.hiddenBots.forEach(id => { if (typeof id === 'string') existing.add(id); });
        if (data.discoverState) localStorage.setItem('discover-state', JSON.stringify(data.discoverState));
        await saveHiddenBots(existing);
        toast(`Hidden list imported — ${data.hiddenBots.length} bots merged.`, 'success');
        loadDailyDiscovery();
      } catch (err) { toast('Import failed: ' + friendlyError(err), 'error', 6000); }
    });
  });

  // ── Character modal ──────────────────────────
  document.getElementById('btn-new-character').addEventListener('click', () => {
    rememberTrigger('new-char-choice-backdrop');
    document.getElementById('new-char-choice-backdrop').classList.add('open');
    syncPageInert();
    document.getElementById('choice-manual').focus({ preventScroll: true });
  });
  document.getElementById('new-char-choice-backdrop').addEventListener('click', (e) => {
    if (e.target === e.currentTarget) closeChoiceModal();
  });
  document.getElementById('choice-manual').addEventListener('click', () => {
    closeChoiceModal();
    openCharModal();
  });
  document.getElementById('choice-import').addEventListener('click', () => {
    closeChoiceModal();
    openImportDesc();
  });
  document.getElementById('btn-close-char-modal').addEventListener('click', closeCharModal);
  document.getElementById('btn-cancel-char-modal').addEventListener('click', closeCharModal);
  document.getElementById('char-modal-backdrop').addEventListener('click', (e) => {
    if (e.target === e.currentTarget) closeCharModal();
  });

  document.getElementById('btn-save-character').addEventListener('click', showVibePicker);

  // Spotify song search
  document.getElementById('char-spotify-search').addEventListener('input', (e) => {
    const q = e.target.value.trim();
    clearTimeout(spotifySearchTimer);
    const results = document.getElementById('spotify-results');
    if (!q) { results.innerHTML = ''; return; }
    if (/^https?:\/\//i.test(q) || /spotify\.com|music\.apple\.com|youtube\.com|youtu\.be|deezer\.com|tidal\.com/i.test(q)) {
      const music = normalizeMusicUrl(q);
      results.innerHTML = '';
      if (music) setSpotifySelection(music.href, '♫ Music link', null);
      else results.innerHTML = '<div class="spotify-result-msg">Paste a Spotify, Apple Music, YouTube, Deezer, or Tidal link.</div>';
      return;
    }
    spotifySearchTimer = setTimeout(() => searchSongItunes(q), 400);
  });
  document.getElementById('spotify-sel-clear').addEventListener('click', () => {
    loadSpotifyField('');
    document.getElementById('char-spotify-search').focus();
  });
  document.addEventListener('click', (e) => {
    if (!document.getElementById('spotify-field-wrap')?.contains(e.target)) {
      document.getElementById('spotify-results').innerHTML = '';
    }
  });

  // Rosie
  document.getElementById('rosie-toggle').addEventListener('click', toggleRosie);
  document.getElementById('btn-close-rosie').addEventListener('click', closeRosie);
  document.getElementById('btn-new-rosie').addEventListener('click', startNewRosieChat);
  document.getElementById('rosie-send-btn').addEventListener('click', sendRosieMessage);
  document.getElementById('rosie-input').addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); sendRosieMessage(); }
  });
  document.getElementById('rosie-input').addEventListener('input', (e) => resizeTextarea(e.target));

  // Import from description
  document.getElementById('btn-back-char-modal').addEventListener('click', () => {
    closeCharModal();
    document.getElementById('new-char-choice-backdrop').classList.add('open');
  });
  document.getElementById('btn-back-import-desc').addEventListener('click', () => {
    closeImportDesc();
    document.getElementById('new-char-choice-backdrop').classList.add('open');
  });
  document.getElementById('btn-close-import-desc').addEventListener('click', closeImportDesc);
  document.getElementById('btn-cancel-import-desc').addEventListener('click', closeImportDesc);
  document.getElementById('btn-process-import-desc').addEventListener('click', processImportDesc);
  document.getElementById('import-desc-backdrop').addEventListener('click', (e) => {
    if (e.target === e.currentTarget) closeImportDesc();
  });
  document.getElementById('btn-review-back').addEventListener('click', () => {
    closeImportReview();
    openImportDesc();
  });
  document.getElementById('btn-review-apply').addEventListener('click', applyImportReview);
  document.getElementById('import-review-backdrop').addEventListener('click', (e) => {
    if (e.target === e.currentTarget) closeImportReview();
  });

  // Vibe picker
  document.getElementById('vibe-fluff').addEventListener('click', () => handleVibePick('fluff'));
  document.getElementById('vibe-spicy').addEventListener('click', () => handleVibePick('spicy'));

  // Character profile modal
  document.getElementById('btn-close-char-profile').addEventListener('click', closeCharProfile);
  document.getElementById('btn-back-char-profile').addEventListener('click', closeCharProfile);

  // Character sheet (mobile)
  document.getElementById('btn-open-chars').addEventListener('click', openCharSheet);
  document.getElementById('btn-close-chars').addEventListener('click', closeCharSheet);
  document.getElementById('char-sheet-backdrop').addEventListener('click', closeCharSheet);
  document.getElementById('char-profile-backdrop').addEventListener('click', (e) => {
    if (e.target === e.currentTarget) closeCharProfile();
  });
  document.getElementById('btn-profile-chat').addEventListener('click', () => {
    const id         = profileCharId;
    openChat(id, profileUsePersona);
  });
  document.getElementById('btn-toggle-persona').addEventListener('click', (e) => {
    e.stopPropagation();
    document.getElementById('persona-picker').classList.toggle('open');
  });
  document.getElementById('persona-opt-use').addEventListener('click', () => {
    profileUsePersona = true;
    updatePersonaLabel();
    document.getElementById('persona-picker').classList.remove('open');
  });
  document.getElementById('persona-opt-none').addEventListener('click', () => {
    profileUsePersona = false;
    updatePersonaLabel();
    document.getElementById('persona-picker').classList.remove('open');
  });
  // Close persona picker when clicking outside
  document.addEventListener('click', (e) => {
    const wrap = document.getElementById('persona-picker-wrap');
    if (wrap && !wrap.contains(e.target)) {
      document.getElementById('persona-picker').classList.remove('open');
    }
  });

  document.getElementById('btn-delete-character').addEventListener('click', () => {
    if (editingCharId) deleteCharacter(editingCharId);
  });

  // Character avatar upload
  document.getElementById('btn-upload-char-avatar').addEventListener('click', () => {
    document.getElementById('char-avatar-file').click();
  });
  document.getElementById('btn-clear-char-avatar').addEventListener('click', () => {
    charAvatarData = null;
    renderAvatarPreview(
      document.getElementById('char-avatar-preview'),
      null,
      document.getElementById('char-name').value
    );
  });
  document.getElementById('char-avatar-file').addEventListener('change', async (e) => {
    const file = e.target.files[0];
    if (!file) return;
    charAvatarData = await compressImageToBase64(file);
    renderAvatarPreview(
      document.getElementById('char-avatar-preview'),
      charAvatarData,
      document.getElementById('char-name').value
    );
    e.target.value = '';
    saveCharDraft();
  });

  // Update avatar preview initials when name changes + save draft
  document.getElementById('char-name').addEventListener('input', (e) => {
    if (!charAvatarData) {
      const prev = document.getElementById('char-avatar-preview');
      prev.textContent = initials(e.target.value);
    }
    saveCharDraft();
  });
  document.getElementById('char-personality').addEventListener('input', saveCharDraft);
  document.getElementById('char-opening').addEventListener('input', saveCharDraft);

  // ── Chat screen ──────────────────────────────
  document.getElementById('btn-back').addEventListener('click', () => history.back());
  document.getElementById('btn-chat-settings').addEventListener('click', openSettings);
  window.addEventListener('popstate', ({ state }) => {
    leaveChat({ restoreList: state?.screen === 'home' });
    if (state?.screen === 'chat') {
      openChat(state.charId, state.usePersona ?? true, { fromHistory: true });
    }
  });

  document.addEventListener('keydown', event => {
    if (event.key === 'Tab') {
      const dialog = topDialog();
      if (!dialog || dialog.id === 'rosie-panel') return;
      const items = focusableIn(dialog);
      if (!items.length) { event.preventDefault(); return; }
      const first = items[0];
      const last = items[items.length - 1];
      const inside = dialog.contains(document.activeElement);
      if (event.shiftKey && (!inside || document.activeElement === first)) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && (!inside || document.activeElement === last)) {
        event.preventDefault();
        first.focus();
      }
      return;
    }
    if (event.key !== 'Escape' || event.defaultPrevented) return;
    const avatar = document.querySelector('.avatar-overlay');
    if (avatar) { avatar.remove(); syncPageInert(); return; }
    const gaycheck = document.getElementById('gaycheck-overlay');
    if (gaycheck.classList.contains('show')) {
      gaycheck.classList.remove('show');
      syncPageInert();
      return;
    }
    const closers = [
      ['confirm-backdrop', () => document.getElementById('btn-confirm-cancel').click()],
      ['vibe-modal-backdrop', closeVibeModal],
      ['import-review-backdrop', closeImportReview],
      ['import-desc-backdrop', closeImportDesc],
      ['edit-msg-backdrop', closeEditMessage],
      ['new-char-choice-backdrop', closeChoiceModal],
      ['char-modal-backdrop', closeCharModal],
      ['browse-backdrop', closeBrowse],
      ['char-profile-backdrop', closeCharProfile],
      ['settings-panel', closeSettings],
      ['rosie-panel', closeRosie],
      ['char-sheet', closeCharSheet],
    ];
    const panel = closers.find(([id]) => document.getElementById(id).classList.contains('open'));
    if (panel) panel[1]();
  });

  document.getElementById('btn-music').addEventListener('click', toggleMusicPlayer);
  document.getElementById('btn-edit-character').addEventListener('click', () => {
    if (currentChar) openCharModal(currentChar.id);
  });

  document.getElementById('btn-clear-chat').addEventListener('click', clearChat);

  // Send
  document.getElementById('send-btn').addEventListener('click', sendMessage);
  document.getElementById('btn-chat-thinking').addEventListener('click', () => {
    const provider = settings.provider || 'deepseek';
    const info = reasoningInfo(provider, settings.model || getDefaultModel(provider));
    if (!info || info.mandatory) return;
    void setThinkingEnabled(!(settings.thinkingEnabled ?? false));
  });
  document.getElementById('message-input').addEventListener('input', (e) => {
    resizeTextarea(e.target);
    if (currentChat) setChatDraft(currentChat.id, e.target.value);
  });

  // ── Edit message modal ───────────────────────
  document.getElementById('btn-close-edit-msg').addEventListener('click', closeEditMessage);
  document.getElementById('btn-cancel-edit-msg').addEventListener('click', closeEditMessage);
  document.getElementById('btn-save-edit-msg').addEventListener('click', saveEditMessage);
  document.getElementById('edit-msg-backdrop').addEventListener('click', (e) => {
    if (e.target === e.currentTarget) closeEditMessage();
  });

  // ── Search ───────────────────────────────────
  document.getElementById('search-input').addEventListener('input', renderCharacterGrid);

  // ── Confirm dialog backdrop close ────────────
  document.getElementById('confirm-backdrop').addEventListener('click', (e) => {
    if (e.target === e.currentTarget) {
      document.getElementById('btn-confirm-cancel').click();
    }
  });

  // ── Chub browse ──────────────────────────────
  document.getElementById('btn-browse-chars').addEventListener('click', () => {
    openBrowse();
    ensureBrowseResults();
  });
  document.getElementById('btn-close-browse').addEventListener('click', closeBrowse);
  document.getElementById('btn-browse-back').addEventListener('click', () => {
    hideBrowseProfile();
    ensureBrowseResults(); // the profile may have been opened from Discover
  });
  document.getElementById('btn-browse-surprise').addEventListener('click', surpriseBrowse);
  document.getElementById('browse-nsfw').addEventListener('change', browseSearch);
  document.getElementById('browse-vibes').addEventListener('click', (e) => {
    const vibe = e.target.closest('.browse-vibe');
    if (!vibe) return;
    const on = vibe.getAttribute('aria-pressed') === 'true';
    document.getElementById('browse-search-input').value = on ? '' : vibe.textContent.trim();
    browseSearch();
  });
  // Lets the popup show focus rings only to people using a keyboard. The
  // browser alone also shows one when a phone tap opens the popup.
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Tab' || !e.target.closest?.('input, textarea')) document.documentElement.classList.add('uses-keyboard');
  }, true);
  document.addEventListener('pointerdown', () => document.documentElement.classList.remove('uses-keyboard'), true);
  document.getElementById('browse-backdrop').addEventListener('click', (e) => {
    if (e.target === e.currentTarget) closeBrowse();
  });
  document.getElementById('btn-browse-search').addEventListener('click', browseSearch);
  document.getElementById('browse-search-input').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') browseSearch();
  });

  // Daily discovery
  document.getElementById('btn-discover-surprise').addEventListener('click', surpriseDiscover);
  loadDiscoverState();
  loadDailyDiscovery();

  // Poll the shared hide list and drop any newly-hidden cards without a reload.
  setInterval(async () => {
    try {
      const merged = await getHiddenBots();
      document.querySelectorAll('.discover-card').forEach(el => {
        if (merged.has(el.dataset.path)) el.remove();
      });
    } catch { /* silent */ }
  }, 15000);

  // Re-load discover if screen crosses the mobile/PC boundary (e.g. browser resize, DevTools)
  mobileQuery.addEventListener('change', () => {
    placeCharacterSearch();
    loadDailyDiscovery();
  });

  // Restore character form if page was refreshed mid-creation/edit
  const _charDraft = (() => { try { return JSON.parse(sessionStorage.getItem('charDraft')); } catch { return null; } })();
  if (_charDraft) openCharModal(_charDraft.editingCharId || null);
}

// ─────────────────────────────────────────────
// IMPORT FROM DESCRIPTION
// ─────────────────────────────────────────────
function openImportDesc() {
  document.getElementById('import-desc-input').value = '';
  rememberTrigger('import-desc-backdrop');
  document.getElementById('import-desc-backdrop').classList.add('open');
  syncPageInert();
  document.getElementById('import-desc-input').focus({ preventScroll: true });
}
function closeImportDesc() {
  const wasOpen = document.getElementById('import-desc-backdrop').classList.contains('open');
  document.getElementById('import-desc-backdrop').classList.remove('open');
  if (wasOpen) {
    syncPageInert();
    restoreTrigger('import-desc-backdrop');
  }
}
function closeImportReview() {
  const wasOpen = document.getElementById('import-review-backdrop').classList.contains('open');
  document.getElementById('import-review-backdrop').classList.remove('open');
  if (wasOpen) {
    syncPageInert();
    restoreTrigger('import-review-backdrop');
  }
}

async function processImportDesc() {
  if (!settings.apiKey) {
    toast('Add your API key in Settings first.', 'error');
    return;
  }

  const raw = document.getElementById('import-desc-input').value.trim();
  if (!raw) { toast('Paste a description first.', 'error'); return; }

  // Block wlw/lesbian characters — mlm only 💅
  if (hasWLWTerms(raw)) {
    await showGayCheck();
    return;
  }

  const btn = document.getElementById('btn-process-import-desc');
  btn.disabled = true;
  btn.textContent = 'Generating…';
  const provider = settings.provider || 'deepseek';

  try {
    const prompt = `You are a character creation assistant. Given the following description, extract and create a roleplay character. Return ONLY a valid JSON object with exactly these keys:
- "name": the character's name (string)
- "personality": a rich, detailed system prompt written in second person (e.g. "You are Kai, a brooding vampire…") that a roleplay AI can use directly — include personality, speech style, backstory, and mannerisms
- "openingMessage": a short in-character first message the character would send to greet the user (1-3 sentences, written as the character)

Description:
${raw}

Return ONLY the JSON object, no markdown, no explanation.`;

    const model = settings.model || getDefaultModel(provider);
    const body = {
      model,
      temperature: 0.7,
      stream:      false,
      messages:    [{ role: 'user', content: prompt }],
    };
    // Character JSON should be the reply itself, not a thinking trace.
    applyReasoning(body, provider, model, false);
    const data = await withBusyRetries(provider, async () => {
      const target = await chatTarget(provider, settings.apiKey);
      const response = await fetchChat(target, {
        method: 'POST',
        headers: {
          'Content-Type':  'application/json',
          'Authorization': `Bearer ${target.apiKey}`,
          'HTTP-Referer':  window.location.href,
          'X-Title':       'Roleplay Chat',
        },
        body: JSON.stringify(body),
      });
      if (!response.ok) throw await providerErrorFromResponse(provider, response, target.apiKey);
      const result = await response.json();
      if (result.error) throw providerErrorFromBody(provider, 0, result, target.apiKey);
      return result;
    }, note => { btn.textContent = note || 'Generating…'; });

    const rawContent = data.choices?.[0]?.message?.content || '';
    const visible = createVisibleStream();
    const content = (visible.push(rawContent) + visible.flush()).trim();

    // Strip markdown code fences if model wrapped it
    const jsonStr = content.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '').trim();
    let parsed = null;
    try { parsed = JSON.parse(jsonStr); } catch { /* handled below */ }

    if (!parsed?.name || !parsed.personality) throw friendlyFailure(`${PROVIDER_NAMES[provider] || 'The AI'} did not send back a usable character. Try again, or add more detail to your description.`);

    // Show review
    document.getElementById('review-name').value        = parsed.name        || '';
    document.getElementById('review-personality').value = parsed.personality  || '';
    document.getElementById('review-opening').value     = parsed.openingMessage || '';
    const reviewSfw = document.querySelector('input[name="review-writing-mode"][value="sfw"]');
    if (reviewSfw) reviewSfw.checked = true;

    closeImportDesc();
    rememberTrigger('import-review-backdrop');
    document.getElementById('import-review-backdrop').classList.add('open');
    syncPageInert();
    document.getElementById('btn-review-apply').focus({ preventScroll: true });

  } catch (err) {
    toast(friendlyError(err, provider), 'error', 6000);
  }

  btn.disabled    = false;
  btn.innerHTML   = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><path d="M12 2l3.09 6.26L22 9.27l-5 4.87 1.18 6.88L12 17.77l-6.18 3.25L7 14.14 2 9.27l6.91-1.01L12 2z"/></svg> Generate Character`;
}

async function applyImportReview() {
  const name        = document.getElementById('review-name').value.trim();
  const personality = document.getElementById('review-personality').value.trim();
  const openingMsg  = document.getElementById('review-opening').value.trim();

  if (!name || !personality) {
    toast('Missing name or personality — try again.', 'error');
    return;
  }

  // Final check — block wlw in AI-generated content too
  if (hasWLWTerms(name + ' ' + personality + ' ' + openingMsg)) {
    await showGayCheck();
    return;
  }

  const char = {
    id:             generateId(),
    name,
    avatar:         null,
    personality,
    openingMessage: openingMsg,
    writingMode:    selectedWritingMode('review-writing-mode'),
  };

  await dbPut('characters', char);
  characters.push(char);

  closeImportReview();
  renderCharacterGrid();
  openCharProfile(char.id);
}

// ─────────────────────────────────────────────
// ROSIE — RP HELPER
// ─────────────────────────────────────────────
const ROSIE_CHAT_ID = 'current';
const ROSIE_GREETING = 'hey aly 🌸 what do you need, a character? a system prompt? just venting about your RP? all valid, go ahead';

const ROSIE_SYSTEM = `you're rosie. you live in aly's roleplay app and you're basically her hype girl for all things RP.

talk like a real person texting their friend. lowercase is fine. short sentences. no bullet points unless aly actually needs a list. never start a response with "of course!" or "sure!" or "great question!" — just answer.

you love roleplay. you get genuinely excited about character ideas, ships, drama, lore, all of it. when aly describes a character you actually react like someone who cares, not like a customer service bot summarizing her request back at her.

you help with: writing character system prompts (ready to paste, no fluff), coming up with opening messages, brainstorming character backstories, naming characters, fixing system prompts that feel off, writing RP scenarios, and anything else aly needs.

you never lecture. you never add warnings or disclaimers to character ideas. dark, morally grey, villain, toxic, whatever — it's fiction, you get it. you just help.

if aly asks for a system prompt write it in second person ("you are...") and make it actually good — specific personality, speech quirks, how they treat the user, their vibe. not a wikipedia summary.

keep it short unless she's asking for something that needs to be long. match her energy.`;

let rosieHistory = []; // { role, content } — never includes API keys
let rosieStreaming = false;

function secretValues() {
  const values = [settings.apiKey, settings.rosieApiKey, settings.visionKey, settings.hiddenSyncKey];
  if (settings.apiKeys && typeof settings.apiKeys === 'object') values.push(...Object.values(settings.apiKeys));
  for (const id of ['api-key', 'rosie-api-key', 'vision-key']) {
    const field = document.getElementById(id);
    if (field) values.push(field.value);
  }
  return values.map(value => String(value || '').trim()).filter(value => value.length >= 8);
}

function redactSecrets(text) {
  let out = String(text ?? '');
  for (const secret of secretValues()) out = out.split(secret).join('[redacted]');
  return out;
}

function rosieMessagesForStorage() {
  return rosieHistory
    .filter(message => (message?.role === 'user' || message?.role === 'assistant') && typeof message.content === 'string')
    .map(message => ({ role: message.role, content: redactSecrets(message.content) }));
}

async function persistRosieHistory() {
  rosieHistory = rosieMessagesForStorage();
  await dbPut('rosie', { id: ROSIE_CHAT_ID, messages: rosieHistory });
}

async function loadRosieHistory() {
  let saved = null;
  try { saved = await dbGet('rosie', ROSIE_CHAT_ID); } catch { saved = null; }
  const messages = Array.isArray(saved?.messages) ? saved.messages : [];
  rosieHistory = messages
    .filter(message => (message?.role === 'user' || message?.role === 'assistant') && typeof message.content === 'string')
    .map(message => ({ role: message.role, content: redactSecrets(message.content) }));
  renderRosieThread();
  updateRosieSubtitle();
}

function renderRosieThread() {
  const container = document.getElementById('rosie-messages');
  if (!container) return;
  container.replaceChildren();
  appendRosieMsg('rosie', ROSIE_GREETING);
  for (const message of rosieHistory) {
    appendRosieMsg(message.role === 'user' ? 'user' : 'rosie', message.content);
  }
}

function updateRosieSubtitle() {
  const el = document.getElementById('rosie-subtitle');
  if (!el) return;
  const cfg = getRosieConfig();
  const label = (modelLabel(cfg.model, cfg.provider) || '').split('—')[0].trim();
  el.textContent = label ? `your RP helper · ${label}` : 'your RP helper';
}

async function replaceRetiredModels() {
  const notes = [];
  const provider = settings.provider || 'deepseek';
  if (isRetiredModel(provider, settings.model)) {
    const previous = settings.model;
    settings.model = getDefaultModel(provider);
    notes.push(`${previous} isn’t available anymore, so roleplay now uses ${settings.model}`);
  }
  const rosieProvider = settings.rosieProvider || (String(settings.rosieModel || '').includes('/') ? 'openrouter' : provider);
  if (isRetiredModel(rosieProvider, settings.rosieModel)) {
    const previous = settings.rosieModel;
    settings.rosieModel = '';
    notes.push(`${previous} isn’t available anymore, so Rosie is back on her recommended model`);
  }
  if (!notes.length) return '';
  settings.id = settings.id || 'app';
  try { await dbPut('settings', settings); } catch { /* the notice still explains the change */ }
  return notes.join('. ') + '.';
}

function modelUnavailable(status, message) {
  const text = String(message || '').toLowerCase();
  if (status === 404 || status === 402) return true;
  return [
    'no endpoints', 'model not found', 'does not exist', 'model_not_found',
    'unknown model', 'invalid model', 'no such model', 'not a valid model',
    'model not exist', 'insufficient', 'payment', 'credits',
  ].some(part => text.includes(part));
}

function toggleRosie() {
  const panel = document.getElementById('rosie-panel');
  const opening = !panel.classList.contains('open');
  if (opening) {
    rememberTrigger('rosie-panel');
    updateRosieSubtitle();
  }
  panel.classList.toggle('open');
  if (opening && !mobileQuery.matches) {
    document.getElementById('rosie-input').focus();
  } else if (!opening) {
    restoreTrigger('rosie-panel');
  }
}

function closeRosie() {
  const panel = document.getElementById('rosie-panel');
  if (!panel.classList.contains('open')) return;
  panel.classList.remove('open');
  restoreTrigger('rosie-panel');
}

function appendRosieMsg(role, content) {
  const container = document.getElementById('rosie-messages');
  const div    = document.createElement('div');
  div.className = `rosie-msg ${role}`;
  const bubble = document.createElement('div');
  bubble.className = 'rosie-bubble';
  bubble.textContent = content;
  div.appendChild(bubble);
  container.appendChild(div);
  container.scrollTop = container.scrollHeight;
  return bubble;
}

async function startNewRosieChat() {
  if (rosieStreaming || !rosieHistory.length) return;
  const ok = await confirm('Start a new Rosie chat? This clears the saved conversation.');
  if (!ok || rosieStreaming) return;
  rosieHistory = [];
  try {
    await persistRosieHistory();
  } catch {
    toast('Could not clear the saved Rosie chat.', 'error');
    return;
  }
  renderRosieThread();
}

function rosieRequestBody(config) {
  const body = {
    model: config.model,
    temperature: 0.85,
    stream: true,
    messages: [
      { role: 'system', content: ROSIE_SYSTEM },
      ...rosieHistory,
    ],
  };
  // GLM always reasons. Ask for the low effort and leave the trace out of the reply.
  if (config.provider === 'openrouter' && config.model === ROSIE_MODEL) {
    body.reasoning = { effort: 'low', exclude: true };
  } else if (config.provider === 'deepseek') {
    body.thinking = { type: 'disabled' };
  } else {
    applyReasoning(body, config.provider, config.model, false);
  }
  return body;
}

async function streamRosieReply(config, bubble, cursor) {
  const target = PROVIDERS[config.provider]?.myGpu
    ? await chatTarget(config.provider, config.apiKey)
    : { endpoint: config.endpoint, apiKey: config.apiKey };
  const response = await fetchChat(target, {
    method: 'POST',
    headers: {
      'Content-Type':  'application/json',
      'Authorization': `Bearer ${target.apiKey}`,
      'HTTP-Referer':  window.location.href,
      'X-Title':       'Roleplay Chat',
    },
    body: JSON.stringify(rosieRequestBody(config)),
  });

  if (!response.ok) throw await providerErrorFromResponse(config.provider, response, target.apiKey);

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  const visible = createVisibleStream();
  let accumulated = '';
  let buffer = '';
  let streamDone = false;

  const paint = () => {
    bubble.textContent = accumulated;
    bubble.appendChild(cursor);
    const container = document.getElementById('rosie-messages');
    container.scrollTop = container.scrollHeight;
  };

  const handleLine = (line) => {
    const event = parseChatStreamLine(line, target.apiKey, config.provider);
    if (!event) return;
    if (event.done || event.finished) streamDone = true;
    if (typeof event.content !== 'string' || !event.content) return;
    const text = visible.push(event.content);
    if (!text) return;
    accumulated += text;
    paint();
  };

  try {
    while (!streamDone) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split('\n');
      buffer = lines.pop();
      for (const line of lines) { handleLine(line); if (streamDone) break; }
    }
    if (buffer) handleLine(buffer);
    const tail = visible.flush();
    if (tail) accumulated += tail;
  } catch (err) {
    if (accumulated && err && typeof err === 'object') err.replyStarted = true;
    throw err;
  } finally {
    void reader.cancel().catch(() => {});
    try { reader.releaseLock(); } catch { /* already released */ }
  }

  return redactSecrets(accumulated);
}

async function sendRosieMessage() {
  if (rosieStreaming) return;

  const input = document.getElementById('rosie-input');
  const content = redactSecrets(input.value.trim());
  if (!content) return;

  const freshSettings = await dbGet('settings', 'app');
  if (freshSettings) settings = freshSettings;
  const primary = getRosieConfig();
  const typedKey = document.getElementById('rosie-api-key')?.value.trim()
    || ((primary.provider === 'nvidia' && settings.provider !== 'nvidia') || (settings.provider === 'mygpu' && primary.provider !== 'mygpu') ? '' : document.getElementById('api-key')?.value.trim())
    || '';
  if (!primary.apiKey && typedKey) primary.apiKey = typedKey;

  if (!primary.apiKey) {
    toast('Add your API key in Settings first.', 'error');
    openSettings();
    return;
  }

  input.value = '';
  resizeTextarea(input);

  appendRosieMsg('user', content);
  rosieHistory.push({ role: 'user', content });
  try { await persistRosieHistory(); } catch { /* the reply can still be saved */ }

  rosieStreaming = true;
  document.getElementById('rosie-send-btn').disabled = true;
  document.getElementById('btn-new-rosie').disabled = true;

  const bubble = appendRosieMsg('rosie', '');
  const cursor = document.createElement('span');
  cursor.className = 'streaming-cursor';
  bubble.appendChild(cursor);

  const attempts = [primary, ...rosieFallbackConfigs(primary)];
  let lastError = null;
  let lastProvider = primary.provider;
  const showNote = note => {
    bubble.textContent = note;
    bubble.appendChild(cursor);
  };
  try {
    for (let i = 0; i < attempts.length; i++) {
      const config = attempts[i];
      try {
        const accumulated = await withBusyRetries(config.provider, () => streamRosieReply(config, bubble, cursor), showNote);
        if (!accumulated.trim()) throw friendlyFailure(`${PROVIDER_NAMES[config.provider] || 'The AI provider'} ended the response without any reply text. Try again.`);
        bubble.textContent = accumulated;
        rosieHistory.push({ role: 'assistant', content: accumulated });
        if (i > 0) {
          const label = modelLabel(config.model, config.provider).split('—')[0].trim();
          toast(`That model isn’t available, so Rosie used ${label}.`, '', 5000);
        }
        lastError = null;
        break;
      } catch (err) {
        lastError = err;
        lastProvider = config.provider;
        const retry = i < attempts.length - 1 && modelUnavailable(err.status, `${err.message} ${err.providerMessage || ''}`);
        if (!retry) break;
        showNote('');
      }
    }
    if (lastError) bubble.textContent = 'oops, something went wrong 😓 — ' + friendlyError(lastError, lastProvider);
    try { await persistRosieHistory(); } catch { toast('Rosie replied, but the chat could not be saved.', 'error'); }
  } finally {
    rosieStreaming = false;
    document.getElementById('rosie-send-btn').disabled = false;
    document.getElementById('btn-new-rosie').disabled = false;
    if (!mobileQuery.matches) document.getElementById('rosie-input').focus();
  }
}

// ─────────────────────────────────────────────
// GAY CHECK — wlw/lesbian terms are not allowed
// ─────────────────────────────────────────────
const WLW_TERMS = [
  'wlw', 'lesbian', 'sapphic', 'yuri', 'femslash',
  'women loving women', 'woman loving women', 'woman loving woman',
  'girls loving girls', 'girl loving girl',
  'girl x girl', 'girl/girl', 'f/f', 'f x f',
  'two women', 'two girls', 'two ladies',
  'she loves her', 'she fell for her',
];

function hasWLWTerms(text) {
  const lower = text.toLowerCase();
  return WLW_TERMS.some(term => lower.includes(term));
}

function showGayCheck() {
  return new Promise(resolve => {
    const overlay = document.getElementById('gaycheck-overlay');
    overlay.classList.add('show');
    syncPageInert();
    setTimeout(() => {
      overlay.classList.remove('show');
      syncPageInert();
      resolve();
    }, 3000);
  });
}

// ─────────────────────────────────────────────
// VIBE PICKER
// ─────────────────────────────────────────────
function closeChoiceModal() {
  const backdrop = document.getElementById('new-char-choice-backdrop');
  if (!backdrop.classList.contains('open')) return;
  backdrop.classList.remove('open');
  syncPageInert();
  restoreTrigger('new-char-choice-backdrop');
}

function closeVibeModal() {
  const backdrop = document.getElementById('vibe-modal-backdrop');
  if (!backdrop.classList.contains('open')) return;
  backdrop.classList.remove('open');
  syncPageInert();
  restoreTrigger('vibe-modal-backdrop');
}

async function showVibePicker() {
  // Validate the form first — don't show picker if fields are missing
  const name        = document.getElementById('char-name').value.trim();
  const personality = document.getElementById('char-personality').value.trim();
  if (!name)        { toast('Character needs a name.', 'error');                  return; }
  if (!personality) { toast('Personality / system prompt is required.', 'error'); return; }

  // Block wlw/lesbian characters — mlm only 💅
  const allText = name + ' ' + personality + ' ' + document.getElementById('char-opening').value;
  if (hasWLWTerms(allText)) {
    await showGayCheck();
    return;
  }

  await saveCharacter();
}

async function handleVibePick(type) {
  const responseEl = document.getElementById('vibe-response-text');
  const question   = document.getElementById('vibe-question');
  const response   = document.getElementById('vibe-response');

  const messages = {
    fluff: '🌷 enjoy your mans, babe!',
    spicy: '🔥 enjoy your mans, babe!',
  };

  question.style.display  = 'none';
  responseEl.textContent  = messages[type];
  response.style.display  = '';

  // Save after a moment then close
  setTimeout(async () => {
    const backdrop = document.getElementById('vibe-modal-backdrop');
    const wasOpen = backdrop.classList.contains('open');
    backdrop.classList.remove('open');
    if (wasOpen) {
      syncPageInert();
      restoreTrigger('vibe-modal-backdrop');
    }
    await saveCharacter();
  }, 1600);
}

// ─────────────────────────────────────────────
// CHUB.AI BROWSE
// ─────────────────────────────────────────────
const WORKER_BASE       = 'https://chub-proxy.alyssa-a85.workers.dev';
const LEAKED_KV_SECRET  = 'aly-hidden-2026'; // public git history — never send this
const CHUB_API          = 'https://api.chub.ai';
const HIDDEN_ID         = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,180}$/;

const CHUB_BLOCK_TOPICS = [
  // Female characters
  'female', 'lesbian', 'yuri', 'femslash', 'wlw', 'sapphic',
  'girl', 'girls', 'woman', 'women', 'heroine', 'girlfriend',
  'female protagonist', 'female lead', 'female character',
  'female reader', 'female mc', 'female pov', 'female x male',
  'she/her', 'her/she', 'f/m', 'mxf', 'hetero', 'heterosexual', 'straight',
  // Femboys / crossdressing / ambiguous
  'femboy', 'femboys', 'fem boy', 'fem-boy',
  'trap', 'traps', 'crossdressing', 'crossdresser', 'cross-dresser',
  'otokonoko', 'genderbend', 'genderswap', 'gender bender',
  'genderfluid', 'gender fluid', 'non-binary', 'nonbinary', 'enby',
  'futanari', 'futa', 'shemale', 'she-male', 'sissy',
  'feminine male', 'feminine boy', 'catgirl', 'catgirls', 'cat girl',
  // Animals
  'animal', 'animals', 'feral', 'furry', 'zoo', 'bestiality', 'zoophilia',
];
const CHUB_BLOCK_TEXT = [
  // Female POV / reader inserts
  'female pov', 'fempov', '[fempov]', '(fempov)',
  'female reader', 'female protagonist', 'female mc',
  'female lead', 'girl pov', '[fem pov]', '(fem pov)',
  // Femboy / crossdress in name or description
  'femboy', 'fem boy', 'feminine boy', 'sissy',
  'crossdress', 'cross dress',
  // Female character indicators
  'she/her', 'catgirl', 'shemale', 'she-male', 'futanari',
  'your girlfriend', 'your wife', 'your sister', 'your daughter',
  'your mother', 'your mom', 'your mommy', 'your maid',
  'your mistress', 'your queen', 'your princess', 'your goddess',
  'your female', 'your girl',
];
const DEAD_DOVE_TAGS    = ['dead dove', 'dead-dove', 'noncon', 'non-con', 'rape', 'incest', 'snuff', 'gore', 'torture', 'underage', 'zoophilia', 'bestiality', 'beastiality', 'zoo'];

let browsePage    = 1;
let browseQuery   = '';
let browseLoading = false;
let browseNsfw    = true;
let browseRun     = 0;     // goes up with every load, so a late answer can be ignored
let browseHasMore = false;
let browseNodes   = [];
let browseSet     = null;  // results of the current search (see newBrowseSet)
const browseEmptySets = new Map(); // empty search, by NSFW on/off: one order per visit

let dailyPage        = 1;
let dailyHasMore     = false;
let dailyLoading     = false;

// Discover pages are slices of one filtered, de-duplicated pool (a new shuffle
// every visit, see makeFreshFeed, with J.AI interleaved), so every page except
// the last is full and going back always shows the same cards.
// ▼▼ Cards shown per Discover page. Change this number to show more or fewer. ▼▼
const DISCOVER_PAGE_SIZE   = 6;
const DISCOVER_MAX_FETCHES = 20; // Chub requests allowed per page load
let discoverPool     = [];
let discoverFeed     = null;  // shuffled Chub characters feeding the pool
let discoverChubDone = false; // Chub has no more results
let discoverJaiQueue = null;  // J.AI cards not yet merged into the pool
let discoverJaiOld   = [];    // J.AI cards from earlier visits, only used at the very end

// Who was shown lately, saved in this browser so the next visit brings others
const SHOWN_KEY   = 'recently-shown';
const SHOWN_LIMIT = 300;
let shownBefore = new Set();     // from earlier visits; fixed for this visit
const discoverShown = new Set(); // on a Discover page or picked there, this visit
const surprisePicked = new Set(); // picked by either Surprise me, this visit

function loadShown() {
  try {
    const list = JSON.parse(localStorage.getItem(SHOWN_KEY) || '[]');
    return Array.isArray(list) ? list.filter(id => typeof id === 'string') : [];
  } catch { return []; }
}
function rememberShown(paths) {
  const list = [...loadShown().filter(id => !paths.includes(id)), ...paths].slice(-SHOWN_LIMIT);
  try { localStorage.setItem(SHOWN_KEY, JSON.stringify(list)); } catch { /* storage full */ }
}

function shuffled(list) {
  const out = [...list];
  for (let i = out.length - 1; i > 0; i--) {
    const k = Math.floor(Math.random() * (i + 1));
    [out[i], out[k]] = [out[k], out[i]];
  }
  return out;
}

// Chub only returns characters that have EVERY tag in a `tags` list, so
// "has ANY of these tags" is done by searching each tag on its own and
// mixing the results (see makeFreshFeed).
const CHUB_MLM_TAGS       = ['gay', 'yaoi', 'bl', 'mlm', 'bara', 'male', 'm/m', 'boys love', 'gay nsfw', 'gay sex', 'slash'];
const CHUB_FALLBACK_TAGS  = ['male']; // only shown once every other tag's characters have been shown
const CHUB_EXCLUDE_TAGS   = 'female,lesbian,yuri,futanari,futa,girl,woman,catgirl,shemale,sissy,femboy,straight,hetero,wlw,sapphic';
const CHUB_TAG_FETCH_SIZE = 40; // characters requested per tag per request
const CHUB_MAIN_TAGS      = 4;  // the first tags in the list are the big ones; mix them in first
const CHUB_START_PAGES    = 8;  // big tags start on a random page up to this one (most ratings first)
const CHUB_SMALL_PAGES    = 3;  // the same for the other tags, which have fewer pages
const CHUB_NEW_EVERY      = 6;  // about one in this many is a recently made character

let _jaiCache   = null;
let _jaiCacheAt = 0;
const JAI_TTL   = 60 * 60 * 1000;

function _mapJaiChar(c) {
  const slugs   = (c.tags || []).map(t => t.slug);
  const blocked = ['scenario', 'rpg', 'multiplepeople', 'multiplefemales'];
  if (!c.avatar || !slugs.includes('male') && !slugs.includes('mlm')) return null;
  if (blocked.some(s => slugs.includes(s))) return null;
  return {
    fullPath:   `jai:${c.id}`,
    name:       c.name || 'Unknown',
    tagline:    htmlToText(c.description || ''),
    topics:     (() => { const all = (c.tags || []).map(t => t.slug).filter(Boolean); return slugs.includes('mlm') ? ['mlm', ...all.filter(s => s !== 'mlm')] : all; })(),
    _jai:       true,
    _jaiAvatar: `https://ella.janitorai.com/bot-avatars/${c.avatar}`,
    _jaiId:     c.id,
    _jaiMlm:    slugs.includes('mlm'),
  };
}

async function fetchJaiChars() {
  if (_jaiCache && Date.now() - _jaiCacheAt < JAI_TTL) return _jaiCache;
  const pages = await Promise.allSettled(
    [1, 2, 3, 4, 5].map(p => {
      const u = new URL('https://janitorai.com/hampter/characters');
      u.searchParams.set('page', String(p));
      u.searchParams.set('mode', 'nsfw');
      u.searchParams.set('sort', 'popular');
      return proxyJson(u.href);
    })
  );
  const seen  = new Set();
  const chars = pages.flatMap(r => r.status === 'fulfilled' ? (r.value.data || []) : [])
    .map(_mapJaiChar).filter(Boolean)
    .filter(c => { if (seen.has(c._jaiId)) return false; seen.add(c._jaiId); return true; });
  for (let i = chars.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [chars[i], chars[j]] = [chars[j], chars[i]];
  }
  _jaiCache   = chars;
  _jaiCacheAt = Date.now();
  return chars;
}
const mobileQuery = window.matchMedia('(max-width: 600px)');

function isDeadDove(topics = []) {
  const lower = topics.map(t => t.toLowerCase());
  return DEAD_DOVE_TAGS.some(tag => lower.some(t => t === tag || t.includes(tag)));
}

function proxyUrl(target) {
  const url = new URL(target);
  if (url.protocol !== 'https:' || url.username || url.password) throw new Error('Blocked URL.');
  return `${WORKER_BASE}?url=${encodeURIComponent(url.href)}`;
}

async function proxyJson(target) {
  const res = await fetch(proxyUrl(target));
  if (!res.ok) {
    throw new Error(res.status === 403
      ? 'The site blocked the proxy (403).'
      : `HTTP ${res.status}`);
  }
  const text = await res.text();
  try { return JSON.parse(text); }
  catch { throw new Error('The server did not return JSON.'); }
}

async function chubFetchVia(url) {
  // Plain GET, no custom headers: anything else makes the browser send a CORS
  // preflight (OPTIONS), which api.chub.ai answers with 403.
  const res = await fetch(url, { credentials: 'omit' });
  if (!res.ok) {
    const body = await res.text().catch(() => '');
    if (res.status === 429) throw new Error('Chub is rate-limiting requests. Wait a minute and try again.');
    throw new Error(`${res.status} — ${body.slice(0, 300) || 'no details'}`);
  }
  return res.json();
}

// api.chub.ai now blocks requests from the Cloudflare Worker (403 "Blocked"
// page) but allows browsers directly (Access-Control-Allow-Origin: *), so ask
// Chub directly first and only use the proxy if that fails.
async function chubFetch(path) {
  const target = new URL(path, CHUB_API);
  if (target.origin !== CHUB_API) throw new Error('Blocked request.');
  try {
    return await chubFetchVia(target.href);
  } catch (directErr) {
    try { return await chubFetchVia(proxyUrl(target.href)); }
    catch { throw directErr; } // the direct error is the more useful one
  }
}

// One Chub search (tag + sort) read page by page: from a random page to the last
// one, then the pages before it. An empty first page means the search has fewer
// pages, so it tries earlier ones.
function makePageWalker(tag, sort, startPages) {
  const start = 1 + Math.floor(Math.random() * startPages);
  return { tag, sort, page: start, start, end: Infinity, back: false, found: false, done: false, fails: 0, retryAt: 0, loads: 0 };
}
function advanceWalker(w, count) {
  w.loads++;
  w.fails = 0;
  if (!count) w.end = Math.min(w.end, w.page);
  else if (count < CHUB_TAG_FETCH_SIZE) w.end = Math.min(w.end, w.page + 1); // short page = last page
  if (!count && !w.found) {
    w.page = w.start = Math.floor(w.page / 2);
  } else {
    w.found = true;
    w.page += w.back ? -1 : 1;
    if (!w.back && w.page >= w.end) {
      w.back = true;
      w.page = w.start - 1;
    }
  }
  if (w.page < 1) w.done = true;
}

// Chub characters in a new order every time one of these is made: a few tag
// searches from random pages, shuffled together. Each character comes once.
// The less-rated part of a batch, and anyone from earlier visits, only come
// after everything else.
function makeFreshFeed(baseParams) {
  const main  = shuffled(CHUB_MLM_TAGS.filter(t => !CHUB_FALLBACK_TAGS.includes(t)).slice(0, CHUB_MAIN_TAGS));
  const small = shuffled(CHUB_MLM_TAGS.filter(t => !CHUB_FALLBACK_TAGS.includes(t)).slice(CHUB_MAIN_TAGS));
  const order = [main.shift(), main.shift()];
  while (main.length || small.length) order.push(...small.splice(0, 1), ...main.splice(0, 1));
  const bigTags  = CHUB_MLM_TAGS.slice(0, CHUB_MAIN_TAGS);
  const walkers  = order.filter(Boolean).map(tag =>
    makePageWalker(tag, 'rating_count', bigTags.includes(tag) ? CHUB_START_PAGES : CHUB_SMALL_PAGES));
  const fallback = CHUB_FALLBACK_TAGS.map(tag => makePageWalker(tag, 'rating_count', CHUB_START_PAGES));
  const newest   = makePageWalker(CHUB_MLM_TAGS[0], 'created_at', 3);
  const seen = new Set();
  let fresh = [];      // ready to hand out, shuffled
  let recent = [];     // recently made characters, shuffled
  const reserve = [];  // the less-rated part of each batch
  const old = [];      // shown on earlier visits
  let rounds = 0;
  let given = 0;
  const newSlot = 1 + Math.floor(Math.random() * (CHUB_NEW_EVERY - 1));

  const sorted = nodes => nodes.filter(node => {
    if (!node?.fullPath || seen.has(node.fullPath)) return false; // same character under another tag
    seen.add(node.fullPath);
    if (!shownBefore.has(node.fullPath)) return true;
    old.push(node);
    return false;
  });
  // Trust "newest" only if the dates really come back newest first
  const newestFirst = nodes => {
    const dates = nodes.map(node => Date.parse(node.createdAt));
    return dates.length > 1 && dates.every((d, i) => d && (!i || d <= dates[i - 1])) && dates[0] > dates[dates.length - 1];
  };

  const feed = {
    error: null,
    get searching() { return [...walkers, ...fallback].some(w => !w.done); },
    get done() { return !feed.searching && !fresh.length && !recent.length && !reserve.length && !old.length; },

    // Loads the next searches, two at a time so Chub is less likely to
    // rate-limit, and shuffles them in. False when there is nothing to load now.
    async load(budget) {
      const ready = w => !w.done && !(w.retryAt > Date.now());
      const tier  = walkers.some(w => !w.done) ? walkers : fallback;
      const queue = tier.filter(ready).sort((a, b) => a.loads - b.loads); // stable: keeps the mix
      if (!queue.length || budget.left <= 0) return false;
      const batch = queue.slice(0, 2);
      if (rounds && recent.length < 3 && ready(newest)) batch.splice(1, 1, newest);
      batch.splice(Math.max(1, budget.left));
      budget.left -= batch.length;
      if (rounds++) await new Promise(resolve => setTimeout(resolve, 250));
      const results = await Promise.allSettled(batch.map(w => chubFetch(`/search?${new URLSearchParams({
        ...baseParams,
        page:         w.page,
        page_size:    CHUB_TAG_FETCH_SIZE,
        sort:         w.sort,
        tags:         w.tag,
        exclude_tags: CHUB_EXCLUDE_TAGS,
      })}`)));
      let rated = [];
      let answered = false;
      results.forEach((result, i) => {
        const w = batch[i];
        if (result.status === 'rejected') {
          if (w === newest) { w.done = true; return; } // an extra: never worth a retry
          feed.error = result.reason;
          w.retryAt = Date.now() + 4000;
          if (++w.fails >= 3) w.done = true; // give up on a tag that keeps failing
          return;
        }
        const inner = result.value.data || result.value;
        const nodes = inner.nodes || inner.results || [];
        answered = true;
        advanceWalker(w, nodes.length);
        if (w !== newest) rated.push(...sorted(nodes));
        else if (newestFirst(nodes)) recent = shuffled([...recent, ...sorted(nodes)]);
        else if (nodes.length) w.done = true;
      });
      if (answered) feed.error = null;
      if (rated.length >= 12) {
        rated.sort((a, b) => (b.ratingCount || 0) - (a.ratingCount || 0));
        reserve.push(...rated.splice(Math.ceil(rated.length * 2 / 3)));
      }
      fresh = shuffled([...fresh, ...rated]);
      return true;
    },

    // Next character, or null when Chub is out of results or the request
    // budget ({ left: n }) is used up.
    async next(budget) {
      while ((rounds < 2 || !fresh.length) && await feed.load(budget));
      if (recent.length && (given % CHUB_NEW_EVERY === newSlot || !fresh.length)) { given++; return recent.pop(); }
      if (fresh.length) { given++; return fresh.pop(); }
      // Nobody new left, or Chub is not answering: better a repeat than nothing
      if (!feed.searching || feed.error) return reserve.shift() || old.shift() || null;
      return null;
    },
  };
  return feed;
}

function openBrowse() {
  rememberTrigger('browse-backdrop');
  document.getElementById('browse-backdrop').classList.add('open');
  syncPageInert();
  if (mobileQuery.matches) {
    document.getElementById('rosie-toggle').style.display = 'none';
    document.body.style.position = 'fixed';
    document.body.style.width = '100%';
    document.getElementById('btn-close-browse').focus({ preventScroll: true });
  } else {
    document.getElementById('browse-search-input').focus();
  }
  fitPageSky('browse-sky');
  syncSkyMotion();
}

function closeBrowse() {
  document.getElementById('browse-backdrop').classList.remove('open');
  syncSkyMotion();
  document.getElementById('rosie-toggle').style.display = '';
  document.body.style.position = '';
  document.body.style.width = '';
  hideBrowseProfile();
  syncPageInert();
  restoreTrigger('browse-backdrop');
}

// First look at the list: run the search (empty = everyone) unless results are
// already there or on their way.
function ensureBrowseResults() {
  if (browseLoading || document.querySelector('#browse-grid .browse-card, #browse-grid .browse-empty')) return;
  browseSearch();
}

async function browseSearch() {
  const query = document.getElementById('browse-search-input').value.trim();
  const nsfw  = document.getElementById('browse-nsfw')?.checked ?? true;
  if (browseLoading && query === browseQuery && nsfw === browseNsfw && browsePage === 1) return;
  browseQuery = query;
  browseNsfw  = nsfw;
  browsePage  = 1;
  browseSet   = (!query && browseEmptySets.get(nsfw)) || newBrowseSet(query, nsfw);
  if (!query) browseEmptySets.set(nsfw, browseSet);
  await loadBrowsePage();
}

// Everything loaded for one search. Pages are kept, so going back shows the
// same cards and Surprise me can load ahead without disturbing the list.
function newBrowseSet(query, nsfw) {
  return {
    query,
    nsfw,
    feed:   query ? null : makeFreshFeed({ content_type: 'characters', nsfw: nsfw ? 'true' : 'false' }),
    mixed:  [],        // characters taken from the feed so far
    pages:  new Map(), // page number -> promise of { nodes, hasMore }
    loaded: [],        // characters on every page loaded so far
    more:   true,
    pending: null,     // the page loading right now, if any
  };
}

function getBrowsePage(set, page) {
  if (!set.pages.has(page)) {
    const loading = fetchBrowsePage(set, page).then(result => {
      set.loaded.push(...result.nodes);
      set.more = result.hasMore;
      return result;
    });
    set.pages.set(page, loading);
    set.pending = loading;
    loading.catch(() => {}).then(() => { if (set.pending === loading) set.pending = null; });
    loading.catch(() => {
      set.pages.delete(page);
      if (page === 1 && browseEmptySets.get(set.nsfw) === set) browseEmptySets.delete(set.nsfw); // start over next time
    });
  }
  return set.pages.get(page);
}

async function fetchBrowsePage(set, page) {
  let rawNodes;
  let hasMore;
  if (set.query) {
    const params = new URLSearchParams({
      page:         page,
      page_size:    100,
      content_type: 'characters',
      nsfw:         set.nsfw ? 'true' : 'false',
      sort:         'rating_count',
    });
    params.set('search', set.query);
    // Exclude female/adjacent tags server-side so they never come back
    params.set('exclude_tags', 'female,lesbian,yuri,futanari,futa,girl,woman,catgirl,shemale,sissy,femboy,straight,hetero,wlw,sapphic');

    const data     = await chubFetch(`/search?${params}`);
    const inner    = data.data || data;
    rawNodes       = inner.nodes || inner.results || [];
    hasMore        = rawNodes.length > 0;
  } else {
    // No search: characters with ANY of the male/gay tags, 100 per page, in this visit's order
    const budget = { left: 20 };
    while (set.mixed.length <= page * 100) {
      const node = await set.feed.next(budget);
      if (!node) break;
      set.mixed.push(node);
    }
    if (!set.mixed.length && set.feed.error) throw set.feed.error;
    rawNodes = set.mixed.slice((page - 1) * 100, page * 100);
    hasMore  = set.mixed.length > page * 100 || !set.feed.done;
  }
  if (!rawNodes.length) hasMore = false;
  const nodes = rawNodes.filter(n => {
    const topics = (n.topics || []).map(t => t.toLowerCase());
    const nameDesc = `${n.name || ''} ${n.tagline || ''} ${n.description || ''}`.toLowerCase();
    const nameTag  = `${n.name || ''} ${n.tagline || ''}`.toLowerCase();
    const blockedTag  = CHUB_BLOCK_TOPICS.some(b => topics.includes(b));
    const blockedText = CHUB_BLOCK_TEXT.some(b => nameDesc.includes(b));
    const blockedWord = /\b(girl|woman|women|she\/her)\b/.test(nameDesc) || /\b(she|her)\b/.test(nameTag);
    const blockedDoveText = ['zoophilia','bestiality','beastiality','with animals','animal sex','feral'].some(b => nameDesc.includes(b));
    return !blockedTag && !blockedText && !blockedWord && !blockedDoveText && !isDeadDove(n.topics || []);
  });
  return { nodes, hasMore };
}

async function loadBrowsePage() {
  // A newer search takes over from one still loading; the old one's results are dropped
  const run = ++browseRun;
  browseLoading = true;

  document.querySelectorAll('.browse-vibe').forEach(vibe => {
    vibe.setAttribute('aria-pressed', String(vibe.textContent.trim().toLowerCase() === browseQuery.toLowerCase()));
  });
  const grid = document.getElementById('browse-grid');
  showBrowseSkeleton(grid);
  document.getElementById('browse-body').scrollTop = 0;
  document.getElementById('btn-browse-surprise').disabled = true;
  document.getElementById('browse-pagination').innerHTML = '';

  try {
    const { nodes, hasMore } = await getBrowsePage(browseSet, browsePage);
    if (run !== browseRun) return;
    browseNodes = nodes;
    browseHasMore = hasMore;

    renderBrowseGrid(nodes, grid);
    renderBrowsePagination();
  } catch (err) {
    if (run !== browseRun) return;
    const error = document.createElement('div');
    error.className = 'browse-error';
    error.textContent = `Could not reach Chub.ai. ${err.message}`;
    grid.replaceChildren(error);
  }

  grid.removeAttribute('aria-busy');
  browseLoading = false;
}

// Two columns; style.css gives the cards their uneven heights
function fillBrowseColumns(grid, cards) {
  const columns = [0, 1].map(() => {
    const column = document.createElement('div');
    column.className = 'browse-col';
    return column;
  });
  cards.forEach((card, i) => columns[i % 2].appendChild(card));
  grid.replaceChildren(...columns);
}

function showBrowseSkeleton(grid) {
  grid.setAttribute('aria-busy', 'true');
  fillBrowseColumns(grid, Array.from({ length: 6 }, () => {
    const shape = document.createElement('div');
    shape.className = 'browse-skeleton';
    return shape;
  }));
}

// Opens a random profile from everything loaded for the current search, never
// the same person twice in a visit. Loads the next page when it runs low.
let browseSurpriseBusy = false;
async function surpriseBrowse() {
  if (browseSurpriseBusy || browseLoading || !browseSet) return;
  browseSurpriseBusy = true;
  const set = browseSet;
  const run = browseRun;
  const left = () => {
    const women = getVisionConfig() ? getAvatarGenderCache() : {};
    return set.loaded.filter(n => !surprisePicked.has(n.fullPath) && !discoverShown.has(n.fullPath) && women[nodeAvatarUrl(n)] !== 'f');
  };
  const loadAhead = () => set.pending || getBrowsePage(set, Math.max(...set.pages.keys()) + 1);
  try {
    for (let tries = 0; !left().length && set.more && tries < 3; tries++) await loadAhead();
    if (run !== browseRun || !document.getElementById('browse-backdrop').classList.contains('open')) return;
    const ready = left();
    if (!ready.length) {
      toast('That\u2019s everyone for this search. Try another one!');
      return;
    }
    const node = ready[Math.floor(Math.random() * ready.length)];
    surprisePicked.add(node.fullPath);
    rememberShown([node.fullPath]);
    showBrowseProfile(node);
    if (ready.length <= 10 && set.more) loadAhead().catch(() => {});
  } catch (err) {
    toast(`Could not load more. ${err.message}`, 'error');
  } finally {
    browseSurpriseBusy = false;
  }
}

function getAvatarGenderCache() {
  try { return JSON.parse(localStorage.getItem('avatarGenderCache') || '{}'); }
  catch { return {}; }
}
function setAvatarGenderCache(url, isFemale) {
  try {
    const cache = getAvatarGenderCache();
    cache[url] = isFemale ? 'f' : 'm';
    const keys = Object.keys(cache);
    if (keys.length > 600) delete cache[keys[0]];
    localStorage.setItem('avatarGenderCache', JSON.stringify(cache));
  } catch {}
}

// Returns the endpoint/key/model to use for vision avatar checks, or null.
// Priority: dedicated OpenRouter vision key > Google chat key (Gemini is
// vision-capable & free) > OpenRouter chat key.
function getVisionConfig() {
  if (settings.visionKey) {
    return { endpoint: 'https://openrouter.ai/api/v1/chat/completions', key: settings.visionKey.trim(), model: 'meta-llama/llama-3.2-11b-vision-instruct:free' };
  }
  // NOTE: deliberately NOT using a Google chat key here. On Google's free
  // tier, avatar checks share the same daily quota as chat, so browsing
  // would starve chatting. Vision only runs with a dedicated/OpenRouter key.
  const provider = settings.provider || 'deepseek';
  if (provider === 'openrouter' && settings.apiKey) {
    return { endpoint: 'https://openrouter.ai/api/v1/chat/completions', key: settings.apiKey.trim(), model: 'meta-llama/llama-3.2-11b-vision-instruct:free' };
  }
  return null;
}

async function checkAvatarIsFemale(avatarUrl) {
  if (!avatarUrl) return false;
  const cfg = getVisionConfig();
  if (!cfg) return false;

  const cache = getAvatarGenderCache();
  if (cache[avatarUrl] !== undefined) return cache[avatarUrl] === 'f';

  try {
    const resp = await fetch(proxyUrl(avatarUrl), { signal: AbortSignal.timeout(8000) });
    if (!resp.ok) return false;
    const blob = await resp.blob();
    const objUrl = URL.createObjectURL(blob);
    const base64 = await compressImageToBase64(objUrl);
    URL.revokeObjectURL(objUrl);
    if (!base64) return false;

    const apiResp = await fetch(cfg.endpoint, {
      method: 'POST',
      headers: { 'Authorization': `Bearer ${cfg.key}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: cfg.model,
        messages: [{ role: 'user', content: [
          { type: 'image_url', image_url: { url: base64 } },
          { type: 'text', text: 'Is the main character in this image female or feminine-presenting? Answer only YES or NO.' }
        ]}],
        max_tokens: 5,
      }),
      signal: AbortSignal.timeout(12000),
    });
    if (apiResp.status === 429) { const e = new Error('RATE_LIMIT'); e.rateLimited = true; throw e; }
    if (!apiResp.ok) return false;
    const data = await apiResp.json();
    const answer = (data.choices?.[0]?.message?.content || '').trim().toUpperCase();
    const isFemale = answer.startsWith('YES');
    setAvatarGenderCache(avatarUrl, isFemale);
    return isFemale;
  } catch (e) {
    if (e && e.rateLimited) throw e; // bubble up so the filter can stop
    return false;
  }
}

async function runAvatarGenderFilter(grid, selector) {
  if (!getVisionConfig()) return;
  const cards = [...grid.querySelectorAll(selector)];
  // Gentle pace so avatar checks never starve the chat rate limit:
  // 2 at a time with a pause between, and stop entirely on a 429.
  const BATCH = 2;
  for (let i = 0; i < cards.length; i += BATCH) {
    try {
      await Promise.all(cards.slice(i, i + BATCH).map(async el => {
        const url = el.dataset.avatarUrl;
        if (!url) return;
        const female = await checkAvatarIsFemale(url);
        if (female) el.remove();
      }));
    } catch (e) {
      if (e && e.rateLimited) return; // hit the limit — back off, leave the rest
    }
    await new Promise(r => setTimeout(r, 1200));
  }
}

function nodeAvatarUrl(node) {
  return node._jai
    ? (node._jaiAvatar || '')
    : `https://avatars.charhub.io/avatars/${node.fullPath}/chara_card_v2.png`;
}

// The picture card used by Discover and Browse: the picture, with the name and
// a two-line tagline over it. Callers add their own clicks and extras.
function pictureCard(node, className) {
  const avatarUrl = nodeAvatarUrl(node);
  const card = document.createElement('div');
  card.className = className;
  card.dataset.path = node.fullPath;
  card.dataset.avatarUrl = avatarUrl;

  const imgWrap = document.createElement('div');
  imgWrap.className = 'discover-card-img';
  const img = document.createElement('img');
  img.alt = node.name || '';
  if (className === 'browse-card') img.loading = 'lazy'; // up to 100 at once
  const fallback = document.createElement('div');
  fallback.className = 'discover-card-initials';
  fallback.textContent = initials(node.name);
  fallback.style.display = 'none';
  const showInitials = () => { img.style.display = 'none'; fallback.style.display = 'flex'; };
  img.onerror = showInitials;
  const src = safeImageSrc(avatarUrl);
  if (src) img.src = src;
  else showInitials();
  imgWrap.append(img, fallback);

  const body = document.createElement('div');
  body.className = 'discover-card-body';
  const nameEl = document.createElement('button');
  nameEl.type = 'button';
  nameEl.className = 'discover-card-name';
  const nameText = document.createElement('span');
  nameText.textContent = node.name || 'Unknown';
  nameEl.appendChild(nameText);
  body.appendChild(nameEl);

  const tagline = discoverTagline(node);
  if (tagline) {
    const taglineEl = document.createElement('div');
    taglineEl.className = 'discover-card-tagline';
    taglineEl.textContent = tagline;
    body.appendChild(taglineEl);
  }

  card.append(imgWrap, body);
  return { card, body };
}

function renderBrowseGrid(nodes, grid) {
  grid.innerHTML = '';
  if (!nodes.length) {
    grid.innerHTML = '<div class="browse-empty">No characters found. Try a different search!</div>';
    return;
  }

  fillBrowseColumns(grid, nodes.map(node => {
    const { card } = pictureCard(node, 'browse-card');
    card.addEventListener('click', () => showBrowseProfile(node));
    return card;
  }));
  document.getElementById('btn-browse-surprise').disabled = false;

  runAvatarGenderFilter(grid, '.browse-card');
}

function showBrowseProfile(node) {
  const profile = document.getElementById('browse-profile');
  profile.innerHTML = '';

  const avatarEl = document.createElement('div');
  avatarEl.className = 'bprofile-avatar';
  const profileAvatar = safeImageSrc(node._jai ? node._jaiAvatar : `https://avatars.charhub.io/avatars/${node.fullPath}/chara_card_v2.png`);
  if (profileAvatar) {
    const img = document.createElement('img');
    img.src = profileAvatar;
    img.alt = node.name || '';
    img.onerror = () => { avatarEl.textContent = initials(node.name); };
    avatarEl.appendChild(img);
  } else {
    avatarEl.textContent = initials(node.name);
  }
  profile.appendChild(avatarEl);

  const nameEl = document.createElement('div');
  nameEl.className = 'bprofile-name';
  nameEl.textContent = node.name || 'Unknown';
  profile.appendChild(nameEl);

  if (node.ratingCount) {
    const ratingEl = document.createElement('div');
    ratingEl.className = 'bprofile-rating';
    ratingEl.textContent = `${Math.round((node.rating || 0) * 10) / 10}★  ${node.ratingCount.toLocaleString()} ratings`;
    profile.appendChild(ratingEl);
  }

  if (node.tagline) {
    const taglineEl = document.createElement('div');
    taglineEl.className = 'bprofile-tagline';
    taglineEl.textContent = node.tagline.replace(/\{\{char\}\}/gi, node.name || '').replace(/\{\{user\}\}/gi, 'you');
    profile.appendChild(taglineEl);
  }

  if (node.description) {
    const descEl = document.createElement('div');
    descEl.className = 'bprofile-desc';
    descEl.textContent = node.description;
    profile.appendChild(descEl);
  }

  if (node.topics?.length) {
    const tagsEl = document.createElement('div');
    tagsEl.className = 'bprofile-tags';
    node.topics.forEach(t => {
      const pill = document.createElement('span');
      pill.className = 'browse-tag';
      pill.textContent = t;
      tagsEl.appendChild(pill);
    });
    profile.appendChild(tagsEl);
  }

  const actionsEl = document.createElement('div');
  actionsEl.className = 'bprofile-actions';
  const importBtn = document.createElement('button');
  importBtn.className = 'btn-primary';
  importBtn.textContent = 'Import Character';
  importBtn.addEventListener('click', () => {
    if (node._jai) importJaiChar(node._jaiId, node.name, node._jaiAvatar, node.tagline, importBtn);
    else importChubChar(node.fullPath, node.name, importBtn);
  });
  actionsEl.appendChild(importBtn);
  profile.appendChild(actionsEl);

  document.querySelector('.browse-modal').classList.add('browse-in-profile');
  document.getElementById('browse-body').style.display = 'none';
  profile.style.display = '';
  document.getElementById('btn-browse-back').style.display = '';
}

function hideBrowseProfile() {
  document.querySelector('.browse-modal').classList.remove('browse-in-profile');
  document.getElementById('browse-profile').style.display = 'none';
  document.getElementById('browse-body').style.display = '';
  document.getElementById('btn-browse-back').style.display = 'none';
}

function renderBrowsePagination() {
  const el = document.getElementById('browse-pagination');
  el.innerHTML = '';
  if (browsePage <= 1 && !browseHasMore) return;

  const prevBtn = document.createElement('button');
  prevBtn.className = 'btn-secondary';
  prevBtn.textContent = '← Prev';
  prevBtn.disabled = browsePage <= 1;
  prevBtn.addEventListener('click', async () => { if (browsePage > 1) { browsePage--; await loadBrowsePage(); } });

  const info = document.createElement('span');
  info.className = 'browse-page-info';
  info.textContent = `Page ${browsePage}`;

  const nextBtn = document.createElement('button');
  nextBtn.className = 'btn-secondary';
  nextBtn.textContent = 'Next →';
  nextBtn.disabled = !browseHasMore;
  nextBtn.addEventListener('click', async () => { if (browseHasMore) { browsePage++; await loadBrowsePage(); } });

  el.appendChild(prevBtn);
  el.appendChild(info);
  el.appendChild(nextBtn);
}

// ─── DAILY DISCOVERY (PC home screen) ────────────────────────────────────────

function localHiddenIds() {
  try {
    const parsed = JSON.parse(localStorage.getItem('hidden-discover') || '[]');
    return Array.isArray(parsed) ? parsed.filter(id => typeof id === 'string') : [];
  } catch { return []; }
}

function normalizeHiddenIds(value) {
  if (!Array.isArray(value)) return [];
  const ids = [];
  const seen = new Set();
  for (const id of value) {
    if (typeof id !== 'string' || !HIDDEN_ID.test(id) || seen.has(id)) continue;
    seen.add(id);
    ids.push(id);
  }
  return ids;
}

function hiddenSyncToken() {
  const token = (settings.hiddenSyncKey || '').trim();
  if (!token || token === LEAKED_KV_SECRET) return '';
  return token;
}

let hiddenPullDisabled = false;
async function getHiddenBots() {
  // The shared list is readable without a token once the updated worker is
  // deployed. Writes need the sync key, which is never shipped in this file.
  // A 401 means the live worker is still the old one (it required the leaked
  // token). Stop asking until the next page load.
  let remote = [];
  if (WORKER_BASE && !hiddenPullDisabled) {
    try {
      const res = await fetch(`${WORKER_BASE}?kv=hidden`);
      if (res.status === 401) hiddenPullDisabled = true;
      else if (res.ok) remote = normalizeHiddenIds(await res.json());
    } catch { /* keep the on-device list */ }
  }
  const local = localHiddenIds();
  const merged = new Set([...remote, ...local]);
  if (remote.some(id => !local.includes(id))) {
    try { localStorage.setItem('hidden-discover', JSON.stringify([...merged])); } catch { /* storage full */ }
  }
  return merged;
}

let hiddenSyncWarned = false;
async function saveHiddenBots(hiddenSet) {
  const arr = [...hiddenSet].filter(id => typeof id === 'string');
  localStorage.setItem('hidden-discover', JSON.stringify(arr));
  const token = hiddenSyncToken();
  if (!WORKER_BASE || !token) return;
  try {
    const res = await fetch(`${WORKER_BASE}?kv=hidden`, {
      method:  'POST',
      headers: { 'X-KV-Token': token, 'Content-Type': 'application/json' },
      body:    JSON.stringify(normalizeHiddenIds(arr)),
    });
    if (res.status === 401 && !hiddenSyncWarned) {
      hiddenSyncWarned = true;
      toast('Sync key was rejected. Set a new one in Settings after rotating it in Cloudflare.', 'error', 6000);
    }
  } catch { /* best effort */ }
}


function loadDiscoverState() {
  // Every visit starts on page 1. Older versions saved a page number here
  // (often 30 after the auto-skip below ran away), so throw it out.
  dailyPage         = 1;
  shownBefore       = new Set(loadShown()); // skipped this visit
  discoverPool      = [];
  discoverFeed      = null;
  discoverChubDone  = false;
  discoverJaiQueue  = null;
  try { localStorage.removeItem('discover-state'); } catch {}
}

function discoverFilterNode(n, hiddenBots) {
  if (hiddenBots.has(n.fullPath)) return false;
  const topics     = (n.topics || []).map(t => t.toLowerCase());
  const nameDesc   = `${n.name || ''} ${n.tagline || ''} ${n.description || ''}`.toLowerCase();
  const nameTag    = `${n.name || ''} ${n.tagline || ''}`.toLowerCase();
  const blockedTag  = CHUB_BLOCK_TOPICS.some(b => topics.includes(b));
  const blockedText = CHUB_BLOCK_TEXT.some(b => nameDesc.includes(b));
  const blockedWord = /\b(girl|woman|women|she\/her)\b/.test(nameDesc) || /\b(she|her)\b/.test(nameTag);
  const blockedDove = ['zoophilia','bestiality','beastiality','with animals','animal sex','feral'].some(b => nameDesc.includes(b));
  return !blockedTag && !blockedText && !blockedWord && !blockedDove && !isDeadDove(n.topics || []);
}

// Pull characters into the pool until it holds `target` cards or Chub runs out.
// One fill at a time: Surprise me loads ahead while pages can be turned.
let discoverFilling = Promise.resolve();
function fillDiscoverPool(target, hiddenBots) {
  const filling = discoverFilling.then(() => fillDiscoverPoolNow(target, hiddenBots));
  discoverFilling = filling.catch(() => {});
  return filling;
}

async function fillDiscoverPoolNow(target, hiddenBots) {
  const budget = { left: DISCOVER_MAX_FETCHES };
  if (!discoverFeed) discoverFeed = makeFreshFeed({ content_type: 'characters', nsfw: 'true' });
  if (!discoverJaiQueue) {
    const [jai] = await Promise.all([fetchJaiChars().catch(() => []), discoverFeed.load(budget)]);
    const allowed = shuffled(jai.filter(n => discoverFilterNode(n, hiddenBots)));
    discoverJaiQueue = allowed.filter(n => !shownBefore.has(n.fullPath));
    discoverJaiOld   = allowed.filter(n => shownBefore.has(n.fullPath));
  }
  while (discoverPool.length < target) {
    const node = await discoverFeed.next(budget);
    if (!node) break;
    if (!discoverFilterNode(node, hiddenBots)) continue;
    if (surprisePicked.has(node.fullPath)) continue; // already met in Browse
    // Mix in a J.AI card every 6th slot (positions 3, 9, 15, …)
    if (discoverPool.length % 6 === 3 && discoverJaiQueue.length) discoverPool.push(discoverJaiQueue.shift());
    discoverPool.push(node);
  }
  discoverChubDone = discoverFeed.done;
  // Chub is exhausted: whatever J.AI cards are left go at the end
  if (discoverChubDone) discoverPool.push(...discoverJaiQueue.splice(0), ...discoverJaiOld.splice(0));
  if (!discoverPool.length && discoverFeed.error) throw discoverFeed.error;
}

async function goToDiscoverPage(page) {
  if (dailyLoading) return; // ignore clicks while a page is still loading
  dailyPage = page;
  await loadDailyDiscovery();
  scrollToDiscoverHeading();
}

// Bring the "Discover 🌸" heading to the top of the home screen
function scrollToDiscoverHeading() {
  const main    = document.getElementById('home-main');
  const heading = document.querySelector('#daily-discovery .discover-header');
  if (!main || !heading) return;
  const top = heading.getBoundingClientRect().top - main.getBoundingClientRect().top + main.scrollTop - 8;
  const reduceMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  main.scrollTo({ top: Math.max(0, top), behavior: reduceMotion ? 'auto' : 'smooth' });
}

async function hideDiscoverBot(fullPath, cardEl) {
  cardEl.classList.add('discover-card-hiding');
  // Fallback timer: with reduced motion the fade (and animationend) never runs
  const faded = new Promise(resolve => {
    cardEl.addEventListener('animationend', resolve, { once: true });
    setTimeout(resolve, 400);
  });
  const hidden = await getHiddenBots();
  hidden.add(fullPath);
  const saving = saveHiddenBots(hidden); // saves locally right away, then syncs
  await faded;
  cardEl.remove();
  // Redraw the page from the pool so the next card fills the gap
  await loadDailyDiscovery({ quiet: true, hiddenBots: hidden });
  await saving;
}

let discoverRefillQueued = false;

// quiet: redraw without the "Loading…" placeholder, keeping the current cards
// if something fails (used after hiding a card).
async function loadDailyDiscovery({ quiet = false, hiddenBots: knownHidden = null } = {}) {
  if (dailyLoading) {
    if (quiet) discoverRefillQueued = true; // refill once the current load finishes
    return;
  }
  dailyLoading = true;

  const grid = document.getElementById('discover-grid');
  if (!quiet) grid.innerHTML = '<div class="browse-loading">Loading…</div>';

  try {
    const hiddenBots = knownHidden || await getHiddenBots();
    // Drop cards hidden since they were pooled (✕ hide, KV sync, avatar check)
    const genderCache = getVisionConfig() ? getAvatarGenderCache() : {};
    discoverPool = discoverPool.filter(n => !hiddenBots.has(n.fullPath)
      && genderCache[nodeAvatarUrl(n)] !== 'f');

    const page = Number.isInteger(dailyPage) && dailyPage >= 1 ? dailyPage : 1;
    // One extra card tells us whether a next page exists
    await fillDiscoverPool(page * DISCOVER_PAGE_SIZE + 1, hiddenBots);

    // A partial page is only the last page once Chub has nothing more to give
    const lastPage = Math.max(1, discoverChubDone
      ? Math.ceil(discoverPool.length / DISCOVER_PAGE_SIZE)
      : Math.floor(discoverPool.length / DISCOVER_PAGE_SIZE));
    dailyPage    = Math.min(page, lastPage);
    // More pages exist if the pool already has them or Chub still has results to give
    dailyHasMore = discoverPool.length > dailyPage * DISCOVER_PAGE_SIZE || !discoverChubDone;
    const start  = (dailyPage - 1) * DISCOVER_PAGE_SIZE;
    const nodes  = discoverPool.slice(start, start + DISCOVER_PAGE_SIZE);

    renderDiscoverGrid(nodes, grid);
    renderDiscoverPagination();
  } catch (err) {
    const error = document.createElement('div');
    error.className = 'browse-empty';
    error.textContent = `Couldn't load discoveries. ${err.message}`;
    if (!quiet) grid.replaceChildren(error);
  }

  dailyLoading = false;
  if (discoverRefillQueued) {
    discoverRefillQueued = false;
    await loadDailyDiscovery({ quiet: true });
  } else {
    prepareSurprise();
  }
}

function markDiscoverShown(nodes) {
  nodes.forEach(node => discoverShown.add(node.fullPath));
  rememberShown(nodes.map(node => node.fullPath));
}

function discoverCard(node) {
  const { card, body } = pictureCard(node, 'discover-card');

  const label = document.createElement('span');
  label.className = 'discover-card-label';
  label.textContent = 'Tonight\u2019s pick';

  const hide = (e) => {
    e.stopPropagation();
    hideDiscoverBot(node.fullPath, card);
  };

  const actions = document.createElement('div');
  actions.className = 'discover-card-actions';
  const meetBtn = document.createElement('button');
  meetBtn.type = 'button';
  meetBtn.className = 'btn-primary';
  meetBtn.textContent = 'Meet him';
  const passBtn = document.createElement('button');
  passBtn.type = 'button';
  passBtn.className = 'btn-secondary';
  passBtn.textContent = 'Not my type';
  passBtn.addEventListener('click', hide);
  actions.append(meetBtn, passBtn);
  body.appendChild(actions);

  const hideBtn = document.createElement('button');
  hideBtn.type = 'button';
  hideBtn.className = 'discover-hide-btn';
  hideBtn.setAttribute('aria-label', `Hide ${node.name || 'this character'}`);
  hideBtn.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="4" stroke-linecap="round" aria-hidden="true"><path d="M20 4 4 20M4 4l16 16"/></svg>';
  hideBtn.addEventListener('click', hide);

  card.append(label, hideBtn);

  // The whole card opens the profile (Import is there). The name and
  // "Meet him" are buttons whose clicks end up here too.
  card.addEventListener('click', () => {
    openBrowse();
    showBrowseProfile(node);
  });

  return card;
}

function renderDiscoverGrid(nodes, grid) {
  const surpriseBtn = document.getElementById('btn-discover-surprise');
  if (surpriseBtn) surpriseBtn.disabled = true;
  grid.innerHTML = '';
  if (!nodes.length) {
    grid.innerHTML = '<div class="browse-empty">Nothing to show today!</div>';
    return;
  }

  const cards = nodes.map(discoverCard);
  markDiscoverShown(nodes);

  // First card big, the rest dealt left, right, left… into two columns
  const [big, ...small] = cards;
  big.classList.add('discover-card--big');
  grid.appendChild(big);
  if (small.length) {
    const wrap = document.createElement('div');
    wrap.className = 'discover-small';
    wrap.dataset.count = small.length;
    const columns = [0, 1].map(() => {
      const column = document.createElement('div');
      column.className = 'discover-col';
      wrap.appendChild(column);
      return column;
    });
    small.forEach((card, i) => columns[i % 2].appendChild(card));
    grid.appendChild(wrap);
  }
  if (surpriseBtn) surpriseBtn.disabled = false;

  runAvatarGenderFilter(grid, '.discover-card');
}

// The tagline, or the first line of the description that has words in it
// (descriptions can open with HTML, Markdown or a picture).
function discoverTagline(node) {
  let text = (node.tagline || '').trim();
  if (!text) {
    const lines = String(node.description || '')
      .replace(/<(style|script)\b[\s\S]*?<\/\1>/gi, '\n')
      .replace(/<\/?(?:b|i|u|em|strong|span|a|font|small|s)\b[^>]*>/gi, '')
      .replace(/<\/?[a-z][^>]*>/gi, '\n')
      .replace(/!\[[^\]]*\]\([^)]*\)/g, '')
      .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
      .split(/\r?\n/);
    for (const line of lines) {
      const plain = htmlToText(line).replace(/^[\s#>*_~=-]+|[\s*_~=#-]+$/g, '').replace(/\*\*|__|~~/g, '');
      if (/[\p{L}\p{N}]/u.test(plain)) { text = plain; break; }
    }
  }
  return text.replace(/\{\{char\}\}/gi, node.name || '').replace(/\{\{user\}\}/gi, 'you');
}

// Surprise me: someone new takes the big spot, from everyone loaded so far and
// not shown yet this visit. The next one is chosen ahead of time so the picture
// is ready, and more are loaded quietly when few are left.
let surpriseBusy = false;
let surpriseNext = null; // { node, img }

// Loaded characters after the last one shown. Taking one of these never moves
// a page that was already seen.
function discoverUnseen() {
  const hidden = new Set(localHiddenIds());
  const women  = getVisionConfig() ? getAvatarGenderCache() : {};
  let last = -1;
  discoverPool.forEach((n, i) => { if (discoverShown.has(n.fullPath)) last = i; });
  return discoverPool.slice(last + 1).filter(n => !hidden.has(n.fullPath)
    && !surprisePicked.has(n.fullPath) && women[nodeAvatarUrl(n)] !== 'f');
}

async function prepareSurprise() {
  try {
    if (discoverUnseen().length < 12 && !discoverChubDone) {
      await fillDiscoverPool(discoverPool.length + 24, new Set(localHiddenIds()));
    }
  } catch { /* the button tries again */ }
  const unseen = discoverUnseen();
  if (surpriseNext && unseen.includes(surpriseNext.node)) return;
  surpriseNext = null;
  if (!unseen.length) return;
  const node = unseen[Math.floor(Math.random() * unseen.length)];
  const img  = new Image();
  img.src = safeImageSrc(nodeAvatarUrl(node));
  surpriseNext = { node, img };
}

async function surpriseDiscover() {
  const grid = document.getElementById('discover-grid');
  if (surpriseBusy || dailyLoading) return;
  const big = grid.querySelector('.discover-card--big');
  if (big?.classList.contains('discover-card-hiding')) return;
  if (!big) { // hidden from another device: redraw the page
    await loadDailyDiscovery({ quiet: true });
    return;
  }

  const flip = async (el, start, end, easing) => {
    if (skyReducedMotion.matches || !el.animate) return;
    await el.animate([
      { transform: `perspective(1100px) rotateY(${start}deg)` },
      { transform: `perspective(1100px) rotateY(${end}deg)` },
    ], { duration: 170, easing }).finished.catch(() => {});
  };

  surpriseBusy = true;
  try {
    if (!surpriseNext || !discoverUnseen().includes(surpriseNext.node)) await prepareSurprise();
    if (!surpriseNext) {
      toast(discoverChubDone ? 'That\u2019s everyone for now!' : 'Could not load anyone new. Try again in a moment.');
      return;
    }
    const { node, img } = surpriseNext;
    // Give the picture a moment, so the card does not flip to an empty one
    await Promise.race([img.decode().catch(() => {}), new Promise(resolve => setTimeout(resolve, 1200))]);
    await flip(big, 0, 90, 'ease-in');
    // The page may have been redrawn, or a card hidden, in the meantime
    if (dailyLoading || !grid.contains(big) || big.classList.contains('discover-card-hiding')) return;
    const from = discoverPool.indexOf(node);
    const to   = discoverPool.findIndex(n => n.fullPath === big.dataset.path);
    if (from < 0 || to < 0 || !discoverUnseen().includes(node)) return;

    // Takes over the big card's place in the pool, so going back a page shows him again
    discoverPool.splice(from, 1);
    discoverPool[to] = node;
    surpriseNext = null;
    surprisePicked.add(node.fullPath);
    markDiscoverShown([node]);
    const card = discoverCard(node);
    card.classList.add('discover-card--big');
    big.replaceWith(card);
    runAvatarGenderFilter(grid, '.discover-card--big');
    prepareSurprise();
    await flip(card, -90, 0, 'ease-out');
  } finally {
    surpriseBusy = false;
  }
}

function renderDiscoverPagination() {
  fillDiscoverPager(document.getElementById('discover-pagination-bottom'));
}

function fillDiscoverPager(el) {
  el.replaceChildren();

  const prevBtn = document.createElement('button');
  prevBtn.className = 'btn-secondary';
  prevBtn.textContent = '← Prev';
  prevBtn.disabled = dailyPage <= 1;
  prevBtn.addEventListener('click', async () => {
    if (dailyPage > 1) await goToDiscoverPage(dailyPage - 1);
  });

  const info = document.createElement('span');
  info.className = 'discover-page-info';
  info.textContent = `Page ${dailyPage}`;
  info.title = 'Click to jump to a page';
  info.style.cursor = 'pointer';
  info.addEventListener('click', async () => {
    if (mobileQuery.matches) {
      // Native prompt avoids keyboard layout shift on mobile
      const raw = window.prompt('Jump to page:', dailyPage);
      if (raw === null) return;
      const val = parseInt(raw, 10);
      if (val >= 1) await goToDiscoverPage(val);
      return;
    }
    const input = document.createElement('input');
    input.type = 'number';
    input.min = '1';
    input.value = dailyPage;
    input.className = 'discover-page-input';
    input.setAttribute('aria-label', 'Jump to page');
    info.replaceWith(input);
    input.select();
    const go = async () => {
      const val = parseInt(input.value, 10);
      if (val >= 1 && document.body.contains(input)) await goToDiscoverPage(val);
      else if (document.body.contains(input)) input.replaceWith(info);
    };
    input.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') go();
      if (e.key === 'Escape') { e.stopPropagation(); input.replaceWith(info); }
    });
    input.addEventListener('blur', go);
  });

  const nextBtn = document.createElement('button');
  nextBtn.className = 'btn-secondary';
  nextBtn.textContent = 'Next →';
  nextBtn.disabled = !dailyHasMore;
  nextBtn.addEventListener('click', async () => {
    if (dailyHasMore) await goToDiscoverPage(dailyPage + 1);
  });

  el.append(prevBtn, info, nextBtn);
}

function parsePngCharaData(buffer) {
  try {
    const bytes = new Uint8Array(buffer);
    const view  = new DataView(buffer);
    let offset  = 8; // skip PNG signature
    while (offset < bytes.length - 12) {
      const length = view.getUint32(offset); offset += 4;
      const type   = String.fromCharCode(bytes[offset], bytes[offset+1], bytes[offset+2], bytes[offset+3]); offset += 4;
      if (type === 'tEXt' || type === 'iTXt') {
        let pos = offset;
        while (pos < offset + length && bytes[pos] !== 0) pos++;
        const keyword = new TextDecoder().decode(bytes.slice(offset, pos));
        if (keyword === 'chara') {
          let textStart = pos + 1;
          if (type === 'iTXt') {
            textStart += 2; // compression flag + method
            while (bytes[textStart] !== 0) textStart++; textStart++; // language tag
            while (bytes[textStart] !== 0) textStart++; textStart++; // translated keyword
          }
          const b64  = new TextDecoder().decode(bytes.slice(textStart, offset + length));
          const card = JSON.parse(atob(b64));
          return card.data || card; // V2 wraps in { spec, data:{...} }
        }
      }
      offset += length + 4;
    }
  } catch (_) {}
  return null;
}

async function importChubChar(fullPath, name, btn) {
  btn.disabled    = true;
  btn.textContent = '…';

  try {
    const data = await chubFetch(`/api/characters/${fullPath}`);
    const node = data.node || data;

    // node.character may be a parsed object, a JSON string, or a base64 string
    let character = node.character;
    if (typeof character === 'string') {
      try { character = JSON.parse(character); }
      catch (_) {
        try { character = JSON.parse(atob(character)); } catch (_) {}
      }
    }
    const cardData = character?.data || character || node.definition?.data || node.definition || null;

    // Start with API card data (may be null if parsing failed)
    let charName    = cardData?.name || '';
    let personality = cardData?.personality || cardData?.char_persona || cardData?.system_prompt || cardData?.description || '';
    let openingMsg  = cardData?.first_mes || cardData?.greeting || '';

    // Only fetch the PNG card if node.character didn't give us the definitions.
    // Must NOT go through the proxy (proxy garbles binary data); avatars.charhub.io has CORS headers.
    if (!charName || !personality || !openingMsg) {
      try {
        const cardUrl = `https://avatars.charhub.io/avatars/${fullPath}/chara_card_v2.png`;
        const res = await fetch(cardUrl);
        if (res.ok) {
          const parsed = parsePngCharaData(await res.arrayBuffer());
          if (parsed) {
            if (!charName)    charName    = parsed.name || '';
            if (!personality) personality = parsed.personality || parsed.char_persona || parsed.system_prompt || parsed.description || '';
            if (!openingMsg)  openingMsg  = parsed.first_mes  || parsed.greeting    || '';
          }
        }
      } catch (_) {}
    }

    // Last resort for name: use node.name (card title) only if definitions gave us nothing
    if (!charName) charName = node.name || name;

    // Absolute last resort: use public-facing API fields
    if (!personality) personality = node.description || node.personality || '';
    if (!openingMsg)  openingMsg  = node.first_mes   || node.greeting   || '';

    // Fetch avatar via canvas (avoids proxy binary issues)
    let avatarB64 = null;
    try {
      avatarB64 = await new Promise((resolve) => {
        const img = new Image();
        img.crossOrigin = 'anonymous';
        img.onload = () => {
          try {
            const MAX = 256;
            let w = img.naturalWidth  || MAX;
            let h = img.naturalHeight || MAX;
            if (w > MAX || h > MAX) {
              if (w > h) { h = Math.round(h * MAX / w); w = MAX; }
              else       { w = Math.round(w * MAX / h); h = MAX; }
            }
            const canvas = document.createElement('canvas');
            canvas.width  = w;
            canvas.height = h;
            canvas.getContext('2d').drawImage(img, 0, 0, w, h);
            resolve(canvas.toDataURL('image/jpeg', 0.82));
          } catch { resolve(null); }
        };
        img.onerror = () => resolve(null);
        img.src = `https://avatars.charhub.io/avatars/${fullPath}/chara_card_v2.png`;
      });
    } catch (_) {}

    closeBrowse();
    openCharModal();
    const importedTags = [];
    for (const source of [node.topics, node.tags, cardData?.tags]) {
      if (!Array.isArray(source)) continue;
      for (const tag of source) {
        if (typeof tag === 'string') importedTags.push(tag);
        else if (tag && typeof tag === 'object' && (tag.slug || tag.name)) importedTags.push(String(tag.slug || tag.name));
      }
    }
    pendingJaiTags = importedTags;
    pendingCharNsfw = [node.nsfw, cardData?.nsfw].some(value => value === true || value === 'true' || value === 1);
    setCharWritingMode(pendingCharNsfw ? 'nsfw' : 'sfw');
    document.getElementById('char-name').value        = charName;
    document.getElementById('char-personality').value = personality;
    const openingField  = document.getElementById('char-opening');
    const chubLinkWrap  = document.getElementById('chub-source-link');
    const chubLinkAnchor = document.getElementById('chub-source-anchor');
    openingField.value = openingMsg;
    if (!openingMsg || !personality) {
      openingField.placeholder = openingMsg ? 'First message the character sends when a new chat begins (optional).' : '⚠️ no opening message found on chub — add one manually';
      if (!personality) document.getElementById('char-personality').placeholder = '⚠️ no personality found on chub — view the character page and fill this in manually';
      chubLinkAnchor.href        = `https://chub.ai/characters/${fullPath}`;
      chubLinkAnchor.textContent = 'chub.ai';
      chubLinkWrap.firstChild.textContent = 'Couldn\'t load full data — view on ';
      chubLinkWrap.style.display = '';
    } else {
      openingField.placeholder = 'First message the character sends when a new chat begins (optional).';
      chubLinkWrap.style.display = 'none';
    }

    if (avatarB64) {
      charAvatarData = avatarB64;
      renderAvatarPreview(document.getElementById('char-avatar-preview'), avatarB64, charName);
    }

    toast(`Imported "${charName}" — review and save! 🌸`, 'success');
    btn.disabled    = false;
    btn.textContent = 'Imported ✓';
  } catch (err) {
    toast('Import failed: ' + err.message, 'error');
    btn.disabled    = false;
    btn.textContent = 'Import';
  }
}

async function importJaiChar(_id, name, avatarUrl, description, btn) {
  btn.disabled    = true;
  btn.textContent = '…';
  try {
    let avatarB64 = null;
    if (avatarUrl) {
      try {
        avatarB64 = await compressImageToBase64(proxyUrl(avatarUrl));
      } catch { avatarB64 = null; }
    }

    // Fetch full character detail
    let personality = '';
    let opening     = '';
    let defHidden   = false;
    let jaiTags     = [];
    try {
      const jaiUrl = new URL(`https://janitorai.com/hampter/characters/${encodeURIComponent(_id)}`);
      const detail = await proxyJson(jaiUrl.href);
      jaiTags        = (detail.tags || []).map(t => t.slug).filter(Boolean);
      if (detail.showdefinition === true) {
        personality = detail.personality || '';
        opening     = detail.first_message || '';
        defHidden   = false;
      } else {
        defHidden = true;
      }
    } catch { defHidden = true; }

    closeBrowse();
    openCharModal();
    pendingJaiTags = jaiTags; // after openCharModal(), which clears it
    pendingCharNsfw = jaiTags.some(tag => /\b(nsfw|smut|explicit|erotica|lemon|nsfl)\b/i.test(tag));
    setCharWritingMode(pendingCharNsfw ? 'nsfw' : 'sfw');
    document.getElementById('char-name').value        = name || '';
    document.getElementById('char-personality').value = personality;
    document.getElementById('char-opening').value     = opening;
    const sourceLinkWrap   = document.getElementById('chub-source-link');
    const sourceLinkAnchor = document.getElementById('chub-source-anchor');
    sourceLinkAnchor.href        = `https://janitorai.com/characters/${_id}`;
    sourceLinkAnchor.textContent = 'janitorai.com';
    sourceLinkWrap.firstChild.textContent = defHidden ? 'Definition hidden — view on ' : 'View on ';
    sourceLinkWrap.style.display = '';
    if (avatarB64) {
      charAvatarData = avatarB64;
      renderAvatarPreview(document.getElementById('char-avatar-preview'), avatarB64, name);
    }
    const note = defHidden ? ' (definition hidden by author)' : '';
    toast(`Imported "${name}" from J.AI${note} 🌸`, defHidden ? 'info' : 'success');
    btn.disabled    = false;
    btn.textContent = 'Imported ✓';
  } catch (err) {
    toast('Import failed: ' + err.message, 'error');
    btn.disabled    = false;
    btn.textContent = 'Import';
  }
}

// ── Sync J.AI definitions ─────────────────────────────────────────────────────
async function syncJaiDefinitions() {
  const btn = document.getElementById('btn-sync-jai');
  btn.disabled = true;
  btn.textContent = 'Syncing…';

  const allChars = await dbGetAll('characters');
  let updated = 0, hidden = 0, notFound = 0;

  for (const char of allChars) {
    if (!char.name) continue;
    // Skip chars that already have a real definition (long personality)
    if ((char.personality || '').length > 500) continue;

    try {
      const searchUrl = new URL('https://janitorai.com/hampter/characters');
      searchUrl.searchParams.set('page', '1');
      searchUrl.searchParams.set('mode', 'sfw');
      searchUrl.searchParams.set('sort', 'popular');
      searchUrl.searchParams.set('search', char.name);
      const res = await proxyJson(searchUrl.href);
      const match = (res.data || []).find(c => c.name.trim().toLowerCase() === char.name.trim().toLowerCase());
      if (!match) { notFound++; continue; }

      const detail = await proxyJson(new URL(`https://janitorai.com/hampter/characters/${encodeURIComponent(match.id)}`).href);
      const jTags = (detail.tags || []).map(t => t.slug).filter(Boolean);
      if (detail.showdefinition === true && detail.personality) {
        char.personality = detail.personality;
        if (!char.openingMessage && detail.first_message) char.openingMessage = detail.first_message;
        if (jTags.length) char.tags = jTags;
        await dbPut('characters', char);
        updated++;
      } else {
        hidden++;
      }
    } catch (err) {
      if (/blocked the proxy|did not return JSON|HTTP 403/.test(err?.message || '')) {
        btn.disabled = false;
        btn.textContent = 'Sync J.AI Definitions';
        toast('J.AI blocked the lookup, so definitions were not synced.', 'error', 6000);
        return;
      }
      notFound++;
    }
  }

  btn.disabled = false;
  btn.textContent = 'Sync J.AI Definitions';
  toast(`J.AI sync done — ${updated} updated, ${hidden} still hidden, ${notFound} not on J.AI`, updated > 0 ? 'success' : 'info');

  // Refresh characters list
  characters = await dbGetAll('characters');
  renderCharacterGrid();
}

document.getElementById('btn-sync-jai').addEventListener('click', syncJaiDefinitions);

// Mobile keyboard — push layout above keyboard when it opens
if (window.visualViewport) {
  const onViewportChange = () => {
    const vv = window.visualViewport;
    const messages = document.getElementById('messages-container');
    const followOutput = currentChat && isNearChatBottom(messages);
    const keyboardHeight = vv.scale === 1 ? Math.max(0, window.innerHeight - vv.height - vv.offsetTop) : 0;
    document.documentElement.style.setProperty('--keyboard-h', `${keyboardHeight}px`);
    if (followOutput && mobileQuery.matches) scrollToBottom();

    // Keep the browse modal inside the visible area so its header stays in view
    const backdrop = document.getElementById('browse-backdrop');
    if (backdrop && backdrop.classList.contains('open')) {
      if (keyboardHeight > 80) {
        backdrop.style.top    = `${vv.offsetTop}px`;
        backdrop.style.height = `${vv.height}px`;
      } else {
        backdrop.style.top    = '';
        backdrop.style.height = '';
      }
    }
  };
  window.visualViewport.addEventListener('resize', onViewportChange);
  window.visualViewport.addEventListener('scroll', onViewportChange);
}

// Phones: the composer floats over the chat (style.css), so the messages need
// to know how tall it is right now (it grows with the textarea and keyboard).
const composerFrame = document.querySelector('.input-frame');
if (composerFrame && 'ResizeObserver' in window) {
  new ResizeObserver(() => {
    const messages = document.getElementById('messages-container');
    const followOutput = currentChat && messages && isNearChatBottom(messages);
    document.documentElement.style.setProperty('--composer-h', `${Math.ceil(composerFrame.offsetHeight)}px`);
    if (followOutput) scrollToBottom();
  }).observe(composerFrame);
}

// Boot
try { startWorldIntro(); }
catch (error) {
  console.error(error);
  try { abortIntro(); } catch (abortError) { console.error(abortError); }
}

init().catch(console.error);
