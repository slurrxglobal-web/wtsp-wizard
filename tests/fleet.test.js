import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { AntiBanGuard } from '../src/core/AntiBanGuard.js';
import { AdbFleetBridge } from '../src/core/AdbFleetBridge.js';
import { SessionManager } from '../src/core/SessionManager.js';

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
