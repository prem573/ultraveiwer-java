import { formatId, normalizeId, partnerLabel } from './src/crypto.js';

const $ = (id) => document.getElementById(id);
const port = chrome.runtime.connect({ name: 'ui' });
let settings = {};
let state = {};

const send = (cmd, extra = {}) => port.postMessage({ cmd, ...extra });

port.onMessage.addListener((msg) => {
  if (msg.type !== 'state') return;
  state = msg.state;
  settings = msg.settings;
  render();
});

function render() {
  const statusText = {
    connected: 'Ready',
    connecting: 'Connecting to relay…',
    disconnected: 'Not connected to relay',
    error: 'Relay error',
  };
  $('relayDot').className = `dot ${state.relayStatus}`;
  $('relayText').textContent = settings.allowRemoteControl
    ? (state.relayStatus === 'connected' ? 'Ready (ws://' + settings.relayHost + ')' : statusText[state.relayStatus] + (state.relayError ? `: ${state.relayError}` : ''))
    : 'Hosting off';
  $('hostId').textContent = state.hostId ? formatId(state.hostId) : '— — —';
  $('hostPassword').textContent = state.password ?? '····';
  $('customPwNote').textContent = state.hasCustomPassword ? 'Custom unattended password is also accepted.' : '';
  $('disabledNote').classList.toggle('hidden', !!settings.allowRemoteControl);

  const info = state.helperInfo;
  if (info?.captureAvailable) {
    $('helperStatus').textContent = `Installed v${info.version} on ${info.os} · ${info.monitorCount} monitor(s)` + (info.inputAvailable ? '' : ' · input unavailable');
  } else {
    $('helperStatus').textContent = `Not available: ${state.helperError || 'unknown error'}. Install it with native-host/install (see README) to share this screen.`;
  }
  $('helperRetry').classList.toggle('hidden', !!info?.captureAvailable);

  $('sessionBanner').classList.toggle('hidden', !state.inSession);
  $('sessionPartner').textContent = partnerLabel(state.activePartnerId, state.partnerVerified);
  $('hostViewOnly').checked = !!state.viewOnly;
  const log = $('hostChatLog');
  log.replaceChildren(...(state.chatLog ?? []).map((m) => {
    const div = document.createElement('div');
    div.className = 'msg';
    const who = document.createElement('b');
    who.textContent = m.incoming ? 'Partner:' : 'You:';
    div.append(who, document.createTextNode(m.text));
    return div;
  }));
  log.scrollTop = log.scrollHeight;
}

$('regenBtn').addEventListener('click', () => send('regeneratePassword'));
$('helperRetry').addEventListener('click', () => send('checkHelper'));
$('disconnectBtn').addEventListener('click', () => send('disconnectSession'));
$('hostViewOnly').addEventListener('change', (e) => send('setViewOnly', { value: e.target.checked }));
const sendHostChat = () => {
  send('sendChat', { text: $('hostChatInput').value });
  $('hostChatInput').value = '';
};
$('hostChatSend').addEventListener('click', sendHostChat);
$('hostChatInput').addEventListener('keydown', (e) => e.key === 'Enter' && sendHostChat());

$('partnerId').addEventListener('input', (e) => {
  e.target.value = formatId(normalizeId(e.target.value).slice(0, 9));
});

async function loadRecent() {
  const { recentPartners = [] } = await chrome.storage.local.get('recentPartners');
  $('recentList').replaceChildren(...recentPartners.map((id) => {
    const b = document.createElement('button');
    b.type = 'button';
    b.textContent = formatId(id);
    b.addEventListener('click', () => {
      $('partnerId').value = formatId(id);
      $('partnerPassword').focus();
    });
    return b;
  }));
}

$('connectForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const partnerId = normalizeId($('partnerId').value);
  if (partnerId.length !== 9) {
    $('connectError').textContent = 'Partner ID must have 9 digits.';
    return;
  }
  if (partnerId === state.hostId) {
    $('connectError').textContent = 'Cannot connect to your own ID.';
    return;
  }
  $('connectError').textContent = '';
  const token = crypto.randomUUID();
  await chrome.storage.session.set({ [`pending:${token}`]: { partnerId, password: $('partnerPassword').value } });
  const { recentPartners = [] } = await chrome.storage.local.get('recentPartners');
  await chrome.storage.local.set({ recentPartners: [partnerId, ...recentPartners.filter((p) => p !== partnerId)].slice(0, 5) });
  $('partnerPassword').value = '';
  loadRecent();
  chrome.tabs.create({ url: chrome.runtime.getURL(`viewer.html#${token}`) });
});

$('settingsBtn').addEventListener('click', () => {
  const f = $('settingsForm');
  f.relayHost.value = settings.relayHost ?? '';
  f.relayPort.value = settings.relayPort ?? 2112;
  f.customPassword.value = '';
  f.clearCustomPassword.checked = false;
  f.allowRemoteControl.checked = !!settings.allowRemoteControl;
  f.requireConfirmation.checked = !!settings.requireConfirmation;
  $('settingsDialog').showModal();
});

$('settingsDialog').addEventListener('close', () => {
  if ($('settingsDialog').returnValue !== 'save') return;
  const f = $('settingsForm');
  const update = {
    relayHost: f.relayHost.value,
    relayPort: f.relayPort.value,
    allowRemoteControl: f.allowRemoteControl.checked,
    requireConfirmation: f.requireConfirmation.checked,
  };
  if (f.clearCustomPassword.checked) update.customPassword = '';
  else if (f.customPassword.value) update.customPassword = f.customPassword.value;
  send('saveSettings', { settings: update });
});

loadRecent();
