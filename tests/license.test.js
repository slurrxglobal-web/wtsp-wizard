import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { LicenseGuard } from '../src/core/LicenseGuard.js';

function makeTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'wtsp-lic-'));
}

test('LicenseGuard computes deterministic Device ID in WW-XXXX-XXXX format', () => {
  const dir = makeTempDir();
  try {
    const g1 = new LicenseGuard({ dataRoot: dir });
    const g2 = new LicenseGuard({ dataRoot: dir });
    assert.match(g1.deviceId, /^WW-[A-F0-9]{4}-[A-F0-9]{4}$/);
    assert.equal(g1.deviceId, g2.deviceId);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('LicenseGuard locks blocked device, enforces global kill-switch, and allows admin bypass', async () => {
  const dir = makeTempDir();
  try {
    let manifest = {
      globalEnabled: true,
      lockMessage: 'Suspended by admin',
      adminBypassDevices: ['WW-ADMIN-0001'],
      blockedDevices: ['WW-FRIEND-002'],
      offlineGraceMinutes: 60
    };

    const mockFetch = async () => ({
      ok: true,
      json: async () => manifest
    });

    const friend = new LicenseGuard({ dataRoot: dir, deviceId: 'WW-FRIEND-002', fetchFn: mockFetch });
    const owner = new LicenseGuard({ dataRoot: dir, deviceId: 'WW-ADMIN-0001', fetchFn: mockFetch });
    const normal = new LicenseGuard({ dataRoot: dir, deviceId: 'WW-NORMAL-03', fetchFn: mockFetch });

    // Friend is blocked, owner and normal user are unlocked
    assert.equal((await friend.checkNow(1000)).locked, true);
    assert.equal((await owner.checkNow(1000)).locked, false);
    assert.equal((await normal.checkNow(1000)).locked, false);

    // Global kill-switch locks normal user too, while admin bypass stays unlocked
    manifest = { ...manifest, globalEnabled: false, lockMessage: 'Global shutdown active' };
    const normalLocked = await normal.checkNow(2000);
    assert.equal(normalLocked.locked, true);
    assert.equal(normalLocked.reason, 'Global shutdown active');
    assert.equal((await owner.checkNow(2000)).locked, false);

    // Re-enabling unlocks normal user
    manifest = { ...manifest, globalEnabled: true };
    assert.equal((await normal.checkNow(3000)).locked, false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('LicenseGuard enforces persisted lock and offline grace expiration when offline', async () => {
  const dir = makeTempDir();
  try {
    let online = true;
    let manifest = {
      globalEnabled: true,
      lockMessage: 'Locked remotely',
      adminBypassDevices: [],
      blockedDevices: [],
      offlineGraceMinutes: 10
    };

    const guard = new LicenseGuard({
      dataRoot: dir,
      deviceId: 'WW-TEST-1111',
      fetchFn: async () => {
        if (!online) throw new Error('Network unreachable');
        return { ok: true, json: async () => manifest };
      }
    });

    const t0 = 1_000_000;
    assert.equal((await guard.checkNow(t0)).locked, false);

    // Within 10 minute offline grace -> stays unlocked
    online = false;
    assert.equal((await guard.checkNow(t0 + 5 * 60_000)).locked, false);

    // Past 10 minute offline grace -> locks until online check succeeds
    const expired = await guard.checkNow(t0 + 15 * 60_000);
    assert.equal(expired.locked, true);
    assert.match(expired.reason, /Offline verification grace expired/i);

    // If remotely locked while online, stays locked even if friend immediately disconnects Wi-Fi
    online = true;
    manifest.blockedDevices = ['WW-TEST-1111'];
    assert.equal((await guard.checkNow(t0 + 16 * 60_000)).locked, true);
    online = false;
    assert.equal((await guard.checkNow(t0 + 17 * 60_000)).locked, true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
