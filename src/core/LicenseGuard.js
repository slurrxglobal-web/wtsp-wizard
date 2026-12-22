import crypto from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { EventEmitter } from 'events';

const DEFAULT_CONTROL_URL =
  process.env.WTSP_CONTROL_URL ||
  'https://raw.githubusercontent.com/slurrxglobal-web/wtsp-wizard/main/control.json';

export class LicenseGuard extends EventEmitter {
  constructor(options = {}) {
    super();
    this.dataRoot = options.dataRoot || process.cwd();
    this.controlUrl = options.controlUrl || DEFAULT_CONTROL_URL;
    this.pollIntervalMs = options.pollIntervalMs || 60000;
    this.fetchFn = options.fetchFn || globalThis.fetch;
    this.stateFile = path.join(this.dataRoot, 'license-state.json');

    this.deviceId = options.deviceId || this._computeDeviceId();
    this.status = {
      locked: false,
      reason: '',
      deviceId: this.deviceId,
      lastCheckedAt: null,
      isAdminBypass: false
    };
    this.pollTimer = null;
  }

  _computeDeviceId() {
    const nets = os.networkInterfaces();
    const macs = [];
    for (const ifaceList of Object.values(nets)) {
      for (const iface of ifaceList || []) {
        if (!iface.internal && iface.mac && iface.mac !== '00:00:00:00:00:00') {
          macs.push(iface.mac);
        }
      }
    }
    macs.sort();
    const seed = [
      os.hostname(),
      os.platform(),
      os.arch(),
      os.cpus()?.[0]?.model || '',
      macs[0] || ''
    ].join('|');

    const hex = crypto.createHash('sha256').update(seed).digest('hex').slice(0, 8).toUpperCase();
    return `WW-${hex.slice(0, 4)}-${hex.slice(4, 8)}`;
  }

  _readSavedState() {
    try {
      if (fs.existsSync(this.stateFile)) {
        return JSON.parse(fs.readFileSync(this.stateFile, 'utf8'));
      }
    } catch {}
    return {};
  }

  _writeSavedState(patch) {
    try {
      fs.mkdirSync(this.dataRoot, { recursive: true });
      const merged = { ...this._readSavedState(), ...patch };
      fs.writeFileSync(this.stateFile, JSON.stringify(merged, null, 2));
    } catch {}
  }

  evaluateManifest(manifest, now = Date.now()) {
    if (!manifest || typeof manifest !== 'object') {
      throw new Error('Invalid control manifest');
    }

    const adminList = Array.isArray(manifest.adminBypassDevices) ? manifest.adminBypassDevices : [];
    const blockedList = Array.isArray(manifest.blockedDevices) ? manifest.blockedDevices : [];
    const lockMsg = String(manifest.lockMessage || 'Access suspended by administrator.');
    const graceMin = Number.isFinite(Number(manifest.offlineGraceMinutes))
      ? Math.max(1, Number(manifest.offlineGraceMinutes))
      : 1440;

    const isAdmin = adminList.includes(this.deviceId);
    let locked = false;
    let reason = '';

    if (!isAdmin) {
      if (manifest.globalEnabled === false) {
        locked = true;
        reason = lockMsg;
      } else if (blockedList.includes(this.deviceId)) {
        locked = true;
        reason = lockMsg;
      }
    }

    this._writeSavedState({
      lastVerifiedAt: now,
      lastLocked: locked,
      lastReason: reason,
      offlineGraceMinutes: graceMin
    });

    this.status = {
      locked,
      reason,
      deviceId: this.deviceId,
      lastCheckedAt: now,
      isAdminBypass: isAdmin
    };
    this.emit('status', this.status);
    return this.status;
  }

  async checkNow(now = Date.now()) {
    try {
      const separator = this.controlUrl.includes('?') ? '&' : '?';
      const url = `${this.controlUrl}${separator}_t=${now}`;
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 6000);
      const res = await this.fetchFn(url, {
        cache: 'no-store',
        signal: controller.signal
      });
      clearTimeout(timer);

      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const manifest = await res.json();
      return this.evaluateManifest(manifest, now);
    } catch {
      const saved = this._readSavedState();
      const graceMs = (saved.offlineGraceMinutes || 1440) * 60 * 1000;

      if (saved.lastLocked) {
        this.status = {
          locked: true,
          reason: saved.lastReason || 'Access suspended by administrator.',
          deviceId: this.deviceId,
          lastCheckedAt: now,
          isAdminBypass: false
        };
      } else if (saved.lastVerifiedAt && (now - saved.lastVerifiedAt) > graceMs) {
        this.status = {
          locked: true,
          reason: 'Offline verification grace expired. Connect to the internet and retry.',
          deviceId: this.deviceId,
          lastCheckedAt: now,
          isAdminBypass: false
        };
      } else {
        // First run offline or within grace window: allow, or initialize first-seen timestamp
        if (!saved.lastVerifiedAt) {
          this._writeSavedState({ lastVerifiedAt: now, offlineGraceMinutes: 1440 });
        }
        this.status = {
          locked: false,
          reason: '',
          deviceId: this.deviceId,
          lastCheckedAt: now,
          isAdminBypass: false
        };
      }
      this.emit('status', this.status);
      return this.status;
    }
  }

  startPolling() {
    if (this.pollTimer) return;
    this.checkNow().catch(() => {});
    this.pollTimer = setInterval(() => {
      this.checkNow().catch(() => {});
    }, this.pollIntervalMs);
  }

  stopPolling() {
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
  }

  getStatus() {
    return this.status;
  }
}
