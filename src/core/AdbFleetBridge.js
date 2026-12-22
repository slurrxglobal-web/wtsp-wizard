import { exec, spawn } from 'child_process';
import { promisify } from 'util';
import fs from 'fs';
import path from 'path';
import { EventEmitter } from 'events';
import { AntiBanGuard } from './AntiBanGuard.js';
import { ScrcpyDeviceStream } from './ScrcpyStream.js';

const execAsync = promisify(exec);

// Standard emulator ADB ports: BlueStacks (5555, 5565...), LDPlayer, Nox
const COMMON_EMULATOR_PORTS = [5555, 5565, 5575, 5585, 5595, 5605, 5615, 5625, 62001, 21503];
const MAX_CONCURRENT_CAPTURES = 6;
const SCRCPY_BASE_PORT = 27200;

/**
 * Runs async tasks over items with a strict bounded worker pool.
 */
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
    this.hasFfmpeg = false;
    this.devices = new Map(); // serial -> { serial, model, resolution, connectionType, status, isCapturing }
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
    this.scrcpyRetryAfter = new Map(); // serial -> timestamp
    this.shellProcs = new Map(); // serial -> persistent `adb shell` child_process
    this.usePersistentShell = !options.skipInit && this.adbExe !== 'mock-adb';
    this.nextScrcpyPort = SCRCPY_BASE_PORT;
    this.hasScrcpy = !options.disableScrcpy && Boolean(ScrcpyDeviceStream.findServerBinary());

    if (!options.skipInit) {
      this._checkFfmpeg();
      console.log(`[AdbFleetBridge] Initialized ADB bridge using binary: ${this.adbExe}`);

      // Auto-scan every 30s to detect newly plugged/unplugged USB devices
      this.autoScanInterval = setInterval(() => {
        this.scanDevices(false, false).catch(() => {});
      }, 30000);
    }
  }

  async _checkFfmpeg() {
    try {
      await execAsync('ffmpeg -version', { timeout: 2000 });
      this.hasFfmpeg = true;
      console.log('[AdbFleetBridge] FFmpeg detected — JPEG stream compression enabled (10-20 phone optimized)');
    } catch {
      this.hasFfmpeg = false;
      console.log('[AdbFleetBridge] FFmpeg not found — falling back to raw PNG screencap');
    }
  }

  /**
   * Resolves available ADB executable path (System/Platform-Tools or BlueStacks HD-Adb)
   */
  resolveAdbBinary() {
    const localAppData = process.env.LOCALAPPDATA || '';
    const candidates = [
      'C:\\platform-tools\\adb.exe',
      localAppData ? path.join(localAppData, 'Android', 'Sdk', 'platform-tools', 'adb.exe') : '',
      'C:\\Program Files\\BlueStacks_nxt\\HD-Adb.exe',
      'C:\\Program Files\\BlueStacks\\HD-Adb.exe'
    ].filter(Boolean);

    for (const p of candidates) {
      if (fs.existsSync(p)) {
        return p;
      }
    }
    return 'adb';
  }

  /**
   * Runs an ADB command safely using spawn (no shell escaping issues).
   */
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
   * Parses `adb devices -l` output into device descriptors.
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

  async ensureAdbDaemon() {
    if (this.daemonStarted) return;
    try {
      await this._runAdbArgs(['start-server'], 15000);
      this.daemonStarted = true;
    } catch {
      // Ignore if start-server failed; devices -l will still attempt or report clean error
    }
  }

  /**
   * Scans USB devices and optionally probes localhost emulator ports in parallel.
   * Only emits `devices_updated` when the fleet changes or `forceEmit` is true.
   */
  async scanDevices(probeEmulators = true, forceEmit = true) {
    await this.ensureAdbDaemon();

    if (probeEmulators) {
      await Promise.all(
        COMMON_EMULATOR_PORTS.map((port) =>
          this._runAdbArgs(['connect', `127.0.0.1:${port}`], 700).catch(() => {})
        )
      );
    }

    try {
      const outBuf = await this._runAdbArgs(['devices', '-l'], 10000);
      const parsedDevices = AdbFleetBridge.parseDeviceLines(outBuf.toString('utf8'));
      const foundSerials = new Set();
      let changed = false;

      for (const entry of parsedDevices) {
        const { serial, connectionType } = entry;
        foundSerials.add(serial);

        if (!this.devices.has(serial)) {
          const model = entry.model || (await this.fetchDeviceModel(serial));
          const resolution = await this.fetchDeviceResolution(serial);

          const devData = {
            serial,
            model: model || 'Android Phone',
            resolution: resolution || { width: 1080, height: 1920 },
            connectionType,
            status: 'online',
            type: 'android',
            isCapturing: false,
            connectedAt: Date.now()
          };

          this.devices.set(serial, devData);
          changed = true;
          console.log(`[AdbFleetBridge] Discovered ${connectionType.toUpperCase()} unit: ${serial} (${devData.model})`);
          this.emit('device_connected', devData);
        }
      }

      // Clean up disconnected devices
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

      // Auto-elect Master if none set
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
      }
      return all;
    } catch (err) {
      console.error('[AdbFleetBridge] Error scanning ADB devices:', err.message);
      return this.getAllDevices();
    }
  }

  /**
   * Connects an Android phone over Wi-Fi / TCP (e.g. 192.168.1.50:5555)
   */
  async connectTcpDevice(address) {
    const cleaned = String(address || '').trim();
    if (!/^[a-zA-Z0-9.-]+(:\d{1,5})?$/.test(cleaned)) {
      throw new Error('Invalid IP/host format (use e.g. 192.168.1.50:5555)');
    }
    const target = cleaned.includes(':') ? cleaned : `${cleaned}:5555`;
    const out = await this._runAdbArgs(['connect', target], 5000);
    const msg = out.toString('utf8').trim();
    const devices = await this.scanDevices(false, true);
    return { success: !msg.toLowerCase().includes('unable') && !msg.toLowerCase().includes('failed'), message: msg, devices };
  }

  setMaster(serial) {
    if (!this.devices.has(serial) || this.masterSerial === serial) return;
    const prevMaster = this.masterSerial;
    this.masterSerial = serial;
    this.emit('master_changed', serial);
    this.emit('devices_updated', this.getAllDevices());
    console.log(`[AdbFleetBridge] Master Android device set to: ${serial}`);

    if (this.isStreaming && prevMaster !== serial && this.hasScrcpy && this.hasFfmpeg) {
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

  async fetchDeviceModel(serial) {
    try {
      const out = await this._runAdbArgs(['-s', serial, 'shell', 'getprop', 'ro.product.model'], 2000);
      return out.toString('utf8').trim() || 'Android Phone';
    } catch {
      return 'Android Phone';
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
    } catch {
      // ignore
    }
    return { width: 1080, height: 1920 };
  }

  _pctToCoords(dev, xPct, yPct) {
    const width = dev?.resolution?.width || 1080;
    const height = dev?.resolution?.height || 1920;
    const nx = Number.isFinite(Number(xPct)) ? Number(xPct) : 50;
    const ny = Number.isFinite(Number(yPct)) ? Number(yPct) : 50;
    return {
      x: Math.max(0, Math.min(width - 1, Math.round((nx / 100) * width))),
      y: Math.max(0, Math.min(height - 1, Math.round((ny / 100) * height)))
    };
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

  /**
   * Single Tap on a specific Android device (No Mirroring)
   */
  async singleTap(serial, xPct, yPct) {
    const dev = this.devices.get(serial);
    if (!dev) return { success: false, message: 'Device not found' };
    const { x, y } = this._pctToCoords(dev, xPct, yPct);

    try {
      await this._execShellInput(serial, ['input', 'tap', String(x), String(y)]);
      this.schedulePostActionCapture(serial);
      return { success: true, serial, x, y };
    } catch (err) {
      return { success: false, error: err.message };
    }
  }

  /**
   * Normalized Master Tap Sync across all (or specified) Android devices.
   */
  async mirrorTap(xPct, yPct, targetSerials = null) {
    const targets = targetSerials && targetSerials.length > 0
      ? targetSerials
      : Array.from(this.devices.keys());

    if (targets.length === 0) return { success: false, message: 'No Android devices connected' };

    await Promise.all(
      targets.map(async (serial) => {
        const dev = this.devices.get(serial);
        if (!dev) return;
        const { x, y } = this._pctToCoords(dev, xPct, yPct);
        try {
          await this._execShellInput(serial, ['input', 'tap', String(x), String(y)]);
        } catch {}
      })
    );

    this.schedulePostActionCapture(this.masterSerial);
    return { success: true };
  }

  /**
   * Single Long Press (Press & Hold) on a specific Android device
   */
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

  /**
   * Mirrors Long Press (Press & Hold) across all Android devices
   */
  async mirrorLongPress(xPct, yPct, durationMs = 700, targetSerials = null) {
    const targets = targetSerials && targetSerials.length > 0
      ? targetSerials
      : Array.from(this.devices.keys());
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

  /**
   * Single Swipe on a specific Android device (No Mirroring)
   */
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

  /**
   * Mirrors swipe gestures (scroll / drag) across all devices
   */
  async mirrorSwipe(x1Pct, y1Pct, x2Pct, y2Pct, durationMs = 250, targetSerials = null) {
    const targets = targetSerials && targetSerials.length > 0
      ? targetSerials
      : Array.from(this.devices.keys());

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

  /**
   * Mirrors keystrokes / text input across all Android devices.
   */
  async mirrorText(text, targetSerials = null) {
    const targets = targetSerials && targetSerials.length > 0
      ? targetSerials
      : Array.from(this.devices.keys());

    if (targets.length === 0 || !text) return { success: false };

    // Android `input text` only accepts printable ASCII; escape shell chars & convert spaces to %s
    const asciiText = String(text).replace(/[^\x20-\x7E]/g, '');
    if (!asciiText) return { success: false, message: 'Only ASCII characters supported by adb input text' };

    const androidEscaped = asciiText
      .replace(/([\\"'`$&*?|#()<>~;!{}[\]])/g, '\\$1')
      .replace(/\s/g, '%s');

    await Promise.all(
      targets.map(async (serial) => {
        try {
          await this._runAdbArgs(['-s', serial, 'shell', 'input', 'text', androidEscaped], 6000);
        } catch {}
      })
    );

    this.schedulePostActionCapture(this.masterSerial);
    return { success: true };
  }

  /**
   * Single key press on a specific device
   */
  async singleKey(serial, keyCode) {
    if (!this.devices.has(serial)) return { success: false, message: 'Device not found' };
    try {
      await this._runAdbArgs(['-s', serial, 'shell', 'input', 'keyevent', String(keyCode)]);
      this.schedulePostActionCapture(serial);
      return { success: true, serial };
    } catch (err) {
      return { success: false, error: err.message };
    }
  }

  /**
   * Mirrors Android system keys (Back: 4, Home: 3, Enter: 66, Backspace: 67, AppSwitch: 187, Wake: 224)
   */
  async mirrorKey(keyCode, targetSerials = null) {
    const targets = targetSerials && targetSerials.length > 0
      ? targetSerials
      : Array.from(this.devices.keys());

    if (targets.length === 0) return { success: false };

    await Promise.all(
      targets.map(async (serial) => {
        try {
          await this._runAdbArgs(['-s', serial, 'shell', 'input', 'keyevent', String(keyCode)]);
        } catch {}
      })
    );

    this.schedulePostActionCapture(this.masterSerial);
    return { success: true };
  }

  /**
   * Wake all connected Android screens so they don't sleep during automation
   */
  async wakeAllScreens() {
    return this.mirrorKey(224);
  }

  /**
   * Launch WhatsApp (or WhatsApp Business) Mobile App on specified or all Android devices
   */
  async launchWhatsApp(targetSerials = null) {
    const targets = targetSerials && targetSerials.length > 0
      ? targetSerials
      : Array.from(this.devices.keys());

    if (targets.length === 0) return { success: false, message: 'No devices connected' };

    await Promise.all(
      targets.map(async (serial) => {
        try {
          await this._runAdbArgs([
            '-s', serial, 'shell', 'monkey', '-p', 'com.whatsapp',
            '-c', 'android.intent.category.LAUNCHER', '1'
          ], 5000);
        } catch {
          // Fallback to WhatsApp Business if standard WhatsApp is not installed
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

  /**
   * Finds and taps the actual WhatsApp Send button using UIAutomator dump,
   * falling back to Enter keyevent if UI dump isn't available.
   */
  async _tapWhatsAppSendButton(serial) {
    try {
      const xmlBuf = await this._runAdbArgs(['-s', serial, 'exec-out', 'uiautomator', 'dump', '/dev/tty'], 2500);
      const xml = xmlBuf.toString('utf8');
      const nodeMatch =
        xml.match(/<node[^>]*resource-id="com\.whatsapp(?:\.w4b)?:id\/send"[^>]*bounds="\[(\d+),(\d+)\]\[(\d+),(\d+)\]"/) ||
        xml.match(/<node[^>]*content-desc="Send"[^>]*bounds="\[(\d+),(\d+)\]\[(\d+),(\d+)\]"/);

      if (nodeMatch) {
        const cx = Math.round((parseInt(nodeMatch[1], 10) + parseInt(nodeMatch[3], 10)) / 2);
        const cy = Math.round((parseInt(nodeMatch[2], 10) + parseInt(nodeMatch[4], 10)) / 2);
        await this._execShellInput(serial, ['input', 'tap', String(cx), String(cy)]);
        return true;
      }
    } catch {}

    await this._execShellInput(serial, ['input', 'keyevent', '66']);
    return false;
  }

  /**
   * Hard-refreshes all streams, persistent shells, and ADB device discovery
   * so any frozen/lagging screen recovers in one click.
   */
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
    }

    const devices = await this.scanDevices(true, true);
    if (this.isStreaming && this.hasScrcpy && this.hasFfmpeg) {
      for (const dev of devices) {
        this._startScrcpyStream(dev.serial);
      }
    }
    return devices;
  }

  /**
   * Staggered Anti-Ban Broadcast across all Android devices.
   * Uses wa.me deep link when target phone is provided, or types into active chat.
   */
  async broadcastWhatsApp({ target = '', message = '', minDelay = 1000, maxDelay = 2500, autoSend = true }) {
    const serials = Array.from(this.devices.keys());
    if (serials.length === 0) {
      return { success: false, message: 'No Android devices connected.' };
    }

    const cleanPhone = target ? target.replace(/\D/g, '') : '';
    const results = [];

    this.emit('action_started', {
      type: 'android_broadcast',
      total: serials.length,
      target: cleanPhone || 'Active Chats'
    });

    for (let i = 0; i < serials.length; i++) {
      const serial = serials[i];
      const parsedText = AntiBanGuard.parseSpintax(message);

      try {
        if (cleanPhone) {
          const waUrl = `https://wa.me/${cleanPhone}?text=${encodeURIComponent(parsedText)}`;
          await this._runAdbArgs([
            '-s', serial, 'shell', 'am', 'start', '-a', 'android.intent.action.VIEW', '-d', waUrl
          ], 6000);
          await new Promise(r => setTimeout(r, 2200));
          if (autoSend) {
            await this._tapWhatsAppSendButton(serial);
          }
        } else {
          await this.mirrorText(parsedText, [serial]);
          await new Promise(r => setTimeout(r, 350));
          if (autoSend) {
            await this._tapWhatsAppSendButton(serial);
          }
        }

        results.push({ serial, status: 'sent', recipient: cleanPhone || 'Active Chat' });
        this.emit('action_progress', { current: i + 1, total: serials.length, sessionId: serial, status: 'sent' });
        this.schedulePostActionCapture(serial);
      } catch (err) {
        results.push({ serial, status: 'failed', error: err.message });
        this.emit('action_progress', { current: i + 1, total: serials.length, sessionId: serial, status: 'failed' });
      }

      if (i < serials.length - 1) {
        await AntiBanGuard.jitter(minDelay, maxDelay);
      }
    }

    this.emit('action_completed', { results });
    return { success: true, count: results.length, results };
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

  /**
   * Captures screen buffer, downscaling to JPEG via FFmpeg when available for 20-phone speed.
   */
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
      const ff = spawn('ffmpeg', [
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

  /**
   * Debounced bounded screen capture following a tap/key/text event.
   * Skips devices already streaming via scrcpy-server.
   */
  schedulePostActionCapture(primarySerial) {
    if (this.postActionTimer) {
      clearTimeout(this.postActionTimer);
    }
    this.postActionTimer = setTimeout(async () => {
      this.postActionTimer = null;
      const serials = Array.from(this.devices.keys()).filter(s => !this._isScrcpyActive(s));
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
    }, 140);
  }

  _isScrcpyActive(serial) {
    const stream = this.scrcpyStreams.get(serial);
    return Boolean(stream && !stream.stopped && stream.frameCount > 0);
  }

  _startScrcpyStream(serial) {
    if (!this.hasScrcpy || !this.hasFfmpeg) return;
    const retryAt = this.scrcpyRetryAfter.get(serial) || 0;
    if (this.scrcpyStreams.has(serial) || Date.now() < retryAt) return;

    const port = this.nextScrcpyPort++;
    const isMaster = (serial === this.masterSerial);
    const stream = new ScrcpyDeviceStream({
      adbExe: this.adbExe,
      serial,
      port,
      isMaster
    });

    this.scrcpyStreams.set(serial, stream);

    stream.on('frame_binary', (buf) => {
      this.emit('frame_binary', { serial, data: buf });
    });

    stream.on('frame', (dataUrl) => {
      this.emit('screenshot', { serial, screenshot: dataUrl });
    });

    stream.on('error', (err) => {
      console.log(`[AdbFleetBridge] Scrcpy fallback for ${serial}: ${err.message}`);
      this.scrcpyStreams.delete(serial);
      this.scrcpyRetryAfter.set(serial, Date.now() + 15000);
    });

    stream.start().catch((err) => {
      console.log(`[AdbFleetBridge] Scrcpy start failed for ${serial}: ${err.message}`);
      this.scrcpyStreams.delete(serial);
      this.scrcpyRetryAfter.set(serial, Date.now() + 15000);
    });
  }

  _stopScrcpyStream(serial) {
    const stream = this.scrcpyStreams.get(serial);
    if (stream) {
      stream.stop();
      this.scrcpyStreams.delete(serial);
    }
  }

  /**
   * Starts background streaming of live screens to connected clients.
   * Uses scrcpy-server (15-20 FPS H264->MJPEG) when available, with screencap fallback.
   */
  startStreaming(intervalMs = 900) {
    if (this.isStreaming) return;
    this.isStreaming = true;

    let tick = 0;
    const poll = async () => {
      if (this.isPolling || this.devices.size === 0) return;
      this.isPolling = true;
      try {
        tick++;
        const allSerials = Array.from(this.devices.keys());

        if (this.hasScrcpy && this.hasFfmpeg) {
          for (const serial of allSerials) {
            const retryAt = this.scrcpyRetryAfter.get(serial) || 0;
            if (!this.scrcpyStreams.has(serial) && Date.now() >= retryAt) {
              this._startScrcpyStream(serial);
            }
          }
        }

        const entries = allSerials.filter((serial) => {
          if (this._isScrcpyActive(serial)) return false;
          return serial === this.masterSerial || tick % 2 === 0;
        });

        entries.sort((a, b) => (a === this.masterSerial ? -1 : b === this.masterSerial ? 1 : 0));

        await runWithConcurrency(entries, MAX_CONCURRENT_CAPTURES, async (serial) => {
          const frame = await this.captureScreenshot(serial);
          if (frame) {
            this.emit('screenshot', { serial, screenshot: frame });
          }
        });
      } finally {
        this.isPolling = false;
      }
    };

    this.streamInterval = setInterval(poll, intervalMs);
    this.scanDevices(true, true).then(() => poll());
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
    if (this.postActionTimer) {
      clearTimeout(this.postActionTimer);
      this.postActionTimer = null;
    }
    if (this.autoScanInterval) {
      clearInterval(this.autoScanInterval);
      this.autoScanInterval = null;
    }
  }

  getAllDevices() {
    return Array.from(this.devices.values()).map(d => ({
      serial: d.serial,
      model: d.model,
      resolution: d.resolution,
      connectionType: d.connectionType || 'usb',
      status: d.status,
      type: 'android',
      isMaster: (d.serial === this.masterSerial)
    }));
  }
}
