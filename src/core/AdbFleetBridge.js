import { execFile, spawn } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { promisify } from 'util';
import { EventEmitter } from 'events';
import { AntiBanGuard } from './AntiBanGuard.js';
import { ScrcpyDeviceStream, TOUCH_ACTION } from './ScrcpyStream.js';
import { WhatsAppAndroidBot, parseUsersList, isWhatsAppPackage, isWhatsAppLoginScreen, parseUiNodes } from './WhatsAppAndroidBot.js';
import { ReportStore } from './ReportStore.js';
import { resolveAdbBinary, resolveFfmpegBinary } from './BinaryResolver.js';

const execFileAsync = promisify(execFile);

const COMMON_EMULATOR_PORTS = [5555, 5565, 5575, 5585, 5595, 62001, 21503];
const MAX_CONCURRENT_CAPTURES = 6;
const SCRCPY_BASE_PORT = 27200;

export const STREAM_PRESETS = {
  smooth: {
    name: 'Smooth 60fps',
    masterMaxSize: 960,
    masterMaxFps: 60,
    masterBitRate: 5000000,
    slaveMaxSize: 480,
    slaveMaxFps: 30,
    slaveBitRate: 1200000
  },
  ultra: {
    name: 'HD Quality',
    masterMaxSize: 1080,
    masterMaxFps: 60,
    masterBitRate: 7000000,
    slaveMaxSize: 640,
    slaveMaxFps: 45,
    slaveBitRate: 2000000
  },
  farm20: {
    name: '20-Phone Low-CPU',
    masterMaxSize: 720,
    masterMaxFps: 45,
    masterBitRate: 3000000,
    slaveMaxSize: 360,
    slaveMaxFps: 20,
    slaveBitRate: 700000
  }
};

async function runWithConcurrency(items, limit, worker) {
  if (!items || items.length === 0) return;
  let index = 0;
  const workerCount = Math.min(limit, items.length);
  const runners = Array.from({ length: workerCount }, async () => {
    while (index < items.length) {
      const current = items[index++];
      await worker(current);
    }
  });
  await Promise.all(runners);
}

export class AdbFleetBridge extends EventEmitter {
  constructor(options = {}) {
    super();
    this.adbExe = options.adbExe || this.resolveAdbBinary();
    this.ffmpegExe = options.ffmpegExe || resolveFfmpegBinary();
    this.hasFfmpeg = false;
    this.devices = new Map();
    this.pendingDiagnostics = [];
    this.masterSerial = null;
    this.streamInterval = null;
    this.isStreaming = false;
    this.isPolling = false;
    this.autoScanInterval = null;
    this.postActionTimer = null;
    this.activeCaptures = 0;
    this.captureWaiters = [];
    this.daemonStarted = false;
    this.scrcpyStreams = new Map();
    this.scrcpyRetryAfter = new Map();
    this.quirksFile = !options.skipInit
      ? path.join(options.dataRoot || os.tmpdir(), 'wtsp-device-quirks.json')
      : null;
    this.nativeResOnly = this._loadNativeResQuirks();
    this.shellProcs = new Map();
    this.usePersistentShell = !options.skipInit && this.adbExe !== 'mock-adb';
    this.nextScrcpyPort = SCRCPY_BASE_PORT;
    this.hasScrcpy = !options.disableScrcpy && Boolean(ScrcpyDeviceStream.findServerBinary());
    this.streamConfig = { ...STREAM_PRESETS.smooth };
    this.reports = new ReportStore({
      dataRoot: !options.skipInit ? (options.dataRoot || os.tmpdir()) : null
    });
    this.reports.on('updated', (snap) => this.emit('reports_updated', snap));
    this.waBot = new WhatsAppAndroidBot(this);

    if (!options.skipInit) {
      this._checkFfmpeg();
      console.log(`[AdbFleetBridge] Initialized ADB bridge using binary: ${this.adbExe}`);

      // Background USB auto-scan every 15s (without stalling on emulator TCP ports)
      this.autoScanInterval = setInterval(() => {
        this.scanDevices(false, false).catch(() => {});
      }, 15000);
    }
  }

  _loadNativeResQuirks() {
    try {
      if (this.quirksFile && fs.existsSync(this.quirksFile)) {
        const data = JSON.parse(fs.readFileSync(this.quirksFile, 'utf8'));
        if (Array.isArray(data?.nativeResOnly)) return new Set(data.nativeResOnly);
      }
    } catch {}
    return new Set();
  }

  _saveNativeResQuirk(serial) {
    this.nativeResOnly.add(serial);
    if (!this.quirksFile) return;
    try {
      fs.mkdirSync(path.dirname(this.quirksFile), { recursive: true });
      fs.writeFileSync(this.quirksFile, JSON.stringify({ nativeResOnly: Array.from(this.nativeResOnly) }, null, 2));
    } catch {}
  }

  async _checkFfmpeg() {
    try {
      await execFileAsync(this.ffmpegExe, ['-version'], { timeout: 2500, windowsHide: true });
      this.hasFfmpeg = true;
    } catch {
      this.hasFfmpeg = false;
    }
  }

  resolveAdbBinary() {
    return resolveAdbBinary();
  }

  _runAdbArgs(args, timeoutMs = 5000) {
    return new Promise((resolve, reject) => {
      const child = spawn(this.adbExe, args, { windowsHide: true });
      const chunks = [];
      const errChunks = [];
      const timer = setTimeout(() => {
        try { child.kill(); } catch {}
        reject(new Error(`ADB command timeout: ${args.join(' ')}`));
      }, timeoutMs);

      child.stdout.on('data', (d) => chunks.push(d));
      child.stderr.on('data', (d) => errChunks.push(d));
      child.on('error', (err) => {
        clearTimeout(timer);
        reject(err);
      });
      child.on('close', (code) => {
        clearTimeout(timer);
        const stdout = Buffer.concat(chunks);
        const stderr = Buffer.concat(errChunks).toString('utf8');
        if (code === 0) resolve(stdout);
        else reject(new Error(stderr || `ADB exited with code ${code}`));
      });
    });
  }

  /**
   * Parses `adb devices -l` output into online device descriptors.
   */
  static parseDeviceLines(stdout) {
    const lines = String(stdout || '').split(/\r?\n/).map(l => l.trim()).filter(Boolean);
    const parsed = [];
    for (let i = 1; i < lines.length; i++) {
      const line = lines[i];
      if (/\bdevice\b/.test(line) && !line.includes('offline') && !line.includes('unauthorized')) {
        const parts = line.split(/\s+/);
        const serial = parts[0];
        if (!serial) continue;
        const modelMatch = line.match(/model:([^\s]+)/);
        parsed.push({
          serial,
          model: modelMatch ? modelMatch[1].replace(/_/g, ' ') : null,
          connectionType: serial.includes(':') ? 'tcp' : 'usb'
        });
      }
    }
    return parsed;
  }

  /**
   * Extracts unauthorized/offline USB devices so the UI can warn the user clearly.
   */
  static parseProblemLines(stdout) {
    const lines = String(stdout || '').split(/\r?\n/).map(l => l.trim()).filter(Boolean);
    const issues = [];
    for (let i = 1; i < lines.length; i++) {
      const line = lines[i];
      const parts = line.split(/\s+/);
      const serial = parts[0];
      const state = parts[1];
      if (!serial || !state) continue;
      if (state === 'unauthorized' || state === 'offline') {
        issues.push({
          serial,
          state,
          message: state === 'unauthorized'
            ? 'Unlock phone and tap "Allow USB Debugging (Always allow)".'
            : 'Device offline — replug USB cable or run Refresh.'
        });
      }
    }
    return issues;
  }

  async ensureAdbDaemon() {
    if (this.daemonStarted) return;
    try {
      await this._runAdbArgs(['start-server'], 15000);
      this.daemonStarted = true;
    } catch {
      // ignore; subsequent scan still runs
    }
  }

  async scanDevices(probeEmulators = true, forceEmit = true) {
    await this.ensureAdbDaemon();

    if (probeEmulators) {
      await Promise.all(
        COMMON_EMULATOR_PORTS.map((port) =>
          this._runAdbArgs(['connect', `127.0.0.1:${port}`], 600).catch(() => {})
        )
      );
    }

    try {
      const outBuf = await this._runAdbArgs(['devices', '-l'], 10000);
      const rawOut = outBuf.toString('utf8');
      const parsedDevices = AdbFleetBridge.parseDeviceLines(rawOut);
      this.pendingDiagnostics = AdbFleetBridge.parseProblemLines(rawOut);
      const foundSerials = new Set();
      let changed = false;

      const newEntries = parsedDevices.filter(e => !this.devices.has(e.serial));
      for (const entry of parsedDevices) {
        foundSerials.add(entry.serial);
      }

      if (newEntries.length > 0) {
        await Promise.all(newEntries.map(async (entry) => {
          const { serial, connectionType } = entry;
          const [model, resolution, hardware, waInstances] = await Promise.all([
            entry.model ? Promise.resolve(entry.model) : this.fetchDeviceModel(serial),
            this.fetchDeviceResolution(serial),
            this.fetchDeviceHardware(serial),
            this.discoverWhatsAppInstances(serial).catch(() => [])
          ]);

          if (/exynos|s5e|universal/i.test(hardware)) {
            this._saveNativeResQuirk(serial);
          }

          const devData = {
            serial,
            model: model || 'Android Phone',
            resolution: resolution || { width: 1080, height: 1920 },
            connectionType,
            status: 'online',
            type: 'android',
            isCapturing: false,
            streamMode: this.hasScrcpy ? 'connecting' : 'snapshot',
            controlReady: false,
            fault: null,
            waInstances: waInstances || [],
            connectedAt: Date.now()
          };

          this.devices.set(serial, devData);
          changed = true;
          console.log(`[AdbFleetBridge] Discovered ${connectionType.toUpperCase()} unit: ${serial} (${devData.model})`);
          this.emit('device_connected', devData);
        }));
      }

      for (const [serial] of this.devices) {
        if (!foundSerials.has(serial)) {
          this._stopScrcpyStream(serial);
          this._closeShellProc(serial);
          this.scrcpyRetryAfter.delete(serial);
          this.devices.delete(serial);
          changed = true;
          console.log(`[AdbFleetBridge] Device disconnected: ${serial}`);
          this.emit('device_disconnected', serial);
        }
      }

      if (forceEmit) {
        this.scrcpyRetryAfter.clear();
      }

      if (!this.masterSerial || !this.devices.has(this.masterSerial)) {
        const remaining = Array.from(this.devices.keys());
        const nextMaster = remaining.length > 0 ? remaining[0] : null;
        if (nextMaster !== this.masterSerial) {
          this.masterSerial = nextMaster;
          changed = true;
        }
      }

      const all = this.getAllDevices();
      if (changed || forceEmit) {
        this.emit('devices_updated', all);
        this.emit('diagnostics_updated', this.pendingDiagnostics);
      }

      if (this.isStreaming && this.hasScrcpy) {
        for (const dev of all) {
          const retryAt = this.scrcpyRetryAfter.get(dev.serial) || 0;
          if (!this.scrcpyStreams.has(dev.serial) && Date.now() >= retryAt) {
            this._startScrcpyStream(dev.serial);
          }
        }
      }

      return all;
    } catch (err) {
      console.error('[AdbFleetBridge] Error scanning ADB devices:', err.message);
      return this.getAllDevices();
    }
  }

  async connectTcpDevice(address) {
    const cleaned = String(address || '').trim();
    if (!/^[a-zA-Z0-9.-]+(:\d{1,5})?$/.test(cleaned)) {
      throw new Error('Invalid IP/host format (use e.g. 192.168.1.50:5555)');
    }
    const target = cleaned.includes(':') ? cleaned : `${cleaned}:5555`;
    const out = await this._runAdbArgs(['connect', target], 5000);
    const msg = out.toString('utf8').trim();
    const devices = await this.scanDevices(false, true);
    return {
      success: !msg.toLowerCase().includes('unable') && !msg.toLowerCase().includes('failed'),
      message: msg,
      devices
    };
  }

  setMaster(serial) {
    if (!this.devices.has(serial) || this.masterSerial === serial) return;
    const prevMaster = this.masterSerial;
    this.masterSerial = serial;
    this.emit('master_changed', serial);
    this.emit('devices_updated', this.getAllDevices());

    if (this.isStreaming && prevMaster !== serial && this.hasScrcpy) {
      if (prevMaster && this.devices.has(prevMaster)) {
        this._stopScrcpyStream(prevMaster);
        this._startScrcpyStream(prevMaster);
      }
      this._stopScrcpyStream(serial);
      this._startScrcpyStream(serial);
    }
  }

  getMaster() {
    return this.masterSerial;
  }

  getStreamConfig() {
    return { ...this.streamConfig };
  }

  async setStreamConfig(patch = {}) {
    if (patch.preset && STREAM_PRESETS[patch.preset]) {
      this.streamConfig = { ...STREAM_PRESETS[patch.preset] };
    } else {
      const clamp = (v, min, max, fallback) => {
        const n = Number(v);
        return Number.isFinite(n) ? Math.max(min, Math.min(max, Math.round(n))) : fallback;
      };
      this.streamConfig = {
        name: 'Custom',
        masterMaxSize: clamp(patch.masterMaxSize, 480, 1440, this.streamConfig.masterMaxSize),
        masterMaxFps: clamp(patch.masterMaxFps, 15, 60, this.streamConfig.masterMaxFps),
        masterBitRate: clamp(patch.masterBitRate, 1000000, 12000000, this.streamConfig.masterBitRate),
        slaveMaxSize: clamp(patch.slaveMaxSize, 240, 960, this.streamConfig.slaveMaxSize),
        slaveMaxFps: clamp(patch.slaveMaxFps, 10, 60, this.streamConfig.slaveMaxFps),
        slaveBitRate: clamp(patch.slaveBitRate, 400000, 6000000, this.streamConfig.slaveBitRate)
      };
    }

    this.emit('stream_config_updated', this.getStreamConfig());
    if (this.isStreaming && this.hasScrcpy) {
      for (const serial of Array.from(this.scrcpyStreams.keys())) {
        this._stopScrcpyStream(serial);
      }
      this.scrcpyRetryAfter.clear();
      for (const serial of this.devices.keys()) {
        this._startScrcpyStream(serial);
      }
    }
    return this.getStreamConfig();
  }

  async fetchDeviceModel(serial) {
    try {
      const out = await this._runAdbArgs(['-s', serial, 'shell', 'getprop', 'ro.product.model'], 2000);
      return out.toString('utf8').trim() || 'Android Phone';
    } catch {
      return 'Android Phone';
    }
  }

  async fetchDeviceHardware(serial) {
    try {
      const out = await this._runAdbArgs(['-s', serial, 'shell', 'getprop', 'ro.hardware'], 1500);
      return out.toString('utf8').trim();
    } catch {
      return '';
    }
  }

  async fetchDeviceResolution(serial) {
    try {
      const out = await this._runAdbArgs(['-s', serial, 'shell', 'wm', 'size'], 2000);
      const stdout = out.toString('utf8');
      const match = stdout.match(/(?:Override|Physical) size:\s*(\d+)x(\d+)/);
      if (match) {
        return { width: parseInt(match[1], 10), height: parseInt(match[2], 10) };
      }
    } catch {}
    return { width: 1080, height: 1920 };
  }

  _pctToCoords(dev, xPct, yPct, overrideW = null, overrideH = null) {
    const width = overrideW || dev?.resolution?.width || 1080;
    const height = overrideH || dev?.resolution?.height || 1920;
    const nx = Number.isFinite(Number(xPct)) ? Number(xPct) : 50;
    const ny = Number.isFinite(Number(yPct)) ? Number(yPct) : 50;
    return {
      x: Math.max(0, Math.min(width - 1, Math.round((nx / 100) * width))),
      y: Math.max(0, Math.min(height - 1, Math.round((ny / 100) * height))),
      width,
      height
    };
  }

  _resolveTargets(targetSerials) {
    if (Array.isArray(targetSerials) && targetSerials.length > 0) {
      return targetSerials.filter(s => this.devices.has(s));
    }
    return Array.from(this.devices.keys());
  }

  _getOrSpawnShell(serial) {
    let proc = this.shellProcs.get(serial);
    if (proc && !proc.killed && proc.stdin && proc.stdin.writable) {
      return proc;
    }
    proc = spawn(this.adbExe, ['-s', serial, 'shell'], { windowsHide: true });
    proc.stdin.on('error', () => {});
    proc.stdout.resume();
    proc.stderr.resume();
    proc.on('close', () => {
      if (this.shellProcs.get(serial) === proc) {
        this.shellProcs.delete(serial);
      }
    });
    this.shellProcs.set(serial, proc);
    return proc;
  }

  _closeShellProc(serial) {
    const proc = this.shellProcs.get(serial);
    if (proc) {
      try { proc.kill(); } catch {}
      this.shellProcs.delete(serial);
    }
  }

  async _execShellInput(serial, args) {
    if (this.usePersistentShell) {
      try {
        const proc = this._getOrSpawnShell(serial);
        if (proc && proc.stdin && proc.stdin.writable) {
          proc.stdin.write(`${args.join(' ')}\n`);
          return;
        }
      } catch {}
    }
    await this._runAdbArgs(['-s', serial, 'shell', ...args]);
  }

  hasControl(serial) {
    const s = this.scrcpyStreams.get(serial);
    return Boolean(s && s.isControlConnected() && s.width > 0);
  }

  /**
   * Real-time pointer event over scrcpy binary control socket (<2ms latency).
   * action: 0 = DOWN, 1 = UP, 2 = MOVE
   */
  touchEvent(action, xPct, yPct, targetSerials = null, pointerId = -2) {
    const targets = this._resolveTargets(targetSerials);
    if (targets.length === 0) return { success: false, mode: 'none' };

    let binarySent = 0;
    for (const serial of targets) {
      const stream = this.scrcpyStreams.get(serial);
      const dev = this.devices.get(serial);
      if (stream && stream.isControlConnected() && stream.width > 0 && stream.height > 0) {
        const { x, y } = this._pctToCoords(dev, xPct, yPct, stream.width, stream.height);
        if (stream.sendTouch(action, x, y, pointerId, action === TOUCH_ACTION.UP ? 0 : 1.0)) {
          binarySent++;
        }
      }
    }

    return { success: binarySent > 0, mode: binarySent > 0 ? 'scrcpy' : 'fallback', count: binarySent };
  }

  /**
   * Real-time mouse wheel scroll over scrcpy binary control socket (or ADB fallback).
   */
  async scrollEvent(xPct, yPct, hScroll, vScroll, targetSerials = null) {
    const targets = this._resolveTargets(targetSerials);
    if (targets.length === 0) return { success: false };

    const fallbackSerials = [];
    for (const serial of targets) {
      const stream = this.scrcpyStreams.get(serial);
      const dev = this.devices.get(serial);
      if (stream && stream.isControlConnected() && stream.width > 0 && stream.height > 0) {
        const { x, y } = this._pctToCoords(dev, xPct, yPct, stream.width, stream.height);
        stream.sendScroll(x, y, hScroll, vScroll);
      } else {
        fallbackSerials.push(serial);
      }
    }

    if (fallbackSerials.length > 0) {
      const swipeDown = vScroll > 0;
      await this.mirrorSwipe(50, swipeDown ? 35 : 70, 50, swipeDown ? 70 : 35, 180, fallbackSerials);
    }
    return { success: true };
  }

  async singleTap(serial, xPct, yPct) {
    const dev = this.devices.get(serial);
    if (!dev) return { success: false, message: 'Device not found' };

    const stream = this.scrcpyStreams.get(serial);
    if (stream && stream.isControlConnected() && stream.width > 0) {
      const { x, y } = this._pctToCoords(dev, xPct, yPct, stream.width, stream.height);
      stream.sendTouch(TOUCH_ACTION.DOWN, x, y);
      stream.sendTouch(TOUCH_ACTION.UP, x, y);
      return { success: true, serial, x, y, mode: 'scrcpy' };
    }

    const { x, y } = this._pctToCoords(dev, xPct, yPct);
    try {
      await this._execShellInput(serial, ['input', 'tap', String(x), String(y)]);
      this.schedulePostActionCapture(serial);
      return { success: true, serial, x, y, mode: 'adb' };
    } catch (err) {
      return { success: false, error: err.message };
    }
  }

  async mirrorTap(xPct, yPct, targetSerials = null) {
    const targets = this._resolveTargets(targetSerials);
    if (targets.length === 0) return { success: false, message: 'No Android devices connected' };

    const adbTargets = [];
    for (const serial of targets) {
      const stream = this.scrcpyStreams.get(serial);
      const dev = this.devices.get(serial);
      if (stream && stream.isControlConnected() && stream.width > 0) {
        const { x, y } = this._pctToCoords(dev, xPct, yPct, stream.width, stream.height);
        stream.sendTouch(TOUCH_ACTION.DOWN, x, y);
        stream.sendTouch(TOUCH_ACTION.UP, x, y);
      } else {
        adbTargets.push(serial);
      }
    }

    if (adbTargets.length > 0) {
      await Promise.all(
        adbTargets.map(async (serial) => {
          const dev = this.devices.get(serial);
          if (!dev) return;
          const { x, y } = this._pctToCoords(dev, xPct, yPct);
          try {
            await this._execShellInput(serial, ['input', 'tap', String(x), String(y)]);
          } catch {}
        })
      );
      this.schedulePostActionCapture(this.masterSerial);
    }

    return { success: true };
  }

  async singleLongPress(serial, xPct, yPct, durationMs = 700) {
    const dev = this.devices.get(serial);
    if (!dev) return { success: false, message: 'Device not found' };
    const { x, y } = this._pctToCoords(dev, xPct, yPct);
    const dur = Math.max(400, Math.min(2500, Math.round(durationMs)));
    try {
      await this._execShellInput(serial, ['input', 'swipe', String(x), String(y), String(x), String(y), String(dur)]);
      this.schedulePostActionCapture(serial);
      return { success: true, serial, x, y };
    } catch (err) {
      return { success: false, error: err.message };
    }
  }

  async mirrorLongPress(xPct, yPct, durationMs = 700, targetSerials = null) {
    const targets = this._resolveTargets(targetSerials);
    if (targets.length === 0) return { success: false };
    const dur = Math.max(400, Math.min(2500, Math.round(durationMs)));

    await Promise.all(
      targets.map(async (serial) => {
        const dev = this.devices.get(serial);
        if (!dev) return;
        const { x, y } = this._pctToCoords(dev, xPct, yPct);
        try {
          await this._execShellInput(serial, ['input', 'swipe', String(x), String(y), String(x), String(y), String(dur)]);
        } catch {}
      })
    );
    this.schedulePostActionCapture(this.masterSerial);
    return { success: true };
  }

  async singleSwipe(serial, x1Pct, y1Pct, x2Pct, y2Pct, durationMs = 250) {
    const dev = this.devices.get(serial);
    if (!dev) return { success: false, message: 'Device not found' };
    const p1 = this._pctToCoords(dev, x1Pct, y1Pct);
    const p2 = this._pctToCoords(dev, x2Pct, y2Pct);

    try {
      await this._execShellInput(serial, [
        'input', 'swipe',
        String(p1.x), String(p1.y), String(p2.x), String(p2.y), String(Math.round(durationMs))
      ]);
      this.schedulePostActionCapture(serial);
      return { success: true, serial };
    } catch (err) {
      return { success: false, error: err.message };
    }
  }

  async mirrorSwipe(x1Pct, y1Pct, x2Pct, y2Pct, durationMs = 250, targetSerials = null) {
    const targets = this._resolveTargets(targetSerials);
    if (targets.length === 0) return { success: false };

    await Promise.all(
      targets.map(async (serial) => {
        const dev = this.devices.get(serial);
        if (!dev) return;
        const p1 = this._pctToCoords(dev, x1Pct, y1Pct);
        const p2 = this._pctToCoords(dev, x2Pct, y2Pct);
        try {
          await this._execShellInput(serial, [
            'input', 'swipe',
            String(p1.x), String(p1.y), String(p2.x), String(p2.y), String(Math.round(durationMs))
          ]);
        } catch {}
      })
    );

    this.schedulePostActionCapture(this.masterSerial);
    return { success: true };
  }

  async mirrorText(text, targetSerials = null) {
    const targets = this._resolveTargets(targetSerials);
    if (targets.length === 0 || !text) return { success: false };

    const rawText = String(text);
    const adbTargets = [];

    for (const serial of targets) {
      const stream = this.scrcpyStreams.get(serial);
      if (stream && stream.isControlConnected() && stream.sendText(rawText)) {
        continue;
      }
      adbTargets.push(serial);
    }

    if (adbTargets.length > 0) {
      const asciiText = rawText.replace(/[^\x20-\x7E]/g, '');
      if (asciiText) {
        const androidEscaped = asciiText
          .replace(/([\\"'`$&*?|#()<>~;!{}[\]])/g, '\\$1')
          .replace(/\s/g, '%s');

        await Promise.all(
          adbTargets.map(async (serial) => {
            try {
              await this._execShellInput(serial, ['input', 'text', androidEscaped]);
            } catch {}
          })
        );
        this.schedulePostActionCapture(this.masterSerial);
      }
    }

    return { success: true };
  }

  async singleKey(serial, keyCode) {
    if (!this.devices.has(serial)) return { success: false, message: 'Device not found' };
    const stream = this.scrcpyStreams.get(serial);
    if (stream && stream.isControlConnected() && stream.tapKey(keyCode)) {
      return { success: true, serial, mode: 'scrcpy' };
    }
    try {
      await this._execShellInput(serial, ['input', 'keyevent', String(keyCode)]);
      this.schedulePostActionCapture(serial);
      return { success: true, serial, mode: 'adb' };
    } catch (err) {
      return { success: false, error: err.message };
    }
  }

  async mirrorKey(keyCode, targetSerials = null) {
    const targets = this._resolveTargets(targetSerials);
    if (targets.length === 0) return { success: false };

    const adbTargets = [];
    for (const serial of targets) {
      const stream = this.scrcpyStreams.get(serial);
      if (stream && stream.isControlConnected() && stream.tapKey(keyCode)) {
        continue;
      }
      adbTargets.push(serial);
    }

    if (adbTargets.length > 0) {
      await Promise.all(
        adbTargets.map(async (serial) => {
          try {
            await this._execShellInput(serial, ['input', 'keyevent', String(keyCode)]);
          } catch {}
        })
      );
      this.schedulePostActionCapture(this.masterSerial);
    }

    return { success: true };
  }

  async _isDisplayPowerOff(serial) {
    try {
      const out = await this._runAdbArgs(['-s', serial, 'shell', 'dumpsys', 'SurfaceFlinger'], 2500);
      const text = out.toString('utf8');
      const match = text.match(/Display 0\b[\s\S]{0,160}?powerMode=(\w+)/i) || text.match(/powerMode=(\w+)/i);
      return match ? match[1].toLowerCase() === 'off' : false;
    } catch {
      return false;
    }
  }

  async _forceRestoreDisplayPower(serial) {
    let restored = false;
    const stream = this.scrcpyStreams.get(serial);
    if (stream && stream.isControlConnected() && stream.setDisplayPower(true)) {
      restored = true;
      await new Promise(r => setTimeout(r, 220));
    }
    if (!restored || await this._isDisplayPowerOff(serial)) {
      // Fallback: cycle POWER key so Android DisplayPowerController restores SurfaceFlinger POWER_MODE_NORMAL
      await this._execShellInput(serial, ['input', 'keyevent', '26']);
      await new Promise(r => setTimeout(r, 550));
      await this._execShellInput(serial, ['input', 'keyevent', '26']);
      await new Promise(r => setTimeout(r, 250));
      restored = true;
    }
    return restored;
  }

  async wakeAllScreens(targetSerials = null) {
    const targets = this._resolveTargets(targetSerials);
    if (targets.length === 0) return { success: false, count: 0 };
    await Promise.all(targets.map(s => this._forceRestoreDisplayPower(s)));
    await this.mirrorKey(224, targets);
    return { success: true, count: targets.length };
  }

  async setScreenPower(on, targetSerials = null) {
    const targets = this._resolveTargets(targetSerials);
    if (targets.length === 0) return { success: false, message: 'No devices connected' };
    let count = 0;
    if (on) {
      await Promise.all(
        targets.map(async (serial) => {
          const ok = await this._forceRestoreDisplayPower(serial);
          if (ok) count++;
        })
      );
      await this.mirrorKey(224, targets);
    } else {
      for (const serial of targets) {
        const stream = this.scrcpyStreams.get(serial);
        if (stream && stream.isControlConnected() && stream.setDisplayPower(false)) {
          count++;
        }
      }
    }
    return { success: count > 0, count };
  }

  async rotateDevices(targetSerials = null) {
    const targets = this._resolveTargets(targetSerials);
    let count = 0;
    for (const serial of targets) {
      const stream = this.scrcpyStreams.get(serial);
      if (stream && stream.isControlConnected() && stream.rotateDevice()) {
        count++;
      }
    }
    return { success: count > 0, count };
  }

  async discoverWhatsAppInstances(serial) {
    if (!serial) return [];
    let users = [];
    try {
      const usersBuf = await this._runAdbArgs(['-s', serial, 'shell', 'pm', 'list', 'users'], 2500);
      users = parseUsersList(usersBuf.toString('utf8'));
    } catch {}
    if (users.length === 0) {
      users = [{ userId: 0, name: 'Primary' }];
    }

    const instances = [];
    for (const user of users) {
      const uid = Number.isFinite(Number(user.userId)) ? Number(user.userId) : (Number(user.id) || 0);
      const pkgs = [];
      try {
        const pkgBuf = await this._runAdbArgs(
          ['-s', serial, 'shell', 'pm', 'list', 'packages', '--user', String(uid)],
          3000
        );
        const lines = pkgBuf.toString('utf8').split(/\r?\n/);
        for (const line of lines) {
          const pkg = line.trim().replace(/^package:/, '').trim();
          if (isWhatsAppPackage(pkg)) pkgs.push(pkg);
        }
      } catch {}

      pkgs.sort((a, b) => {
        if (a === 'com.whatsapp') return -1;
        if (b === 'com.whatsapp') return 1;
        if (a === 'com.whatsapp.w4b') return -1;
        if (b === 'com.whatsapp.w4b') return 1;
        return a.localeCompare(b);
      });

      for (const packageName of pkgs) {
        let activity = packageName === 'com.whatsapp.w4b'
          ? 'com.whatsapp.w4b/com.whatsapp.Main'
          : `${packageName}/.Main`;
        try {
          const resBuf = await this._runAdbArgs(
            ['-s', serial, 'shell', 'cmd', 'package', 'resolve-activity', '--brief', '--user', String(uid), packageName],
            2500
          );
          const resolved = resBuf.toString('utf8')
            .split(/\r?\n/)
            .map(s => s.trim())
            .filter(s => s.includes('/'))
            .pop();
          if (resolved) activity = resolved;
        } catch {}

        const pkgLabel = packageName === 'com.whatsapp'
          ? 'WhatsApp'
          : (packageName === 'com.whatsapp.w4b' ? 'WA Business' : packageName);
        const userSuffix = uid === 0
          ? ''
          : (uid === 95 ? ' (Dual Messenger)' : uid === 999 ? ' (Dual App)' : ` (User ${uid})`);

        instances.push({
          userId: uid,
          userName: user.name || `User ${uid}`,
          packageName,
          activity,
          label: `${pkgLabel}${userSuffix}`
        });
      }
    }

    const dev = this.devices.get(serial);
    if (dev) dev.waInstances = instances;
    return instances;
  }

  async discoverFleetWhatsAppInstances(targetSerials = null) {
    const targets = this._resolveTargets(targetSerials);
    const instancesBySerial = {};
    await Promise.all(
      targets.map(async (serial) => {
        instancesBySerial[serial] = await this.discoverWhatsAppInstances(serial);
      })
    );
    this.emit('devices_updated', this.getAllDevices());
    return { success: true, count: targets.length, instancesBySerial };
  }

  async launchWhatsAppInstance(serial, instance) {
    const userId = Number.isFinite(Number(instance?.userId)) ? Number(instance.userId) : 0;
    const packageName = instance?.packageName || 'com.whatsapp';
    const activity = instance?.activity || (packageName === 'com.whatsapp.w4b' ? 'com.whatsapp.w4b/com.whatsapp.Main' : `${packageName}/.Main`);

    try {
      await this._runAdbArgs([
        '-s', serial, 'shell', 'am', 'start', '--user', String(userId), '-n', activity
      ], 4500);
      return true;
    } catch {
      try {
        await this._runAdbArgs([
          '-s', serial, 'shell', 'am', 'start', '--user', String(userId),
          '-a', 'android.intent.action.MAIN', '-c', 'android.intent.category.LAUNCHER', '-p', packageName
        ], 4500);
        return true;
      } catch {
        await this._runAdbArgs([
          '-s', serial, 'shell', 'monkey', '-p', packageName, '-c', 'android.intent.category.LAUNCHER', '1'
        ], 4500);
        return true;
      }
    }
  }

  async launchWhatsApp(targetSerials = null) {
    const targets = this._resolveTargets(targetSerials);
    if (targets.length === 0) return { success: false, message: 'No devices connected' };

    await Promise.all(
      targets.map(async (serial) => {
        try {
          await this._runAdbArgs([
            '-s', serial, 'shell', 'monkey', '-p', 'com.whatsapp',
            '-c', 'android.intent.category.LAUNCHER', '1'
          ], 5000);
        } catch {
          try {
            await this._runAdbArgs([
              '-s', serial, 'shell', 'monkey', '-p', 'com.whatsapp.w4b',
              '-c', 'android.intent.category.LAUNCHER', '1'
            ], 5000);
          } catch {}
        }
      })
    );

    this.schedulePostActionCapture(targets.length === 1 ? targets[0] : this.masterSerial);
    return { success: true, count: targets.length };
  }

  async installApk(apkPath, targetSerials = null) {
    const cleaned = String(apkPath || '').trim();
    if (!cleaned || !fs.existsSync(cleaned)) {
      throw new Error('Selected APK file not found.');
    }
    const targets = this._resolveTargets(targetSerials);
    if (targets.length === 0) {
      return { success: false, message: 'No Android devices connected.', results: [] };
    }

    const results = [];
    let completed = 0;
    this.emit('action_started', { type: 'apk_install', total: targets.length, target: path.basename(cleaned) });

    await runWithConcurrency(targets, 4, async (serial) => {
      try {
        await this._runAdbArgs(['-s', serial, 'install', '-r', cleaned], 120000);
        completed++;
        results.push({ serial, status: 'installed' });
        this.emit('action_progress', { current: completed, total: targets.length, sessionId: serial, status: 'installed' });
      } catch (err) {
        completed++;
        results.push({ serial, status: 'failed', error: err.message });
        this.emit('action_progress', { current: completed, total: targets.length, sessionId: serial, status: 'failed' });
      }
    });

    this.emit('action_completed', { results });
    return { success: true, count: results.length, results };
  }

  async pushFile(localPath, remoteDir = '/sdcard/Download', targetSerials = null) {
    const cleaned = String(localPath || '').trim();
    if (!cleaned || !fs.existsSync(cleaned)) {
      throw new Error('Selected file not found.');
    }
    const targets = this._resolveTargets(targetSerials);
    if (targets.length === 0) {
      return { success: false, message: 'No Android devices connected.', results: [] };
    }

    const fileName = path.basename(cleaned);
    const remotePath = `${remoteDir.replace(/\/+$/, '')}/${fileName}`;
    const results = [];
    let completed = 0;

    this.emit('action_started', { type: 'file_push', total: targets.length, target: fileName });

    await runWithConcurrency(targets, 4, async (serial) => {
      try {
        await this._runAdbArgs(['-s', serial, 'push', cleaned, remotePath], 60000);
        await this._runAdbArgs([
          '-s', serial, 'shell', 'am', 'broadcast',
          '-a', 'android.intent.action.MEDIA_SCANNER_SCAN_FILE',
          '-d', `file://${remotePath}`
        ], 4000).catch(() => {});
        completed++;
        results.push({ serial, status: 'pushed', remotePath });
        this.emit('action_progress', { current: completed, total: targets.length, sessionId: serial, status: 'pushed' });
      } catch (err) {
        completed++;
        results.push({ serial, status: 'failed', error: err.message });
        this.emit('action_progress', { current: completed, total: targets.length, sessionId: serial, status: 'failed' });
      }
    });

    this.emit('action_completed', { results });
    return { success: true, count: results.length, results };
  }

  async runFaultCheck() {
    const onlineDevices = this.getAllDevices();
    const report = onlineDevices.map(dev => {
      const stream = this.scrcpyStreams.get(dev.serial);
      const videoOk = Boolean(stream && !stream.stopped && stream.packetCount > 0);
      const ctrlOk = Boolean(stream && stream.isControlConnected());
      return {
        serial: dev.serial,
        model: dev.model,
        status: dev.fault ? 'fault' : (videoOk && ctrlOk ? 'optimal' : 'degraded'),
        videoActive: videoOk,
        controlActive: ctrlOk,
        fpsRes: stream?.width ? `${stream.width}x${stream.height}` : 'pending',
        fault: dev.fault?.message || (!ctrlOk && videoOk ? 'Control socket reconnecting...' : (!videoOk ? 'Waiting for H.264 stream (check USB cable / Stay Awake).' : 'All good'))
      };
    });

    return {
      ok: true,
      adbBinary: this.adbExe,
      hasScrcpy: this.hasScrcpy,
      pendingProblems: this.pendingDiagnostics,
      devices: report
    };
  }

  async _tapWhatsAppSendButton(serial, cachedNodes = null) {
    const findSendNode = (nodes) => {
      if (!Array.isArray(nodes) || nodes.length === 0) return null;
      return (
        nodes.find(n => /(?:^|:)id\/send$/i.test(n.resourceId || '') && n.bounds?.x2 > n.bounds?.x1) ||
        nodes.find(n => (n.contentDesc || '').trim().toLowerCase() === 'send' && n.bounds?.x2 > n.bounds?.x1) ||
        nodes.find(n => /(?:^|:)id\/send_container$/i.test(n.resourceId || '') && n.bounds?.x2 > n.bounds?.x1) ||
        null
      );
    };

    const detectBlockerError = (nodes) => {
      if (!Array.isArray(nodes) || nodes.length === 0) return null;
      const joined = nodes.map(n => `${n.text || ''} ${n.contentDesc || ''}`).join(' ').toLowerCase();
      if (joined.includes("isn't on whatsapp") || joined.includes('not on whatsapp') || joined.includes('phone number shared via url is invalid')) {
        return 'Number is not registered on WhatsApp';
      }
      return null;
    };

    const tapSendNode = async (node) => {
      const cx = node.bounds.cx;
      const cy = node.bounds.cy;
      await this._execShellInput(serial, ['input', 'tap', String(cx), String(cy)]);
      await new Promise(r => setTimeout(r, 350));
      return true;
    };

    const cachedBlocker = detectBlockerError(cachedNodes);
    if (cachedBlocker) throw new Error(cachedBlocker);

    const cachedMatch = findSendNode(cachedNodes);
    if (cachedMatch) {
      return tapSendNode(cachedMatch);
    }

    const maxAttempts = 3;
    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      const nodes = await this._dumpUiNodesSafe(serial, 7000);
      const blocker = detectBlockerError(nodes);
      if (blocker) throw new Error(blocker);

      const node = findSendNode(nodes);
      if (node) {
        return tapSendNode(node);
      }
      if (attempt < maxAttempts - 1) {
        await new Promise(r => setTimeout(r, 650));
      }
    }

    return false;
  }

  async resetAllStreams() {
    for (const serial of Array.from(this.scrcpyStreams.keys())) {
      this._stopScrcpyStream(serial);
    }
    for (const serial of Array.from(this.shellProcs.keys())) {
      this._closeShellProc(serial);
    }
    this.scrcpyRetryAfter.clear();
    for (const dev of this.devices.values()) {
      dev.isCapturing = false;
      dev.fault = null;
      dev.controlReady = false;
      dev.streamMode = this.hasScrcpy ? 'connecting' : 'snapshot';
    }

    const devices = await this.scanDevices(false, true);
    return devices;
  }

  async executeWhatsAppMessageAction(payload) {
    return this.waBot.executeFleet(payload);
  }

  abortWhatsAppMessageAction() {
    this.waBot.abort();
    return { aborted: true };
  }

  async _dumpUiNodesSafe(serial, timeoutMs = 7000) {
    try {
      const xmlBuf = await this._runAdbArgs(['-s', serial, 'exec-out', 'uiautomator', 'dump', '/dev/tty'], timeoutMs);
      return parseUiNodes(xmlBuf.toString('utf8'));
    } catch {
      return [];
    }
  }

  async _getForegroundWhatsApp(serial) {
    try {
      const out = await this._runAdbArgs(['-s', serial, 'shell', 'dumpsys', 'activity', 'top-resumed'], 1800);
      const text = out.toString('utf8');
      const m = text.match(/ActivityRecord\{[^\s]+\s+u(\d+)\s+([a-zA-Z0-9_.]+)\//);
      if (m && isWhatsAppPackage(m[2])) {
        return { userId: parseInt(m[1], 10), packageName: m[2] };
      }
    } catch {}
    try {
      const out = await this._runAdbArgs(['-s', serial, 'shell', 'dumpsys', 'window', 'windows'], 1800);
      const text = out.toString('utf8');
      const m = text.match(/(?:mCurrentFocus|mFocusedApp)=.*?\s+(?:u(\d+)\s+)?([a-zA-Z0-9_.]+)\//);
      if (m && isWhatsAppPackage(m[2])) {
        return { userId: m[1] ? parseInt(m[1], 10) : 0, packageName: m[2] };
      }
    } catch {}
    return null;
  }

  async _resolveOpenWithChooser(serial, nodes, preferInstance = null) {
    if (!Array.isArray(nodes) || nodes.length === 0) return nodes;
    const isChooserHeader = (n) => {
      const t = (n.text || '').trim().toLowerCase();
      const id = (n.resourceId || '').toLowerCase();
      return (
        /^(?:open with|complete action using|open using|choose an app|select app)$/.test(t) ||
        id.includes('resolver_list') ||
        id.includes('vivo_resolver') ||
        id.includes('oppo_resolver') ||
        id.includes('chooser_header')
      );
    };
    const isWhatsAppChatVisible = nodes.some(n => /:(?:id\/entry|id\/send|id\/conversation_contact_name)$/i.test(n.resourceId || ''));
    if (isWhatsAppChatVisible) return nodes;

    const headerNode = nodes.find(isChooserHeader);
    const waRows = nodes.filter(n => {
      const t = (n.text || '').trim();
      if (!t || !/whatsapp/i.test(t)) return false;
      if (/^(?:open with|complete action using|open using|just once|always|once)/i.test(t)) return false;
      if (headerNode && headerNode.bounds && n.bounds && n.bounds.y1 < headerNode.bounds.y1) return false;
      return n.bounds?.x2 > n.bounds?.x1;
    });

    if (!headerNode && waRows.length < 2) return nodes;
    if (waRows.length === 0) return nodes;

    const wantClone = Number(preferInstance?.userId) > 0;
    const wantBiz = preferInstance?.packageName === 'com.whatsapp.w4b';
    const wantNormal = preferInstance?.packageName === 'com.whatsapp';

    const scoreRow = (n) => {
      const t = (n.text || '').trim();
      const lower = t.toLowerCase();
      const isCloneText = /^ii[-\s]|dual|clone/i.test(t);
      const isBizText = lower.includes('business');
      let score = 0;
      if (wantClone === isCloneText) score += 20;
      else score -= 10;
      if (wantBiz && isBizText) score += 15;
      if (wantNormal && !isBizText) score += 15;
      if (!wantBiz && !wantNormal && !isCloneText) score += 5;
      return score;
    };

    waRows.sort((a, b) => scoreRow(b) - scoreRow(a));
    const chosen = waRows[0];
    await this._execShellInput(serial, ['input', 'tap', String(chosen.bounds.cx), String(chosen.bounds.cy)]);
    await new Promise(r => setTimeout(r, 950));

    let nextNodes = await this._dumpUiNodesSafe(serial, 7000);
    const justOnceBtn = nextNodes.find(n => {
      const t = (n.text || '').trim().toLowerCase();
      const id = (n.resourceId || '').toLowerCase();
      return (t === 'just once' || t === 'once' || id.endsWith(':id/button_once')) && n.bounds?.x2 > n.bounds?.x1;
    });
    if (justOnceBtn) {
      await this._execShellInput(serial, ['input', 'tap', String(justOnceBtn.bounds.cx), String(justOnceBtn.bounds.cy)]);
      await new Promise(r => setTimeout(r, 1400));
      nextNodes = await this._dumpUiNodesSafe(serial, 7000);
    }

    return nextNodes;
  }

  async broadcastWhatsApp({
    target = '',
    targets = null,
    message = '',
    minDelay = 1000,
    maxDelay = 2500,
    autoSend = true,
    targetSerials = null,
    waAccountMode = 'active'
  } = {}) {
    const serials = this._resolveTargets(targetSerials);
    if (serials.length === 0) {
      return { success: false, message: 'No Android devices connected.' };
    }

    const rawTargets = Array.isArray(targets) && targets.length > 0
      ? targets
      : String(target || '').split(/[\r\n,;]+/);
    const cleanNumbers = rawTargets
      .map(v => String(v || '').replace(/\D/g, ''))
      .filter(v => v.length >= 6);

    const workers = [];
    for (const serial of serials) {
      if (waAccountMode === 'all_clones' || waAccountMode === 'primary') {
        const dev = this.devices.get(serial);
        const discovered = dev?.waInstances?.length
          ? dev.waInstances
          : await this.discoverWhatsAppInstances(serial).catch(() => []);
        if (waAccountMode === 'all_clones') {
          if (discovered.length > 0) {
            for (const inst of discovered) workers.push({ serial, instance: inst });
          } else {
            workers.push({ serial, instance: { userId: 0, packageName: 'com.whatsapp', label: 'WhatsApp' } });
          }
        } else {
          const primaryInst =
            discovered.find(i => i.userId === 0 && i.packageName === 'com.whatsapp') ||
            discovered.find(i => i.userId === 0) ||
            discovered[0] ||
            { userId: 0, packageName: 'com.whatsapp', label: 'WhatsApp' };
          workers.push({ serial, instance: primaryInst });
        }
      } else {
        workers.push({ serial, instance: { userId: 0, packageName: null, label: 'Active Screen' } });
      }
    }

    const taskQueue = cleanNumbers.length > 1
      ? cleanNumbers.map((num, idx) => ({ worker: workers[idx % workers.length], recipient: num }))
      : workers.map(worker => ({ worker, recipient: cleanNumbers[0] || '' }));

    const runTargetLabel = cleanNumbers.length > 1
      ? `${cleanNumbers.length} numbers`
      : (cleanNumbers[0] || 'Active Chats');

    const run = this.reports.startRun({
      type: 'broadcast',
      target: runTargetLabel,
      total: taskQueue.length
    });
    const results = [];

    this.emit('action_started', {
      type: 'android_broadcast',
      total: taskQueue.length,
      target: runTargetLabel
    });

    const workerKey = (w) => `${w.serial}:${w.instance?.userId ?? 0}:${w.instance?.packageName || 'active'}`;
    const deadWorkers = new Set();
    let rrCursor = 0;

    for (let i = 0; i < taskQueue.length; i++) {
      let { worker, recipient } = taskQueue[i];
      if (deadWorkers.has(workerKey(worker))) {
        const alive = workers.filter(w => !deadWorkers.has(workerKey(w)));
        if (alive.length > 0) {
          worker = alive[rrCursor++ % alive.length];
        } else {
          const phoneModel = this.devices.get(worker.serial)?.model || worker.serial;
          const errMsg = 'All selected WhatsApp clones are un-logged-in';
          this.reports.recordItem({
            runId: run.id,
            actionType: 'broadcast',
            serial: worker.serial,
            phoneModel,
            waInstance: worker.instance?.label || 'Active Screen',
            target: recipient || 'Active Chat',
            status: 'skipped',
            error: errMsg
          });
          results.push({ serial: worker.serial, waInstance: worker.instance?.label, status: 'skipped', error: errMsg });
          this.emit('action_progress', { current: i + 1, total: taskQueue.length, sessionId: worker.serial, status: 'skipped' });
          continue;
        }
      }

      const { serial, instance } = worker;
      const phoneModel = this.devices.get(serial)?.model || serial;
      const parsedText = AntiBanGuard.parseSpintax(message);

      try {
        if (waAccountMode !== 'active') {
          await this.launchWhatsAppInstance(serial, instance);
          await new Promise(r => setTimeout(r, 900));
          const preNodes = await this._dumpUiNodesSafe(serial);
          if (preNodes.length > 0 && isWhatsAppLoginScreen(preNodes)) {
            deadWorkers.add(workerKey(worker));
            const skipReason = `${instance.label} not logged in (onboarding screen)`;
            this.reports.recordItem({
              runId: run.id,
              actionType: 'broadcast',
              serial,
              phoneModel,
              waInstance: instance.label,
              target: recipient || 'Active Chat',
              status: 'skipped',
              error: skipReason
            });
            // If distributing a multi-number list, reassign this number to another alive worker
            if (cleanNumbers.length > 1) {
              const alive = workers.filter(w => !deadWorkers.has(workerKey(w)));
              if (alive.length > 0) {
                taskQueue.push({ worker: alive[rrCursor++ % alive.length], recipient });
              }
            }
            results.push({ serial, waInstance: instance.label, status: 'skipped', error: skipReason });
            this.emit('action_progress', { current: i + 1, total: taskQueue.length, sessionId: serial, status: 'skipped' });
            continue;
          }
        }

        if (recipient) {
          let targetPkg = instance?.packageName || null;
          let targetUid = targetPkg && Number.isFinite(Number(instance?.userId)) ? Number(instance.userId) : null;

          if (!targetPkg && waAccountMode === 'active') {
            const fg = await this._getForegroundWhatsApp(serial);
            if (fg) {
              targetPkg = fg.packageName;
              targetUid = fg.userId;
            }
          }

          const waUrl = `https://wa.me/${recipient}?text=${encodeURIComponent(parsedText)}`;
          const amArgs = [
            '-s', serial, 'shell', 'am', 'start',
            ...(targetUid !== null ? ['--user', String(targetUid)] : []),
            '-a', 'android.intent.action.VIEW',
            '-d', waUrl,
            ...(targetPkg ? ['-p', targetPkg] : [])
          ];
          await this._runAdbArgs(amArgs, 6000);
          await new Promise(r => setTimeout(r, 1800));
          let postNodes = await this._dumpUiNodesSafe(serial, 7000);
          postNodes = await this._resolveOpenWithChooser(serial, postNodes, instance);
          if (postNodes.length > 0 && isWhatsAppLoginScreen(postNodes)) {
            throw new Error(`${instance.label} requires login`);
          }
          if (autoSend) {
            const sentOk = await this._tapWhatsAppSendButton(serial, postNodes);
            if (!sentOk) {
              throw new Error('Could not find or tap WhatsApp Send button');
            }
          }
        } else {
          await this.mirrorText(parsedText, [serial]);
          await new Promise(r => setTimeout(r, 650));
          if (autoSend) {
            const sentOk = await this._tapWhatsAppSendButton(serial);
            if (!sentOk) {
              throw new Error('Could not find or tap WhatsApp Send button');
            }
          }
        }

        this.reports.recordItem({
          runId: run.id,
          actionType: 'broadcast',
          serial,
          phoneModel,
          waInstance: instance?.label || 'Active Screen',
          target: recipient || 'Active Chat',
          status: 'success'
        });
        results.push({
          serial,
          waInstance: instance?.label || 'Active Screen',
          status: 'sent',
          recipient: recipient || 'Active Chat'
        });
        this.emit('action_progress', { current: i + 1, total: taskQueue.length, sessionId: serial, status: 'sent' });
        this.schedulePostActionCapture(serial);
      } catch (err) {
        this.reports.recordItem({
          runId: run.id,
          actionType: 'broadcast',
          serial,
          phoneModel,
          waInstance: instance?.label || 'Active Screen',
          target: recipient || 'Active Chat',
          status: 'failed',
          error: err.message
        });
        results.push({
          serial,
          waInstance: instance?.label || 'Active Screen',
          status: 'failed',
          recipient: recipient || 'Active Chat',
          error: err.message
        });
        this.emit('action_progress', { current: i + 1, total: taskQueue.length, sessionId: serial, status: 'failed' });
      }

      if (i < taskQueue.length - 1) {
        await AntiBanGuard.jitter(minDelay, maxDelay);
      }
    }

    this.reports.finishRun(false);
    this.emit('action_completed', { results, summary: this.reports.getSnapshot().summary });
    return { success: true, count: results.length, results, summary: this.reports.getSnapshot().summary };
  }

  async _acquireCaptureSlot() {
    if (this.activeCaptures < MAX_CONCURRENT_CAPTURES) {
      this.activeCaptures++;
      return;
    }
    await new Promise((resolve) => this.captureWaiters.push(resolve));
    this.activeCaptures++;
  }

  _releaseCaptureSlot() {
    this.activeCaptures = Math.max(0, this.activeCaptures - 1);
    const next = this.captureWaiters.shift();
    if (next) next();
  }

  async captureScreenshot(serial) {
    const dev = this.devices.get(serial);
    if (!dev || dev.isCapturing) return null;

    dev.isCapturing = true;
    await this._acquireCaptureSlot();
    try {
      const pngBuffer = await this._runAdbArgs(['-s', serial, 'exec-out', 'screencap', '-p'], 4000);
      if (!pngBuffer || pngBuffer.length < 100) return null;

      if (this.hasFfmpeg) {
        const isMaster = (serial === this.masterSerial);
        const targetWidth = isMaster ? 720 : 340;
        const quality = isMaster ? '4' : '7';
        const jpgBuffer = await this._compressPngToJpeg(pngBuffer, targetWidth, quality);
        if (jpgBuffer && jpgBuffer.length > 0) {
          return `data:image/jpeg;base64,${jpgBuffer.toString('base64')}`;
        }
      }

      return `data:image/png;base64,${pngBuffer.toString('base64')}`;
    } catch {
      return null;
    } finally {
      this._releaseCaptureSlot();
      if (dev) dev.isCapturing = false;
    }
  }

  _compressPngToJpeg(pngBuffer, width, qScale) {
    return new Promise((resolve) => {
      const ff = spawn(this.ffmpegExe, [
        '-hide_banner', '-loglevel', 'error',
        '-f', 'image2pipe', '-vcodec', 'png', '-i', 'pipe:0',
        '-vf', `scale=${width}:-1`,
        '-f', 'image2pipe', '-vcodec', 'mjpeg', '-q:v', qScale, 'pipe:1'
      ], { windowsHide: true });

      const chunks = [];
      const timer = setTimeout(() => {
        try { ff.kill(); } catch {}
        resolve(null);
      }, 2500);

      ff.stdout.on('data', (d) => chunks.push(d));
      ff.on('error', () => {
        clearTimeout(timer);
        resolve(null);
      });
      ff.on('close', (code) => {
        clearTimeout(timer);
        resolve(code === 0 ? Buffer.concat(chunks) : null);
      });

      ff.stdin.write(pngBuffer);
      ff.stdin.end();
    });
  }

  schedulePostActionCapture(primarySerial) {
    if (this.postActionTimer) {
      clearTimeout(this.postActionTimer);
    }
    this.postActionTimer = setTimeout(async () => {
      this.postActionTimer = null;
      const serials = Array.from(this.devices.keys()).filter(s => !this._isScrcpyActive(s) && !this.scrcpyStreams.has(s));
      if (serials.length === 0) return;

      if (primarySerial && serials.includes(primarySerial)) {
        const frame = await this.captureScreenshot(primarySerial);
        if (frame) this.emit('screenshot', { serial: primarySerial, screenshot: frame });
      }
      const others = serials.filter(s => s !== primarySerial);
      await runWithConcurrency(others, MAX_CONCURRENT_CAPTURES, async (serial) => {
        const frame = await this.captureScreenshot(serial);
        if (frame) this.emit('screenshot', { serial, screenshot: frame });
      });
    }, 180);
  }

  _isScrcpyActive(serial) {
    const stream = this.scrcpyStreams.get(serial);
    return Boolean(stream && !stream.stopped && stream.packetCount > 0);
  }

  getStreamCache(serial) {
    const stream = this.scrcpyStreams.get(serial);
    if (!stream || stream.stopped) return null;
    return stream.getStreamCache();
  }

  _startScrcpyStream(serial) {
    if (!this.hasScrcpy) return;
    const retryAt = this.scrcpyRetryAfter.get(serial) || 0;
    if (this.scrcpyStreams.has(serial) || Date.now() < retryAt) return;

    const dev = this.devices.get(serial);
    const isMaster = (serial === this.masterSerial);
    const cfg = this.streamConfig;
    const port = this.nextScrcpyPort++;
    const useNativeRes = this.nativeResOnly.has(serial);

    const stream = new ScrcpyDeviceStream({
      adbExe: this.adbExe,
      serial,
      port,
      isMaster,
      maxSize: useNativeRes ? 0 : (isMaster ? cfg.masterMaxSize : cfg.slaveMaxSize),
      maxFps: isMaster ? cfg.masterMaxFps : cfg.slaveMaxFps,
      bitRate: useNativeRes ? Math.min(isMaster ? cfg.masterBitRate : cfg.slaveBitRate, 2500000) : (isMaster ? cfg.masterBitRate : cfg.slaveBitRate)
    });

    this.scrcpyStreams.set(serial, stream);
    if (dev) {
      dev.streamMode = 'connecting';
      dev.controlReady = false;
    }

    stream.on('stream_meta', (meta) => {
      if (dev) {
        const wasMode = dev.streamMode;
        const hadFault = Boolean(dev.fault);
        dev.streamMode = meta.codec || 'h264';
        dev.resolution = { width: meta.width, height: meta.height };
        dev.fault = null;
        if (wasMode !== dev.streamMode || hadFault) {
          this.emit('devices_updated', this.getAllDevices());
        }
      }
      this.emit('stream_meta', meta);
    });

    stream.on('control_ready', () => {
      if (dev) {
        dev.controlReady = true;
        dev.fault = null;
      }
      this.emit('devices_updated', this.getAllDevices());
    });

    stream.on('h264_packet', (pkt) => {
      this.emit('h264_packet', pkt);
    });

    stream.on('fault', (fault) => {
      if (dev) dev.fault = fault;
      this.emit('device_fault', fault);
      this.emit('devices_updated', this.getAllDevices());
    });

    const handleScrcpyFailure = (err, fallbackMode) => {
      console.log(`[AdbFleetBridge] Scrcpy stream stopped on ${serial}: ${err.message}`);
      this.scrcpyStreams.delete(serial);
      if ((err.needsNativeResRetry || stream.needsNativeResRetry) && !this.nativeResOnly.has(serial)) {
        this._saveNativeResQuirk(serial);
        this.scrcpyRetryAfter.delete(serial);
        console.log(`[AdbFleetBridge] Retrying ${serial} immediately in native-resolution compatibility mode...`);
        setTimeout(() => {
          if (this.isStreaming && this.devices.has(serial)) this._startScrcpyStream(serial);
        }, 50);
        return;
      }
      this.scrcpyRetryAfter.set(serial, Date.now() + 4000);
      if (dev) {
        dev.streamMode = fallbackMode;
        dev.controlReady = false;
      }
    };

    stream.on('error', (err) => handleScrcpyFailure(err, 'reconnecting'));

    stream.start().catch((err) => {
      handleScrcpyFailure(err, 'fallback');
      if (!err.needsNativeResRetry && dev) {
        dev.fault = dev.fault || { code: 'SCRCPY_START_FAILED', message: err.message };
        this.emit('device_fault', { serial, ...dev.fault });
      }
    });
  }

  _stopScrcpyStream(serial) {
    const stream = this.scrcpyStreams.get(serial);
    if (stream) {
      if (typeof stream.stop === 'function') stream.stop();
      this.scrcpyStreams.delete(serial);
    }
  }

  startStreaming(intervalMs = 1500) {
    if (this.isStreaming) return;
    this.isStreaming = true;

    let tick = 0;
    const poll = async () => {
      if (this.isPolling || this.devices.size === 0) return;
      this.isPolling = true;
      try {
        tick++;
        const allSerials = Array.from(this.devices.keys());

        if (this.hasScrcpy) {
          for (const serial of allSerials) {
            const retryAt = this.scrcpyRetryAfter.get(serial) || 0;
            if (!this.scrcpyStreams.has(serial) && Date.now() >= retryAt) {
              this._startScrcpyStream(serial);
            }
          }
        }

        // Only capture PNG/JPEG snapshots if scrcpy is completely unavailable or in fallback mode
        const entries = allSerials.filter((serial) => {
          if (this._isScrcpyActive(serial)) return false;
          if (this.scrcpyStreams.has(serial)) return false; // still connecting
          const dev = this.devices.get(serial);
          if (this.hasScrcpy && dev?.streamMode !== 'fallback') return false;
          return serial === this.masterSerial || tick % 2 === 0;
        });

        if (entries.length > 0) {
          await runWithConcurrency(entries, MAX_CONCURRENT_CAPTURES, async (serial) => {
            const frame = await this.captureScreenshot(serial);
            if (frame) {
              this.emit('screenshot', { serial, screenshot: frame });
            }
          });
        }
      } finally {
        this.isPolling = false;
      }
    };

    this.streamInterval = setInterval(poll, intervalMs);
    this.scanDevices(false, true).then(() => poll());
  }

  stopStreaming() {
    if (this.streamInterval) {
      clearInterval(this.streamInterval);
      this.streamInterval = null;
    }
    for (const serial of Array.from(this.scrcpyStreams.keys())) {
      this._stopScrcpyStream(serial);
    }
    this.isStreaming = false;
  }

  destroy() {
    this.stopStreaming();
    for (const serial of Array.from(this.shellProcs.keys())) {
      this._closeShellProc(serial);
    }
    if (this.autoScanInterval) clearInterval(this.autoScanInterval);
    if (this.postActionTimer) clearTimeout(this.postActionTimer);
  }

  getAllDevices() {
    const out = [];
    for (const [serial, dev] of this.devices) {
      out.push({
        ...dev,
        isMaster: serial === this.masterSerial
      });
    }
    return out;
  }
}
