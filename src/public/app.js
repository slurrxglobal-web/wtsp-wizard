// Wtsp Wizard v2.0 — Native H.264 GPU WebCodecs & Scrcpy Binary Control Client
const socket = (typeof window.io === 'function')
  ? window.io({ transports: ['websocket'] })
  : { on: () => {}, emit: () => {} };

// ── State ────────────────────────────────────────────────────────────────────
let adbDevices = new Map(); // serial -> device metadata
let selectedSerials = new Set(); // checked serials for mirrored control
let userTouchedSelection = false;
let activeFilter = 'all'; // 'all' | 'usb' | 'tcp'
let adbDisplayOrder = JSON.parse(localStorage.getItem('wtsp_adb_order') || '[]');
let masterAdbSerial = null;
let isFollowMouseEnabled = true;
let isPhysicalScreenOff = false;
let draggedId = null;

const lastAdbScreenshots = new Map(); // serial -> dataUrl (snapshot fallback)
const videoRenderers = new Map(); // serial -> ScrcpyVideoRenderer

let mouseRafPending = false;
let targetCursorX = 0;
let targetCursorY = 0;

function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

// ── DOM Elements ─────────────────────────────────────────────────────────────
const totalUnitsCountEl = document.getElementById('totalUnitsCount');
const activeUnitsCountEl = document.getElementById('activeUnitsCount');
const activeFilterCountEl = document.getElementById('activeFilterCount');
const selectedCountBadgeEl = document.getElementById('selectedCountBadge');
const fleetStatusTextEl = document.getElementById('fleetStatusText');
const phoneFarmGridEl = document.getElementById('phoneFarmGrid');
const feedStreamEl = document.getElementById('feedStream');
const networkStatusBadgeEl = document.getElementById('networkStatusBadge');

const appVersionTagEl = document.getElementById('appVersionTag');
const deviceIdBadgeEl = document.getElementById('deviceIdBadge');
const deviceIdTextEl = document.getElementById('deviceIdText');
const licenseLockOverlayEl = document.getElementById('licenseLockOverlay');
const licenseLockMessageEl = document.getElementById('licenseLockMessage');
const lockDeviceIdCodeEl = document.getElementById('lockDeviceIdCode');
const retryLicenseBtn = document.getElementById('retryLicenseBtn');
const windowControlsEl = document.getElementById('windowControls');
const winMinBtn = document.getElementById('winMinBtn');
const winMaxBtn = document.getElementById('winMaxBtn');
const winCloseBtn = document.getElementById('winCloseBtn');
const checkUpdatesBtn = document.getElementById('checkUpdatesBtn');
const updateBtnLabelEl = document.getElementById('updateBtnLabel');
const updateBannerEl = document.getElementById('updateBanner');
const updateBannerTextEl = document.getElementById('updateBannerText');
const downloadUpdateBtn = document.getElementById('downloadUpdateBtn');
const installUpdateBtn = document.getElementById('installUpdateBtn');
const dismissUpdateBtn = document.getElementById('dismissUpdateBtn');
const diagBannerEl = document.getElementById('diagBanner');
const diagBannerTextEl = document.getElementById('diagBannerText');
const dismissDiagBtn = document.getElementById('dismissDiagBtn');

const scanAdbBtn = document.getElementById('scanAdbBtn');
const refreshFleetBtn = document.getElementById('refreshFleetBtn');
const wakeAdbBtn = document.getElementById('wakeAdbBtn');
const screenPowerBtn = document.getElementById('screenPowerBtn');
const screenPowerLabelEl = document.getElementById('screenPowerLabel');
const homeAdbBtn = document.getElementById('homeAdbBtn');
const launchWaBtn = document.getElementById('launchWaBtn');
const installApkBtn = document.getElementById('installApkBtn');
const pushFileBtn = document.getElementById('pushFileBtn');
const openSettingsBtn = document.getElementById('openSettingsBtn');
const faultCheckBtn = document.getElementById('faultCheckBtn');
const openMasterStudioBtn = document.getElementById('openMasterStudioBtn');
const toggleFollowMouseBtn = document.getElementById('toggleFollowMouseBtn');
const modalFollowMouseBtn = document.getElementById('modalFollowMouseBtn');
const modalRefreshBtn = document.getElementById('modalRefreshBtn');
const modalRotateBtn = document.getElementById('modalRotateBtn');

const selectAllBtn = document.getElementById('selectAllBtn');
const deselectAllBtn = document.getElementById('deselectAllBtn');
const cardSizeSliderEl = document.getElementById('cardSizeSlider');

const quickTypeInputEl = document.getElementById('quickTypeInput');
const quickTypeSendBtn = document.getElementById('quickTypeSendBtn');
const quickTypeEnterBtn = document.getElementById('quickTypeEnterBtn');
const modalQuickInputEl = document.getElementById('modalQuickInput');
const modalQuickSendBtn = document.getElementById('modalQuickSendBtn');
const modalQuickEnterBtn = document.getElementById('modalQuickEnterBtn');

const targetRecipientInput = document.getElementById('targetRecipient');
const broadcastMessageInput = document.getElementById('broadcastMessage');
const fireBroadcastBtn = document.getElementById('fireBroadcastBtn');
const minJitterInput = document.getElementById('minJitter');
const maxJitterInput = document.getElementById('maxJitter');

const barReplyInputEl = document.getElementById('barReplyInput');
const barReplyBtn = document.getElementById('barReplyBtn');
const barForwardInputEl = document.getElementById('barForwardInput');
const barForwardBtn = document.getElementById('barForwardBtn');
const abortWaActionBtn = document.getElementById('abortWaActionBtn');

const waMenuAnchorEl = document.getElementById('waMenuAnchor');
const waContextMenuEl = document.getElementById('waContextMenu');
const waCtxScopeTextEl = document.getElementById('waCtxScopeText');
const waCtxModeToggleBtn = document.getElementById('waCtxModeToggleBtn');
const waCtxInlineFormEl = document.getElementById('waCtxInlineForm');
const waCtxInlineInputEl = document.getElementById('waCtxInlineInput');
const waCtxInlineGoBtn = document.getElementById('waCtxInlineGoBtn');

// Native Dialogs
const masterStudioModalEl = document.getElementById('masterStudioModal');
const closeMasterStudioBtn = document.getElementById('closeMasterStudioBtn');
const masterFocusTitleEl = document.getElementById('masterFocusTitle');
const masterStudioViewportEl = document.getElementById('masterStudioViewport');
const masterStudioCanvasEl = document.getElementById('masterStudioCanvas');
const masterStudioScreenEl = document.getElementById('masterStudioScreen');
const masterStudioPlaceholderEl = document.getElementById('masterStudioPlaceholder');
const masterTouchRingEl = document.getElementById('masterTouchRing');

const mirrorSettingsDialogEl = document.getElementById('mirrorSettingsDialog');
const closeSettingsDialogBtn = document.getElementById('closeSettingsDialogBtn');
const masterResSliderEl = document.getElementById('masterResSlider');
const masterFpsSliderEl = document.getElementById('masterFpsSlider');
const slaveResSliderEl = document.getElementById('slaveResSlider');
const slaveFpsSliderEl = document.getElementById('slaveFpsSlider');
const masterResValEl = document.getElementById('masterResVal');
const masterFpsValEl = document.getElementById('masterFpsVal');
const slaveResValEl = document.getElementById('slaveResVal');
const slaveFpsValEl = document.getElementById('slaveFpsVal');
const wifiIpInputEl = document.getElementById('wifiIpInput');
const connectWifiBtn = document.getElementById('connectWifiBtn');
const applyStreamSettingsBtn = document.getElementById('applyStreamSettingsBtn');

const faultDialogEl = document.getElementById('faultDialog');
const closeFaultDialogBtn = document.getElementById('closeFaultDialogBtn');
const faultReportBodyEl = document.getElementById('faultReportBody');
const reRunFaultBtn = document.getElementById('reRunFaultBtn');

// ── 0. Desktop IPC (Window Controls, License Guard, Auto-Updater, File Picker) ─
function applyLicenseStatus(status) {
  if (!status) return;
  if (status.deviceId) {
    if (deviceIdBadgeEl && deviceIdTextEl) {
      deviceIdBadgeEl.style.display = 'inline-flex';
      deviceIdTextEl.textContent = `ID: ${status.deviceId}`;
    }
    if (lockDeviceIdCodeEl) lockDeviceIdCodeEl.textContent = status.deviceId;
  }

  if (licenseLockOverlayEl) {
    if (status.locked) {
      if (licenseLockMessageEl) {
        licenseLockMessageEl.textContent = status.reason || 'Access suspended by administrator.';
      }
      licenseLockOverlayEl.style.display = 'flex';
    } else {
      licenseLockOverlayEl.style.display = 'none';
    }
  }
}

if (window.desktopAPI && window.desktopAPI.isDesktop) {
  window.desktopAPI.getAppVersion().then(ver => {
    if (appVersionTagEl && ver) appVersionTagEl.textContent = `v${ver}`;
  }).catch(() => {});

  if (window.desktopAPI.getLicenseStatus) {
    window.desktopAPI.getLicenseStatus().then(applyLicenseStatus).catch(() => {});
  }
  if (window.desktopAPI.onLicenseStatus) {
    window.desktopAPI.onLicenseStatus(applyLicenseStatus);
  }
  if (retryLicenseBtn && window.desktopAPI.recheckLicense) {
    retryLicenseBtn.addEventListener('click', async () => {
      retryLicenseBtn.disabled = true;
      retryLicenseBtn.textContent = 'Checking...';
      try {
        const res = await window.desktopAPI.recheckLicense();
        applyLicenseStatus(res);
      } finally {
        retryLicenseBtn.disabled = false;
        retryLicenseBtn.textContent = 'Retry Verification';
      }
    });
  }
  if (deviceIdBadgeEl) {
    deviceIdBadgeEl.addEventListener('click', () => {
      const idText = (deviceIdTextEl?.textContent || '').replace(/^ID:\s*/, '').trim();
      if (idText && navigator.clipboard) {
        navigator.clipboard.writeText(idText).catch(() => {});
        logFeed(`Copied Device ID (${idText}) to clipboard.`);
      }
    });
  }

  if (winMinBtn) winMinBtn.addEventListener('click', () => window.desktopAPI.windowControl('minimize'));
  if (winMaxBtn) winMaxBtn.addEventListener('click', () => window.desktopAPI.windowControl('maximize'));
  if (winCloseBtn) winCloseBtn.addEventListener('click', () => window.desktopAPI.windowControl('close'));

  if (checkUpdatesBtn) checkUpdatesBtn.addEventListener('click', () => window.desktopAPI.checkForUpdates());
  if (downloadUpdateBtn) {
    downloadUpdateBtn.addEventListener('click', () => {
      downloadUpdateBtn.disabled = true;
      window.desktopAPI.downloadUpdate();
    });
  }
  if (installUpdateBtn) installUpdateBtn.addEventListener('click', () => window.desktopAPI.installUpdate());
  if (dismissUpdateBtn && updateBannerEl) dismissUpdateBtn.addEventListener('click', () => { updateBannerEl.style.display = 'none'; });

  window.desktopAPI.onUpdateStatus((status) => {
    if (!updateBannerEl || !updateBannerTextEl) return;
    updateBannerTextEl.textContent = status.message || '';
    if (updateBtnLabelEl) updateBtnLabelEl.textContent = status.state === 'checking' ? 'Checking...' : 'Check Updates';

    if (status.state === 'available') {
      updateBannerEl.style.display = 'flex';
      if (downloadUpdateBtn) { downloadUpdateBtn.style.display = 'inline-flex'; downloadUpdateBtn.disabled = false; }
      if (installUpdateBtn) installUpdateBtn.style.display = 'none';
    } else if (status.state === 'downloading') {
      updateBannerEl.style.display = 'flex';
      if (downloadUpdateBtn) downloadUpdateBtn.style.display = 'none';
    } else if (status.state === 'downloaded') {
      updateBannerEl.style.display = 'flex';
      if (downloadUpdateBtn) downloadUpdateBtn.style.display = 'none';
      if (installUpdateBtn) installUpdateBtn.style.display = 'inline-flex';
    } else if (status.state === 'not-available' || status.state === 'error') {
      logFeed(status.message);
      if (status.state === 'error') {
        updateBannerEl.style.display = 'flex';
        if (downloadUpdateBtn) downloadUpdateBtn.style.display = 'none';
        if (installUpdateBtn) installUpdateBtn.style.display = 'none';
      }
    }
  });
} else {
  if (windowControlsEl) windowControlsEl.style.display = 'none';
  if (checkUpdatesBtn) checkUpdatesBtn.style.display = 'none';
}

if (dismissDiagBtn && diagBannerEl) {
  dismissDiagBtn.addEventListener('click', () => { diagBannerEl.style.display = 'none'; });
}

// ── 1. Native Sliders & Dialog Light-Dismiss Setup ───────────────────────────
function syncSliderCss(slider, labelEl, formatter) {
  if (!slider) return;
  const apply = () => {
    slider.style.setProperty('--attr-min', slider.min || 0);
    slider.style.setProperty('--attr-max', slider.max || 100);
    slider.style.setProperty('--control-value', slider.value);
    if (labelEl && formatter) labelEl.textContent = formatter(slider.value);
  };
  apply();
  slider.addEventListener('input', apply);
  return apply;
}

if (!('closedBy' in HTMLDialogElement.prototype)) {
  for (const dlg of document.querySelectorAll('dialog[closedby="any"]')) {
    let pressedOutside = false;
    const isOutside = (e) => {
      const r = dlg.getBoundingClientRect();
      return e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom;
    };
    dlg.addEventListener('pointerdown', (e) => { pressedOutside = isOutside(e); });
    dlg.addEventListener('pointerup', (e) => { if (pressedOutside && isOutside(e)) dlg.close(); });
  }
}

syncSliderCss(cardSizeSliderEl);
if (cardSizeSliderEl) {
  const savedZoom = localStorage.getItem('wtsp_card_width');
  if (savedZoom) {
    cardSizeSliderEl.value = savedZoom;
    cardSizeSliderEl.dispatchEvent(new Event('input'));
  }
  document.documentElement.style.setProperty('--card-min-width', `${cardSizeSliderEl.value}px`);
  cardSizeSliderEl.addEventListener('input', () => {
    document.documentElement.style.setProperty('--card-min-width', `${cardSizeSliderEl.value}px`);
    localStorage.setItem('wtsp_card_width', cardSizeSliderEl.value);
  });
}

const syncMasterResSlider = syncSliderCss(masterResSliderEl, masterResValEl, v => `${v}p`);
const syncMasterFpsSlider = syncSliderCss(masterFpsSliderEl, masterFpsValEl, v => `${v} FPS`);
const syncSlaveResSlider = syncSliderCss(slaveResSliderEl, slaveResValEl, v => `${v}p`);
const syncSlaveFpsSlider = syncSliderCss(slaveFpsSliderEl, slaveFpsValEl, v => `${v} FPS`);

// ── 2. Hardware GPU WebCodecs H.264 Stream Renderer ──────────────────────────
function extractAvcCodecFromAnnexB(bytes) {
  if (!bytes || bytes.length < 7) return 'avc1.42E01E';
  for (let i = 0; i < bytes.length - 6; i++) {
    let startLen = 0;
    if (bytes[i] === 0 && bytes[i + 1] === 0 && bytes[i + 2] === 1) startLen = 3;
    else if (bytes[i] === 0 && bytes[i + 1] === 0 && bytes[i + 2] === 0 && bytes[i + 3] === 1) startLen = 4;

    if (startLen > 0) {
      const nalIdx = i + startLen;
      const nalType = bytes[nalIdx] & 0x1f;
      if (nalType === 7 && nalIdx + 3 < bytes.length) {
        const toHex = (n) => n.toString(16).padStart(2, '0').toUpperCase();
        return `avc1.${toHex(bytes[nalIdx + 1])}${toHex(bytes[nalIdx + 2])}${toHex(bytes[nalIdx + 3])}`;
      }
      i = nalIdx;
    }
  }
  return 'avc1.42E01E';
}

function concatUint8(a, b) {
  const out = new Uint8Array(a.length + b.length);
  out.set(a, 0);
  out.set(b, a.length);
  return out;
}

class ScrcpyVideoRenderer {
  constructor(serial) {
    this.serial = serial;
    this.codecStr = 'avc1.42E01E';
    this.configPacket = null;
    this.decoder = null;
    this.needsKeyframe = true;
    this.hwAccel = 'prefer-hardware';
    this.width = 0;
    this.height = 0;
  }

  _ensureDecoder() {
    if (typeof VideoDecoder === 'undefined') return null;
    if (this.decoder && this.decoder.state !== 'closed') return this.decoder;

    this.decoder = new VideoDecoder({
      output: (frame) => this._renderFrame(frame),
      error: (err) => {
        // Retry once with software fallback if hardware decoder rejected profile
        if (this.hwAccel === 'prefer-hardware') {
          this.hwAccel = 'no-preference';
        }
        this.destroy();
        this.needsKeyframe = true;
        console.warn(`[WebCodecs ${this.serial}] reset after error:`, err?.message || err);
      }
    });
    return this.decoder;
  }

  _renderFrame(frame) {
    try {
      const fw = frame.displayWidth || frame.codedWidth;
      const fh = frame.displayHeight || frame.codedHeight;
      this.width = fw;
      this.height = fh;

      const dev = adbDevices.get(this.serial);
      if (dev && fw && fh) dev.resolution = { width: fw, height: fh };

      const canvas = document.getElementById(`adb-canvas-${this.serial}`);
      const img = document.getElementById(`adb-screen-${this.serial}`);
      const placeholder = document.getElementById(`adb-placeholder-${this.serial}`);
      if (canvas) {
        // Cap grid card backing resolution to 420px wide for zero-lag 60fps composition across 20 phones
        const gridW = Math.min(fw, 420);
        const gridH = Math.max(1, Math.round(fh * (gridW / fw)));
        if (canvas.width !== gridW || canvas.height !== gridH) {
          canvas.width = gridW;
          canvas.height = gridH;
        }
        const ctx = canvas.getContext('2d', { alpha: false, desynchronized: true });
        ctx.drawImage(frame, 0, 0, gridW, gridH);
        if (canvas.style.display !== 'block') canvas.style.display = 'block';
        if (img && img.style.display !== 'none') img.style.display = 'none';
        if (placeholder && placeholder.style.display !== 'none') placeholder.style.display = 'none';
      }

      if (this.serial === masterAdbSerial && masterStudioModalEl?.open && masterStudioCanvasEl) {
        if (masterStudioCanvasEl.width !== fw || masterStudioCanvasEl.height !== fh) {
          masterStudioCanvasEl.width = fw;
          masterStudioCanvasEl.height = fh;
        }
        const mctx = masterStudioCanvasEl.getContext('2d', { alpha: false, desynchronized: true });
        mctx.drawImage(frame, 0, 0, fw, fh);
        if (masterStudioCanvasEl.style.display !== 'block') masterStudioCanvasEl.style.display = 'block';
        if (masterStudioScreenEl && masterStudioScreenEl.style.display !== 'none') masterStudioScreenEl.style.display = 'none';
        if (masterStudioPlaceholderEl && masterStudioPlaceholderEl.style.display !== 'none') masterStudioPlaceholderEl.style.display = 'none';
      }
    } finally {
      frame.close();
    }
  }

  pushPacket({ codec, isConfig, isKeyFrame, pts, data }) {
    const bytes = data instanceof Uint8Array
      ? data
      : (ArrayBuffer.isView(data) ? new Uint8Array(data.buffer, data.byteOffset, data.byteLength) : new Uint8Array(data));
    if (bytes.length === 0) return;

    const dec = this._ensureDecoder();
    if (!dec) return;

    if (codec === 'vp8' || codec === 'vp9') {
      if (dec.state === 'unconfigured' || this.codecStr !== codec) {
        this.codecStr = codec;
        dec.configure({ codec: codec === 'vp9' ? 'vp09.00.10.08' : 'vp8', optimizeForLatency: true });
      }
      if (isConfig) return;
      if (!isKeyFrame && dec.decodeQueueSize > 3) {
        this.needsKeyframe = true;
        return;
      }
      if (isKeyFrame) this.needsKeyframe = false;
      else if (this.needsKeyframe) return;
      try {
        dec.decode(new EncodedVideoChunk({
          type: isKeyFrame ? 'key' : 'delta',
          timestamp: Number.isFinite(pts) ? pts : Math.round(performance.now() * 1000),
          data: bytes
        }));
      } catch {
        this.needsKeyframe = true;
      }
      return;
    }

    if (isConfig) {
      this.configPacket = bytes;
      const nextCodec = extractAvcCodecFromAnnexB(bytes);
      if (dec.state === 'unconfigured' || nextCodec !== this.codecStr) {
        this.codecStr = nextCodec;
        dec.configure({
          codec: this.codecStr,
          hardwareAcceleration: this.hwAccel,
          optimizeForLatency: true
        });
      }
      this.needsKeyframe = true;
      return;
    }

    if (dec.state === 'unconfigured') {
      dec.configure({
        codec: this.codecStr,
        hardwareAcceleration: this.hwAccel,
        optimizeForLatency: true
      });
    }

    if (this.needsKeyframe && !isKeyFrame) return;

    // Never let decode queue build lag; drop delta frames cleanly until next IDR
    if (!isKeyFrame && dec.decodeQueueSize > 3) {
      this.needsKeyframe = true;
      return;
    }

    let payload = bytes;
    if (isKeyFrame) {
      if (this.configPacket) {
        payload = concatUint8(this.configPacket, bytes);
      }
      this.needsKeyframe = false;
    }

    try {
      dec.decode(new EncodedVideoChunk({
        type: isKeyFrame ? 'key' : 'delta',
        timestamp: Number.isFinite(pts) ? pts : Math.round(performance.now() * 1000),
        data: payload
      }));
    } catch {
      this.needsKeyframe = true;
    }
  }

  destroy() {
    if (this.decoder) {
      try {
        if (this.decoder.state !== 'closed') this.decoder.close();
      } catch {}
      this.decoder = null;
    }
  }
}

function getOrCreateRenderer(serial) {
  let renderer = videoRenderers.get(serial);
  if (!renderer) {
    renderer = new ScrcpyVideoRenderer(serial);
    videoRenderers.set(serial, renderer);
  }
  return renderer;
}

// ── 3. Coordinate Math & Target Selection Helpers ────────────────────────────
function calculateAccurateCoordinates(event, containerEl, mediaEl, nativeWidth = 1080, nativeHeight = 1920) {
  const targetRect = (mediaEl && mediaEl.style.display !== 'none' && mediaEl.offsetWidth > 0)
    ? mediaEl.getBoundingClientRect()
    : containerEl.getBoundingClientRect();

  const cWidth = targetRect.width;
  const cHeight = targetRect.height;
  if (cWidth <= 0 || cHeight <= 0) return { xPct: 50, yPct: 50 };

  const nativeAspect = nativeWidth / nativeHeight;
  const containerAspect = cWidth / cHeight;
  let renderedW, renderedH, padX = 0, padY = 0;

  if (containerAspect > nativeAspect) {
    renderedH = cHeight;
    renderedW = cHeight * nativeAspect;
    padX = (cWidth - renderedW) / 2;
  } else {
    renderedW = cWidth;
    renderedH = cWidth / nativeAspect;
    padY = (cHeight - renderedH) / 2;
  }

  const rawX = event.clientX - targetRect.left - padX;
  const rawY = event.clientY - targetRect.top - padY;

  return {
    xPct: Math.max(0, Math.min(100, (rawX / renderedW) * 100)),
    yPct: Math.max(0, Math.min(100, (rawY / renderedH) * 100))
  };
}

function getActiveAndroidMediaEl(serial) {
  const canvas = document.getElementById(`adb-canvas-${serial}`);
  if (canvas && canvas.style.display !== 'none' && canvas.offsetWidth > 0) return canvas;
  return document.getElementById(`adb-screen-${serial}`);
}

function getActiveMasterMediaEl() {
  if (masterStudioCanvasEl && masterStudioCanvasEl.style.display !== 'none' && masterStudioCanvasEl.offsetWidth > 0) {
    return masterStudioCanvasEl;
  }
  return masterStudioScreenEl;
}

function getMirrorTargets() {
  if (!isFollowMouseEnabled) {
    return (masterAdbSerial && adbDevices.has(masterAdbSerial)) ? [masterAdbSerial] : [];
  }
  const targets = new Set();
  if (masterAdbSerial && adbDevices.has(masterAdbSerial)) {
    targets.add(masterAdbSerial);
  }
  for (const s of selectedSerials) {
    if (adbDevices.has(s)) targets.add(s);
  }
  return Array.from(targets);
}

function getBatchActionTargets() {
  const chosen = Array.from(selectedSerials).filter(s => adbDevices.has(s));
  return chosen.length > 0 ? chosen : Array.from(adbDevices.keys());
}

function updateSelectionCounters() {
  const validSelected = Array.from(selectedSerials).filter(s => adbDevices.has(s)).length;
  if (selectedCountBadgeEl) {
    selectedCountBadgeEl.textContent = `${validSelected} selected`;
  }
}

// ── 4. Logger & Cursor Sync ──────────────────────────────────────────────────
function logFeed(msg) {
  if (!feedStreamEl) return;
  const time = new Date().toLocaleTimeString();
  feedStreamEl.textContent = `[${time}] ${msg}`;
}

function updateFollowMouseUI() {
  const text = isFollowMouseEnabled ? 'Mirror Sync: On' : 'Mirror Sync: Off';
  [toggleFollowMouseBtn, modalFollowMouseBtn].forEach(btn => {
    if (btn) {
      btn.textContent = text;
      btn.classList.toggle('active-toggle', isFollowMouseEnabled);
      btn.classList.toggle('inactive-toggle', !isFollowMouseEnabled);
    }
  });
  if (!isFollowMouseEnabled) {
    document.querySelectorAll('.ghost-cursor').forEach(c => c.classList.remove('visible', 'is-pressing', 'is-holding'));
  }
}

function toggleFollowMouse() {
  isFollowMouseEnabled = !isFollowMouseEnabled;
  updateFollowMouseUI();
  logFeed(`Mirror sync ${isFollowMouseEnabled ? 'ON (Master -> Selected)' : 'OFF (Master Only)'}`);
}

if (toggleFollowMouseBtn) toggleFollowMouseBtn.addEventListener('click', toggleFollowMouse);
if (modalFollowMouseBtn) modalFollowMouseBtn.addEventListener('click', toggleFollowMouse);

function setSlaveCursorsState(stateClass, enabled) {
  const mirrorSet = new Set(getMirrorTargets());
  document.querySelectorAll('.ghost-cursor').forEach(c => {
    const card = c.closest('.device-card');
    const serial = card?.getAttribute('data-id');
    if (serial && serial !== masterAdbSerial && mirrorSet.has(serial)) {
      c.classList.toggle(stateClass, enabled);
    } else if (enabled === false) {
      c.classList.remove(stateClass);
    }
  });
}

function scheduleCursorUpdate(xPct, yPct) {
  if (!isFollowMouseEnabled) return;
  targetCursorX = xPct;
  targetCursorY = yPct;

  if (!mouseRafPending) {
    mouseRafPending = true;
    requestAnimationFrame(() => {
      const mirrorSet = new Set(getMirrorTargets());
      document.querySelectorAll('.ghost-cursor').forEach(cursor => {
        const card = cursor.closest('.device-card');
        const serial = card?.getAttribute('data-id');
        if (serial && serial !== masterAdbSerial && mirrorSet.has(serial)) {
          cursor.style.left = `${targetCursorX}%`;
          cursor.style.top = `${targetCursorY}%`;
          cursor.classList.add('visible');
        } else {
          cursor.classList.remove('visible');
        }
      });
      mouseRafPending = false;
    });
  }
}

// ── 5. Shared Real-Time Pointer Binder (60fps DOWN / MOVE / UP + Scroll) ─────
function bindTouchViewport(viewportEl, getSerialFn, getMediaElFn, ringEl, isModal) {
  let pointerState = null;
  let holdTimer = null;
  let isHolding = false;
  let moveRaf = false;
  let latestMoveCoords = null;
  let lastWheelAt = 0;

  const clearPressVisuals = () => {
    if (holdTimer) { clearTimeout(holdTimer); holdTimer = null; }
    isHolding = false;
    viewportEl.classList.remove('is-pressing', 'is-holding');
    if (ringEl) ringEl.classList.remove('active', 'holding');
    setSlaveCursorsState('is-pressing', false);
    setSlaveCursorsState('is-holding', false);
  };

  viewportEl.addEventListener('contextmenu', (e) => {
    e.preventDefault();
  });

  viewportEl.addEventListener('pointerdown', (e) => {
    if (e.button === 2) {
      e.stopPropagation();
      return;
    }
    if (e.button !== 0) return;
    const serial = getSerialFn();
    if (!serial) return;
    const dev = adbDevices.get(serial);
    const nativeW = dev?.resolution?.width || 1080;
    const nativeH = dev?.resolution?.height || 1920;
    const coords = calculateAccurateCoordinates(e, viewportEl, getMediaElFn(serial), nativeW, nativeH);
    const targets = (serial === masterAdbSerial) ? getMirrorTargets() : [serial];

    pointerState = {
      serial,
      targets,
      clientX: e.clientX,
      clientY: e.clientY,
      time: Date.now(),
      moved: false,
      pointerId: e.pointerId,
      ...coords
    };
    isHolding = false;

    try { viewportEl.setPointerCapture(e.pointerId); } catch {}
    viewportEl.classList.add('is-pressing');
    if (serial === masterAdbSerial) setSlaveCursorsState('is-pressing', true);

    // Send native scrcpy ACTION_DOWN immediately (<2ms)
    socket.emit('adb_touch', {
      action: 0,
      xPct: coords.xPct,
      yPct: coords.yPct,
      targetSerials: targets,
      pointerId: -2
    });

    if (ringEl) {
      const vpRect = viewportEl.getBoundingClientRect();
      ringEl.style.left = `${((e.clientX - vpRect.left) / vpRect.width) * 100}%`;
      ringEl.style.top = `${((e.clientY - vpRect.top) / vpRect.height) * 100}%`;
      ringEl.classList.remove('holding');
      ringEl.classList.add('active');
    }

    holdTimer = setTimeout(() => {
      if (!pointerState || pointerState.moved) return;
      isHolding = true;
      viewportEl.classList.add('is-holding');
      if (ringEl) {
        ringEl.classList.remove('active');
        ringEl.classList.add('holding');
      }
      if (serial === masterAdbSerial) setSlaveCursorsState('is-holding', true);
    }, 320);
  });

  viewportEl.addEventListener('pointermove', (e) => {
    const serial = getSerialFn();
    if (serial === masterAdbSerial && isFollowMouseEnabled) {
      const dev = adbDevices.get(serial);
      const nativeW = dev?.resolution?.width || 1080;
      const nativeH = dev?.resolution?.height || 1920;
      const hoverCoords = calculateAccurateCoordinates(e, viewportEl, getMediaElFn(serial), nativeW, nativeH);
      scheduleCursorUpdate(hoverCoords.xPct, hoverCoords.yPct);
    }

    if (!pointerState) return;
    const dev = adbDevices.get(pointerState.serial);
    const nativeW = dev?.resolution?.width || 1080;
    const nativeH = dev?.resolution?.height || 1920;
    latestMoveCoords = calculateAccurateCoordinates(e, viewportEl, getMediaElFn(pointerState.serial), nativeW, nativeH);

    if (Math.hypot(e.clientX - pointerState.clientX, e.clientY - pointerState.clientY) > 10) {
      pointerState.moved = true;
      if (holdTimer) { clearTimeout(holdTimer); holdTimer = null; }
      isHolding = false;
      viewportEl.classList.remove('is-holding');
      if (ringEl) ringEl.classList.remove('holding', 'active');
      if (pointerState.serial === masterAdbSerial) setSlaveCursorsState('is-holding', false);
    }

    if (!moveRaf) {
      moveRaf = true;
      setTimeout(() => {
        moveRaf = false;
        if (!pointerState || !latestMoveCoords) return;
        socket.emit('adb_touch', {
          action: 2,
          xPct: latestMoveCoords.xPct,
          yPct: latestMoveCoords.yPct,
          targetSerials: pointerState.targets,
          pointerId: -2
        });
      }, 8);
    }
  });

  const finishPointer = (e, cancelled = false) => {
    if (!pointerState) return;
    try { viewportEl.releasePointerCapture(pointerState.pointerId); } catch {}

    const ps = pointerState;
    pointerState = null;
    latestMoveCoords = null;

    const dev = adbDevices.get(ps.serial);
    const nativeW = dev?.resolution?.width || 1080;
    const nativeH = dev?.resolution?.height || 1920;
    const endCoords = cancelled
      ? { xPct: ps.xPct, yPct: ps.yPct }
      : calculateAccurateCoordinates(e, viewportEl, getMediaElFn(ps.serial), nativeW, nativeH);
    const heldMs = Date.now() - ps.time;
    const dist = Math.hypot((e.clientX ?? ps.clientX) - ps.clientX, (e.clientY ?? ps.clientY) - ps.clientY);
    const wasHold = isHolding || heldMs >= 450;

    clearPressVisuals();

    // Immediate scrcpy ACTION_UP
    socket.emit('adb_touch', {
      action: 1,
      xPct: endCoords.xPct,
      yPct: endCoords.yPct,
      targetSerials: ps.targets,
      pointerId: -2
    });

    // If any target lacks active scrcpy control, dispatch fallback ADB command
    const needsFallback = ps.targets.some(s => !adbDevices.get(s)?.controlReady);
    if (needsFallback && !cancelled) {
      const fallbackTargets = ps.targets.filter(s => !adbDevices.get(s)?.controlReady);
      if (dist > 12) {
        socket.emit('adb_swipe', {
          x1Pct: ps.xPct, y1Pct: ps.yPct,
          x2Pct: endCoords.xPct, y2Pct: endCoords.yPct,
          durationMs: Math.max(120, Math.min(500, heldMs)),
          targetSerials: fallbackTargets
        });
      } else if (wasHold) {
        socket.emit('adb_long_press', {
          xPct: endCoords.xPct, yPct: endCoords.yPct,
          durationMs: Math.max(550, Math.min(1800, heldMs)),
          targetSerials: fallbackTargets
        });
      } else {
        socket.emit('adb_tap', {
          xPct: endCoords.xPct, yPct: endCoords.yPct,
          targetSerials: fallbackTargets
        });
      }
    }

    if (dist <= 12) {
      logFeed(ps.serial === masterAdbSerial
        ? `${wasHold ? 'Hold' : 'Tap'} mirrored (${ps.targets.length} phone${ps.targets.length === 1 ? '' : 's'})`
        : `${wasHold ? 'Hold' : 'Tap'} on ${ps.serial}`);
    }
  };

  viewportEl.addEventListener('pointerup', (e) => {
    if (e.button === 2) {
      e.preventDefault();
      e.stopPropagation();
      const serial = getSerialFn();
      if (!serial) return;
      const dev = adbDevices.get(serial);
      const nativeW = dev?.resolution?.width || 1080;
      const nativeH = dev?.resolution?.height || 1920;
      const coords = calculateAccurateCoordinates(e, viewportEl, getMediaElFn(serial), nativeW, nativeH);
      const targets = (serial === masterAdbSerial) ? getMirrorTargets() : [serial];
      openWaContextMenu(e, { serial, targets, xPct: coords.xPct, yPct: coords.yPct });
      return;
    }
    finishPointer(e, false);
  });
  viewportEl.addEventListener('pointercancel', (e) => finishPointer(e, true));
  viewportEl.addEventListener('mouseleave', () => {
    if (!pointerState) clearPressVisuals();
    if (!isModal && getSerialFn() === masterAdbSerial) {
      document.querySelectorAll('.ghost-cursor').forEach(c => c.classList.remove('visible'));
    }
  });

  viewportEl.addEventListener('wheel', (e) => {
    e.preventDefault();
    const now = Date.now();
    if (now - lastWheelAt < 28) return;
    lastWheelAt = now;

    const serial = getSerialFn();
    if (!serial) return;
    const dev = adbDevices.get(serial);
    const nativeW = dev?.resolution?.width || 1080;
    const nativeH = dev?.resolution?.height || 1920;
    const coords = calculateAccurateCoordinates(e, viewportEl, getMediaElFn(serial), nativeW, nativeH);
    const targets = (serial === masterAdbSerial) ? getMirrorTargets() : [serial];

    const vScroll = Math.max(-8, Math.min(8, -e.deltaY / 100));
    const hScroll = Math.max(-8, Math.min(8, -e.deltaX / 100));
    socket.emit('adb_scroll', {
      xPct: coords.xPct,
      yPct: coords.yPct,
      hScroll,
      vScroll,
      targetSerials: targets
    });
  }, { passive: false });
}

// ── 6. Non-Flicker Grid Updater & Renderer ───────────────────────────────────
function getFilteredSerials() {
  return adbDisplayOrder.filter(s => {
    const d = adbDevices.get(s);
    if (!d) return false;
    if (activeFilter === 'usb') return d.connectionType === 'usb';
    if (activeFilter === 'tcp') return d.connectionType === 'tcp';
    return true;
  });
}

function updateCardMetadataInPlace() {
  for (const [serial, dev] of adbDevices) {
    const card = document.getElementById(`device-card-${serial}`);
    if (!card) continue;

    const isMaster = serial === masterAdbSerial;
    const isSelected = selectedSerials.has(serial);
    card.classList.toggle('is-master', isMaster);
    card.classList.toggle('is-selected', isSelected);

    const cb = card.querySelector('.device-select-cb');
    if (cb) cb.checked = isSelected;

    const tag = card.querySelector('.instance-tag');
    if (tag) {
      tag.textContent = dev.controlReady ? 'LIVE' : (dev.connectionType || 'usb').toUpperCase();
      tag.classList.toggle('is-ctrl', Boolean(dev.controlReady));
    }

    const labelWrap = card.querySelector('.instance-label');
    if (labelWrap) {
      let waBadge = labelWrap.querySelector('.wa-clone-badge');
      const waCount = Array.isArray(dev.waInstances) ? dev.waInstances.length : 0;
      if (waCount > 1) {
        const waTitle = dev.waInstances.map(i => i.label).join(', ');
        if (!waBadge) {
          waBadge = document.createElement('span');
          waBadge.className = 'wa-clone-badge';
          labelWrap.appendChild(waBadge);
        }
        waBadge.textContent = `${waCount} WA`;
        waBadge.title = waTitle;
      } else if (waBadge) {
        waBadge.remove();
      }
    }

    const faultBox = card.querySelector('.device-fault-strip');
    if (dev.fault?.message) {
      if (faultBox) {
        faultBox.textContent = dev.fault.message;
      } else {
        const header = card.querySelector('.device-card-header');
        if (header) {
          const div = document.createElement('div');
          div.className = 'device-fault-strip';
          div.textContent = dev.fault.message;
          header.insertAdjacentElement('afterend', div);
        }
      }
    } else if (faultBox) {
      faultBox.remove();
    }
  }
  updateSelectionCounters();
}

function renderAndroidGrid(forceRebuild = false) {
  const currentSerials = Array.from(adbDevices.keys());
  adbDisplayOrder = adbDisplayOrder.filter(s => adbDevices.has(s));
  for (const s of currentSerials) {
    if (!adbDisplayOrder.includes(s)) adbDisplayOrder.push(s);
    if (!userTouchedSelection && !selectedSerials.has(s)) {
      selectedSerials.add(s);
    }
  }
  for (const s of Array.from(selectedSerials)) {
    if (!adbDevices.has(s)) selectedSerials.delete(s);
  }

  const totalCount = adbDevices.size;
  const connectedCount = Array.from(adbDevices.values()).filter(d => d.status === 'online').length;
  if (totalUnitsCountEl) totalUnitsCountEl.textContent = totalCount;
  if (activeUnitsCountEl) activeUnitsCountEl.textContent = connectedCount;
  if (activeFilterCountEl) activeFilterCountEl.textContent = `${connectedCount} online`;

  if (!masterAdbSerial || !adbDevices.has(masterAdbSerial)) {
    masterAdbSerial = adbDisplayOrder.length > 0 ? adbDisplayOrder[0] : null;
    if (masterAdbSerial) socket.emit('adb_set_master', { serial: masterAdbSerial });
  }

  if (totalCount > 0 && masterAdbSerial) {
    fleetStatusTextEl.innerHTML = `
      <div class="sync-status-badge">
        <span class="sync-dot"></span>
        <span>Master: ${escapeHtml(masterAdbSerial)}</span>
      </div>
    `;
    if (openMasterStudioBtn) openMasterStudioBtn.style.display = 'inline-flex';
  } else {
    fleetStatusTextEl.innerHTML = `<span class="status-indicator">No Master</span>`;
    if (openMasterStudioBtn) openMasterStudioBtn.style.display = 'none';
  }

  const visibleSerials = getFilteredSerials();
  if (totalCount === 0 || visibleSerials.length === 0) {
    phoneFarmGridEl.innerHTML = totalCount === 0 ? `
      <div style="grid-column: 1/-1; text-align: center; padding: 48px 16px; color: var(--text-muted);">
        <p style="font-weight: 600; font-size: 14px; color: var(--text-primary);">No USB Phones Detected</p>
        <div class="usb-checklist-box">
          <strong style="color: var(--text-primary);">USB Connection Steps:</strong>
          <ol>
            <li>Open phone Settings &gt; About Phone &gt; tap <strong>Build Number</strong> 7 times.</li>
            <li>Open Developer Options &gt; enable <strong>USB Debugging</strong> and <strong>Stay Awake</strong> (Xiaomi/Poco: also enable <em>USB Debugging (Security settings)</em>).</li>
            <li>Connect via USB cable, tap <strong>Allow USB Debugging (Always allow)</strong>, then click <strong>Scan Phones</strong>.</li>
          </ol>
        </div>
      </div>
    ` : `
      <div style="grid-column: 1/-1; text-align: center; padding: 40px 16px; color: var(--text-muted);">
        <p style="font-size: 13px;">No devices match the "${escapeHtml(activeFilter.toUpperCase())}" filter.</p>
      </div>
    `;
    updateSelectionCounters();
    return;
  }

  // Skip full DOM rebuild if the exact ordered cards already exist (prevents video flicker)
  const existingIds = Array.from(phoneFarmGridEl.children).map(el => el.getAttribute('data-id')).filter(Boolean);
  const currentMasterRendered = Array.from(phoneFarmGridEl.children).find(el => el.classList.contains('is-master'))?.getAttribute('data-id') || null;
  if (!forceRebuild &&
      existingIds.length === visibleSerials.length &&
      existingIds.every((id, idx) => id === visibleSerials[idx]) &&
      currentMasterRendered === masterAdbSerial) {
    updateCardMetadataInPlace();
    return;
  }

  phoneFarmGridEl.innerHTML = '';

  visibleSerials.forEach((serial) => {
    const dev = adbDevices.get(serial);
    if (!dev) return;

    const isMaster = (dev.serial === masterAdbSerial);
    const isSelected = selectedSerials.has(dev.serial);
    const safeModel = escapeHtml(dev.model || 'Android');
    const safeSerial = escapeHtml(dev.serial);
    const cachedFrame = lastAdbScreenshots.get(dev.serial);
    const tagText = dev.controlReady ? 'LIVE' : escapeHtml((dev.connectionType || 'usb').toUpperCase());

    const card = document.createElement('div');
    card.className = `device-card ${isMaster ? 'is-master' : ''} ${isSelected ? 'is-selected' : ''}`;
    card.id = `device-card-${dev.serial}`;
    card.setAttribute('draggable', 'false');
    card.setAttribute('data-id', dev.serial);

    card.innerHTML = `
      <div class="phone-notch"><div class="phone-notch-pill"></div></div>
      <div class="device-card-header" title="Drag header to reorder">
        <div class="card-select-wrap">
          <input type="checkbox" class="device-select-cb" data-serial="${safeSerial}" ${isSelected ? 'checked' : ''} aria-label="Select ${safeModel}">
          <div class="instance-label">
            <span>${safeModel}</span>
            ${isMaster ? '<span class="master-indicator">MASTER</span>' : ''}
            ${Array.isArray(dev.waInstances) && dev.waInstances.length > 1
              ? `<span class="wa-clone-badge" title="${escapeHtml(dev.waInstances.map(i => i.label).join(', '))}">${dev.waInstances.length} WA</span>`
              : ''}
          </div>
        </div>
        <span class="instance-tag ${dev.controlReady ? 'is-ctrl' : ''}">${tagText}</span>
      </div>
      ${dev.fault?.message ? `<div class="device-fault-strip">${escapeHtml(dev.fault.message)}</div>` : ''}

      <div class="phone-screen-viewport adb-viewport" id="viewport-${safeSerial}" data-serial="${safeSerial}" style="aspect-ratio: 9/16;">
        <div class="ghost-cursor" id="cursor-${safeSerial}"></div>
        <div class="touch-hold-ring" id="hold-ring-${safeSerial}"></div>
        <canvas id="adb-canvas-${safeSerial}" class="android-screen-img" style="display: none;"></canvas>
        <img
          id="adb-screen-${safeSerial}"
          class="android-screen-img"
          src="${cachedFrame || ''}"
          alt="Device Screen"
          style="display: ${cachedFrame ? 'block' : 'none'};"
        >
        <div class="puppet-placeholder" id="adb-placeholder-${safeSerial}" style="display: ${cachedFrame ? 'none' : 'flex'};">
          <div class="unpaired-title">${safeModel}</div>
          <div class="unpaired-subtitle" style="margin-top: 4px;">Connecting H.264 stream...</div>
        </div>
      </div>

      <div class="android-soft-nav">
        <button type="button" class="android-nav-btn adb-key-btn" data-serial="${safeSerial}" data-key="4" title="Back">Back</button>
        <button type="button" class="android-nav-btn adb-key-btn" data-serial="${safeSerial}" data-key="3" title="Home">Home</button>
        <button type="button" class="android-nav-btn adb-key-btn" data-serial="${safeSerial}" data-key="187" title="Recent Apps">Apps</button>
      </div>

      <div class="device-card-footer">
        <button type="button" class="btn-card btn-master ${isMaster ? 'is-active' : ''} adb-master-btn" data-serial="${safeSerial}">
          ${isMaster ? 'Master' : 'Set Master'}
        </button>
        ${isMaster ? `
          <button type="button" class="btn-card adb-expand-btn" data-serial="${safeSerial}" title="Expand Master View">
            Expand
          </button>
        ` : ''}
        <button type="button" class="btn-card adb-open-wa-btn" data-serial="${safeSerial}" title="Open WhatsApp on this phone">
          WhatsApp
        </button>
      </div>
    `;

    phoneFarmGridEl.appendChild(card);

    const vp = document.getElementById(`viewport-${dev.serial}`);
    const ring = document.getElementById(`hold-ring-${dev.serial}`);
    if (vp) {
      bindTouchViewport(vp, () => dev.serial, getActiveAndroidMediaEl, ring, false);
    }
  });

  attachCardButtonEvents();
  attachDragAndDropEvents();
  updateSelectionCounters();
  socket.emit('adb_request_sync');
}

function attachCardButtonEvents() {
  document.querySelectorAll('.device-select-cb').forEach(cb => {
    cb.addEventListener('mousedown', (e) => e.stopPropagation());
    cb.addEventListener('change', (e) => {
      userTouchedSelection = true;
      const serial = cb.getAttribute('data-serial');
      if (e.target.checked) selectedSerials.add(serial);
      else selectedSerials.delete(serial);
      updateCardMetadataInPlace();
    });
  });

  document.querySelectorAll('.adb-master-btn').forEach(btn => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      const serial = btn.getAttribute('data-serial');
      masterAdbSerial = serial;
      socket.emit('adb_set_master', { serial });
      logFeed(`Master device set to ${serial}`);
      renderAndroidGrid(true);
    });
  });

  document.querySelectorAll('.adb-expand-btn').forEach(btn => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      openMasterStudio();
    });
  });

  document.querySelectorAll('.adb-open-wa-btn').forEach(btn => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      const serial = btn.getAttribute('data-serial');
      socket.emit('adb_launch_wa', { serial });
      logFeed(`Opening WhatsApp on ${serial}`);
    });
  });

  document.querySelectorAll('.adb-key-btn').forEach(btn => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      const serial = btn.getAttribute('data-serial');
      const keyCode = parseInt(btn.getAttribute('data-key'), 10);
      const keyName = keyCode === 4 ? 'Back' : keyCode === 3 ? 'Home' : 'Apps';

      if (serial === masterAdbSerial) {
        const targets = getMirrorTargets();
        socket.emit('adb_key', { keyCode, targetSerials: targets });
        logFeed(`Master [${keyName}] mirrored to ${targets.length} phone(s)`);
      } else {
        socket.emit('adb_single_key', { serial, keyCode });
        logFeed(`Sent [${keyName}] to ${serial}`);
      }
    });
  });
}

// ── 7. Header-Only Drag and Drop Reordering ──────────────────────────────────
function attachDragAndDropEvents() {
  const cards = document.querySelectorAll('.device-card');

  cards.forEach(card => {
    const header = card.querySelector('.device-card-header');
    if (header) {
      header.addEventListener('mousedown', (e) => {
        if (e.target.closest('input')) return;
        card.setAttribute('draggable', 'true');
      });
      header.addEventListener('mouseup', () => card.setAttribute('draggable', 'false'));
    }

    card.addEventListener('dragstart', (e) => {
      draggedId = card.getAttribute('data-id');
      card.classList.add('dragging');
      e.dataTransfer.effectAllowed = 'move';
      e.dataTransfer.setData('text/plain', draggedId);
    });

    card.addEventListener('dragend', () => {
      card.setAttribute('draggable', 'false');
      card.classList.remove('dragging');
      cards.forEach(c => c.classList.remove('drag-over'));
      draggedId = null;
    });

    card.addEventListener('dragover', (e) => {
      e.preventDefault();
      e.dataTransfer.dropEffect = 'move';
      const targetId = card.getAttribute('data-id');
      if (draggedId && draggedId !== targetId) card.classList.add('drag-over');
    });

    card.addEventListener('dragleave', () => card.classList.remove('drag-over'));

    card.addEventListener('drop', (e) => {
      e.preventDefault();
      card.classList.remove('drag-over');
      const targetId = card.getAttribute('data-id');
      if (!draggedId || draggedId === targetId) return;

      const fromIndex = adbDisplayOrder.indexOf(draggedId);
      const toIndex = adbDisplayOrder.indexOf(targetId);
      if (fromIndex !== -1 && toIndex !== -1) {
        adbDisplayOrder.splice(fromIndex, 1);
        adbDisplayOrder.splice(toIndex, 0, draggedId);
        localStorage.setItem('wtsp_adb_order', JSON.stringify(adbDisplayOrder));
        logFeed(`Moved ${draggedId} to position ${toIndex + 1}`);
        renderAndroidGrid(true);
      }
    });
  });
}

// ── 8. Native Dialogs (Master Studio, Mirror Settings, Fault Diagnostics) ────
function openMasterStudio() {
  if (!masterAdbSerial || !masterStudioModalEl) return;

  if (masterFocusTitleEl) {
    const dev = adbDevices.get(masterAdbSerial);
    masterFocusTitleEl.textContent = dev?.model ? `${dev.model} (${masterAdbSerial})` : masterAdbSerial;
  }

  const cardCanvas = document.getElementById(`adb-canvas-${masterAdbSerial}`);
  const cachedFrame = lastAdbScreenshots.get(masterAdbSerial);

  if (masterStudioCanvasEl && masterStudioScreenEl && masterStudioPlaceholderEl) {
    if (cardCanvas && cardCanvas.width > 0) {
      masterStudioCanvasEl.width = cardCanvas.width;
      masterStudioCanvasEl.height = cardCanvas.height;
      masterStudioCanvasEl.getContext('2d', { alpha: false }).drawImage(cardCanvas, 0, 0);
      masterStudioScreenEl.style.display = 'none';
      masterStudioCanvasEl.style.display = 'block';
      masterStudioPlaceholderEl.style.display = 'none';
    } else if (cachedFrame) {
      masterStudioCanvasEl.style.display = 'none';
      masterStudioScreenEl.src = cachedFrame;
      masterStudioScreenEl.style.display = 'block';
      masterStudioPlaceholderEl.style.display = 'none';
    } else {
      masterStudioCanvasEl.style.display = 'none';
      masterStudioScreenEl.src = '';
      masterStudioScreenEl.style.display = 'none';
      masterStudioPlaceholderEl.style.display = 'flex';
    }
  }

  if (!masterStudioModalEl.open) {
    masterStudioModalEl.showModal();
  }
}

function closeMasterStudio() {
  if (masterStudioModalEl?.open) masterStudioModalEl.close();
}

if (openMasterStudioBtn) openMasterStudioBtn.addEventListener('click', openMasterStudio);
if (closeMasterStudioBtn) closeMasterStudioBtn.addEventListener('click', closeMasterStudio);

if (masterStudioViewportEl) {
  bindTouchViewport(masterStudioViewportEl, () => masterAdbSerial, () => getActiveMasterMediaEl(), masterTouchRingEl, true);
}

if (modalRotateBtn) {
  modalRotateBtn.addEventListener('click', () => {
    const targets = getMirrorTargets();
    socket.emit('adb_rotate', { targetSerials: targets });
    logFeed(`Sent Rotate command to ${targets.length} phone(s)`);
  });
}

document.querySelectorAll('.modal-adb-key').forEach(btn => {
  btn.addEventListener('click', (e) => {
    e.stopPropagation();
    const keyCode = parseInt(btn.getAttribute('data-key'), 10);
    const targets = getMirrorTargets();
    if (keyCode === 224) {
      socket.emit('adb_wake_all', { targetSerials: targets });
      setPhysicalScreenStateUI(false);
      logFeed(`Restored & woke ${targets.length} screen(s)`);
      return;
    }
    socket.emit('adb_key', { keyCode, targetSerials: targets });
    const keyName = keyCode === 4 ? 'Back' : keyCode === 3 ? 'Home' : keyCode === 187 ? 'Apps' : 'Enter';
    logFeed(`Sent [${keyName}] to ${targets.length} phone(s)`);
  });
});

// Mirror Settings Dialog
function applyStreamPresetToSliders(preset) {
  const presets = {
    smooth: { masterMaxSize: 960, masterMaxFps: 60, slaveMaxSize: 480, slaveMaxFps: 30 },
    ultra: { masterMaxSize: 1080, masterMaxFps: 60, slaveMaxSize: 640, slaveMaxFps: 45 },
    farm20: { masterMaxSize: 720, masterMaxFps: 45, slaveMaxSize: 360, slaveMaxFps: 20 }
  };
  const cfg = presets[preset];
  if (!cfg) return;
  if (masterResSliderEl) { masterResSliderEl.value = cfg.masterMaxSize; syncMasterResSlider?.(); }
  if (masterFpsSliderEl) { masterFpsSliderEl.value = cfg.masterMaxFps; syncMasterFpsSlider?.(); }
  if (slaveResSliderEl) { slaveResSliderEl.value = cfg.slaveMaxSize; syncSlaveResSlider?.(); }
  if (slaveFpsSliderEl) { slaveFpsSliderEl.value = cfg.slaveMaxFps; syncSlaveFpsSlider?.(); }
}

if (openSettingsBtn && mirrorSettingsDialogEl) {
  openSettingsBtn.addEventListener('click', () => {
    if (!mirrorSettingsDialogEl.open) mirrorSettingsDialogEl.showModal();
  });
}
if (closeSettingsDialogBtn && mirrorSettingsDialogEl) {
  closeSettingsDialogBtn.addEventListener('click', () => mirrorSettingsDialogEl.close());
}

document.querySelectorAll('.preset-btn').forEach(btn => {
  btn.addEventListener('click', () => {
    document.querySelectorAll('.preset-btn').forEach(b => b.classList.remove('is-active'));
    btn.classList.add('is-active');
    applyStreamPresetToSliders(btn.getAttribute('data-preset'));
  });
});

if (applyStreamSettingsBtn) {
  applyStreamSettingsBtn.addEventListener('click', () => {
    const masterMaxSize = parseInt(masterResSliderEl?.value || '960', 10);
    const masterMaxFps = parseInt(masterFpsSliderEl?.value || '60', 10);
    const slaveMaxSize = parseInt(slaveResSliderEl?.value || '480', 10);
    const slaveMaxFps = parseInt(slaveFpsSliderEl?.value || '30', 10);

    socket.emit('adb_stream_config', {
      masterMaxSize,
      masterMaxFps,
      masterBitRate: masterMaxSize >= 1080 ? 7000000 : 4500000,
      slaveMaxSize,
      slaveMaxFps,
      slaveBitRate: slaveMaxSize >= 600 ? 1800000 : 1000000
    });
    logFeed(`Applied stream settings: Master ${masterMaxSize}p@${masterMaxFps}fps, Slaves ${slaveMaxSize}p@${slaveMaxFps}fps`);
    mirrorSettingsDialogEl?.close();
  });
}

if (connectWifiBtn && wifiIpInputEl) {
  connectWifiBtn.addEventListener('click', () => {
    const addr = wifiIpInputEl.value.trim();
    if (!addr) return;
    logFeed(`Connecting Wi-Fi ADB ${addr}...`);
    socket.emit('adb_connect_tcp', { address: addr });
  });
}

// Fault Diagnostics Dialog
function runFaultDiagnostics() {
  if (faultReportBodyEl) {
    faultReportBodyEl.innerHTML = '<p class="field-hint">Checking USB, ADB daemon, scrcpy video and touch sockets...</p>';
  }
  if (faultDialogEl && !faultDialogEl.open) faultDialogEl.showModal();
  socket.emit('adb_fault_check');
}

if (faultCheckBtn) faultCheckBtn.addEventListener('click', runFaultDiagnostics);
if (reRunFaultBtn) reRunFaultBtn.addEventListener('click', runFaultDiagnostics);
if (closeFaultDialogBtn && faultDialogEl) closeFaultDialogBtn.addEventListener('click', () => faultDialogEl.close());

// ── 9. Toolbar, Filters, Batch File/APK & Targeted Send ──────────────────────
document.querySelectorAll('.pill-btn').forEach(btn => {
  btn.addEventListener('click', () => {
    document.querySelectorAll('.pill-btn').forEach(b => b.classList.remove('is-active'));
    btn.classList.add('is-active');
    activeFilter = btn.getAttribute('data-filter') || 'all';
    renderAndroidGrid(true);
  });
});

if (selectAllBtn) {
  selectAllBtn.addEventListener('click', () => {
    userTouchedSelection = true;
    for (const serial of getFilteredSerials()) selectedSerials.add(serial);
    updateCardMetadataInPlace();
    logFeed(`Selected ${selectedSerials.size} device(s) for mirroring`);
  });
}

if (deselectAllBtn) {
  deselectAllBtn.addEventListener('click', () => {
    userTouchedSelection = true;
    selectedSerials.clear();
    updateCardMetadataInPlace();
    logFeed('Cleared selection (Master controls itself until phones are selected)');
  });
}

function setPhysicalScreenStateUI(off) {
  isPhysicalScreenOff = Boolean(off);
  if (screenPowerBtn) screenPowerBtn.classList.toggle('is-active', isPhysicalScreenOff);
  if (screenPowerLabelEl) screenPowerLabelEl.textContent = isPhysicalScreenOff ? 'Screen On' : 'Screen Off';
}

if (screenPowerBtn) {
  screenPowerBtn.addEventListener('click', () => {
    const targets = getBatchActionTargets();
    if (targets.length === 0) return;
    setPhysicalScreenStateUI(!isPhysicalScreenOff);
    socket.emit('adb_screen_power', { on: !isPhysicalScreenOff, targetSerials: targets });
    logFeed(isPhysicalScreenOff
      ? `Physical screens turned OFF (saving battery) on ${targets.length} phone(s)`
      : `Physical screens restored ON on ${targets.length} phone(s)`);
  });
}

if (installApkBtn) {
  installApkBtn.addEventListener('click', async () => {
    const targets = getBatchActionTargets();
    if (targets.length === 0) return alert('No USB phones connected.');
    let filePath = null;
    if (window.desktopAPI?.pickFile) {
      filePath = await window.desktopAPI.pickFile({
        title: 'Select Android APK to Install',
        filters: [{ name: 'Android Package', extensions: ['apk'] }]
      });
    } else {
      filePath = window.prompt('Enter full path to .apk file:');
    }
    if (!filePath) return;
    logFeed(`Installing APK across ${targets.length} phone(s)...`);
    socket.emit('adb_install_apk', { filePath, targetSerials: targets });
  });
}

if (pushFileBtn) {
  pushFileBtn.addEventListener('click', async () => {
    const targets = getBatchActionTargets();
    if (targets.length === 0) return alert('No USB phones connected.');
    let filePath = null;
    if (window.desktopAPI?.pickFile) {
      filePath = await window.desktopAPI.pickFile({
        title: 'Select File to Send to Phones (/sdcard/Download)',
        filters: [{ name: 'All Files', extensions: ['*'] }]
      });
    } else {
      filePath = window.prompt('Enter full file path to push:');
    }
    if (!filePath) return;
    logFeed(`Pushing file to ${targets.length} phone(s)...`);
    socket.emit('adb_push_file', { filePath, remoteDir: '/sdcard/Download', targetSerials: targets });
  });
}

function sendQuickAndroidText(inputEl, pressEnter = false) {
  if (!inputEl) return;
  const text = inputEl.value.trim();
  if (!text) return;
  const targets = getBatchActionTargets();
  if (targets.length === 0) {
    alert('No USB phones connected');
    return;
  }
  socket.emit('adb_text', { text, targetSerials: targets });
  if (pressEnter) {
    setTimeout(() => socket.emit('adb_key', { keyCode: 66, targetSerials: targets }), 90);
  }
  logFeed(`Sent text to ${targets.length} phone(s)${pressEnter ? ' + Enter' : ''}`);
  inputEl.value = '';
}

if (quickTypeSendBtn) quickTypeSendBtn.addEventListener('click', () => sendQuickAndroidText(quickTypeInputEl, false));
if (quickTypeEnterBtn) quickTypeEnterBtn.addEventListener('click', () => sendQuickAndroidText(quickTypeInputEl, true));
if (quickTypeInputEl) {
  quickTypeInputEl.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { e.preventDefault(); sendQuickAndroidText(quickTypeInputEl, true); }
  });
}

if (modalQuickSendBtn) modalQuickSendBtn.addEventListener('click', () => sendQuickAndroidText(modalQuickInputEl, false));
if (modalQuickEnterBtn) modalQuickEnterBtn.addEventListener('click', () => sendQuickAndroidText(modalQuickInputEl, true));
if (modalQuickInputEl) {
  modalQuickInputEl.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { e.preventDefault(); sendQuickAndroidText(modalQuickInputEl, true); }
  });
}

window.addEventListener('keydown', (e) => {
  if (e.ctrlKey || e.metaKey || e.altKey) return;
  if (['INPUT', 'TEXTAREA', 'SELECT'].includes(e.target.tagName)) return;
  if (mirrorSettingsDialogEl?.open || faultDialogEl?.open) return;
  if (!masterAdbSerial) return;

  const targets = getMirrorTargets();
  if (e.key.length === 1) {
    socket.emit('adb_text', { text: e.key, targetSerials: targets });
  } else if (e.key === 'Backspace') {
    socket.emit('adb_key', { keyCode: 67, targetSerials: targets });
  } else if (e.key === 'Enter') {
    socket.emit('adb_key', { keyCode: 66, targetSerials: targets });
  }
});

function triggerSystemRefresh() {
  logFeed('Refreshing ADB and restarting H.264 streams...');
  setPhysicalScreenStateUI(false);
  lastAdbScreenshots.clear();
  for (const r of videoRenderers.values()) r.destroy();
  videoRenderers.clear();
  socket.emit('adb_refresh');
}

if (scanAdbBtn) {
  scanAdbBtn.addEventListener('click', () => {
    logFeed('Scanning connected USB & Wi-Fi phones...');
    socket.emit('adb_scan');
  });
}
if (refreshFleetBtn) refreshFleetBtn.addEventListener('click', triggerSystemRefresh);
if (modalRefreshBtn) modalRefreshBtn.addEventListener('click', triggerSystemRefresh);
if (wakeAdbBtn) {
  wakeAdbBtn.addEventListener('click', () => {
    const targets = getBatchActionTargets();
    setPhysicalScreenStateUI(false);
    logFeed(`Restoring & waking ${targets.length} screen(s)...`);
    socket.emit('adb_wake_all', { targetSerials: targets });
  });
}
if (homeAdbBtn) {
  homeAdbBtn.addEventListener('click', () => {
    const targets = getBatchActionTargets();
    logFeed(`Sending Home key to ${targets.length} phone(s)...`);
    socket.emit('adb_key', { keyCode: 3, targetSerials: targets });
  });
}
if (launchWaBtn) {
  launchWaBtn.addEventListener('click', () => {
    const targets = getBatchActionTargets();
    logFeed(`Opening WhatsApp on ${targets.length} phone(s)...`);
    socket.emit('adb_launch_wa', { targetSerials: targets });
  });
}

const waAccountModeSelectEl = document.getElementById('waAccountModeSelect');
const discoverClonesBtnEl = document.getElementById('discoverClonesBtn');
const reportsTabBadgeEl = document.getElementById('reportsTabBadge');
const repTotalEl = document.getElementById('repTotal');
const repSucceededEl = document.getElementById('repSucceeded');
const repFailedEl = document.getElementById('repFailed');
const repSkippedEl = document.getElementById('repSkipped');
const repRateEl = document.getElementById('repRate');
const repProgressWrapEl = document.getElementById('repProgressWrap');
const repProgressFillEl = document.getElementById('repProgressFill');
const repProgressLabelEl = document.getElementById('repProgressLabel');
const reportsTableBodyEl = document.getElementById('reportsTableBody');
const retryFailedBtnEl = document.getElementById('retryFailedBtn');
const exportReportsBtnEl = document.getElementById('exportReportsBtn');
const clearReportsBtnEl = document.getElementById('clearReportsBtn');

let currentReportSnapshot = { activeRun: null, summary: { total: 0, succeeded: 0, failed: 0, skipped: 0, successRate: 0 }, entries: [] };
let reportStatusFilter = 'all';
let lastAutomationJob = null;

function getWaAccountMode() {
  return waAccountModeSelectEl ? waAccountModeSelectEl.value : 'active';
}

function renderReports(snap) {
  if (!snap) return;
  currentReportSnapshot = snap;
  const s = snap.summary || { total: 0, succeeded: 0, failed: 0, skipped: 0, successRate: 0 };

  if (reportsTabBadgeEl) reportsTabBadgeEl.textContent = String(s.total || 0);
  if (repTotalEl) repTotalEl.textContent = String(s.total || 0);
  if (repSucceededEl) repSucceededEl.textContent = String(s.succeeded || 0);
  if (repFailedEl) repFailedEl.textContent = String(s.failed || 0);
  if (repSkippedEl) repSkippedEl.textContent = String(s.skipped || 0);
  if (repRateEl) repRateEl.textContent = `${s.successRate || 0}%`;

  if (repProgressWrapEl) {
    const run = snap.activeRun;
    if (run && !run.finishedAt && run.total > 0) {
      const done = (run.succeeded || 0) + (run.failed || 0) + (run.skipped || 0);
      const pct = Math.min(100, Math.round((done / run.total) * 100));
      repProgressWrapEl.style.display = 'flex';
      if (repProgressFillEl) repProgressFillEl.style.width = `${pct}%`;
      if (repProgressLabelEl) repProgressLabelEl.textContent = `${done}/${run.total} (${run.type})`;
    } else {
      repProgressWrapEl.style.display = 'none';
    }
  }

  const hasRetryable = Boolean(lastAutomationJob) && (s.failed || 0) > 0;
  if (retryFailedBtnEl) retryFailedBtnEl.disabled = !hasRetryable;

  if (!reportsTableBodyEl) return;
  const allEntries = Array.isArray(snap.entries) ? snap.entries : [];
  const filtered = reportStatusFilter === 'all'
    ? allEntries
    : allEntries.filter(e => e.status === reportStatusFilter);

  if (filtered.length === 0) {
    reportsTableBodyEl.innerHTML = `<tr><td colspan="7" class="reports-empty">No ${reportStatusFilter === 'all' ? '' : escapeHtml(reportStatusFilter) + ' '}automation entries recorded.</td></tr>`;
    return;
  }

  reportsTableBodyEl.innerHTML = filtered.slice(0, 150).map(item => {
    const timeStr = item.timestamp ? new Date(item.timestamp).toLocaleTimeString() : '--';
    const isOk = item.status === 'success' || item.status === 'succeeded';
    const cls = isOk ? 'rep-status-succeeded' : item.status === 'failed' ? 'rep-status-failed' : 'rep-status-skipped';
    const details = item.error ? escapeHtml(item.error) : (isOk ? 'Completed' : '--');
    return `
      <tr>
        <td style="font-family:var(--font-mono); white-space:nowrap;">${escapeHtml(timeStr)}</td>
        <td>${escapeHtml(item.actionType || 'task')}</td>
        <td>${escapeHtml(item.phoneModel || item.serial)}</td>
        <td>${escapeHtml(item.waInstance || 'Active Screen')}</td>
        <td style="font-family:var(--font-mono);">${escapeHtml(item.target || 'Active Chat')}</td>
        <td><span class="rep-status-pill ${cls}">${escapeHtml(item.status)}</span></td>
        <td title="${details}">${details}</td>
      </tr>
    `;
  }).join('');
}

document.querySelectorAll('.rep-filter-btn').forEach(btn => {
  btn.addEventListener('click', () => {
    document.querySelectorAll('.rep-filter-btn').forEach(b => b.classList.remove('is-active'));
    btn.classList.add('is-active');
    reportStatusFilter = btn.getAttribute('data-rep-filter') || 'all';
    renderReports(currentReportSnapshot);
  });
});

if (discoverClonesBtnEl) {
  discoverClonesBtnEl.addEventListener('click', () => {
    const targets = getBatchActionTargets();
    if (targets.length === 0) return alert('No USB phones connected.');
    discoverClonesBtnEl.disabled = true;
    discoverClonesBtnEl.textContent = 'Scanning...';
    socket.emit('adb_wa_discover', { targetSerials: targets });
    logFeed(`Scanning WhatsApp clones across ${targets.length} phone(s)...`);
  });
}

if (clearReportsBtnEl) {
  clearReportsBtnEl.addEventListener('click', () => {
    socket.emit('adb_reports_clear');
    logFeed('Cleared automation report logs.');
  });
}

if (exportReportsBtnEl) {
  exportReportsBtnEl.addEventListener('click', () => {
    const rows = Array.isArray(currentReportSnapshot.entries) ? currentReportSnapshot.entries : [];
    if (rows.length === 0) return alert('No report entries to export.');
    const csvCell = (v) => `"${String(v ?? '').replace(/"/g, '""')}"`;
    const header = ['Time', 'Action', 'Serial', 'Phone', 'WhatsApp Instance', 'Target', 'Status', 'Details'];
    const lines = [
      header.join(','),
      ...rows.map(r => [
        r.timestamp, r.actionType, r.serial, r.phoneModel, r.waInstance, r.target, r.status, r.error || ''
      ].map(csvCell).join(','))
    ];
    const blob = new Blob([lines.join('\n')], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `wtsp-wizard-reports-${Date.now()}.csv`;
    a.click();
    URL.revokeObjectURL(url);
    logFeed(`Exported ${rows.length} report rows to CSV.`);
  });
}

if (retryFailedBtnEl) {
  retryFailedBtnEl.addEventListener('click', () => {
    if (!lastAutomationJob) return;
    const failedEntries = (currentReportSnapshot.entries || []).filter(e => e.status === 'failed');
    if (failedEntries.length === 0) return;
    const failedSerials = Array.from(new Set(failedEntries.map(e => e.serial).filter(s => adbDevices.has(s))));
    if (failedSerials.length === 0) return alert('Failed phone(s) are currently offline.');

    if (lastAutomationJob.kind === 'broadcast') {
      const failedNums = Array.from(new Set(
        failedEntries.map(e => String(e.target || '').replace(/\D/g, '')).filter(n => n.length >= 6)
      ));
      const payload = {
        ...lastAutomationJob.payload,
        targetSerials: failedSerials,
        target: failedNums.length > 0 ? failedNums.join(', ') : lastAutomationJob.payload.target
      };
      socket.emit('adb_broadcast', payload);
      logFeed(`Retrying failed broadcast on ${failedSerials.length} phone(s)...`);
    } else if (lastAutomationJob.kind === 'wa_msg_action') {
      socket.emit('adb_wa_msg_action', { ...lastAutomationJob.payload, targetSerials: failedSerials });
      logFeed(`Retrying failed WhatsApp action on ${failedSerials.length} phone(s)...`);
    }
  });
}

if (fireBroadcastBtn) {
  fireBroadcastBtn.addEventListener('click', () => {
    const message = broadcastMessageInput ? broadcastMessageInput.value.trim() : '';
    const target = targetRecipientInput ? targetRecipientInput.value.trim() : '';
    const targets = getBatchActionTargets();
    const waAccountMode = getWaAccountMode();

    if (!message) return alert('Enter a message to send.');
    if (targets.length === 0) return alert('No USB phones connected.');

    const minDelay = minJitterInput ? parseFloat(minJitterInput.value) * 1000 : 1000;
    const maxDelay = maxJitterInput ? parseFloat(maxJitterInput.value) * 1000 : 2500;

    fireBroadcastBtn.disabled = true;
    const span = fireBroadcastBtn.querySelector('span');
    if (span) span.textContent = 'Sending...';
    logFeed(`Dispatching (${waAccountMode}) to ${target || 'active chats'} across ${targets.length} phone(s)...`);

    const payload = { target, message, minDelay, maxDelay, autoSend: true, targetSerials: targets, waAccountMode };
    lastAutomationJob = { kind: 'broadcast', payload };
    socket.emit('adb_broadcast', payload);
  });
}

// ── 9b. WhatsApp Long-Press Message Actions & Right-Click Context Menu ───────
let waCtxState = { serial: null, targets: [], xPct: 45, yPct: 70, targetMode: 'coords', inlineAction: null };

document.querySelectorAll('.console-tab-btn').forEach(btn => {
  btn.addEventListener('click', () => {
    const tab = btn.getAttribute('data-tab');
    document.querySelectorAll('.console-tab-btn').forEach(b => {
      const active = b === btn;
      b.classList.toggle('is-active', active);
      b.setAttribute('aria-selected', active ? 'true' : 'false');
    });
    const bPanel = document.getElementById('tab-broadcast');
    const mPanel = document.getElementById('tab-msg-actions');
    const rPanel = document.getElementById('tab-reports');
    if (bPanel) bPanel.hidden = tab !== 'broadcast';
    if (mPanel) mPanel.hidden = tab !== 'msg-actions';
    if (rPanel) rPanel.hidden = tab !== 'reports';
  });
});

function dispatchWaMessageAction(opts) {
  const targets = opts.targetSerials?.length ? opts.targetSerials : getBatchActionTargets();
  if (targets.length === 0) {
    alert('No USB phones connected.');
    return;
  }
  const waAccountMode = opts.waAccountMode || getWaAccountMode();
  const minDelay = minJitterInput ? Math.max(250, parseFloat(minJitterInput.value) * 600) : 600;
  const maxDelay = maxJitterInput ? Math.max(minDelay, parseFloat(maxJitterInput.value) * 1000) : 1600;

  const payload = {
    ...opts,
    waAccountMode,
    targetSerials: targets,
    minDelay,
    maxDelay
  };
  lastAutomationJob = { kind: 'wa_msg_action', payload };
  socket.emit('adb_wa_msg_action', payload);
  logFeed(`Running WhatsApp [${opts.action}${opts.emoji ? ' ' + opts.emoji : ''}] (${waAccountMode}) on ${targets.length} phone(s)...`);
}

function closeWaContextMenu() {
  if (!waContextMenuEl) return;
  try {
    if (typeof waContextMenuEl.hidePopover === 'function') waContextMenuEl.hidePopover();
    else waContextMenuEl.classList.remove(':popover-open');
  } catch {}
}

function openWaContextMenu(event, { serial, targets, xPct, yPct }) {
  if (!waContextMenuEl || !waMenuAnchorEl) return;
  waCtxState = { serial, targets, xPct, yPct, targetMode: 'coords', inlineAction: null };

  if (waCtxScopeTextEl) {
    waCtxScopeTextEl.textContent = serial === masterAdbSerial
      ? `Mirror (${targets.length} phone${targets.length === 1 ? '' : 's'})`
      : `Single: ${serial}`;
  }
  if (waCtxModeToggleBtn) waCtxModeToggleBtn.textContent = 'Mode: Spot';
  if (waCtxInlineFormEl) waCtxInlineFormEl.style.display = 'none';
  if (waCtxInlineInputEl) waCtxInlineInputEl.value = '';

  const x = event.clientX;
  const y = event.clientY;
  if (CSS.supports('anchor-name: --a')) {
    waMenuAnchorEl.style.left = `${x}px`;
    waMenuAnchorEl.style.top = `${y}px`;
  } else {
    waContextMenuEl.style.left = `${Math.min(x, window.innerWidth - 245)}px`;
    waContextMenuEl.style.top = `${Math.min(y, window.innerHeight - 360)}px`;
  }

  try {
    waContextMenuEl.showPopover({ source: waMenuAnchorEl });
  } catch {
    waContextMenuEl.classList.add(':popover-open');
  }
}

if (waCtxModeToggleBtn) {
  waCtxModeToggleBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    waCtxState.targetMode = waCtxState.targetMode === 'coords' ? 'last' : 'coords';
    waCtxModeToggleBtn.textContent = waCtxState.targetMode === 'coords' ? 'Mode: Spot' : 'Mode: Last Msg';
  });
}

document.querySelectorAll('.ctx-wa-act').forEach(btn => {
  btn.addEventListener('click', () => {
    const action = btn.getAttribute('data-action');
    const emoji = btn.getAttribute('data-emoji') || '👍';
    const deleteMode = btn.getAttribute('data-del') || 'me';
    const pinDuration = btn.getAttribute('data-pin') || '7 days';
    const reportMode = btn.getAttribute('data-report-mode') || 'report_only';
    const matchKeywords = (action === 'report' && waCtxState.targetMode === 'last')
      ? (document.getElementById('barReportKeywords')?.value.trim() || '')
      : '';
    closeWaContextMenu();
    dispatchWaMessageAction({
      action,
      emoji,
      deleteMode,
      pinDuration,
      reportMode,
      matchKeywords,
      targetMode: waCtxState.targetMode,
      xPct: waCtxState.xPct,
      yPct: waCtxState.yPct,
      targetSerials: waCtxState.targets
    });
  });
});

document.querySelectorAll('[data-inline]').forEach(btn => {
  btn.addEventListener('click', (e) => {
    e.stopPropagation();
    const kind = btn.getAttribute('data-inline');
    waCtxState.inlineAction = kind;
    if (waCtxInlineFormEl && waCtxInlineInputEl) {
      waCtxInlineFormEl.style.display = 'flex';
      waCtxInlineInputEl.placeholder = kind === 'reply' ? 'Type reply ({Yes|Ok})...' : 'Contact or group name...';
      waCtxInlineInputEl.value = '';
      waCtxInlineInputEl.focus();
    }
  });
});

function submitCtxInlineForm() {
  if (!waCtxState.inlineAction || !waCtxInlineInputEl) return;
  const val = waCtxInlineInputEl.value.trim();
  if (waCtxState.inlineAction === 'reply' && !val) {
    waCtxInlineInputEl.focus();
    return;
  }
  const kind = waCtxState.inlineAction;
  closeWaContextMenu();
  dispatchWaMessageAction({
    action: kind,
    replyText: kind === 'reply' ? val : '',
    forwardTarget: kind === 'forward' ? val : '',
    targetMode: waCtxState.targetMode,
    xPct: waCtxState.xPct,
    yPct: waCtxState.yPct,
    targetSerials: waCtxState.targets
  });
}

if (waCtxInlineGoBtn) waCtxInlineGoBtn.addEventListener('click', submitCtxInlineForm);
if (waCtxInlineInputEl) {
  waCtxInlineInputEl.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { e.preventDefault(); submitCtxInlineForm(); }
  });
}

// Quick Message Actions Tab Buttons (Auto Last Message mode)
document.querySelectorAll('.bar-wa-act').forEach(btn => {
  btn.addEventListener('click', () => {
    const action = btn.getAttribute('data-action');
    const emoji = btn.getAttribute('data-emoji') || '👍';
    const deleteMode = btn.getAttribute('data-del') || 'me';
    const pinDuration = btn.getAttribute('data-pin') || '7 days';
    dispatchWaMessageAction({
      action,
      emoji,
      deleteMode,
      pinDuration,
      targetMode: 'last',
      targetSerials: getBatchActionTargets()
    });
  });
});

if (barReplyBtn) {
  barReplyBtn.addEventListener('click', () => {
    const replyText = barReplyInputEl?.value.trim() || '';
    if (!replyText) return alert('Enter a reply message first.');
    dispatchWaMessageAction({ action: 'reply', replyText, targetMode: 'last', targetSerials: getBatchActionTargets() });
  });
}

if (barForwardBtn) {
  barForwardBtn.addEventListener('click', () => {
    const forwardTarget = barForwardInputEl?.value.trim() || '';
    dispatchWaMessageAction({ action: 'forward', forwardTarget, targetMode: 'last', targetSerials: getBatchActionTargets() });
  });
}

const barSmartReportBtn = document.getElementById('barSmartReportBtn');
const barReportKeywordsEl = document.getElementById('barReportKeywords');
const barReportModeSelectEl = document.getElementById('barReportModeSelect');
if (barSmartReportBtn) {
  barSmartReportBtn.addEventListener('click', () => {
    const matchKeywords = barReportKeywordsEl?.value.trim() || '';
    const reportMode = barReportModeSelectEl?.value || 'report_only';
    dispatchWaMessageAction({
      action: 'report',
      reportMode,
      matchKeywords,
      incomingOnly: true,
      targetMode: matchKeywords ? 'keyword' : 'last',
      targetSerials: getBatchActionTargets()
    });
  });
}

if (abortWaActionBtn) {
  abortWaActionBtn.addEventListener('click', () => {
    socket.emit('adb_wa_msg_abort');
    logFeed('Stopping running WhatsApp action...');
  });
}

// ── 10. Socket.io Real-Time Listeners ────────────────────────────────────────
socket.on('connect', () => {
  if (networkStatusBadgeEl) {
    networkStatusBadgeEl.textContent = 'Ready';
    networkStatusBadgeEl.classList.add('is-online');
  }
  socket.emit('adb_request_sync');
});

socket.on('disconnect', () => {
  if (networkStatusBadgeEl) {
    networkStatusBadgeEl.textContent = 'Offline';
    networkStatusBadgeEl.classList.remove('is-online');
  }
});

function renderDiagnosticsBanner(issues) {
  if (!diagBannerEl || !diagBannerTextEl) return;
  if (!Array.isArray(issues) || issues.length === 0) {
    diagBannerEl.style.display = 'none';
    return;
  }
  const summary = issues.map(i => `${i.serial} (${i.state}): ${i.message}`).join(' | ');
  diagBannerTextEl.textContent = summary;
  diagBannerEl.style.display = 'flex';
}

socket.on('initial_state', ({ adbDevices: initialAdb, adbStreamConfig, adbDiagnostics, adbReports }) => {
  adbDevices.clear();
  if (initialAdb) initialAdb.forEach(d => adbDevices.set(d.serial, d));
  if (adbStreamConfig) {
    if (masterResSliderEl) { masterResSliderEl.value = adbStreamConfig.masterMaxSize; syncMasterResSlider?.(); }
    if (masterFpsSliderEl) { masterFpsSliderEl.value = adbStreamConfig.masterMaxFps; syncMasterFpsSlider?.(); }
    if (slaveResSliderEl) { slaveResSliderEl.value = adbStreamConfig.slaveMaxSize; syncSlaveResSlider?.(); }
    if (slaveFpsSliderEl) { slaveFpsSliderEl.value = adbStreamConfig.slaveMaxFps; syncSlaveFpsSlider?.(); }
  }
  renderDiagnosticsBanner(adbDiagnostics);
  if (adbReports) renderReports(adbReports);
  renderAndroidGrid(true);
  logFeed(`Ready. ${adbDevices.size} USB device(s) connected.`);
});

socket.on('adb_reports_update', (snap) => {
  renderReports(snap);
});

socket.on('adb_wa_discovered', (res) => {
  if (discoverClonesBtnEl) {
    discoverClonesBtnEl.disabled = false;
    discoverClonesBtnEl.textContent = 'Scan Clones';
  }
  const map = res?.instancesBySerial || {};
  const totalClones = Object.values(map).reduce((sum, list) => sum + (Array.isArray(list) ? list.length : 0), 0);
  logFeed(`Detected ${totalClones} WhatsApp account(s) across ${res?.count || 0} phone(s).`);
});

socket.on('adb_devices_update', (devices) => {
  const newSerials = new Set(devices.map(d => d.serial));
  for (const [serial, renderer] of videoRenderers) {
    if (!newSerials.has(serial)) {
      renderer.destroy();
      videoRenderers.delete(serial);
    }
  }
  for (const serial of lastAdbScreenshots.keys()) {
    if (!newSerials.has(serial)) lastAdbScreenshots.delete(serial);
  }

  adbDevices.clear();
  devices.forEach(d => adbDevices.set(d.serial, d));
  renderAndroidGrid(false);
});

socket.on('adb_diagnostics', (issues) => {
  renderDiagnosticsBanner(issues);
});

socket.on('adb_device_fault', ({ serial, message }) => {
  const dev = adbDevices.get(serial);
  if (dev) dev.fault = { message };
  updateCardMetadataInPlace();
  logFeed(`Device alert [${serial}]: ${message}`);
});

socket.on('adb_connect_result', (res) => {
  logFeed(res.message || (res.success ? 'Wi-Fi device connected.' : 'Connection failed.'));
});

socket.on('adb_master_changed', ({ masterSerial }) => {
  if (masterSerial && adbDevices.has(masterSerial) && masterAdbSerial !== masterSerial) {
    masterAdbSerial = masterSerial;
    renderAndroidGrid(true);
  }
});

socket.on('adb_stream_config', (cfg) => {
  if (!cfg) return;
  if (masterResSliderEl) { masterResSliderEl.value = cfg.masterMaxSize; syncMasterResSlider?.(); }
  if (masterFpsSliderEl) { masterFpsSliderEl.value = cfg.masterMaxFps; syncMasterFpsSlider?.(); }
  if (slaveResSliderEl) { slaveResSliderEl.value = cfg.slaveMaxSize; syncSlaveResSlider?.(); }
  if (slaveFpsSliderEl) { slaveFpsSliderEl.value = cfg.slaveMaxFps; syncSlaveFpsSlider?.(); }
});

socket.on('adb_h264', (pkt) => {
  if (!pkt || !pkt.serial || !pkt.data) return;
  getOrCreateRenderer(pkt.serial).pushPacket(pkt);
});

socket.on('adb_screenshot', ({ serial, screenshot }) => {
  // Snapshot fallback only renders if H.264 stream hasn't started yet
  const renderer = videoRenderers.get(serial);
  if (renderer && renderer.width > 0) return;

  lastAdbScreenshots.set(serial, screenshot);
  const canvas = document.getElementById(`adb-canvas-${serial}`);
  const img = document.getElementById(`adb-screen-${serial}`);
  const placeholder = document.getElementById(`adb-placeholder-${serial}`);
  if (img) {
    img.src = screenshot;
    img.style.display = 'block';
    if (canvas) canvas.style.display = 'none';
    if (placeholder) placeholder.style.display = 'none';
  }
  if (serial === masterAdbSerial && masterStudioModalEl?.open && masterStudioScreenEl) {
    masterStudioScreenEl.src = screenshot;
    masterStudioScreenEl.style.display = 'block';
    if (masterStudioCanvasEl) masterStudioCanvasEl.style.display = 'none';
    if (masterStudioPlaceholderEl) masterStudioPlaceholderEl.style.display = 'none';
  }
});

socket.on('adb_fault_report', (report) => {
  if (!faultReportBodyEl || !report) return;
  const rows = [];
  rows.push(`
    <div class="fault-item">
      <div class="fault-item-top">
        <span>Core Engine</span>
        <span class="${report.hasScrcpy ? 'fault-ok' : 'fault-bad'}">${report.hasScrcpy ? 'H.264 Ready' : 'Missing scrcpy-server'}</span>
      </div>
      <div class="field-hint">ADB: ${escapeHtml(report.adbBinary)}</div>
    </div>
  `);

  (report.pendingProblems || []).forEach(p => {
    rows.push(`
      <div class="fault-item">
        <div class="fault-item-top">
          <span>${escapeHtml(p.serial)}</span>
          <span class="fault-warn">${escapeHtml(p.state.toUpperCase())}</span>
        </div>
        <div>${escapeHtml(p.message)}</div>
      </div>
    `);
  });

  (report.devices || []).forEach(d => {
    const cls = d.status === 'optimal' ? 'fault-ok' : d.status === 'fault' ? 'fault-bad' : 'fault-warn';
    rows.push(`
      <div class="fault-item">
        <div class="fault-item-top">
          <span>${escapeHtml(d.model)} (${escapeHtml(d.serial)})</span>
          <span class="${cls}">${escapeHtml(d.status.toUpperCase())} (${escapeHtml(d.fpsRes)})</span>
        </div>
        <div class="field-hint">${escapeHtml(d.fault)}</div>
      </div>
    `);
  });

  if (report.devices?.length === 0 && report.pendingProblems?.length === 0) {
    rows.push('<p class="field-hint">No USB/Wi-Fi Android devices attached.</p>');
  }

  faultReportBodyEl.innerHTML = rows.join('');
});

socket.on('action_started', (data) => {
  logFeed(`Running ${data.type || 'task'} on ${data.target} (${data.total} phone(s))...`);
});

socket.on('action_progress', (data) => {
  logFeed(`[${data.current}/${data.total}] ${data.sessionId}: ${data.status}`);
});

socket.on('action_completed', () => {
  if (fireBroadcastBtn) {
    fireBroadcastBtn.disabled = false;
    const span = fireBroadcastBtn.querySelector('span');
    if (span) span.textContent = 'Send to Selected';
  }
  logFeed('Batch action completed.');
});

socket.on('operation_error', (data) => {
  logFeed(`Error: ${data.message}`);
  alert(data.message);
  if (fireBroadcastBtn) {
    fireBroadcastBtn.disabled = false;
    const span = fireBroadcastBtn.querySelector('span');
    if (span) span.textContent = 'Send to Selected';
  }
  if (discoverClonesBtnEl) {
    discoverClonesBtnEl.disabled = false;
    discoverClonesBtnEl.textContent = 'Scan Clones';
  }
});
