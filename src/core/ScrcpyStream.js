import { spawn } from 'child_process';
import net from 'net';
import fs from 'fs';
import { EventEmitter } from 'events';
import { resolveScrcpyServerBinary } from './BinaryResolver.js';

export const SCRCPY_SERVER_VERSION = '5.2';

// Control message types (verified against bundled scrcpy-server 5.2 ControlMessageReader)
export const CTRL_TYPE = {
  INJECT_KEYCODE: 0,
  INJECT_TEXT: 1,
  INJECT_TOUCH_EVENT: 2,
  INJECT_SCROLL_EVENT: 3,
  BACK_OR_SCREEN_ON: 4,
  EXPAND_NOTIFICATION_PANEL: 5,
  EXPAND_SETTINGS_PANEL: 6,
  COLLAPSE_PANELS: 7,
  GET_CLIPBOARD: 8,
  SET_CLIPBOARD: 9,
  SET_DISPLAY_POWER: 10,
  ROTATE_DEVICE: 11,
  RESET_VIDEO: 17
};

export const TOUCH_ACTION = {
  DOWN: 0,
  UP: 1,
  MOVE: 2
};

export const KEY_ACTION = {
  DOWN: 0,
  UP: 1
};

const MAX_PACKET_BYTES = 16 * 1024 * 1024;
const POINTER_ID_FINGER = -2n;
const SESSION_MARKER_U32 = 0x80000000;

/**
 * Encodes a 32-byte TYPE_INJECT_TOUCH_EVENT binary control packet.
 */
export function encodeTouchPacket({
  action,
  pointerId = POINTER_ID_FINGER,
  x,
  y,
  width,
  height,
  pressure = 1.0,
  actionButton = 0,
  buttons = 0
}) {
  const buf = Buffer.allocUnsafe(32);
  const w = Math.max(1, Math.round(width || 1080));
  const h = Math.max(1, Math.round(height || 1920));
  const clampedX = Math.max(0, Math.min(w - 1, Math.round(x)));
  const clampedY = Math.max(0, Math.min(h - 1, Math.round(y)));
  const p16 = action === TOUCH_ACTION.UP
    ? 0
    : Math.max(0, Math.min(0xffff, Math.round((Number.isFinite(pressure) ? pressure : 1.0) * 0xffff)));

  buf.writeUInt8(CTRL_TYPE.INJECT_TOUCH_EVENT, 0);
  buf.writeUInt8(action & 0xff, 1);
  buf.writeBigInt64BE(BigInt(pointerId), 2);
  buf.writeInt32BE(clampedX, 10);
  buf.writeInt32BE(clampedY, 14);
  buf.writeUInt16BE(w, 18);
  buf.writeUInt16BE(h, 20);
  buf.writeUInt16BE(p16, 22);
  buf.writeUInt32BE(actionButton >>> 0, 24);
  buf.writeUInt32BE(buttons >>> 0, 28);
  return buf;
}

/**
 * Encodes a 21-byte TYPE_INJECT_SCROLL_EVENT binary control packet.
 */
export function encodeScrollPacket({ x, y, width, height, hScroll = 0, vScroll = 0, buttons = 0 }) {
  const buf = Buffer.allocUnsafe(21);
  const w = Math.max(1, Math.round(width || 1080));
  const h = Math.max(1, Math.round(height || 1920));
  const clampedX = Math.max(0, Math.min(w - 1, Math.round(x)));
  const clampedY = Math.max(0, Math.min(h - 1, Math.round(y)));

  const toFixed16 = (val) => {
    const clamped = Math.max(-16, Math.min(16, Number(val) || 0));
    const scaled = Math.round((clamped / 16) * 0x7fff);
    return Math.max(-0x8000, Math.min(0x7fff, scaled));
  };

  buf.writeUInt8(CTRL_TYPE.INJECT_SCROLL_EVENT, 0);
  buf.writeInt32BE(clampedX, 1);
  buf.writeInt32BE(clampedY, 5);
  buf.writeUInt16BE(w, 9);
  buf.writeUInt16BE(h, 11);
  buf.writeInt16BE(toFixed16(hScroll), 13);
  buf.writeInt16BE(toFixed16(vScroll), 15);
  buf.writeUInt32BE(buttons >>> 0, 17);
  return buf;
}

/**
 * Encodes a 14-byte TYPE_INJECT_KEYCODE binary control packet.
 */
export function encodeKeycodePacket({ action, keycode, repeat = 0, metaState = 0 }) {
  const buf = Buffer.allocUnsafe(14);
  buf.writeUInt8(CTRL_TYPE.INJECT_KEYCODE, 0);
  buf.writeUInt8(action & 0xff, 1);
  buf.writeInt32BE(keycode | 0, 2);
  buf.writeInt32BE(repeat | 0, 6);
  buf.writeInt32BE(metaState | 0, 10);
  return buf;
}

/**
 * Encodes a TYPE_INJECT_TEXT packet (UTF-8, max 300 bytes per scrcpy limit).
 */
export function encodeTextPacket(text) {
  const utf8 = Buffer.from(String(text || ''), 'utf8').subarray(0, 300);
  const buf = Buffer.allocUnsafe(5 + utf8.length);
  buf.writeUInt8(CTRL_TYPE.INJECT_TEXT, 0);
  buf.writeUInt32BE(utf8.length, 1);
  utf8.copy(buf, 5);
  return buf;
}

/**
 * Encodes a TYPE_SET_CLIPBOARD packet (supports full Unicode, emojis, and auto-paste).
 */
export function encodeSetClipboardPacket(text, { sequence = 1n, paste = true } = {}) {
  const utf8 = Buffer.from(String(text || ''), 'utf8').subarray(0, 262140);
  const buf = Buffer.allocUnsafe(14 + utf8.length);
  buf.writeUInt8(CTRL_TYPE.SET_CLIPBOARD, 0);
  buf.writeBigInt64BE(BigInt(sequence), 1);
  buf.writeUInt8(paste ? 1 : 0, 9);
  buf.writeUInt32BE(utf8.length, 10);
  utf8.copy(buf, 14);
  return buf;
}

export function encodeBackOrScreenOnPacket(action) {
  return Buffer.from([CTRL_TYPE.BACK_OR_SCREEN_ON, action & 0xff]);
}

export function encodeSetDisplayPowerPacket(on) {
  return Buffer.from([CTRL_TYPE.SET_DISPLAY_POWER, on ? 1 : 0]);
}

export function encodeEmptyControlPacket(type) {
  return Buffer.from([type & 0xff]);
}

/**
 * Stateful parser for scrcpy-server 5.2 video TCP stream:
 *   [1B dummy 0x00]
 *   [4B codec ('h264' / 'vp8\0' / ...)]
 *   Repeating frames / session-meta:
 *     - If u32BE(0) === 0x80000000 -> 12B session meta: [0x80000000, width(u32BE), height(u32BE)]
 *     - Else -> 12B frame meta: [ptsAndFlags(u64BE), packetSize(u32BE)] + payload
 *       where bit 62 (0x4000...) = CONFIG (SPS/PPS), bit 61 (0x2000...) = KEYFRAME (IDR).
 *   Also handles standard 12-byte scrcpy 3.x stream meta if width/height follow codec directly.
 */
export class ScrcpyVideoParser extends EventEmitter {
  constructor() {
    super();
    this.buf = Buffer.alloc(0);
    this.phase = 'init'; // 'init' -> 'codec_id' -> 'frame_header' -> 'frame_body'
    this.codec = 'h264';
    this.width = 0;
    this.height = 0;
    this.pendingMeta = null;
  }

  push(chunk) {
    if (!chunk || chunk.length === 0) return;
    this.buf = this.buf.length > 0 ? Buffer.concat([this.buf, chunk]) : Buffer.from(chunk);

    let progress = true;
    while (progress) {
      progress = false;

      if (this.phase === 'init') {
        if (this.buf.length < 1) break;
        if (this.buf[0] === 0x00) {
          this.buf = this.buf.subarray(1);
        }
        this.phase = 'codec_id';
        progress = true;
        continue;
      }

      if (this.phase === 'codec_id') {
        if (this.buf.length < 4) break;
        const rawCodec = this.buf.subarray(0, 4).toString('ascii').replace(/\0/g, '');
        this.codec = rawCodec || 'h264';
        this.buf = this.buf.subarray(4);
        this.phase = 'frame_header';
        progress = true;
        continue;
      }

      if (this.phase === 'frame_header') {
        if (this.buf.length < 12) break;

        const firstWord = this.buf.readUInt32BE(0);
        if (firstWord === SESSION_MARKER_U32) {
          // 12B writeSessionMeta packet: [0x80000000, width, height]
          this.width = this.buf.readUInt32BE(4);
          this.height = this.buf.readUInt32BE(8);
          this.buf = this.buf.subarray(12);
          this.emit('stream_meta', { codec: this.codec, width: this.width, height: this.height });
          progress = true;
          continue;
        }

        // Standard scrcpy 3.x fallback: if width/height appeared right after codec (w<=8192, h<=8192, third word looks like ptsFlags)
        if (this.width === 0 && firstWord > 0 && firstWord <= 8192) {
          const secondWord = this.buf.readUInt32BE(4);
          if (secondWord > 0 && secondWord <= 8192) {
            this.width = firstWord;
            this.height = secondWord;
            this.buf = this.buf.subarray(8);
            this.emit('stream_meta', { codec: this.codec, width: this.width, height: this.height });
            progress = true;
            continue;
          }
        }

        const ptsFlags = this.buf.readBigUInt64BE(0);
        const packetSize = this.buf.readUInt32BE(8);
        this.buf = this.buf.subarray(12);

        if (packetSize === 0) {
          progress = true;
          continue;
        }
        if (packetSize > MAX_PACKET_BYTES) {
          this.emit('error', new Error(`Invalid scrcpy frame packet size: ${packetSize}`));
          this.buf = Buffer.alloc(0);
          return;
        }

        // scrcpy 5.2 uses bit 62 = CONFIG, bit 61 = KEY_FRAME; standard 3.x uses bit 63 = CONFIG, bit 62 = KEY_FRAME
        const isBit63 = Boolean((ptsFlags >> 63n) & 1n);
        const isBit62 = Boolean((ptsFlags >> 62n) & 1n);
        const isBit61 = Boolean((ptsFlags >> 61n) & 1n);
        const isConfig = isBit63 || isBit62;
        const isKeyFrame = !isConfig && isBit61;
        const pts = Number(ptsFlags & 0x1fffffffffffffffn);

        this.pendingMeta = { isConfig, isKeyFrame, pts, packetSize };
        this.phase = 'frame_body';
        progress = true;
        continue;
      }

      if (this.phase === 'frame_body') {
        const size = this.pendingMeta.packetSize;
        if (this.buf.length < size) break;

        const data = Buffer.from(this.buf.subarray(0, size));
        this.buf = this.buf.subarray(size);

        const meta = this.pendingMeta;
        this.pendingMeta = null;
        this.phase = 'frame_header';

        // Extra NAL verification for H.264 in case a frame lacks flag bits
        let isConfig = meta.isConfig;
        let isKeyFrame = meta.isKeyFrame;
        if (this.codec === 'h264' && data.length >= 5) {
          const offset = (data[2] === 1) ? 3 : (data[3] === 1 ? 4 : -1);
          if (offset !== -1) {
            const nalType = data[offset] & 0x1f;
            if (nalType === 7 || nalType === 8) {
              isConfig = true;
              isKeyFrame = false;
            } else if (nalType === 5) {
              isConfig = false;
              isKeyFrame = true;
            }
          }
        }

        this.emit('packet', {
          codec: this.codec,
          width: this.width,
          height: this.height,
          isConfig,
          isKeyFrame,
          pts: meta.pts,
          data
        });
        progress = true;
      }
    }
  }
}

function findFreePort(preferredPort = 0) {
  return new Promise((resolve) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', () => {
      const fallback = net.createServer();
      fallback.unref();
      fallback.listen(0, '127.0.0.1', () => {
        const port = fallback.address().port;
        fallback.close(() => resolve(port));
      });
    });
    srv.listen(preferredPort, '127.0.0.1', () => {
      const port = srv.address().port;
      srv.close(() => resolve(port));
    });
  });
}

// Track devices that already have matching scrcpy-server pushed in this app run
const pushedDevices = new Map(); // serial -> fileSize

/**
 * Manages ultra-low-latency raw H.264/VP8 video + binary control sockets via scrcpy-server 5.2
 * for a single Android device.
 */
export class ScrcpyDeviceStream extends EventEmitter {
  constructor({
    adbExe,
    serial,
    port = 0,
    isMaster = false,
    maxSize = null,
    maxFps = null,
    bitRate = null,
    videoCodec = 'h264',
    serverPath = null
  }) {
    super();
    this.adbExe = adbExe;
    this.serial = serial;
    this.preferredPort = port;
    this.port = port;
    this.isMaster = isMaster;
    this.maxSize = maxSize !== null ? maxSize : (isMaster ? 960 : 480);
    this.maxFps = maxFps || (isMaster ? 60 : 30);
    this.bitRate = bitRate || (isMaster ? 4000000 : 1200000);
    this.videoCodec = videoCodec;
    this.serverPath = serverPath || ScrcpyDeviceStream.findServerBinary();
    this.scid = (Math.floor(Math.random() * 0x70000000) + 0x10000000).toString(16);

    this.srvProc = null;
    this.videoSock = null;
    this.controlSock = null;
    this.controlReady = false;
    this.stopped = false;
    this.displayTurnedOff = false;
    this.packetCount = 0;

    this.width = 0;
    this.height = 0;
    this.codec = videoCodec;
    this.lastConfigPacket = null;
    this.lastKeyframePacket = null;
    this.clipboardSeq = 1n;
    this.fault = null;
    this.needsNativeResRetry = false;
  }

  static findServerBinary() {
    return resolveScrcpyServerBinary();
  }

  _runAdb(args, timeoutMs = 6000) {
    return new Promise((resolve, reject) => {
      const child = spawn(this.adbExe, args, { windowsHide: true });
      const err = [];
      const timer = setTimeout(() => {
        try { child.kill(); } catch {}
        reject(new Error(`ADB timeout: ${args.join(' ')}`));
      }, timeoutMs);
      child.stderr.on('data', d => err.push(d));
      child.on('error', e => { clearTimeout(timer); reject(e); });
      child.on('close', code => {
        clearTimeout(timer);
        if (code === 0) resolve();
        else reject(new Error(Buffer.concat(err).toString('utf8').trim() || `ADB exit ${code}`));
      });
    });
  }

  _inspectServerLog(chunk) {
    const text = chunk.toString('utf8');
    if (!text) return;

    if (text.includes('SecurityException') || text.includes('INJECT_EVENTS')) {
      this._reportFault('INJECT_EVENTS_DENIED', 'Touch permission blocked. Enable "USB Debugging (Security settings)" in Developer Options.');
    } else if (text.includes('stack corruption detected') || text.includes('Aborted')) {
      this.needsNativeResRetry = true;
    } else if (text.includes('MediaCodec') && (text.includes('Exception') || text.includes('error'))) {
      this.needsNativeResRetry = true;
      this._reportFault('ENCODER_ERROR', 'Phone hardware video encoder rejected stream settings; retrying native compatibility mode.');
    } else if (text.includes('unauthorized')) {
      this._reportFault('USB_UNAUTHORIZED', 'Tap "Allow USB Debugging" on the phone screen.');
    }
  }

  _reportFault(code, message) {
    if (this.fault && this.fault.code === code) return;
    this.fault = { code, message, at: Date.now() };
    this.emit('fault', { serial: this.serial, code, message });
  }

  async start() {
    if (!this.serverPath || !fs.existsSync(this.serverPath)) {
      throw new Error('scrcpy-server binary not found');
    }

    const statSize = fs.statSync(this.serverPath).size;
    this.port = await findFreePort(this.preferredPort);

    // 1. Push scrcpy-server only once per device size match for instant startup
    const pushPromise = (pushedDevices.get(this.serial) === statSize)
      ? Promise.resolve()
      : this._runAdb(['-s', this.serial, 'push', this.serverPath, '/data/local/tmp/scrcpy-server.jar'], 10000)
          .then(() => pushedDevices.set(this.serial, statSize));

    await pushPromise;

    // 2. Setup clean ADB port forwarding
    await this._runAdb(['-s', this.serial, 'forward', `tcp:${this.port}`, `localabstract:scrcpy_${this.scid}`]);

    if (this.stopped) return;

    // 3. Build scrcpy-server arguments (omit default video/h264 flags & max_size=0 to avoid Exynos ACodec crashes)
    const serverArgs = [
      '-s', this.serial, 'shell',
      'CLASSPATH=/data/local/tmp/scrcpy-server.jar',
      'app_process', '/', 'com.genymobile.scrcpy.Server', SCRCPY_SERVER_VERSION,
      `scid=${this.scid}`,
      'log_level=info',
      'audio=false',
      'control=true',
      'cleanup=true',
      `max_fps=${this.maxFps}`,
      `video_bit_rate=${this.bitRate}`,
      'tunnel_forward=true',
      'send_device_meta=false',
      'send_stream_meta=true',
      'send_frame_meta=true',
      'send_dummy_byte=true'
    ];
    if (this.videoCodec && this.videoCodec !== 'h264') {
      serverArgs.push(`video_codec=${this.videoCodec}`);
    }
    if (this.maxSize > 0) {
      serverArgs.push(`max_size=${this.maxSize}`);
    }

    this.srvProc = spawn(this.adbExe, serverArgs, { windowsHide: true });

    this.srvProc.stdout.on('data', d => this._inspectServerLog(d));
    this.srvProc.stderr.on('data', d => this._inspectServerLog(d));
    this.srvProc.on('close', (code) => {
      if (!this.stopped) {
        if (code === 134 || code === 139) this.needsNativeResRetry = true;
        const err = new Error(`scrcpy-server exited (${code})`);
        err.needsNativeResRetry = this.needsNativeResRetry;
        this._fail(err);
      }
    });

    // 4. Connect video TCP socket, then control TCP socket
    await this._connectSockets();
  }

  _connectSockets(attempts = 0) {
    return new Promise((resolve, reject) => {
      if (this.stopped) return resolve();

      const sock = net.connect(this.port, '127.0.0.1');
      sock.setNoDelay(true);

      let gotData = false;
      const parser = new ScrcpyVideoParser();

      parser.on('stream_meta', ({ codec, width, height }) => {
        this.codec = codec;
        this.width = width;
        this.height = height;
        this.emit('stream_meta', { serial: this.serial, codec, width, height });
      });

      parser.on('packet', (pkt) => {
        this.packetCount++;
        if (pkt.isConfig) {
          this.lastConfigPacket = pkt.data;
        } else if (pkt.isKeyFrame) {
          this.lastKeyframePacket = pkt.data;
        }
        this.emit('h264_packet', {
          serial: this.serial,
          ...pkt
        });
      });

      parser.on('error', (err) => this._fail(err));

      sock.on('data', (d) => {
        if (this.stopped) return;
        if (!gotData) {
          gotData = true;
          this._connectControlSocket();
          resolve();
        }
        parser.push(d);
      });

      sock.on('error', () => {});
      sock.on('close', () => {
        if (this.stopped) return;
        if (!gotData && attempts < 45) {
          setTimeout(() => {
            this._connectSockets(attempts + 1).then(resolve).catch(reject);
          }, 50);
        } else if (!gotData) {
          const err = new Error('Timed out waiting for scrcpy video stream');
          err.needsNativeResRetry = this.needsNativeResRetry;
          this._fail(err);
          reject(err);
        } else {
          const err = new Error('scrcpy video socket closed');
          err.needsNativeResRetry = this.needsNativeResRetry;
          this._fail(err);
        }
      });

      this.videoSock = sock;
    });
  }

  _connectControlSocket(attempts = 0) {
    if (this.stopped || this.controlSock) return;

    const ctrl = net.connect(this.port, '127.0.0.1');
    ctrl.setNoDelay(true);
    this.controlSock = ctrl;

    ctrl.on('connect', () => {
      if (this.stopped) {
        try { ctrl.destroy(); } catch {}
        return;
      }
      this.controlReady = true;
      this.emit('control_ready', { serial: this.serial });
    });

    ctrl.on('data', () => {});
    ctrl.on('error', () => { this.controlReady = false; });
    ctrl.on('close', () => {
      this.controlReady = false;
      this.controlSock = null;
      if (!this.stopped && attempts < 5) {
        setTimeout(() => this._connectControlSocket(attempts + 1), 150);
      }
    });
  }

  isControlConnected() {
    return Boolean(!this.stopped && this.controlReady && this.controlSock && this.controlSock.writable);
  }

  _writeControl(buf) {
    if (!this.isControlConnected()) return false;
    try {
      this.controlSock.write(buf);
      return true;
    } catch {
      return false;
    }
  }

  sendTouch(action, x, y, pointerId = POINTER_ID_FINGER, pressure = 1.0) {
    if (!this.width || !this.height) return false;
    return this._writeControl(encodeTouchPacket({
      action,
      pointerId,
      x,
      y,
      width: this.width,
      height: this.height,
      pressure
    }));
  }

  sendScroll(x, y, hScroll, vScroll) {
    if (!this.width || !this.height) return false;
    return this._writeControl(encodeScrollPacket({
      x,
      y,
      width: this.width,
      height: this.height,
      hScroll,
      vScroll
    }));
  }

  sendKey(keycode, action = KEY_ACTION.DOWN, metaState = 0) {
    return this._writeControl(encodeKeycodePacket({ action, keycode, metaState }));
  }

  tapKey(keycode, metaState = 0) {
    if (!this.isControlConnected()) return false;
    const down = encodeKeycodePacket({ action: KEY_ACTION.DOWN, keycode, metaState });
    const up = encodeKeycodePacket({ action: KEY_ACTION.UP, keycode, metaState });
    return this._writeControl(Buffer.concat([down, up]));
  }

  sendText(text) {
    if (!this.isControlConnected() || !text) return false;
    const str = String(text);
    const isAscii = /^[\x20-\x7E]+$/.test(str);
    const utf8Len = Buffer.byteLength(str, 'utf8');
    if (isAscii && utf8Len <= 280) {
      return this._writeControl(encodeTextPacket(str));
    }
    this.clipboardSeq += 1n;
    return this._writeControl(encodeSetClipboardPacket(str, { sequence: this.clipboardSeq, paste: true }));
  }

  setDisplayPower(on) {
    const ok = this._writeControl(encodeSetDisplayPowerPacket(on));
    if (ok) this.displayTurnedOff = !on;
    return ok;
  }

  rotateDevice() {
    return this._writeControl(encodeEmptyControlPacket(CTRL_TYPE.ROTATE_DEVICE));
  }

  resetVideo() {
    return this._writeControl(encodeEmptyControlPacket(CTRL_TYPE.RESET_VIDEO));
  }

  getStreamCache() {
    return {
      serial: this.serial,
      codec: this.codec,
      width: this.width,
      height: this.height,
      configPacket: this.lastConfigPacket,
      keyframePacket: this.lastKeyframePacket
    };
  }

  _fail(err) {
    if (this.stopped) return;
    this.stop();
    this.emit('error', err);
  }

  stop() {
    if (this.stopped) return;
    if (this.displayTurnedOff && this.controlSock && this.controlSock.writable) {
      try { this.controlSock.write(encodeSetDisplayPowerPacket(true)); } catch {}
      this.displayTurnedOff = false;
    }
    this.stopped = true;
    this.controlReady = false;
    try { if (this.controlSock) this.controlSock.destroy(); } catch {}
    try { if (this.videoSock) this.videoSock.destroy(); } catch {}
    try { if (this.srvProc) this.srvProc.kill(); } catch {}
    if (this.port) {
      this._runAdb(['-s', this.serial, 'forward', '--remove', `tcp:${this.port}`]).catch(() => {});
    }
  }
}
