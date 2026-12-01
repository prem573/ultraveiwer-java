import { RelayConnection } from './src/relay.js';
import { ViewerSession, QUALITY_PRESETS } from './src/viewer-session.js';
import { base64ToBytes } from './src/protocol.js';
import { formatId } from './src/crypto.js';
import { toRemoteKeyEvent, CTRL_ALT_DEL_SEQUENCE } from './src/keymap.js';

const $ = (id) => document.getElementById(id);
const canvas = $('canvas');
const ctx = canvas.getContext('2d');
let session;
let drawChain = Promise.resolve();
let frames = 0;
let clipboardSync = true;
let lastClipboard = '';
const pressedKeys = new Map();

function setStatus(text, overlay) {
  $('statusText').textContent = text;
  $('overlay').textContent = overlay ?? '';
  $('overlay').classList.toggle('hidden', !overlay);
}

async function start() {
  const token = location.hash.slice(1);
  const key = `pending:${token}`;
  const pending = (await chrome.storage.session.get(key))[key];
  await chrome.storage.session.remove(key);
  if (!pending) {
    setStatus('No connection request', 'Open a connection from the UltraViewer Web main window.');
    return;
  }
  const { settings = {} } = await chrome.storage.local.get('settings');
  const relay = new RelayConnection({ host: settings.relayHost || '193.203.160.121', port: settings.relayPort || 2112 });
  session = new ViewerSession(relay);
  document.title = `${formatId(pending.partnerId)} - UltraViewer Web`;
  wireSession();
  setStatus(`Connecting to ${formatId(pending.partnerId)}…`, 'Connecting…');
  try {
    await session.connect(pending.partnerId, pending.password, settings.hostId);
  } catch (e) {
    setStatus(e.message, e.message);
  }
}

function wireSession() {
  session.on('accepted', (a) => {
    setStatus(`Connected to ${formatId(session.partnerId)}${a.viewOnly ? ' (view-only)' : ''}`, 'Waiting for screen…');
    updateViewOnly();
    canvas.focus();
  });
  session.on('rejected', (reason) => setStatus(`Rejected: ${reason}`, reason));
  session.on('terminated', (reason) => {
    setStatus(reason, `Session ended: ${reason}`);
    releaseAllKeys();
  });
  session.on('metadata', (m) => {
    canvas.width = m.screenWidth;
    canvas.height = m.screenHeight;
    $('resText').textContent = `${m.screenWidth}×${m.screenHeight}`;
    const select = $('monitorSelect');
    select.replaceChildren(...Array.from({ length: Math.max(1, m.monitorCount) }, (_, i) => new Option(`Monitor ${i + 1}`, i)));
    select.value = m.monitorIndex;
    select.disabled = m.monitorCount <= 1;
  });
  session.on('tiles', (batch) => {
    drawChain = drawChain.then(() => drawBatch(batch)).catch((e) => console.warn('Tile draw failed', e));
  });
  session.on('chat', (m) => addChat('Partner', m.text));
  session.on('clipboard', (c) => applyRemoteClipboard(c.text));
  session.on('fileList', renderFileList);
}

async function drawBatch(batch) {
  const bitmaps = await Promise.all((batch.tiles ?? []).map(async (t) => ({
    t, bmp: await createImageBitmap(new Blob([base64ToBytes(t.data)], { type: t.format === 'PNG' ? 'image/png' : 'image/jpeg' })),
  })));
  for (const { t, bmp } of bitmaps) {
    ctx.drawImage(bmp, t.x, t.y, t.width, t.height);
    bmp.close();
  }
  frames++;
  $('overlay').classList.add('hidden');
}

setInterval(() => {
  $('fpsText').textContent = session?.connected ? `${frames} updates/s` : '';
  frames = 0;
}, 1000);

// --- Input ---
function percent(e) {
  const r = canvas.getBoundingClientRect();
  return {
    xPercent: Math.min(1, Math.max(0, (e.clientX - r.left) / r.width)),
    yPercent: Math.min(1, Math.max(0, (e.clientY - r.top) / r.height)),
  };
}
const BUTTONS = ['LEFT', 'MIDDLE', 'RIGHT'];
let pendingMove = null;
canvas.addEventListener('mousemove', (e) => {
  if (!pendingMove) requestAnimationFrame(() => {
    session?.sendMouse({ action: 'MOVE', ...pendingMove, button: 'NONE', wheelDelta: 0 });
    pendingMove = null;
  });
  pendingMove = percent(e);
});
canvas.addEventListener('mousedown', (e) => {
  canvas.focus();
  e.preventDefault();
  session?.sendMouse({ action: 'PRESS', ...percent(e), button: BUTTONS[e.button] ?? 'NONE', wheelDelta: 0 });
});
canvas.addEventListener('mouseup', (e) => {
  e.preventDefault();
  session?.sendMouse({ action: 'RELEASE', ...percent(e), button: BUTTONS[e.button] ?? 'NONE', wheelDelta: 0 });
});
canvas.addEventListener('contextmenu', (e) => e.preventDefault());
canvas.addEventListener('wheel', (e) => {
  e.preventDefault();
  if (e.deltaY) session?.sendMouse({ action: 'WHEEL', ...percent(e), button: 'NONE', wheelDelta: Math.sign(e.deltaY) });
}, { passive: false });

function onKey(e, action) {
  if (!session?.connected) return;
  const evt = toRemoteKeyEvent(e, action);
  if (!evt) return;
  e.preventDefault();
  if (action === 'PRESS') pressedKeys.set(e.code, evt);
  else pressedKeys.delete(e.code);
  session.sendKey(evt);
}
canvas.addEventListener('keydown', (e) => onKey(e, 'PRESS'));
canvas.addEventListener('keyup', (e) => onKey(e, 'RELEASE'));
function releaseAllKeys() {
  for (const evt of pressedKeys.values()) session?.sendKey({ ...evt, action: 'RELEASE' });
  pressedKeys.clear();
}
canvas.addEventListener('blur', releaseAllKeys);

// --- Menus ---
function toggleMenu(menu) {
  for (const m of document.querySelectorAll('.menu .items')) if (m !== menu) m.classList.add('hidden');
  menu.classList.toggle('hidden');
}
$('actionsBtn').addEventListener('click', (e) => { e.stopPropagation(); toggleMenu($('actionsMenu')); });
$('displayBtn').addEventListener('click', (e) => { e.stopPropagation(); toggleMenu($('displayMenu')); });
document.addEventListener('click', () => document.querySelectorAll('.menu .items').forEach((m) => m.classList.add('hidden')));

$('actionsMenu').addEventListener('click', (e) => {
  const action = e.target.dataset.action;
  if (action === 'ctrlAltDel') {
    session?.sendSystemAction('CTRL_ALT_DEL');
    for (const code of CTRL_ALT_DEL_SEQUENCE) session?.sendKey({ action: 'PRESS', keyCode: code, keyChar: '\u0000', modifiers: 0 });
    for (const code of [...CTRL_ALT_DEL_SEQUENCE].reverse()) session?.sendKey({ action: 'RELEASE', keyCode: code, keyChar: '\u0000', modifiers: 0 });
  } else if (action === 'lock') session?.sendSystemAction('LOCK_SCREEN');
  else if (action === 'disconnect') endSession();
});

$('displayMenu').addEventListener('click', (e) => {
  const { display, quality } = e.target.dataset;
  if (display === 'scaled' || display === 'original') {
    $('screen').classList.toggle('scaled', display === 'scaled');
    $('screen').classList.toggle('original', display === 'original');
    for (const b of $('displayMenu').querySelectorAll('[data-display=scaled],[data-display=original]')) {
      b.textContent = (b.dataset.display === display ? '✓ ' : '') + b.textContent.replace(/^✓ /, '');
    }
  } else if (display === 'fullscreen') {
    if (document.fullscreenElement) document.exitFullscreen();
    else document.documentElement.requestFullscreen();
  }
  if (quality) {
    const { label, ...preset } = QUALITY_PRESETS[quality];
    session?.sendQuality(preset);
    for (const b of $('displayMenu').querySelectorAll('[data-quality]')) {
      b.textContent = (b.dataset.quality === quality ? '✓ ' : '') + b.textContent.replace(/^✓ /, '');
    }
  }
});

$('monitorSelect').addEventListener('change', (e) => session?.selectMonitor(Number(e.target.value)));

function updateViewOnly() {
  $('viewOnlyBtn').classList.toggle('active', !!session?.viewOnly);
  canvas.style.cursor = session?.viewOnly ? 'not-allowed' : 'default';
}
$('viewOnlyBtn').addEventListener('click', () => {
  if (!session) return;
  releaseAllKeys();
  session.viewOnly = !session.viewOnly;
  updateViewOnly();
});

// --- Clipboard ---
$('clipboardBtn').addEventListener('click', () => {
  clipboardSync = !clipboardSync;
  $('clipboardBtn').classList.toggle('active', clipboardSync);
});
let pendingRemoteClipboard = null;
async function applyRemoteClipboard(text) {
  if (!clipboardSync || !text) return;
  lastClipboard = text;
  try {
    await navigator.clipboard.writeText(text);
    pendingRemoteClipboard = null;
  } catch {
    pendingRemoteClipboard = text;
  }
}
setInterval(async () => {
  if (!clipboardSync || !session?.connected || !document.hasFocus()) return;
  if (pendingRemoteClipboard) return applyRemoteClipboard(pendingRemoteClipboard);
  try {
    const text = await navigator.clipboard.readText();
    if (text && text !== lastClipboard) {
      lastClipboard = text;
      session.sendClipboard(text);
    }
  } catch {
    // Clipboard read needs focus; try again next tick.
  }
}, 1000);

// --- Chat ---
function showPanel(id) {
  for (const p of ['chatPanel', 'filesPanel']) $(p).classList.toggle('hidden', p !== id || !$(p).classList.contains('hidden'));
  $('chatBtn').classList.toggle('active', !$('chatPanel').classList.contains('hidden'));
  $('filesBtn').classList.toggle('active', !$('filesPanel').classList.contains('hidden'));
}
$('chatBtn').addEventListener('click', () => showPanel('chatPanel'));
$('chatClose').addEventListener('click', () => showPanel('chatPanel'));
function addChat(who, text) {
  const div = document.createElement('div');
  div.className = 'msg';
  const b = document.createElement('b');
  b.textContent = `${who}:`;
  div.append(b, document.createTextNode(text));
  $('chatLog').append(div);
  $('chatLog').scrollTop = $('chatLog').scrollHeight;
  if (who === 'Partner' && $('chatPanel').classList.contains('hidden')) showPanel('chatPanel');
}
function sendChat() {
  const msg = session?.sendChat($('chatInput').value);
  if (msg) addChat('You', msg.text);
  $('chatInput').value = '';
}
$('chatSend').addEventListener('click', sendChat);
$('chatInput').addEventListener('keydown', (e) => e.key === 'Enter' && sendChat());

// --- File transfer ---
let remotePath = '';
$('filesBtn').addEventListener('click', () => {
  showPanel('filesPanel');
  if (!$('filesPanel').classList.contains('hidden')) session?.requestFileList(remotePath || null);
});
$('filesClose').addEventListener('click', () => showPanel('filesPanel'));
$('goBtn').addEventListener('click', () => session?.requestFileList($('remotePath').value));
$('remotePath').addEventListener('keydown', (e) => e.key === 'Enter' && session?.requestFileList($('remotePath').value));
$('upBtn').addEventListener('click', () => session?.requestFileList(parentOf(remotePath)));

function separator(path) {
  return path.includes('\\') && !path.includes('/') ? '\\' : '/';
}
function joinPath(dir, name) {
  const sep = separator(dir);
  return dir.endsWith(sep) ? dir + name : dir + sep + name;
}
function parentOf(path) {
  const sep = separator(path);
  const trimmed = path.length > 1 && path.endsWith(sep) ? path.slice(0, -1) : path;
  const idx = trimmed.lastIndexOf(sep);
  if (idx < 0) return trimmed;
  if (idx === 0) return sep;
  const parent = trimmed.slice(0, idx);
  return /^[A-Za-z]:$/.test(parent) ? parent + sep : parent;
}
function formatSize(n) {
  if (n < 1024) return `${n} B`;
  if (n < 1048576) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / 1048576).toFixed(1)} MB`;
}
function renderFileList(list) {
  remotePath = list.path;
  $('remotePath').value = list.path;
  const items = [...(list.items ?? [])].sort((a, b) => (b.directory - a.directory) || a.name.localeCompare(b.name));
  $('fileList').replaceChildren(...items.map((item) => {
    const div = document.createElement('div');
    div.className = item.directory ? 'dir' : 'file';
    const name = document.createElement('span');
    name.textContent = (item.directory ? '📁 ' : '📄 ') + item.name;
    const size = document.createElement('span');
    size.className = 'muted';
    size.textContent = item.directory ? '' : formatSize(item.size);
    div.append(name, size);
    if (item.directory) div.addEventListener('click', () => session.requestFileList(joinPath(list.path, item.name)));
    return div;
  }));
}
async function uploadFiles(files) {
  const target = remotePath;
  for (const file of files) {
    const row = document.createElement('div');
    row.className = 'transfer';
    const label = document.createElement('div');
    label.textContent = `${file.name} → ${target}`;
    const bar = document.createElement('progress');
    bar.max = 1;
    bar.value = 0;
    row.append(label, bar);
    $('transfers').prepend(row);
    try {
      await session.sendFile(file, target, (p) => { bar.value = p; });
      label.textContent = `✓ ${file.name} uploaded`;
    } catch (e) {
      label.textContent = `✗ ${e.message}`;
    }
  }
  session?.requestFileList(target);
}
$('pickBtn').addEventListener('click', () => $('fileInput').click());
$('fileInput').addEventListener('change', (e) => {
  uploadFiles([...e.target.files]);
  e.target.value = '';
});
const drop = $('dropZone');
drop.addEventListener('dragover', (e) => { e.preventDefault(); drop.classList.add('over'); });
drop.addEventListener('dragleave', () => drop.classList.remove('over'));
drop.addEventListener('drop', (e) => {
  e.preventDefault();
  drop.classList.remove('over');
  uploadFiles([...e.dataTransfer.files]);
});

function endSession() {
  releaseAllKeys();
  session?.disconnect();
  setStatus('Disconnected', 'Session ended.');
}
$('endBtn').addEventListener('click', endSession);
window.addEventListener('beforeunload', () => session?.disconnect());

start();
