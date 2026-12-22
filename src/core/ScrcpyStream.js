import { spawn } from 'child_process';
import net from 'net';
import fs from 'fs';
import { EventEmitter } from 'events';

const DEFAULT_SCRCPY_SERVER_PATHS = [
  'C:\\scrcpy\\scrcpy-server',
  'C:\\Program Files\\scrcpy\\scrcpy-server'
];

const JPEG_SOI = Buffer.from([0xFF, 0xD8]);
const JPEG_EOI = Buffer.from([0xFF, 0xD9]);
const NAL_START = Buffer.from([0x00, 0x00, 0x00, 0x01]);
const CODEC_H264 = Buffer.from('h264');

/**
 * Manages hardware-accelerated H.264 live video streaming via scrcpy-server + FFmpeg
 * for a single Android device, emitting decoded JPEG frames at ~15-20 FPS.
 */
export class ScrcpyDeviceStream extends EventEmitter {
  constructor({ adbExe, serial, port, isMaster = false, serverPath = null }) {
    super();
    this.adbExe = adbExe;
    this.serial = serial;
    this.port = port;
    this.isMaster = isMaster;
    this.serverPath = serverPath || ScrcpyDeviceStream.findServerBinary();
    this.scid = (Math.floor(Math.random() * 0x70000000) + 0x10000000).toString(16);

    this.srvProc = null;
    this.ffProc = null;
    this.sock = null;
    this.stopped = false;
    this.frameCount = 0;
  }

  static findServerBinary() {
    for (const p of DEFAULT_SCRCPY_SERVER_PATHS) {
      if (fs.existsSync(p)) return p;
    }
    return null;
  }

  _runAdb(args, timeoutMs = 5000) {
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
        else reject(new Error(Buffer.concat(err).toString('utf8') || `ADB exit ${code}`));
      });
    });
  }

  async start() {
    if (!this.serverPath || !fs.existsSync(this.serverPath)) {
      throw new Error('scrcpy-server binary not found');
    }

    // 1. Push scrcpy-server to device
    await this._runAdb(['-s', this.serial, 'push', this.serverPath, '/data/local/tmp/scrcpy-server.jar'], 8000);

    // 2. Setup clean ADB port forwarding
    await this._runAdb(['-s', this.serial, 'forward', '--remove', `tcp:${this.port}`]).catch(() => {});
    await this._runAdb(['-s', this.serial, 'forward', `tcp:${this.port}`, `localabstract:scrcpy_${this.scid}`]);

    if (this.stopped) return;

    // 3. Start FFmpeg low-latency H.264 -> MJPEG decoder
    const quality = this.isMaster ? '2' : '5';
    this.ffProc = spawn('ffmpeg', [
      '-hide_banner', '-loglevel', 'error',
      '-threads', '1',
      '-f', 'h264', '-probesize', '16384', '-analyzeduration', '50000', '-i', 'pipe:0',
      '-threads', '1',
      '-f', 'image2pipe', '-vcodec', 'mjpeg', '-q:v', quality, '-flush_packets', '1', 'pipe:1'
    ], { windowsHide: true });

    this.ffProc.stdin.on('error', () => {});
    this.ffProc.on('error', (err) => this._fail(err));

    let jpegBuf = Buffer.alloc(0);
    this.ffProc.stdout.on('data', (chunk) => {
      if (this.stopped) return;
      jpegBuf = Buffer.concat([jpegBuf, chunk]);
      while (true) {
        const start = jpegBuf.indexOf(JPEG_SOI);
        if (start === -1) break;
        const end = jpegBuf.indexOf(JPEG_EOI, start + 2);
        if (end === -1) break;
        const frame = Buffer.from(jpegBuf.subarray(start, end + 2));
        jpegBuf = jpegBuf.subarray(end + 2);
        this.frameCount++;
        this.emit('frame_binary', frame);
      }
      // Safety cap against unbounded buffer growth
      if (jpegBuf.length > 2 * 1024 * 1024) {
        jpegBuf = Buffer.alloc(0);
      }
    });

    // 4. Launch scrcpy-server on device (Master: 1080p @ 60fps; Slaves: 540p @ 15fps)
    const maxSize = this.isMaster ? '1080' : '540';
    const maxFps = this.isMaster ? '60' : '15';
    const bitRate = this.isMaster ? '6000000' : '1000000';

    this.srvProc = spawn(this.adbExe, [
      '-s', this.serial, 'shell',
      'CLASSPATH=/data/local/tmp/scrcpy-server.jar',
      'app_process', '/', 'com.genymobile.scrcpy.Server', '5.2',
      `scid=${this.scid}`,
      'log_level=info',
      'audio=false',
      'control=false',
      'cleanup=false',
      `max_size=${maxSize}`,
      `max_fps=${maxFps}`,
      `video_bit_rate=${bitRate}`,
      'tunnel_forward=true',
      'send_device_meta=false',
      'send_frame_meta=false',
      'send_dummy_byte=false'
    ], { windowsHide: true });

    this.srvProc.on('close', (code) => {
      if (!this.stopped) {
        this._fail(new Error(`scrcpy-server exited (${code})`));
      }
    });

    // 5. Connect TCP socket with retry until server binds localabstract socket
    await this._connectTcpWithRetry();
  }

  _connectTcpWithRetry(attempts = 0) {
    return new Promise((resolve, reject) => {
      if (this.stopped) return resolve();

      const sock = net.connect(this.port, '127.0.0.1');
      let gotData = false;
      let synced = false;
      let initBuf = Buffer.alloc(0);

      sock.on('data', (d) => {
        if (this.stopped) return;
        gotData = true;
        if (!synced) {
          initBuf = Buffer.concat([initBuf, d]);
          if (initBuf.length < 20) return;

          let sliceOffset = 0;
          if (initBuf.subarray(0, 4).equals(CODEC_H264)) {
            const nalIdx = initBuf.indexOf(NAL_START, 12);
            if (nalIdx === -1) {
              if (initBuf.length > 512) {
                this._fail(new Error('Could not locate H264 NAL start'));
                return;
              }
              return;
            }
            sliceOffset = nalIdx;
          }
          synced = true;
          const payload = initBuf.subarray(sliceOffset);
          initBuf = Buffer.alloc(0);
          if (this.ffProc && this.ffProc.stdin.writable) {
            this.ffProc.stdin.write(payload);
          }
          resolve();
          return;
        }
        if (this.ffProc && this.ffProc.stdin.writable) {
          this.ffProc.stdin.write(d);
        }
      });

      sock.on('error', () => {});
      sock.on('close', () => {
        if (this.stopped) return;
        if (!gotData && attempts < 20) {
          setTimeout(() => {
            this._connectTcpWithRetry(attempts + 1).then(resolve).catch(reject);
          }, 150);
        } else if (!gotData) {
          const err = new Error('Timed out waiting for scrcpy video stream');
          this._fail(err);
          reject(err);
        } else {
          this._fail(new Error('scrcpy TCP socket closed'));
        }
      });

      this.sock = sock;
    });
  }

  _fail(err) {
    if (this.stopped) return;
    this.stop();
    this.emit('error', err);
  }

  stop() {
    if (this.stopped) return;
    this.stopped = true;
    try { if (this.sock) this.sock.destroy(); } catch {}
    try { if (this.ffProc) this.ffProc.kill(); } catch {}
    try { if (this.srvProc) this.srvProc.kill(); } catch {}
    this._runAdb(['-s', this.serial, 'forward', '--remove', `tcp:${this.port}`]).catch(() => {});
  }
}
