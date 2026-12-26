import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { AntiBanGuard } from '../src/core/AntiBanGuard.js';
import { AdbFleetBridge, STREAM_PRESETS } from '../src/core/AdbFleetBridge.js';
import {
  ScrcpyVideoParser,
  encodeTouchPacket,
  encodeScrollPacket,
  encodeKeycodePacket,
  encodeTextPacket,
  encodeSetClipboardPacket,
  TOUCH_ACTION,
  KEY_ACTION
} from '../src/core/ScrcpyStream.js';
import {
  WhatsAppAndroidBot,
  parseUiNodes,
  findMenuActionNode,
  findOverflowMenuNode,
  findLastMessageTarget
} from '../src/core/WhatsAppAndroidBot.js';
import { SessionManager } from '../src/core/SessionManager.js';
import { ReportStore } from '../src/core/ReportStore.js';
import { parseUsersList, isWhatsAppPackage, isWhatsAppLoginScreen, findMatchingMessageTarget } from '../src/core/WhatsAppAndroidBot.js';

test('AntiBanGuard.sanitizeTarget rejects invalid inputs and formats valid ones', () => {
  assert.equal(AntiBanGuard.sanitizeTarget(''), null);
  assert.equal(AntiBanGuard.sanitizeTarget('   '), null);
  assert.equal(AntiBanGuard.sanitizeTarget('abc'), null);
  assert.equal(AntiBanGuard.sanitizeTarget('12345'), null);
  assert.equal(AntiBanGuard.sanitizeTarget('abc@s.whatsapp.net'), null);
  assert.equal(AntiBanGuard.sanitizeTarget('+91 98765 43210'), '919876543210@s.whatsapp.net');
  assert.equal(AntiBanGuard.sanitizeTarget('919876543210@s.whatsapp.net'), '919876543210@s.whatsapp.net');
  assert.equal(AntiBanGuard.sanitizeTarget('123456-7890@g.us'), '123456-7890@g.us');
});

test('AntiBanGuard spintax, warmup, and proxy helpers work', () => {
  const out = AntiBanGuard.parseSpintax('{Hello|Hi} bro');
  assert.ok(out === 'Hello bro' || out === 'Hi bro');
  assert.equal(AntiBanGuard.getRandomProxy([]), null);
  assert.equal(AntiBanGuard.getRandomProxy(['http://1.2.3.4:8080']), 'http://1.2.3.4:8080');
  assert.equal(AntiBanGuard.getWarmUpLimits(1).maxMessages, 5);
  assert.equal(AntiBanGuard.getWarmUpLimits(5).maxMessages, 100);
  assert.ok(AntiBanGuard.estimateTypingDuration(20) > 1000);
});

test('AdbFleetBridge.parseDeviceLines parses 20 USB/TCP phones and ignores offline/unauthorized', () => {
  const lines = ['List of devices attached'];
  for (let i = 1; i <= 18; i++) {
    lines.push(`USBPHONE${String(i).padStart(2, '0')}          device product:p1 model:Pixel_${i} transport_id:${i}`);
  }
  lines.push('192.168.1.10:5555      device product:p19 model:Samsung_S23 transport_id:19');
  lines.push('192.168.1.11:5555      device product:p20 model:Redmi_Note transport_id:20');
  lines.push('OFFLINE01              offline transport_id:21');
  lines.push('UNAUTH01               unauthorized transport_id:22');

  const parsed = AdbFleetBridge.parseDeviceLines(lines.join('\n'));
  assert.equal(parsed.length, 20);
  assert.equal(parsed[0].connectionType, 'usb');
  assert.equal(parsed[0].model, 'Pixel 1');
  assert.equal(parsed[18].connectionType, 'tcp');
  assert.equal(parsed[19].model, 'Redmi Note');
});

test('AdbFleetBridge manages 20 USB phones, mirrors actions, and enforces bounded concurrency', async () => {
  const bridge = new AdbFleetBridge({ adbExe: 'mock-adb', skipInit: true, disableScrcpy: true });
  const calls = [];
  let maxConcurrentScreenshots = 0;
  let activeScreenshots = 0;

  const deviceLines = ['List of devices attached'];
  for (let i = 1; i <= 20; i++) {
    deviceLines.push(`PHONE_${String(i).padStart(2, '0')} device model:Phone_${i}`);
  }

  bridge._runAdbArgs = async (args) => {
    calls.push(args);
    if (args[0] === 'devices') {
      return Buffer.from(deviceLines.join('\n'));
    }
    if (args.includes('wm')) {
      // Alternate resolutions to verify per-device scaling
      const serial = args[1];
      const num = parseInt(serial.split('_')[1], 10);
      return Buffer.from(num % 2 === 0 ? 'Physical size: 720x1600' : 'Physical size: 1080x2400');
    }
    if (args.includes('screencap')) {
      activeScreenshots++;
      maxConcurrentScreenshots = Math.max(maxConcurrentScreenshots, activeScreenshots);
      await new Promise(r => setTimeout(r, 15));
      activeScreenshots--;
      return Buffer.alloc(200, 1);
    }
    return Buffer.from('OK');
  };

  let updateEvents = 0;
  bridge.on('devices_updated', () => { updateEvents++; });

  const devices = await bridge.scanDevices(false, false);
  assert.equal(devices.length, 20);
  assert.equal(bridge.getMaster(), 'PHONE_01');
  assert.equal(updateEvents, 1);

  // Unchanged scan with forceEmit=false should not spam UI re-renders
  await bridge.scanDevices(false, false);
  assert.equal(updateEvents, 1);

  // Mirror tap should scale to each phone's own resolution
  calls.length = 0;
  await bridge.mirrorTap(50, 50);
  const tapCalls = calls.filter(c => c.includes('tap'));
  assert.equal(tapCalls.length, 20);
  // PHONE_01 (1080x2400) -> 540, 1200; PHONE_02 (720x1600) -> 360, 800
  const phone1Tap = tapCalls.find(c => c[1] === 'PHONE_01');
  const phone2Tap = tapCalls.find(c => c[1] === 'PHONE_02');
  assert.deepEqual(phone1Tap.slice(-2), ['540', '1200']);
  assert.deepEqual(phone2Tap.slice(-2), ['360', '800']);

  // Single tap should only hit 1 phone
  calls.length = 0;
  await bridge.singleTap('PHONE_05', 25, 25);
  assert.equal(calls.filter(c => c.includes('tap')).length, 1);

  // Mirror swipe & text & long-press
  calls.length = 0;
  await bridge.mirrorSwipe(50, 70, 50, 30, 200);
  assert.equal(calls.filter(c => c.includes('swipe')).length, 20);

  calls.length = 0;
  await bridge.mirrorLongPress(50, 50, 700);
  const lpCalls = calls.filter(c => c.includes('swipe'));
  assert.equal(lpCalls.length, 20);
  assert.deepEqual(lpCalls[0].slice(-5), ['540', '1200', '540', '1200', '700']);

  calls.length = 0;
  await bridge.mirrorText('hello world!');
  const textCalls = calls.filter(c => c.includes('text'));
  assert.equal(textCalls.length, 20);
  assert.equal(textCalls[0].at(-1), 'hello%sworld\\!');

  // All 20 phones must receive screenshots under bounded concurrency (<= 6)
  const captured = new Set();
  bridge.on('screenshot', ({ serial }) => captured.add(serial));
  bridge.startStreaming(50);
  await new Promise(r => setTimeout(r, 250));
  bridge.destroy();

  assert.equal(captured.size, 20);
  assert.ok(maxConcurrentScreenshots <= 6, `Expected <= 6 concurrent captures, got ${maxConcurrentScreenshots}`);
});

test('AdbFleetBridge.connectTcpDevice rejects malformed addresses', async () => {
  const bridge = new AdbFleetBridge({ adbExe: 'mock-adb', skipInit: true });
  await assert.rejects(() => bridge.connectTcpDevice('192.168.1.1; rm -rf /'), /Invalid IP/);
  await assert.rejects(() => bridge.connectTcpDevice(''), /Invalid IP/);
});

test('AdbFleetBridge._tapWhatsAppSendButton locates Send bounds from uiautomator XML and resetAllStreams works', async () => {
  const bridge = new AdbFleetBridge({ adbExe: 'mock-adb', skipInit: true, disableScrcpy: true });
  const tapped = [];
  bridge._runAdbArgs = async (args) => {
    if (args[0] === 'devices') return Buffer.from('List of devices attached\nP1 device model:Pixel\n');
    if (args.includes('wm')) return Buffer.from('Physical size: 1080x2400');
    if (args.includes('uiautomator')) {
      return Buffer.from('<hierarchy><node resource-id="com.whatsapp:id/send" bounds="[960,2100][1060,2200]" /></hierarchy>');
    }
    if (args.includes('tap')) tapped.push(args.slice(-2));
    return Buffer.from('OK');
  };

  await bridge.scanDevices(false, false);
  const found = await bridge._tapWhatsAppSendButton('P1');
  assert.equal(found, true);
  assert.deepEqual(tapped[0], ['1010', '2150']);

  const refreshed = await bridge.resetAllStreams();
  assert.equal(refreshed.length, 1);
});

test('SessionManager preserves puppeteer folder and blocks path traversal', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wtsp-test-'));
  const puppetDir = path.join(tmpDir, 'puppeteer');
  fs.mkdirSync(puppetDir, { recursive: true });
  fs.writeFileSync(path.join(puppetDir, 'profile.txt'), 'keep');

  const sm = new SessionManager({ sessionsDir: tmpDir });
  await sm.restoreSavedSessions();
  assert.equal(fs.existsSync(path.join(puppetDir, 'profile.txt')), true);

  await assert.rejects(() => sm.initSession('../..'), /Valid sessionId is required/);
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test('Scrcpy binary encoders produce exact scrcpy 5.2 wire packets', () => {
  const touchDown = encodeTouchPacket({
    action: TOUCH_ACTION.DOWN,
    x: 540,
    y: 1200,
    width: 1080,
    height: 2400,
    pressure: 1.0
  });
  assert.equal(touchDown.length, 32);
  assert.equal(touchDown.readUInt8(0), 2);
  assert.equal(touchDown.readUInt8(1), 0);
  assert.equal(touchDown.readBigInt64BE(2), -2n);
  assert.equal(touchDown.readInt32BE(10), 540);
  assert.equal(touchDown.readInt32BE(14), 1200);
  assert.equal(touchDown.readUInt16BE(18), 1080);
  assert.equal(touchDown.readUInt16BE(20), 2400);
  assert.equal(touchDown.readUInt16BE(22), 0xffff);

  const touchUp = encodeTouchPacket({
    action: TOUCH_ACTION.UP,
    x: 540,
    y: 1200,
    width: 1080,
    height: 2400
  });
  assert.equal(touchUp.readUInt16BE(22), 0);

  const scroll = encodeScrollPacket({ x: 100, y: 200, width: 1080, height: 1920, hScroll: 0, vScroll: -4 });
  assert.equal(scroll.length, 21);
  assert.equal(scroll.readUInt8(0), 3);
  assert.ok(scroll.readInt16BE(15) < 0);

  const key = encodeKeycodePacket({ action: KEY_ACTION.DOWN, keycode: 4 });
  assert.equal(key.length, 14);
  assert.equal(key.readUInt8(0), 0);
  assert.equal(key.readInt32BE(2), 4);

  const txt = encodeTextPacket('hello');
  assert.equal(txt.length, 10);
  assert.equal(txt.readUInt8(0), 1);
  assert.equal(txt.readUInt32BE(1), 5);

  const clip = encodeSetClipboardPacket('Hi 🔥', { sequence: 7n, paste: true });
  assert.equal(clip.readUInt8(0), 9);
  assert.equal(clip.readBigInt64BE(1), 7n);
  assert.equal(clip.readUInt8(9), 1);
  assert.equal(clip.subarray(14).toString('utf8'), 'Hi 🔥');
});

test('ScrcpyVideoParser handles scrcpy 5.2 session meta, split chunks, config flag, and keyframe flag accurately', () => {
  const parser = new ScrcpyVideoParser();
  const metas = [];
  const packets = [];
  parser.on('stream_meta', (m) => metas.push(m));
  parser.on('packet', (p) => packets.push(p));

  const dummy = Buffer.from([0x00]);
  const codec = Buffer.from('h264', 'ascii');
  const sessionMeta = Buffer.alloc(12);
  sessionMeta.writeUInt32BE(0x80000000, 0);
  sessionMeta.writeUInt32BE(960, 4);
  sessionMeta.writeUInt32BE(1920, 8);

  const cfgPayload = Buffer.from([0x00, 0x00, 0x00, 0x01, 0x67, 0x42, 0xe0, 0x1e]);
  const cfgHeader = Buffer.alloc(12);
  cfgHeader.writeBigUInt64BE(1n << 62n, 0);
  cfgHeader.writeUInt32BE(cfgPayload.length, 8);

  const idrPayload = Buffer.from([0x00, 0x00, 0x00, 0x01, 0x65, 0x88, 0x84]);
  const idrHeader = Buffer.alloc(12);
  idrHeader.writeBigUInt64BE((1n << 61n) | 12345n, 0);
  idrHeader.writeUInt32BE(idrPayload.length, 8);

  const full = Buffer.concat([dummy, codec, sessionMeta, cfgHeader, cfgPayload, idrHeader, idrPayload]);
  // Feed byte-by-byte in awkward slices to verify streaming boundary handling
  parser.push(full.subarray(0, 3));
  parser.push(full.subarray(3, 14));
  parser.push(full.subarray(14, 29));
  parser.push(full.subarray(29));

  assert.equal(metas.length, 1);
  assert.deepEqual(metas[0], { codec: 'h264', width: 960, height: 1920 });
  assert.equal(packets.length, 2);
  assert.equal(packets[0].isConfig, true);
  assert.equal(packets[0].isKeyFrame, false);
  assert.deepEqual(packets[0].data, cfgPayload);
  assert.equal(packets[1].isConfig, false);
  assert.equal(packets[1].isKeyFrame, true);
  assert.equal(packets[1].pts, 12345);
  assert.deepEqual(packets[1].data, idrPayload);
});

test('AdbFleetBridge diagnostics, presets, and real-time scrcpy touch routing work', async () => {
  const problems = AdbFleetBridge.parseProblemLines(
    'List of devices attached\nABC123 unauthorized transport_id:1\nXYZ789 offline transport_id:2\n'
  );
  assert.equal(problems.length, 2);
  assert.equal(problems[0].state, 'unauthorized');

  const bridge = new AdbFleetBridge({ adbExe: 'mock-adb', skipInit: true, disableScrcpy: true });
  bridge.devices.set('DEV1', { serial: 'DEV1', resolution: { width: 1080, height: 1920 }, status: 'online' });
  const sentTouches = [];
  bridge.scrcpyStreams.set('DEV1', {
    width: 540,
    height: 960,
    stopped: false,
    isControlConnected: () => true,
    sendTouch: (action, x, y) => { sentTouches.push({ action, x, y }); return true; },
    stop: () => {}
  });

  const res = bridge.touchEvent(TOUCH_ACTION.MOVE, 50, 25, ['DEV1']);
  assert.equal(res.success, true);
  assert.equal(res.mode, 'scrcpy');
  assert.deepEqual(sentTouches[0], { action: TOUCH_ACTION.MOVE, x: 270, y: 240 });

  const cfg = await bridge.setStreamConfig({ preset: 'farm20' });
  assert.equal(cfg.slaveMaxSize, STREAM_PRESETS.farm20.slaveMaxSize);
  bridge.destroy();
});

test('WhatsAppAndroidBot parses UI XML, locates last message, overflow menu, reactions, and executes fleet actions', async () => {
  const chatXml = `
    <hierarchy>
      <node text="Contact" content-desc="" resource-id="com.whatsapp:id/conversation_contact_name" bounds="[140,80][500,140]" />
      <node text="Old msg" content-desc="" resource-id="com.whatsapp:id/message_text" bounds="[80,400][600,520]" />
      <node text="Latest incoming msg" content-desc="" resource-id="com.whatsapp:id/message_text" bounds="[80,1400][780,1560]" />
      <node text="" content-desc="" resource-id="com.whatsapp:id/entry" bounds="[120,1740][900,1850]" />
    </hierarchy>
  `;
  const chatNodes = parseUiNodes(chatXml);
  const lastMsg = findLastMessageTarget(chatNodes, 1080, 1920);
  assert.equal(lastMsg.x, 430);
  assert.equal(lastMsg.y, 1480);

  const actionXml = `
    <hierarchy>
      <node text="👍" content-desc="Thumbs Up" resource-id="com.whatsapp:id/reaction" bounds="[100,1200][180,1280]" />
      <node text="❤️" content-desc="Red Heart" resource-id="com.whatsapp:id/reaction" bounds="[200,1200][280,1280]" />
      <node text="" content-desc="Reply" resource-id="com.whatsapp:id/menuitem_reply" bounds="[600,80][700,160]" />
      <node text="" content-desc="More options" resource-id="com.whatsapp:id/overflow" bounds="[980,80][1060,160]" />
    </hierarchy>
  `;
  const actionNodes = parseUiNodes(actionXml);
  assert.equal(findMenuActionNode(actionNodes, 'react', '❤️').bounds.cx, 240);
  assert.equal(findMenuActionNode(actionNodes, 'reply').bounds.cx, 650);
  assert.equal(findOverflowMenuNode(actionNodes).bounds.cx, 1020);

  // Mock fleet run for Overflow -> Pin (7 days) -> Confirm Pin
  const bridge = new AdbFleetBridge({ adbExe: 'mock-adb', skipInit: true, disableScrcpy: true });
  bridge.devices.set('P1', { serial: 'P1', resolution: { width: 1080, height: 1920 }, status: 'online' });
  const ops = [];
  let dumpStage = 0;

  bridge.singleLongPress = async (s, x, y) => { ops.push({ op: 'longPress', s, x: Math.round(x), y: Math.round(y) }); };
  bridge.singleTap = async (s, x, y) => { ops.push({ op: 'tap', s, x: Math.round(x), y: Math.round(y) }); };
  bridge._runAdbArgs = async (args) => {
    if (args.includes('uiautomator')) {
      dumpStage++;
      if (dumpStage === 1) return Buffer.from(chatXml);
      if (dumpStage === 2) return Buffer.from(actionXml);
      if (dumpStage === 3) return Buffer.from('<hierarchy><node text="Pin" content-desc="" bounds="[700,400][1000,480]" /></hierarchy>');
      return Buffer.from('<hierarchy><node text="7 days" content-desc="" bounds="[200,900][600,980]" /><node text="Pin" content-desc="" bounds="[750,1200][950,1280]" /></hierarchy>');
    }
    return Buffer.from('OK');
  };

  const bot = new WhatsAppAndroidBot(bridge);
  const res = await bot.executeFleet({ action: 'pin', pinDuration: '7 days', targetMode: 'last', targetSerials: ['P1'], minDelay: 200, maxDelay: 200 });
  assert.equal(res.success, true);
  assert.equal(res.results[0].status, 'done');
  assert.equal(ops[0].op, 'longPress');
  assert.ok(ops.filter(o => o.op === 'tap').length >= 4); // overflow + pin + 7 days + confirm pin
  bridge.destroy();
});

test('ReportStore tracks run summary, persists entries to JSON, and clears cleanly', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wtsp-reports-'));
  try {
    const store = new ReportStore({ dataRoot: tmpDir });
    const run = store.startRun({ type: 'broadcast', target: '2 numbers', total: 4 });
    store.recordItem({ runId: run.id, actionType: 'broadcast', serial: 'P1', phoneModel: 'SM-A135F', waInstance: 'WhatsApp', target: '91111', status: 'succeeded' });
    store.recordItem({ runId: run.id, actionType: 'broadcast', serial: 'P1', phoneModel: 'SM-A135F', waInstance: 'WA Business', target: '91222', status: 'succeeded' });
    store.recordItem({ runId: run.id, actionType: 'broadcast', serial: 'P2', phoneModel: 'SM-G998B', waInstance: 'WhatsApp', target: '91333', status: 'failed', error: 'Offline' });
    store.recordItem({ runId: run.id, actionType: 'broadcast', serial: 'P2', phoneModel: 'SM-G998B', waInstance: 'WhatsApp (Dual Messenger)', target: '91444', status: 'skipped', error: 'Not logged in' });
    store.finishRun(false);

    const snap = store.getSnapshot();
    assert.equal(snap.summary.total, 4);
    assert.equal(snap.summary.succeeded, 2);
    assert.equal(snap.summary.failed, 1);
    assert.equal(snap.summary.skipped, 1);
    assert.equal(snap.summary.successRate, 67);

    // Reload from disk to confirm persistence
    const reloaded = new ReportStore({ dataRoot: tmpDir });
    const snap2 = reloaded.getSnapshot();
    assert.equal(snap2.entries.length, 4);
    assert.equal(snap2.summary.succeeded, 2);

    const cleared = reloaded.clear();
    assert.equal(cleared.summary.total, 0);
    assert.equal(cleared.entries.length, 0);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('WhatsApp clone helpers & AdbFleetBridge discover primary and Dual Messenger clones', async () => {
  const users = parseUsersList(
    'Users:\n\tUserInfo{0:Saurav G:c13} running\n\tUserInfo{95:DUAL_APP:20001010} running\n'
  );
  assert.deepEqual(users, [
    { userId: 0, name: 'Saurav G' },
    { userId: 95, name: 'DUAL_APP' }
  ]);

  assert.equal(isWhatsAppPackage('com.whatsapp'), true);
  assert.equal(isWhatsAppPackage('com.whatsapp.w4b'), true);
  assert.equal(isWhatsAppPackage('com.android.chrome'), false);

  const loginNodes = parseUiNodes('<hierarchy><node text="Welcome to WhatsApp" bounds="[100,200][800,300]" /><node text="Agree and continue" bounds="[100,1400][900,1500]" /></hierarchy>');
  const chatNodes = parseUiNodes('<hierarchy><node text="Chats" bounds="[40,100][300,180]" /><node text="Meta AI" bounds="[100,500][900,650]" /></hierarchy>');
  assert.equal(isWhatsAppLoginScreen(loginNodes), true);
  assert.equal(isWhatsAppLoginScreen(chatNodes), false);

  const bridge = new AdbFleetBridge({ adbExe: 'mock-adb', skipInit: true, disableScrcpy: true });
  bridge.devices.set('DEV1', { serial: 'DEV1', model: 'SM-A135F', resolution: { width: 1080, height: 1920 }, status: 'online' });
  bridge._runAdbArgs = async (args) => {
    const cmd = args.join(' ');
    if (cmd.includes('pm list users')) {
      return Buffer.from('Users:\n\tUserInfo{0:Owner:c13} running\n\tUserInfo{95:DUAL_APP:20001010} running\n');
    }
    if (cmd.includes('pm list packages --user 0')) {
      return Buffer.from('package:com.android.settings\npackage:com.whatsapp\npackage:com.whatsapp.w4b\n');
    }
    if (cmd.includes('pm list packages --user 95')) {
      return Buffer.from('package:com.whatsapp\npackage:com.google.android.gms\n');
    }
    if (cmd.includes('resolve-activity') && cmd.includes('com.whatsapp.w4b')) {
      return Buffer.from('priority=0\ncom.whatsapp.w4b/com.whatsapp.Main\n');
    }
    if (cmd.includes('resolve-activity')) {
      return Buffer.from('priority=0\ncom.whatsapp/.Main\n');
    }
    return Buffer.from('');
  };

  const instances = await bridge.discoverWhatsAppInstances('DEV1');
  assert.equal(instances.length, 3);
  assert.equal(instances[0].userId, 0);
  assert.equal(instances[0].packageName, 'com.whatsapp');
  assert.equal(instances[1].packageName, 'com.whatsapp.w4b');
  assert.equal(instances[2].userId, 95);
  assert.equal(instances[2].label, 'WhatsApp (Dual Messenger)');
  bridge.destroy();
});

test('broadcastWhatsApp all_clones skips unregistered clone, reassigns number, and records analytics report', async () => {
  const bridge = new AdbFleetBridge({ adbExe: 'mock-adb', skipInit: true, disableScrcpy: true });
  bridge.devices.set('DEV1', {
    serial: 'DEV1',
    model: 'SM-A135F',
    resolution: { width: 1080, height: 1920 },
    status: 'online',
    waInstances: [
      { userId: 0, packageName: 'com.whatsapp', activity: 'com.whatsapp/.Main', label: 'WhatsApp' },
      { userId: 95, packageName: 'com.whatsapp', activity: 'com.whatsapp/.Main', label: 'WhatsApp (Dual Messenger)' }
    ]
  });

  let currentUser = 0;
  const sentUrls = [];
  bridge._runAdbArgs = async (args) => {
    const cmd = args.join(' ');
    if (cmd.includes('am start')) {
      const userIdx = args.indexOf('--user');
      currentUser = userIdx !== -1 ? Number(args[userIdx + 1]) : 0;
      const dIdx = args.indexOf('-d');
      if (dIdx !== -1) sentUrls.push({ user: currentUser, url: args[dIdx + 1] });
      return Buffer.from('Starting: Intent');
    }
    if (cmd.includes('uiautomator')) {
      if (currentUser === 95) {
        return Buffer.from('<hierarchy><node text="Agree and continue" bounds="[100,1500][900,1600]" /></hierarchy>');
      }
      return Buffer.from('<hierarchy><node text="Chats" bounds="[100,100][300,180]" /></hierarchy>');
    }
    return Buffer.from('OK');
  };
  bridge._tapWhatsAppSendButton = async () => true;

  const res = await bridge.broadcastWhatsApp({
    target: '919111111111, 919222222222',
    message: 'Hello test',
    minDelay: 10,
    maxDelay: 10,
    autoSend: true,
    targetSerials: ['DEV1'],
    waAccountMode: 'all_clones'
  });

  assert.equal(res.success, true);
  assert.equal(res.summary.succeeded, 2);
  assert.equal(res.summary.skipped, 1);
  assert.equal(sentUrls.length, 2);
  assert.ok(sentUrls.every(x => x.user === 0));
  bridge.destroy();
});

test('broadcastWhatsApp reuses post-open UI dump for Send tap and marks failure honestly when Send is missing', async () => {
  const bridge = new AdbFleetBridge({ adbExe: 'mock-adb', skipInit: true, disableScrcpy: true });
  bridge.devices.set('DEV1', {
    serial: 'DEV1',
    model: 'SM-A135F',
    resolution: { width: 1080, height: 2408 },
    status: 'online'
  });

  let dumpCount = 0;
  const taps = [];
  const keyEvents = [];
  let mode = 'samsung_w4b';

  bridge._runAdbArgs = async (args) => {
    const cmd = args.join(' ');
    if (cmd.includes('uiautomator')) {
      dumpCount++;
      if (mode === 'samsung_w4b') {
        return Buffer.from(
          '<hierarchy><node index="0" bounds="[929,2142][1055,2217]" resource-id="com.whatsapp.w4b:id/send" content-desc="Send" clickable="true" /></hierarchy>'
        );
      }
      if (mode === 'not_registered') {
        return Buffer.from(
          '<hierarchy><node text="The phone number +9199999 isn\'t on WhatsApp." bounds="[100,800][900,950]" /></hierarchy>'
        );
      }
      return Buffer.from('<hierarchy><node text="Composer still loading" bounds="[0,0][100,100]" /></hierarchy>');
    }
    if (args.includes('tap')) taps.push(args.slice(-2));
    if (args.includes('keyevent')) keyEvents.push(args.at(-1));
    return Buffer.from('OK');
  };

  // Case 1: Send found in postNodes -> taps immediately without a redundant 2nd dump
  const okRes = await bridge.broadcastWhatsApp({
    target: '917668638453',
    message: 'Hello test',
    minDelay: 10,
    maxDelay: 10,
    autoSend: true,
    targetSerials: ['DEV1']
  });
  assert.equal(okRes.summary.succeeded, 1);
  assert.equal(dumpCount, 1);
  assert.deepEqual(taps[0], ['992', '2180']);
  assert.equal(keyEvents.length, 0);

  // Case 2: Number not on WhatsApp -> fails accurately
  mode = 'not_registered';
  const badNumRes = await bridge.broadcastWhatsApp({
    target: '919999999999',
    message: 'Hi',
    minDelay: 10,
    maxDelay: 10,
    autoSend: true,
    targetSerials: ['DEV1']
  });
  assert.equal(badNumRes.results[0].status, 'failed');
  assert.match(badNumRes.results[0].error, /not registered on WhatsApp/i);

  // Case 3: Missing Send button -> returns false cleanly (no keyevent 66 newline bug) & marks failed
  mode = 'missing';
  const noSendRes = await bridge.broadcastWhatsApp({
    target: '917668638453',
    message: 'Hi',
    minDelay: 10,
    maxDelay: 10,
    autoSend: true,
    targetSerials: ['DEV1']
  });
  assert.equal(noSendRes.results[0].status, 'failed');
  assert.equal(keyEvents.length, 0);
  bridge.destroy();
});

test('setScreenPower & wakeAllScreens restore stuck powerMode=Off display with SurfaceFlinger fallback', async () => {
  const bridge = new AdbFleetBridge({ adbExe: 'mock-adb', skipInit: true, disableScrcpy: true });
  bridge.devices.set('DEV1', { serial: 'DEV1', model: 'SM-A135F', resolution: { width: 1080, height: 2408 }, status: 'online' });

  const powerCalls = [];
  const keyEvents = [];
  let sfPowerOff = true;

  bridge.scrcpyStreams.set('DEV1', {
    width: 1080,
    height: 2408,
    stopped: false,
    isControlConnected: () => true,
    setDisplayPower: (on) => { powerCalls.push(Boolean(on)); return true; },
    tapKey: (code) => { keyEvents.push(code); return true; },
    stop: () => {}
  });

  bridge._runAdbArgs = async (args) => {
    const cmd = args.join(' ');
    if (cmd.includes('dumpsys SurfaceFlinger')) {
      return Buffer.from(`Display 0 (internal, primary)\n   powerMode=${sfPowerOff ? 'Off' : 'On'}\n`);
    }
    if (args.includes('keyevent')) {
      keyEvents.push(Number(args.at(-1)));
      if (Number(args.at(-1)) === 26 && keyEvents.filter(k => k === 26).length >= 2) {
        sfPowerOff = false;
      }
    }
    return Buffer.from('OK');
  };

  await bridge.setScreenPower(false, ['DEV1']);
  assert.equal(powerCalls[0], false);

  await bridge.setScreenPower(true, ['DEV1']);
  assert.equal(powerCalls[1], true);
  // Because SurfaceFlinger stayed Off, fallback power-key recovery (26 twice) + wake (224) ran
  assert.equal(keyEvents.filter(k => k === 26).length, 2);
  assert.ok(keyEvents.includes(224));

  bridge.destroy();
});

test('broadcastWhatsApp detects foreground WhatsApp/clone and auto-resolves Vivo/Android Open-with chooser', async () => {
  const bridge = new AdbFleetBridge({ adbExe: 'mock-adb', skipInit: true, disableScrcpy: true });
  bridge.devices.set('V2040', { serial: 'V2040', model: 'V2040', resolution: { width: 1080, height: 2400 }, status: 'online' });

  const amStarts = [];
  const taps = [];
  let chooserDismissed = false;

  bridge._runAdbArgs = async (args) => {
    const cmd = args.join(' ');
    if (cmd.includes('top-resumed')) {
      return Buffer.from('ResumedActivity: ActivityRecord{abc u999 com.whatsapp.w4b/.Main}');
    }
    if (cmd.includes('am start')) {
      amStarts.push(args);
      return Buffer.from('OK');
    }
    return Buffer.from('');
  };

  const fgRes = await bridge._getForegroundWhatsApp('V2040');
  assert.deepEqual(fgRes, { userId: 999, packageName: 'com.whatsapp.w4b' });

  // Case A: foreground Dual App clone detected -> passes --user 999 -p com.whatsapp.w4b directly
  bridge._runAdbArgs = async (args) => {
    const cmd = args.join(' ');
    if (cmd.includes('top-resumed')) return Buffer.from('ActivityRecord{abc u999 com.whatsapp.w4b/.Main}');
    if (cmd.includes('am start')) amStarts.push(args);
    if (cmd.includes('uiautomator')) {
      return Buffer.from('<hierarchy><node resource-id="com.whatsapp.w4b:id/send" bounds="[940,2140][1050,2220]" /></hierarchy>');
    }
    if (args.includes('tap')) taps.push(args.slice(-2));
    return Buffer.from('OK');
  };

  const fgBroadcast = await bridge.broadcastWhatsApp({
    target: '918723807306',
    message: 'Hi',
    minDelay: 10,
    maxDelay: 10,
    targetSerials: ['V2040']
  });
  assert.equal(fgBroadcast.summary.succeeded, 1);
  assert.ok(amStarts[0].includes('--user'));
  assert.equal(amStarts[0][amStarts[0].indexOf('--user') + 1], '999');
  assert.ok(amStarts[0].includes('-p'));
  assert.equal(amStarts[0][amStarts[0].indexOf('-p') + 1], 'com.whatsapp.w4b');

  // Case B: Home screen -> Vivo "Open with" sheet appears -> auto-taps "WhatsApp Business", then Send
  taps.length = 0;
  bridge._runAdbArgs = async (args) => {
    const cmd = args.join(' ');
    if (cmd.includes('uiautomator')) {
      if (!chooserDismissed) {
        return Buffer.from(
          '<hierarchy>' +
          '<node text="Open with" bounds="[40,1500][400,1580]" />' +
          '<node text="WhatsApp Business" bounds="[120,1650][600,1740]" />' +
          '<node text="II-WhatsApp Business" bounds="[120,1780][600,1870]" />' +
          '</hierarchy>'
        );
      }
      return Buffer.from('<hierarchy><node resource-id="com.whatsapp.w4b:id/send" bounds="[940,2140][1050,2220]" /></hierarchy>');
    }
    if (args.includes('tap')) {
      taps.push(args.slice(-2));
      chooserDismissed = true;
    }
    return Buffer.from('OK');
  };

  const chooserRes = await bridge.broadcastWhatsApp({
    target: '918723807306',
    message: 'Hi',
    minDelay: 10,
    maxDelay: 10,
    targetSerials: ['V2040']
  });
  assert.equal(chooserRes.summary.succeeded, 2);
  assert.deepEqual(taps[0], ['360', '1695']); // Tapped "WhatsApp Business"
  assert.deepEqual(taps[1], ['995', '2180']); // Then tapped Send
  bridge.destroy();
});

test('WhatsAppAndroidBot smart keyword filtering skips voice/outgoing messages and supports Report Only vs Report & Block', async () => {
  const spamChatXml = `
    <hierarchy>
      <node text="Online Betting Exchange Casino" resource-id="com.whatsapp:id/message_text" bounds="[80,900][800,1300]" />
      <node text="Okay stop" resource-id="com.whatsapp:id/message_text" bounds="[320,1350][1000,1450]" />
      <node text="" resource-id="com.whatsapp:id/status" content-desc="Read" bounds="[940,1410][980,1445]" />
      <node text="" resource-id="com.whatsapp:id/voice_note" bounds="[80,1500][600,1600]" />
      <node text="" resource-id="com.whatsapp:id/entry" bounds="[120,1740][900,1850]" />
    </hierarchy>
  `;
  const nodes = parseUiNodes(spamChatXml);

  // Should match the incoming betting message, ignoring outgoing reply & voice note
  const hit = findMatchingMessageTarget(nodes, { matchKeywords: 'casino, betting', incomingOnly: true, screenW: 1080, screenH: 1920 });
  assert.ok(hit);
  assert.equal(hit.x, 440);
  assert.equal(hit.y, 1100);

  // Non-matching keywords return null cleanly
  const miss = findMatchingMessageTarget(nodes, { matchKeywords: 'crypto, giveaway', incomingOnly: true, screenW: 1080, screenH: 1920 });
  assert.equal(miss, null);

  const bridge = new AdbFleetBridge({ adbExe: 'mock-adb', skipInit: true, disableScrcpy: true });
  bridge.devices.set('P1', { serial: 'P1', resolution: { width: 1080, height: 1920 }, status: 'online' });
  const bot = new WhatsAppAndroidBot(bridge);

  const ops = [];
  let stage = 0;
  let checkboxChecked = 'false';
  bridge.singleLongPress = async (_s, x, y) => ops.push({ op: 'lp', x: Math.round(x), y: Math.round(y) });
  bridge.singleTap = async (_s, x, y) => ops.push({ op: 'tap', x: Math.round(x), y: Math.round(y) });
  bridge._runAdbArgs = async (args) => {
    if (args.includes('uiautomator')) {
      stage++;
      if (stage === 1) return Buffer.from(spamChatXml);
      if (stage === 2) return Buffer.from('<hierarchy><node text="Report" content-desc="" bounds="[700,400][1000,480]" /></hierarchy>');
      return Buffer.from(
        `<hierarchy>
          <node text="Block contact and clear chat" class="android.widget.CheckBox" checkable="true" checked="${checkboxChecked}" bounds="[120,900][800,980]" />
          <node text="Report" bounds="[750,1200][950,1280]" />
        </hierarchy>`
      );
    }
    return Buffer.from('OK');
  };

  // Case 1: Keyword mismatch -> skipped without long-pressing
  const skipRes = await bot.executeFleet({
    action: 'report',
    reportMode: 'report_only',
    matchKeywords: 'giveaway',
    targetMode: 'keyword',
    targetSerials: ['P1'],
    minDelay: 200,
    maxDelay: 200
  });
  assert.equal(skipRes.results[0].status, 'skipped');
  assert.equal(ops.length, 0);

  // Case 2: report_only with checked=false -> taps ONLY Confirm Report (skips Block checkbox)
  stage = 0;
  ops.length = 0;
  const repOnlyRes = await bot.executeFleet({
    action: 'report',
    reportMode: 'report_only',
    matchKeywords: 'casino',
    targetMode: 'keyword',
    targetSerials: ['P1'],
    minDelay: 200,
    maxDelay: 200
  });
  assert.equal(repOnlyRes.results[0].status, 'done');
  assert.equal(repOnlyRes.results[0].reportMode, 'report_only');
  assert.equal(ops[0].op, 'lp');
  assert.equal(ops.filter(o => o.op === 'tap').length, 2); // menu Report + dialog confirm Report

  // Case 3: report_and_block with checked=false -> taps Block checkbox + Confirm Report
  stage = 0;
  ops.length = 0;
  const repBlockRes = await bot.executeFleet({
    action: 'report',
    reportMode: 'report_and_block',
    matchKeywords: 'betting',
    targetMode: 'keyword',
    targetSerials: ['P1'],
    minDelay: 200,
    maxDelay: 200
  });
  assert.equal(repBlockRes.results[0].status, 'done');
  assert.equal(repBlockRes.results[0].reportMode, 'report_and_block');
  assert.equal(ops.filter(o => o.op === 'tap').length, 3); // menu Report + Block checkbox + dialog confirm Report
  bridge.destroy();
});
