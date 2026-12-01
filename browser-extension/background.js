import { HostAgent, CONSENT_TIMEOUT_MS } from './src/host-agent.js';
import { RelayConnection } from './src/relay.js';
import { NativeHelper } from './src/native-bridge.js';
import { partnerLabel } from './src/crypto.js';

export const DEFAULT_SETTINGS = Object.freeze({
  relayHost: '193.203.160.121',
  relayPort: 2112,
  customPassword: '',
  requireConfirmation: false,
  allowRemoteControl: true,
  hostId: null,
});

let settings = { ...DEFAULT_SETTINGS };
const uiPorts = new Set();
const consentWaiters = new Map();
let lastState = null;
let wasInSession = false;

const helper = new NativeHelper();
const agent = new HostAgent({
  relayFactory: () => new RelayConnection({ host: settings.relayHost, port: settings.relayPort }),
  helper,
  consentHandler: askConsent,
  onChange: onAgentChange,
  onChat: (msg) => {
    if (uiPorts.size === 0) notify(`chat-${msg.timestamp}`, 'New chat message', msg.text);
  },
});

function onAgentChange(state) {
  lastState = state;
  for (const port of uiPorts) port.postMessage({ type: 'state', state, settings: publicSettings() });
  if (state.hostId && state.hostId !== settings.hostId) {
    settings.hostId = state.hostId;
    chrome.storage.local.set({ settings });
  }
  chrome.storage.session.set({ hostPassword: state.password });
  if (state.inSession !== wasInSession) {
    wasInSession = state.inSession;
    updateSessionIndicators(state);
  }
}

function publicSettings() {
  const { customPassword, ...rest } = settings;
  return { ...rest, hasCustomPassword: !!customPassword };
}

function updateSessionIndicators(state) {
  if (state.inSession) {
    chrome.action.setBadgeBackgroundColor({ color: '#dc3545' });
    chrome.action.setBadgeText({ text: 'LIVE' });
    chrome.action.setTitle({ title: `Being controlled by ${partnerLabel(state.activePartnerId, state.partnerVerified)}` });
    chrome.notifications.create('session', {
      type: 'basic',
      iconUrl: 'icons/icon128.png',
      title: 'Your computer is being controlled',
      message: `Partner ${partnerLabel(state.activePartnerId, state.partnerVerified)} has remote control. Click Disconnect to end it.`,
      buttons: [{ title: 'Disconnect' }],
      requireInteraction: true,
      priority: 2,
    });
  } else {
    chrome.action.setBadgeText({ text: '' });
    chrome.action.setTitle({ title: 'UltraViewer Web' });
    chrome.notifications.clear('session');
  }
}

function notify(id, title, message) {
  chrome.notifications.create(id, { type: 'basic', iconUrl: 'icons/icon128.png', title, message });
}

async function askConsent(partnerId, verified) {
  const reqId = crypto.randomUUID();
  const win = await chrome.windows.create({
    url: `consent.html?req=${reqId}&partner=${encodeURIComponent(partnerId)}&verified=${verified ? 1 : 0}&timeout=${CONSENT_TIMEOUT_MS}`,
    type: 'popup', width: 440, height: 320, focused: true,
  });
  return new Promise((resolve) => {
    const finish = (allowed) => {
      if (!consentWaiters.has(reqId)) return;
      consentWaiters.delete(reqId);
      clearTimeout(timer);
      chrome.windows.remove(win.id).catch(() => {});
      resolve(allowed);
    };
    const timer = setTimeout(() => finish(false), CONSENT_TIMEOUT_MS);
    consentWaiters.set(reqId, { finish, windowId: win.id });
  });
}

chrome.windows.onRemoved.addListener((windowId) => {
  for (const waiter of consentWaiters.values()) if (waiter.windowId === windowId) waiter.finish(false);
});

chrome.runtime.onMessage.addListener((msg) => {
  if (msg?.type === 'consentResult') consentWaiters.get(msg.reqId)?.finish(!!msg.allowed);
});

chrome.notifications.onButtonClicked.addListener((id) => {
  if (id === 'session') agent.disconnectSession();
});

async function handleUiCommand(msg) {
  switch (msg.cmd) {
    case 'regeneratePassword':
      agent.regeneratePassword();
      break;
    case 'disconnectSession':
      agent.disconnectSession();
      break;
    case 'sendChat':
      agent.sendChat(msg.text);
      break;
    case 'setViewOnly':
      agent.setViewOnly(msg.value);
      break;
    case 'checkHelper':
      await agent.checkHelper();
      break;
    case 'reconnect':
      if (settings.allowRemoteControl) agent.start();
      break;
    case 'saveSettings':
      await saveSettings(msg.settings);
      break;
  }
}

async function saveSettings(update) {
  const relayChanged = update.relayHost !== settings.relayHost || Number(update.relayPort) !== settings.relayPort;
  settings = {
    ...settings,
    relayHost: String(update.relayHost || DEFAULT_SETTINGS.relayHost).trim(),
    relayPort: Number(update.relayPort) || DEFAULT_SETTINGS.relayPort,
    requireConfirmation: !!update.requireConfirmation,
    allowRemoteControl: !!update.allowRemoteControl,
  };
  if (update.customPassword !== undefined) settings.customPassword = update.customPassword;
  if (relayChanged) settings.hostId = null;
  await chrome.storage.local.set({ settings });
  agent.configure({
    customPassword: settings.customPassword,
    requireConfirmation: settings.requireConfirmation,
    allowRemoteControl: settings.allowRemoteControl,
    preferredId: settings.hostId,
  });
  if (!settings.allowRemoteControl) agent.stop();
  else if (relayChanged || agent.stopped) {
    if (relayChanged) agent.hostId = null;
    agent.start();
  }
}

chrome.runtime.onConnect.addListener((port) => {
  if (port.name !== 'ui') return;
  uiPorts.add(port);
  port.onDisconnect.addListener(() => uiPorts.delete(port));
  port.onMessage.addListener((msg) => handleUiCommand(msg).catch((e) => console.error(e)));
  ready.then(() => port.postMessage({ type: 'state', state: agent.snapshot(), settings: publicSettings() }));
});

chrome.action.onClicked.addListener(async () => {
  const url = chrome.runtime.getURL('app.html');
  const [tab] = await chrome.tabs.query({ url });
  if (tab) {
    await chrome.tabs.update(tab.id, { active: true });
    await chrome.windows.update(tab.windowId, { focused: true });
  } else {
    await chrome.tabs.create({ url });
  }
});

chrome.alarms.create('keepalive', { periodInMinutes: 0.5 });
chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === 'keepalive' && settings.allowRemoteControl && agent.stopped) agent.start();
});

async function init() {
  const stored = await chrome.storage.local.get('settings');
  settings = { ...DEFAULT_SETTINGS, ...(stored.settings ?? {}) };
  const session = await chrome.storage.session.get('hostPassword');
  if (session.hostPassword) agent.randomPassword = session.hostPassword;
  agent.configure({
    preferredId: settings.hostId,
    customPassword: settings.customPassword,
    requireConfirmation: settings.requireConfirmation,
    allowRemoteControl: settings.allowRemoteControl,
  });
  agent.checkHelper();
  if (settings.allowRemoteControl) agent.start();
}

const ready = init();
