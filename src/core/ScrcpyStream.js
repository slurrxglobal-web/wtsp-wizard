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

const CODEC_HEADER_LEN = 12;
const FRAME_META_LEN = 12;
const MAX_PACKET_BYTES = 16 * 1024 * 1024;
const POINTER_ID_FINGER = -2n;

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
 * Uses scrcpy 2.0+ i16 fixed-point representation (range [-16, 16] scaled by 2048).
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
  buf.writeInt32BE(buttons >>> 0, 17);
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
 * Stateful parser for scrcpy video TCP stream (dummy byte + 12B stream meta + 12B frame meta).
 */
export class ScrcpyVideoParser extends EventEmitter {
  constructor() {
    super();
    this.buf = Buffer.alloc(0);
    this.phase = 'init'; // 'init' -> 'stream_meta' -> 'frame_header' -> 'frame_body'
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
        // scrcpy sends a 1-byte dummy 0x00 when send_dummy_byte=true, unless 'h264' starts at 0
        if (this.buf[0] === 0x00) {
          this.buf = this.buf.subarray(1);
        }
        this.phase = 'stream_meta';
        progress = true;
        continue;
      }

      if (this.phase === 'stream_meta') {
        if (this.buf.length < CODEC_HEADER_LEN) break;
        const header = this.buf.subarray(0, CODEC_HEADER_LEN);
        this.buf = this.buf.subarray(CODEC_HEADER_LEN);

        const rawCodec = header.subarray(0, 4).toString('ascii').replace(/\0/g, '');
        this.codec = rawCodec || 'h264';
        this.width = header.readUInt32BE(4);
        this.height = header.readUInt32BE(8);

        this.emit('stream_meta', { codec: this.codec, width: this.width, height: this.height });
        this.phase = 'frame_header';
        progress = true;
        continue;
      }

      if (this.phase === 'frame_header') {
        if (this.buf.length < FRAME_META_LEN) break;
        const ptsFlags = this.buf.readBigUInt64BE(0);
        const packetSize = this.buf.readUInt32BE(8);
        this.buf = this.buf.subarray(FRAME_META_LEN);

        if (packetSize <= 0 || packetSize > MAX_PACKET_BYTES) {
          this.emit('error', new Error(`Invalid scrcpy frame packet size: ${packetSize}`));
          this.buf = Buffer.alloc(0);
          return;
        }

        const isConfig = Boolean((ptsFlags >> 63n) & 1n);
        const isKeyFrame = Boolean((ptsFlags >> 62n) & 1n);
        const pts = Number(ptsFlags & 0x3fffffffffffffffn);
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

        this.emit('packet', {
          codec: this.codec,
          width: this.width,
          height: this.height,
          isConfig: meta.isConfig,
          isKeyFrame: meta.isKeyFrame,
          pts: meta.pts,
          data
        });
        progress = true;
      }
    }
  }
}

/**
 * Finds an available local TCP port so parallel device streams never collide.
 */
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

/**
 * Manages ultra-low-latency raw H.264 video + binary control sockets via scrcpy-server 5.2
 * for a single Android device (zero FFmpeg re-encoding, <10ms GPU WebCodecs playback, <2ms touch).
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
    serverPath = null
  }) {
    super();
    this.adbExe = adbExe;
    this.serial = serial;
    this.preferredPort = port;
    this.port = port;
    this.isMaster = isMaster;
    this.maxSize = maxSize || (isMaster ? 960 : 480);
    this.maxFps = maxFps || (isMaster ? 60 : 30);
    this.bitRate = bitRate || (isMaster ? 5000000 : 1200000);
    this.serverPath = serverPath || ScrcpyDeviceStream.findServerBinary();
    this.scid = (Math.floor(Math.random() * 0x70000000) + 0x10000000).toString(16);

    this.srvProc = null;
    this.videoSock = null;
    this.controlSock = null;
    this.controlReady = false;
    this.stopped = false;
    this.packetCount = 0;

    this.width = 0;
    this.height = 0;
    this.codec = 'h264';
    this.lastConfigPacket = null;
    this.lastKeyframePacket = null;
    this.clipboardSeq = 1n;
    this.fault = null;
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
    } else if (text.includes('MediaCodec') && (text.includes('Exception') || text.includes('error'))) {
      this._reportFault('ENCODER_ERROR', 'Phone hardware video encoder rejected current resolution/bitrate. Try Lower FPS/Quality.');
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

    this.port = await findFreePort(this.preferredPort);

    // 1. Push scrcpy-server to device
    await this._runAdb(['-s', this.serial, 'push', this.serverPath, '/data/local/tmp/scrcpy-server.jar'], 10000);

    // 2. Setup clean ADB port forwarding
    await this._runAdb(['-s', this.serial, 'forward', '--remove', `tcp:${this.port}`]).catch(() => {});
    await this._runAdb(['-s', this.serial, 'forward', `tcp:${this.port}`, `localabstract:scrcpy_${this.scid}`]);

    if (this.stopped) return;

    // 3. Launch scrcpy-server with video + binary control socket + stream/frame metadata
    this.srvProc = spawn(this.adbExe, [
      '-s', this.serial, 'shell',
      'CLASSPATH=/data/local/tmp/scrcpy-server.jar',
      'app_process', '/', 'com.genymobile.scrcpy.Server', SCRCPY_SERVER_VERSION,
      `scid=${this.scid}`,
      'log_level=info',
      'video=true',
      'audio=false',
      'control=true',
      'cleanup=false',
      `max_size=${this.maxSize}`,
      `max_fps=${this.maxFps}`,
      `video_bit_rate=${this.bitRate}`,
      'video_codec=h264',
      'video_codec_options=i-frame-interval=1',
      'tunnel_forward=true',
      'send_device_meta=false',
      'send_stream_meta=true',
      'send_frame_meta=true',
      'send_dummy_byte=true'
    ], { windowsHide: true });

    this.srvProc.stdout.on('data', d => this._inspectServerLog(d));
    this.srvProc.stderr.on('data', d => this._inspectServerLog(d));
    this.srvProc.on('close', (code) => {
      if (!this.stopped) {
        this._fail(new Error(`scrcpy-server exited (${code})`));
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
        if (!gotData && attempts < 28) {
          setTimeout(() => {
            this._connectSockets(attempts + 1).then(resolve).catch(reject);
          }, 120);
        } else if (!gotData) {
          const err = new Error('Timed out waiting for scrcpy video stream');
          this._fail(err);
          reject(err);
        } else {
          this._fail(new Error('scrcpy video socket closed'));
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

    // Drain DeviceMessage responses (clipboard acks, etc.) so socket never stalls
    ctrl.on('data', () => {});

    ctrl.on('error', () => {
      this.controlReady = false;
    });

    ctrl.on('close', () => {
      this.controlReady = false;
      this.controlSock = null;
      if (!this.stopped && attempts < 5) {
        setTimeout(() => this._connectControlSocket(attempts + 1), 200);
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
    // Use SetClipboard + Paste for emojis, non-Latin text, or multi-line messages
    this.clipboardSeq += 1n;
    return this._writeControl(encodeSetClipboardPacket(str, { sequence: this.clipboardSeq, paste: true }));
  }

  setDisplayPower(on) {
    return this._writeControl(encodeSetDisplayPowerPacket(on));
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
