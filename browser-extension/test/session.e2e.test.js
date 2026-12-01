// Runs the real relay jar and drives the extension's HostAgent and ViewerSession over ws://.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { RelayConnection } from '../src/relay.js';
import { HostAgent } from '../src/host-agent.js';
import { ViewerSession } from '../src/viewer-session.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const jar = path.join(root, 'relay-server/target/relay-server-1.0.0-SNAPSHOT.jar');
const port = 20000 + Math.floor(Math.random() * 20000);
let relayProcess;

class FakeHelper {
  constructor() {
    this.listeners = new Map();
    this.calls = [];
    this.notified = [];
  }
  on(event, fn) {
    if (!this.listeners.has(event)) this.listeners.set(event, new Set());
    this.listeners.get(event).add(fn);
  }
  emit(event, payload) {
    for (const fn of this.listeners.get(event) ?? []) fn(payload);
  }
  async request(cmd, params = {}) {
    this.calls.push({ cmd, ...params });
    switch (cmd) {
      case 'hello': return { version: 'test', captureAvailable: true, monitorCount: 2 };
      case 'startSession':
        setTimeout(() => this.emit('tiles', { frameIndex: 0, timestamp: Date.now(), tiles: [{ x: 0, y: 0, width: 128, height: 128, format: 'JPEG', data: 'AQID' }] }), 50);
        return { screenWidth: 1920, screenHeight: 1080, monitorIndex: 0, monitorCount: 2, tileWidth: 128, tileHeight: 128 };
      case 'listFiles': return { path: params.path || '/home/host', items: [{ name: 'docs', directory: true, size: 0, lastModified: 0 }] };
      case 'fileChunk': return { ack: { transferId: params.payload.transferId, chunkIndex: params.payload.chunkIndex, status: 'OK' }, complete: params.payload.chunkIndex === params.payload.totalChunks - 1 };
      default: return null;
    }
  }
  notify(cmd, params) {
    this.notified.push({ cmd, ...params });
    return true;
  }
}

function waitFor(predicate, timeoutMs = 8000) {
  return new Promise((resolve, reject) => {
    const started = Date.now();
    const tick = () => {
      const value = predicate();
      if (value) return resolve(value);
      if (Date.now() - started > timeoutMs) return reject(new Error('Timed out waiting'));
      setTimeout(tick, 25);
    };
    tick();
  });
}

const relayFactory = () => new RelayConnection({ host: '127.0.0.1', port, heartbeatMs: 0 });

before(async () => {
  if (!existsSync(jar)) throw new Error(`Build the relay first: mvn -pl relay-server -am package (missing ${jar})`);
  relayProcess = spawn('java', ['-jar', jar, '--host', '127.0.0.1', '--port', String(port)], { stdio: 'ignore' });
  for (let i = 0; i < 100; i++) {
    try {
      const probe = relayFactory();
      await probe.connect(500);
      probe.close();
      return;
    } catch {
      await new Promise((r) => setTimeout(r, 100));
    }
  }
  throw new Error('Relay did not start');
});

after(() => relayProcess?.kill());

test('browser host and viewer complete a full session through the relay', async () => {
  const helper = new FakeHelper();
  const consents = [];
  const host = new HostAgent({ relayFactory, helper, consentHandler: async (id, verified) => { consents.push([id, verified]); return true; } });
  host.configure({ preferredId: '987654321', requireConfirmation: true, customPassword: 'unattended' });
  await host.start();
  await waitFor(() => host.relayStatus === 'connected');
  assert.equal(host.hostId, '987654321');

  // Wrong password is rejected.
  const badViewer = new ViewerSession(relayFactory());
  const rejected = new Promise((resolve) => badViewer.on('rejected', resolve));
  await badViewer.connect('987 654 321', 'nope');
  assert.equal(await rejected, 'Wrong password.');
  badViewer.relay.close();

  // Custom unattended password plus consent prompt.
  const viewer = new ViewerSession(relayFactory());
  const events = { tiles: [], chat: [], lists: [] };
  viewer.on('tiles', (b) => events.tiles.push(b));
  viewer.on('chat', (m) => events.chat.push(m));
  viewer.on('fileList', (l) => events.lists.push(l));
  const metadata = new Promise((resolve) => viewer.on('metadata', resolve));
  await viewer.connect('987654321', 'unattended', '123 123 123');
  assert.equal((await metadata).screenWidth, 1920);
  assert.deepEqual(consents, [['123123123', false]]);
  assert.equal(host.activePartnerId, '123123123');
  assert.ok(host.inSession);
  await waitFor(() => events.tiles.length > 0);
  assert.equal(events.tiles[0].tiles[0].data, 'AQID');

  viewer.sendMouse({ action: 'PRESS', xPercent: 0.5, yPercent: 0.5, button: 'LEFT', wheelDelta: 0 });
  viewer.sendKey({ action: 'PRESS', keyCode: 65, keyChar: 'a', modifiers: 0 });
  viewer.sendSystemAction('LOCK_SCREEN');
  viewer.selectMonitor(1);
  await waitFor(() => helper.notified.length === 2 && helper.calls.some((c) => c.cmd === 'system'));
  await waitFor(() => helper.calls.some((c) => c.cmd === 'quality' && c.payload.selectedMonitor === 1));
  assert.equal(helper.notified[0].payload.button, 'LEFT');

  viewer.sendChat('hello host');
  await waitFor(() => host.chatLog.length === 1);
  host.sendChat('hello viewer');
  await waitFor(() => events.chat.length === 1);
  assert.equal(events.chat[0].text, 'hello viewer');

  viewer.requestFileList(null);
  await waitFor(() => events.lists.length === 1);
  assert.equal(events.lists[0].items[0].name, 'docs');

  const content = new Uint8Array(150 * 1024).map((_, i) => i % 251);
  const progress = [];
  await viewer.sendFile(new File([content], 'report.bin'), '/home/host', (p) => progress.push(p));
  const chunks = helper.calls.filter((c) => c.cmd === 'fileChunk');
  assert.equal(chunks.length, 3);
  assert.equal(chunks[0].payload.fileName, 'report.bin');
  assert.equal(progress.at(-1), 1);

  // Host view-only blocks input forwarding.
  host.setViewOnly(true);
  viewer.sendMouse({ action: 'MOVE', xPercent: 0.1, yPercent: 0.1, button: 'NONE', wheelDelta: 0 });
  await new Promise((r) => setTimeout(r, 200));
  assert.equal(helper.notified.length, 2);

  const ended = new Promise((resolve) => viewer.on('terminated', resolve));
  host.disconnectSession();
  assert.equal(await ended, 'Host ended the session.');
  assert.ok(!host.inSession);
  assert.ok(helper.calls.some((c) => c.cmd === 'stopSession'));

  viewer.relay.close();
  host.stop();
});

test('input sent before authentication is ignored by the host', async () => {
  const helper = new FakeHelper();
  const host = new HostAgent({ relayFactory, helper });
  host.configure({ preferredId: '111222333' });
  await host.start();
  await waitFor(() => host.relayStatus === 'connected');
  const intruder = relayFactory();
  await intruder.connect();
  intruder.send(0x0003, { partnerId: '111222333' });
  intruder.send(0x0020, { action: 'MOVE', xPercent: 0.5, yPercent: 0.5, button: 'NONE', wheelDelta: 0 });
  intruder.send(0x0050, { path: '/' });
  await new Promise((r) => setTimeout(r, 300));
  assert.equal(helper.notified.length, 0);
  assert.ok(!helper.calls.some((c) => c.cmd === 'listFiles'));
  intruder.close();
  host.stop();
});
