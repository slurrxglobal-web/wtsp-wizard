// Wtsp Wizard — Desktop USB Phone Farm Controller
const socket = (typeof window.io === 'function')
  ? window.io()
  : { on: () => {}, emit: () => {} };

// ── State ────────────────────────────────────────────────────────────────────
let adbDevices           = new Map(); // serial -> { serial, model, resolution, connectionType, status, isMaster }
let adbDisplayOrder      = JSON.parse(localStorage.getItem('wtsp_adb_order') || '[]');
let masterAdbSerial      = null;
let isMasterModalOpen    = false;
let isFollowMouseEnabled = true;
let draggedId            = null;

let lastAdbScreenshots   = new Map(); // serial -> dataUrl
let lastAdbBinaryFrames  = new Map(); // serial -> ArrayBuffer
const canvasDrawState    = new Map(); // canvasId -> { drawing: boolean, pendingBuf: ArrayBuffer|null }

let mouseRafPending = false;
let targetCursorX   = 0;
let targetCursorY   = 0;

function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

// ── DOM Elements ────────────────────────────────────────────────────────────
const totalUnitsCountEl    = document.getElementById('totalUnitsCount');
const activeUnitsCountEl   = document.getElementById('activeUnitsCount');
const activeFilterCountEl  = document.getElementById('activeFilterCount');
const fleetStatusTextEl    = document.getElementById('fleetStatusText');
const phoneFarmGridEl      = document.getElementById('phoneFarmGrid');
const feedStreamEl         = document.getElementById('feedStream');
const networkStatusBadgeEl = document.getElementById('networkStatusBadge');

const appVersionTagEl      = document.getElementById('appVersionTag');
const deviceIdBadgeEl      = document.getElementById('deviceIdBadge');
const deviceIdTextEl       = document.getElementById('deviceIdText');
const licenseLockOverlayEl = document.getElementById('licenseLockOverlay');
const licenseLockMessageEl = document.getElementById('licenseLockMessage');
const lockDeviceIdCodeEl   = document.getElementById('lockDeviceIdCode');
const retryLicenseBtn      = document.getElementById('retryLicenseBtn');
const windowControlsEl     = document.getElementById('windowControls');
const winMinBtn            = document.getElementById('winMinBtn');
const winMaxBtn            = document.getElementById('winMaxBtn');
const winCloseBtn          = document.getElementById('winCloseBtn');
const checkUpdatesBtn      = document.getElementById('checkUpdatesBtn');
const updateBtnLabelEl     = document.getElementById('updateBtnLabel');
const updateBannerEl       = document.getElementById('updateBanner');
const updateBannerTextEl   = document.getElementById('updateBannerText');
const downloadUpdateBtn    = document.getElementById('downloadUpdateBtn');
const installUpdateBtn     = document.getElementById('installUpdateBtn');
const dismissUpdateBtn     = document.getElementById('dismissUpdateBtn');

const scanAdbBtn           = document.getElementById('scanAdbBtn');
const refreshFleetBtn      = document.getElementById('refreshFleetBtn');
const wakeAdbBtn           = document.getElementById('wakeAdbBtn');
const homeAdbBtn           = document.getElementById('homeAdbBtn');
const launchWaBtn          = document.getElementById('launchWaBtn');
const openMasterStudioBtn  = document.getElementById('openMasterStudioBtn');
const toggleFollowMouseBtn = document.getElementById('toggleFollowMouseBtn');
const modalFollowMouseBtn  = document.getElementById('modalFollowMouseBtn');
const modalRefreshBtn      = document.getElementById('modalRefreshBtn');

const quickTypeInputEl     = document.getElementById('quickTypeInput');
const quickTypeSendBtn     = document.getElementById('quickTypeSendBtn');
const quickTypeEnterBtn    = document.getElementById('quickTypeEnterBtn');
const modalQuickInputEl    = document.getElementById('modalQuickInput');
const modalQuickSendBtn    = document.getElementById('modalQuickSendBtn');
const modalQuickEnterBtn   = document.getElementById('modalQuickEnterBtn');

const targetRecipientInput  = document.getElementById('targetRecipient');
const broadcastMessageInput = document.getElementById('broadcastMessage');
const fireBroadcastBtn      = document.getElementById('fireBroadcastBtn');
const minJitterInput        = document.getElementById('minJitter');
const maxJitterInput        = document.getElementById('maxJitter');

const masterStudioModalEl       = document.getElementById('masterStudioModal');
const closeMasterStudioBtn      = document.getElementById('closeMasterStudioBtn');
const masterFocusTitleEl        = document.getElementById('masterFocusTitle');
const masterStudioViewportEl    = document.getElementById('masterStudioViewport');
const masterStudioCanvasEl      = document.getElementById('masterStudioCanvas');
const masterStudioScreenEl      = document.getElementById('masterStudioScreen');
const masterStudioPlaceholderEl = document.getElementById('masterStudioPlaceholder');
const masterTouchRingEl         = document.getElementById('masterTouchRing');

// ── 0. Desktop IPC (Window Controls, License Guard & Auto-Updater) ────────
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

  if (checkUpdatesBtn) {
    checkUpdatesBtn.addEventListener('click', () => {
      window.desktopAPI.checkForUpdates();
    });
  }
  if (downloadUpdateBtn) {
    downloadUpdateBtn.addEventListener('click', () => {
      downloadUpdateBtn.disabled = true;
      window.desktopAPI.downloadUpdate();
    });
  }
  if (installUpdateBtn) {
    installUpdateBtn.addEventListener('click', () => {
      window.desktopAPI.installUpdate();
    });
  }
  if (dismissUpdateBtn && updateBannerEl) {
    dismissUpdateBtn.addEventListener('click', () => {
      updateBannerEl.style.display = 'none';
    });
  }

  window.desktopAPI.onUpdateStatus((status) => {
    if (!updateBannerEl || !updateBannerTextEl) return;
    updateBannerTextEl.textContent = status.message || '';

    if (status.state === 'checking') {
      if (updateBtnLabelEl) updateBtnLabelEl.textContent = 'Checking...';
    } else {
      if (updateBtnLabelEl) updateBtnLabelEl.textContent = 'Check Updates';
    }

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

// ── 1. Accurate Coordinates & Ordered GPU Canvas Renderer ───────────────────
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

async function drawJpegBufferToCanvas(canvas, buf) {
  if (!canvas || !buf) return;
  const key = canvas.id;
  let state = canvasDrawState.get(key);
  if (!state) {
    state = { drawing: false, pendingBuf: null };
    canvasDrawState.set(key, state);
  }
  state.pendingBuf = buf;
  if (state.drawing) return;

  state.drawing = true;
  try {
    while (state.pendingBuf) {
      const nextBuf = state.pendingBuf;
      state.pendingBuf = null;
      const blob = new Blob([nextBuf], { type: 'image/jpeg' });
      const bitmap = await createImageBitmap(blob);
      if (canvas.width !== bitmap.width || canvas.height !== bitmap.height) {
        canvas.width = bitmap.width;
        canvas.height = bitmap.height;
      }
      const ctx = canvas.getContext('2d', { alpha: false });
      ctx.drawImage(bitmap, 0, 0);
      bitmap.close();
    }
  } catch {
    // ignore transient decode error
  } finally {
    state.drawing = false;
  }
}

// ── 2. Logger & Cursor Mirroring ────────────────────────────────────────────
function logFeed(msg) {
  if (!feedStreamEl) return;
  const time = new Date().toLocaleTimeString();
  feedStreamEl.textContent = `[${time}] ${msg}`;
}

function updateFollowMouseUI() {
  const text = isFollowMouseEnabled ? 'Cursor Sync: On' : 'Cursor Sync: Off';
  [toggleFollowMouseBtn, modalFollowMouseBtn].forEach(btn => {
    if (btn) {
      btn.textContent = text;
      btn.classList.toggle('active-toggle', isFollowMouseEnabled);
      btn.classList.toggle('inactive-toggle', !isFollowMouseEnabled);
    }
  });
  if (!isFollowMouseEnabled) {
    document.querySelectorAll('.ghost-cursor').forEach(c => c.classList.remove('visible'));
  }
}

function toggleFollowMouse() {
  isFollowMouseEnabled = !isFollowMouseEnabled;
  updateFollowMouseUI();
  logFeed(`Cursor sync ${isFollowMouseEnabled ? 'enabled' : 'disabled'}`);
}

if (toggleFollowMouseBtn) toggleFollowMouseBtn.addEventListener('click', toggleFollowMouse);
if (modalFollowMouseBtn) modalFollowMouseBtn.addEventListener('click', toggleFollowMouse);

function setSlaveCursorsState(stateClass, enabled) {
  document.querySelectorAll('.ghost-cursor').forEach(c => {
    const card = c.closest('.device-card');
    if (card && card.id !== `device-card-${masterAdbSerial}`) {
      c.classList.toggle(stateClass, enabled);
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
      document.querySelectorAll('.ghost-cursor').forEach(cursor => {
        const card = cursor.closest('.device-card');
        if (card && card.id !== `device-card-${masterAdbSerial}`) {
          cursor.style.left = `${targetCursorX}%`;
          cursor.style.top  = `${targetCursorY}%`;
          cursor.classList.add('visible');
        }
      });
      mouseRafPending = false;
    });
  }
}

// ── 3. Phone Grid Renderer ──────────────────────────────────────────────────
function renderAndroidGrid() {
  const currentSerials = Array.from(adbDevices.keys());
  adbDisplayOrder = adbDisplayOrder.filter(s => adbDevices.has(s));
  for (const s of currentSerials) {
    if (!adbDisplayOrder.includes(s)) adbDisplayOrder.push(s);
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

  if (totalCount === 0) {
    phoneFarmGridEl.innerHTML = `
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
    `;
    return;
  }

  phoneFarmGridEl.innerHTML = '';

  adbDisplayOrder.forEach((serial) => {
    const dev = adbDevices.get(serial);
    if (!dev) return;

    const isMaster = (dev.serial === masterAdbSerial);
    const safeModel = escapeHtml(dev.model || 'Android');
    const safeSerial = escapeHtml(dev.serial);
    const cachedFrame = lastAdbScreenshots.get(dev.serial);

    const card = document.createElement('div');
    card.className = `device-card ${isMaster ? 'is-master' : ''}`;
    card.id = `device-card-${dev.serial}`;
    card.setAttribute('draggable', 'false');
    card.setAttribute('data-id', dev.serial);

    card.innerHTML = `
      <div class="phone-notch"><div class="phone-notch-pill"></div></div>
      <div class="device-card-header" title="Drag header to reorder">
        <div class="instance-label">
          <span>${safeModel}</span>
          ${isMaster ? '<span class="master-indicator">MASTER</span>' : ''}
        </div>
        <span class="instance-tag">${escapeHtml((dev.connectionType || 'usb').toUpperCase())}</span>
      </div>

      <div class="phone-screen-viewport adb-viewport" id="viewport-${safeSerial}" data-serial="${safeSerial}" style="aspect-ratio: 9/16;">
        <div class="ghost-cursor" id="cursor-${safeSerial}"></div>
        <div class="touch-hold-ring" id="hold-ring-${safeSerial}"></div>
        <canvas
          id="adb-canvas-${safeSerial}"
          class="android-screen-img"
          style="display: none;"
        ></canvas>
        <img
          id="adb-screen-${safeSerial}"
          class="android-screen-img"
          src="${cachedFrame || ''}"
          alt="Device Screen"
          style="display: ${cachedFrame ? 'block' : 'none'};"
        >
        <div class="puppet-placeholder" id="adb-placeholder-${safeSerial}" style="display: ${cachedFrame ? 'none' : 'flex'};">
          <div class="unpaired-title">${safeModel}</div>
          <div class="unpaired-subtitle" style="margin-top: 4px;">Starting video stream...</div>
        </div>
      </div>

      <div class="android-soft-nav">
        <button class="android-nav-btn adb-key-btn" data-serial="${safeSerial}" data-key="4" title="Back">Back</button>
        <button class="android-nav-btn adb-key-btn" data-serial="${safeSerial}" data-key="3" title="Home">Home</button>
        <button class="android-nav-btn adb-key-btn" data-serial="${safeSerial}" data-key="187" title="Recent Apps">Apps</button>
      </div>

      <div class="device-card-footer">
        <button class="btn-card btn-master ${isMaster ? 'is-active' : ''} adb-master-btn" data-serial="${safeSerial}">
          ${isMaster ? 'Master' : 'Set Master'}
        </button>
        ${isMaster ? `
          <button class="btn-card adb-expand-btn" data-serial="${safeSerial}" title="Expand Master View">
            Expand
          </button>
        ` : ''}
        <button class="btn-card adb-open-wa-btn" data-serial="${safeSerial}" title="Open WhatsApp on this phone">
          WhatsApp
        </button>
      </div>
    `;

    phoneFarmGridEl.appendChild(card);

    const cachedBin = lastAdbBinaryFrames.get(dev.serial);
    if (cachedBin) {
      const c = document.getElementById(`adb-canvas-${dev.serial}`);
      const p = document.getElementById(`adb-placeholder-${dev.serial}`);
      const i = document.getElementById(`adb-screen-${dev.serial}`);
      if (c) {
        c.style.display = 'block';
        if (i) i.style.display = 'none';
        if (p) p.style.display = 'none';
        drawJpegBufferToCanvas(c, cachedBin);
      }
    }
  });

  attachAndroidInteractiveEvents();
  attachDragAndDropEvents();
}

// ── 4. Touch, Long-Press, Swipe, Scroll & Soft Keys ─────────────────────────
function attachAndroidInteractiveEvents() {
  document.querySelectorAll('.adb-master-btn').forEach(btn => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      const serial = btn.getAttribute('data-serial');
      masterAdbSerial = serial;
      socket.emit('adb_set_master', { serial });
      logFeed(`Master device set to ${serial}`);
      renderAndroidGrid();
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
        socket.emit('adb_key', { keyCode });
        logFeed(`Master [${keyName}] mirrored to all phones`);
      } else {
        socket.emit('adb_single_key', { serial, keyCode });
        logFeed(`Sent [${keyName}] to ${serial}`);
      }
    });
  });

  document.querySelectorAll('.adb-viewport').forEach(vp => {
    const serial = vp.getAttribute('data-serial');
    const dev = adbDevices.get(serial);
    const nativeW = dev?.resolution?.width || 1080;
    const nativeH = dev?.resolution?.height || 1920;
    const ringEl = document.getElementById(`hold-ring-${serial}`);

    let pointerStart = null;
    let holdTimer = null;
    let isHolding = false;

    const clearPressVisuals = () => {
      if (holdTimer) { clearTimeout(holdTimer); holdTimer = null; }
      isHolding = false;
      vp.classList.remove('is-pressing', 'is-holding');
      if (ringEl) ringEl.classList.remove('active', 'holding');
      if (serial === masterAdbSerial) {
        setSlaveCursorsState('is-pressing', false);
        setSlaveCursorsState('is-holding', false);
      }
    };

    vp.addEventListener('pointerdown', (e) => {
      if (e.button !== 0) return;
      const mediaEl = getActiveAndroidMediaEl(serial);
      const coords = calculateAccurateCoordinates(e, vp, mediaEl, nativeW, nativeH);
      pointerStart = { clientX: e.clientX, clientY: e.clientY, time: Date.now(), ...coords };
      isHolding = false;

      vp.classList.add('is-pressing');
      if (serial === masterAdbSerial) setSlaveCursorsState('is-pressing', true);

      if (ringEl) {
        const vpRect = vp.getBoundingClientRect();
        ringEl.style.left = `${((e.clientX - vpRect.left) / vpRect.width) * 100}%`;
        ringEl.style.top  = `${((e.clientY - vpRect.top) / vpRect.height) * 100}%`;
        ringEl.classList.remove('holding');
        ringEl.classList.add('active');
      }

      holdTimer = setTimeout(() => {
        if (!pointerStart) return;
        isHolding = true;
        vp.classList.add('is-holding');
        if (ringEl) {
          ringEl.classList.remove('active');
          ringEl.classList.add('holding');
        }
        if (serial === masterAdbSerial) setSlaveCursorsState('is-holding', true);
      }, 320);
    });

    vp.addEventListener('pointermove', (e) => {
      if (!pointerStart) return;
      if (Math.hypot(e.clientX - pointerStart.clientX, e.clientY - pointerStart.clientY) > 12) {
        if (holdTimer) { clearTimeout(holdTimer); holdTimer = null; }
        isHolding = false;
        vp.classList.remove('is-holding');
        if (ringEl) ringEl.classList.remove('holding', 'active');
        if (serial === masterAdbSerial) setSlaveCursorsState('is-holding', false);
      }
    });

    vp.addEventListener('pointerup', (e) => {
      if (!pointerStart) return;
      const heldMs = Date.now() - pointerStart.time;
      const dx = e.clientX - pointerStart.clientX;
      const dy = e.clientY - pointerStart.clientY;
      const dist = Math.hypot(dx, dy);
      const mediaEl = getActiveAndroidMediaEl(serial);
      const endCoords = calculateAccurateCoordinates(e, vp, mediaEl, nativeW, nativeH);
      const startCopy = pointerStart;
      const wasHold = isHolding || heldMs >= 450;

      pointerStart = null;
      clearPressVisuals();

      if (dist > 12) {
        const durationMs = Math.max(120, Math.min(550, heldMs));
        if (serial === masterAdbSerial) {
          socket.emit('adb_swipe', {
            x1Pct: startCopy.xPct, y1Pct: startCopy.yPct,
            x2Pct: endCoords.xPct, y2Pct: endCoords.yPct,
            durationMs
          });
          logFeed(`Master swipe mirrored to ${adbDevices.size} phone(s)`);
        } else {
          socket.emit('adb_single_swipe', {
            serial,
            x1Pct: startCopy.xPct, y1Pct: startCopy.yPct,
            x2Pct: endCoords.xPct, y2Pct: endCoords.yPct,
            durationMs
          });
        }
      } else if (wasHold) {
        const holdDur = Math.max(550, Math.min(1800, heldMs));
        if (serial === masterAdbSerial) {
          socket.emit('adb_long_press', { xPct: endCoords.xPct, yPct: endCoords.yPct, durationMs: holdDur });
          logFeed(`Long press (${Math.round(endCoords.xPct)}%, ${Math.round(endCoords.yPct)}%) mirrored`);
        } else {
          socket.emit('adb_single_long_press', { serial, xPct: endCoords.xPct, yPct: endCoords.yPct, durationMs: holdDur });
          logFeed(`Long press on ${serial}`);
        }
      } else {
        if (serial === masterAdbSerial) {
          socket.emit('adb_tap', { xPct: endCoords.xPct, yPct: endCoords.yPct });
          logFeed(`Tap (${Math.round(endCoords.xPct)}%, ${Math.round(endCoords.yPct)}%) mirrored`);
        } else {
          socket.emit('adb_single_tap', { serial, xPct: endCoords.xPct, yPct: endCoords.yPct });
          logFeed(`Single tap on ${serial}`);
        }
      }
    });

    vp.addEventListener('pointercancel', () => { pointerStart = null; clearPressVisuals(); });
    vp.addEventListener('pointerleave', () => { if (!pointerStart) clearPressVisuals(); });

    vp.addEventListener('wheel', (e) => {
      e.preventDefault();
      const swipeDown = e.deltaY < 0;
      const y1Pct = swipeDown ? 35 : 70;
      const y2Pct = swipeDown ? 70 : 35;
      if (serial === masterAdbSerial) {
        socket.emit('adb_swipe', { x1Pct: 50, y1Pct, x2Pct: 50, y2Pct, durationMs: 200 });
      } else {
        socket.emit('adb_single_swipe', { serial, x1Pct: 50, y1Pct, x2Pct: 50, y2Pct, durationMs: 200 });
      }
    }, { passive: false });
  });

  if (masterAdbSerial && adbDevices.has(masterAdbSerial)) {
    const masterVp = document.getElementById(`viewport-${masterAdbSerial}`);
    if (masterVp) {
      masterVp.addEventListener('mousemove', (e) => {
        if (!isFollowMouseEnabled) return;
        const rect = masterVp.getBoundingClientRect();
        scheduleCursorUpdate(
          ((e.clientX - rect.left) / rect.width) * 100,
          ((e.clientY - rect.top) / rect.height) * 100
        );
      });
      masterVp.addEventListener('mouseleave', () => {
        document.querySelectorAll('.ghost-cursor').forEach(c => c.classList.remove('visible'));
      });
    }
  }
}

// ── 5. Header-Only Drag and Drop Reordering ─────────────────────────────────
function attachDragAndDropEvents() {
  const cards = document.querySelectorAll('.device-card');

  cards.forEach(card => {
    const header = card.querySelector('.device-card-header');
    if (header) {
      header.addEventListener('mousedown', () => card.setAttribute('draggable', 'true'));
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
        renderAndroidGrid();
      }
    });
  });
}

// ── 6. Master Expanded Modal ────────────────────────────────────────────────
function openMasterStudio() {
  if (!masterAdbSerial) return;
  isMasterModalOpen = true;

  if (masterFocusTitleEl) {
    masterFocusTitleEl.textContent = masterAdbSerial;
  }

  const cachedBin = lastAdbBinaryFrames.get(masterAdbSerial);
  const cachedFrame = lastAdbScreenshots.get(masterAdbSerial);

  if (masterStudioCanvasEl && masterStudioScreenEl && masterStudioPlaceholderEl) {
    if (cachedBin) {
      masterStudioScreenEl.style.display = 'none';
      masterStudioCanvasEl.style.display = 'block';
      masterStudioPlaceholderEl.style.display = 'none';
      drawJpegBufferToCanvas(masterStudioCanvasEl, cachedBin);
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

  if (masterStudioModalEl) masterStudioModalEl.classList.add('show');
}

function closeMasterStudio() {
  isMasterModalOpen = false;
  if (masterStudioModalEl) masterStudioModalEl.classList.remove('show');
}

if (openMasterStudioBtn) openMasterStudioBtn.addEventListener('click', openMasterStudio);
if (closeMasterStudioBtn) closeMasterStudioBtn.addEventListener('click', closeMasterStudio);

if (masterStudioViewportEl) {
  let modalPointerStart = null;
  let modalHoldTimer = null;
  let modalIsHolding = false;

  const clearModalPress = () => {
    if (modalHoldTimer) { clearTimeout(modalHoldTimer); modalHoldTimer = null; }
    modalIsHolding = false;
    masterStudioViewportEl.classList.remove('is-pressing', 'is-holding');
    if (masterTouchRingEl) masterTouchRingEl.classList.remove('active', 'holding');
    setSlaveCursorsState('is-pressing', false);
    setSlaveCursorsState('is-holding', false);
  };

  masterStudioViewportEl.addEventListener('pointerdown', (e) => {
    if (e.button !== 0 || !masterAdbSerial) return;
    const dev = adbDevices.get(masterAdbSerial);
    const nativeW = dev?.resolution?.width || 1080;
    const nativeH = dev?.resolution?.height || 1920;
    const coords = calculateAccurateCoordinates(e, masterStudioViewportEl, getActiveMasterMediaEl(), nativeW, nativeH);
    modalPointerStart = { clientX: e.clientX, clientY: e.clientY, time: Date.now(), ...coords };
    modalIsHolding = false;

    masterStudioViewportEl.classList.add('is-pressing');
    setSlaveCursorsState('is-pressing', true);

    if (masterTouchRingEl) {
      const vpRect = masterStudioViewportEl.getBoundingClientRect();
      masterTouchRingEl.style.left = `${((e.clientX - vpRect.left) / vpRect.width) * 100}%`;
      masterTouchRingEl.style.top  = `${((e.clientY - vpRect.top) / vpRect.height) * 100}%`;
      masterTouchRingEl.classList.remove('holding');
      masterTouchRingEl.classList.add('active');
    }

    modalHoldTimer = setTimeout(() => {
      if (!modalPointerStart) return;
      modalIsHolding = true;
      masterStudioViewportEl.classList.add('is-holding');
      if (masterTouchRingEl) {
        masterTouchRingEl.classList.remove('active');
        masterTouchRingEl.classList.add('holding');
      }
      setSlaveCursorsState('is-holding', true);
    }, 320);
  });

  masterStudioViewportEl.addEventListener('pointermove', (e) => {
    if (!modalPointerStart) return;
    if (Math.hypot(e.clientX - modalPointerStart.clientX, e.clientY - modalPointerStart.clientY) > 12) {
      if (modalHoldTimer) { clearTimeout(modalHoldTimer); modalHoldTimer = null; }
      modalIsHolding = false;
      masterStudioViewportEl.classList.remove('is-holding');
      if (masterTouchRingEl) masterTouchRingEl.classList.remove('holding', 'active');
      setSlaveCursorsState('is-holding', false);
    }
  });

  masterStudioViewportEl.addEventListener('pointerup', (e) => {
    if (!masterAdbSerial || !modalPointerStart) return;
    const dev = adbDevices.get(masterAdbSerial);
    const nativeW = dev?.resolution?.width || 1080;
    const nativeH = dev?.resolution?.height || 1920;
    const heldMs = Date.now() - modalPointerStart.time;
    const dx = e.clientX - modalPointerStart.clientX;
    const dy = e.clientY - modalPointerStart.clientY;
    const endCoords = calculateAccurateCoordinates(e, masterStudioViewportEl, getActiveMasterMediaEl(), nativeW, nativeH);
    const startCopy = modalPointerStart;
    const wasHold = modalIsHolding || heldMs >= 450;

    modalPointerStart = null;
    clearModalPress();

    if (Math.hypot(dx, dy) > 12) {
      const durationMs = Math.max(120, Math.min(550, heldMs));
      socket.emit('adb_swipe', {
        x1Pct: startCopy.xPct, y1Pct: startCopy.yPct,
        x2Pct: endCoords.xPct, y2Pct: endCoords.yPct,
        durationMs
      });
      logFeed('Master swipe mirrored');
    } else if (wasHold) {
      const holdDur = Math.max(550, Math.min(1800, heldMs));
      socket.emit('adb_long_press', { xPct: endCoords.xPct, yPct: endCoords.yPct, durationMs: holdDur });
      logFeed('Master long press mirrored');
    } else {
      socket.emit('adb_tap', { xPct: endCoords.xPct, yPct: endCoords.yPct });
      logFeed(`Tap (${Math.round(endCoords.xPct)}%, ${Math.round(endCoords.yPct)}%)`);
    }
  });

  masterStudioViewportEl.addEventListener('pointercancel', () => { modalPointerStart = null; clearModalPress(); });
  masterStudioViewportEl.addEventListener('pointerleave', () => { if (!modalPointerStart) clearModalPress(); });

  masterStudioViewportEl.addEventListener('wheel', (e) => {
    if (!masterAdbSerial) return;
    e.preventDefault();
    const swipeDown = e.deltaY < 0;
    socket.emit('adb_swipe', {
      x1Pct: 50, y1Pct: swipeDown ? 35 : 70,
      x2Pct: 50, y2Pct: swipeDown ? 70 : 35,
      durationMs: 200
    });
  }, { passive: false });

  masterStudioViewportEl.addEventListener('mousemove', (e) => {
    if (!masterAdbSerial || !isFollowMouseEnabled) return;
    const rect = masterStudioViewportEl.getBoundingClientRect();
    scheduleCursorUpdate(
      ((e.clientX - rect.left) / rect.width) * 100,
      ((e.clientY - rect.top) / rect.height) * 100
    );
  });

  masterStudioViewportEl.addEventListener('mouseleave', () => {
    document.querySelectorAll('.ghost-cursor').forEach(c => c.classList.remove('visible'));
  });
}

document.querySelectorAll('.modal-adb-key').forEach(btn => {
  btn.addEventListener('click', (e) => {
    e.stopPropagation();
    const keyCode = parseInt(btn.getAttribute('data-key'), 10);
    socket.emit('adb_key', { keyCode });
    const keyName = keyCode === 4 ? 'Back' : keyCode === 3 ? 'Home' : keyCode === 187 ? 'Apps' : keyCode === 224 ? 'Wake' : 'Enter';
    logFeed(`Sent [${keyName}] to all phones`);
  });
});

// ── 7. Quick Text, Action Buttons & Targeted Send ───────────────────────────
function sendQuickAndroidText(inputEl, pressEnter = false) {
  if (!inputEl) return;
  const text = inputEl.value.trim();
  if (!text) return;
  if (adbDevices.size === 0) {
    alert('No USB phones connected');
    return;
  }
  socket.emit('adb_text', { text });
  if (pressEnter) {
    const delayMs = Math.max(300, Math.min(2000, text.length * 35));
    setTimeout(() => socket.emit('adb_key', { keyCode: 66 }), delayMs);
  }
  logFeed(`Sent text to ${adbDevices.size} phone(s)${pressEnter ? ' + Enter' : ''}`);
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

  if (e.key === 'Escape') {
    if (isMasterModalOpen) closeMasterStudio();
    return;
  }

  if (!masterAdbSerial) return;
  if (e.key.length === 1) {
    socket.emit('adb_text', { text: e.key });
  } else if (e.key === 'Backspace') {
    socket.emit('adb_key', { keyCode: 67 });
  } else if (e.key === 'Enter') {
    socket.emit('adb_key', { keyCode: 66 });
  }
});

function triggerSystemRefresh() {
  logFeed('Refreshing ADB and restarting all device streams...');
  lastAdbBinaryFrames.clear();
  lastAdbScreenshots.clear();
  socket.emit('adb_refresh');
}

if (scanAdbBtn) {
  scanAdbBtn.addEventListener('click', () => {
    logFeed('Scanning connected USB phones...');
    socket.emit('adb_scan');
  });
}
if (refreshFleetBtn) refreshFleetBtn.addEventListener('click', triggerSystemRefresh);
if (modalRefreshBtn) modalRefreshBtn.addEventListener('click', triggerSystemRefresh);
if (wakeAdbBtn) {
  wakeAdbBtn.addEventListener('click', () => {
    logFeed('Waking all screens...');
    socket.emit('adb_wake_all');
  });
}
if (homeAdbBtn) {
  homeAdbBtn.addEventListener('click', () => {
    logFeed('Sending Home key to all phones...');
    socket.emit('adb_key', { keyCode: 3 });
  });
}
if (launchWaBtn) {
  launchWaBtn.addEventListener('click', () => {
    logFeed('Opening WhatsApp on all connected phones...');
    socket.emit('adb_launch_wa');
  });
}

if (fireBroadcastBtn) {
  fireBroadcastBtn.addEventListener('click', () => {
    const message = broadcastMessageInput ? broadcastMessageInput.value.trim() : '';
    const target  = targetRecipientInput  ? targetRecipientInput.value.trim()  : '';

    if (!message) {
      alert('Enter a message to send.');
      return;
    }
    if (adbDevices.size === 0) {
      alert('No USB phones connected.');
      return;
    }

    const minDelay = minJitterInput ? parseFloat(minJitterInput.value) * 1000 : 1000;
    const maxDelay = maxJitterInput ? parseFloat(maxJitterInput.value) * 1000 : 2500;

    fireBroadcastBtn.disabled = true;
    const span = fireBroadcastBtn.querySelector('span');
    if (span) span.textContent = 'Sending...';
    logFeed(`Dispatching to ${target || 'active chats'} from ${adbDevices.size} phone(s)...`);

    socket.emit('adb_broadcast', { target, message, minDelay, maxDelay, autoSend: true });
  });
}

// ── 8. Socket.io Listeners ──────────────────────────────────────────────────
socket.on('connect', () => {
  if (networkStatusBadgeEl) {
    networkStatusBadgeEl.textContent = 'Ready';
    networkStatusBadgeEl.classList.add('is-online');
  }
});

socket.on('disconnect', () => {
  if (networkStatusBadgeEl) {
    networkStatusBadgeEl.textContent = 'Offline';
    networkStatusBadgeEl.classList.remove('is-online');
  }
});

socket.on('initial_state', ({ adbDevices: initialAdb }) => {
  adbDevices.clear();
  if (initialAdb) initialAdb.forEach(d => adbDevices.set(d.serial, d));
  renderAndroidGrid();
  logFeed(`Ready. ${adbDevices.size} USB device(s) connected.`);
});

socket.on('adb_devices_update', (devices) => {
  adbDevices.clear();
  devices.forEach(d => adbDevices.set(d.serial, d));
  for (const serial of lastAdbScreenshots.keys()) {
    if (!adbDevices.has(serial)) lastAdbScreenshots.delete(serial);
  }
  for (const serial of lastAdbBinaryFrames.keys()) {
    if (!adbDevices.has(serial)) lastAdbBinaryFrames.delete(serial);
  }
  renderAndroidGrid();
  logFeed(`Synced ${adbDevices.size} connected phone(s).`);
});

socket.on('adb_master_changed', ({ masterSerial }) => {
  if (masterSerial && adbDevices.has(masterSerial) && masterAdbSerial !== masterSerial) {
    masterAdbSerial = masterSerial;
    renderAndroidGrid();
  }
});

const pendingAdbFrames = new Map();
const pendingBinaryFrames = new Map();
let adbFrameRafPending = false;
let binaryFrameRafPending = false;

socket.on('adb_frame', ({ serial, data }) => {
  lastAdbBinaryFrames.set(serial, data);
  pendingBinaryFrames.set(serial, data);

  if (!binaryFrameRafPending) {
    binaryFrameRafPending = true;
    requestAnimationFrame(() => {
      binaryFrameRafPending = false;
      for (const [s, buf] of pendingBinaryFrames) {
        const canvas = document.getElementById(`adb-canvas-${s}`);
        const img = document.getElementById(`adb-screen-${s}`);
        const placeholder = document.getElementById(`adb-placeholder-${s}`);

        if (canvas) {
          canvas.style.display = 'block';
          if (img) img.style.display = 'none';
          if (placeholder) placeholder.style.display = 'none';
          drawJpegBufferToCanvas(canvas, buf);
        }

        if (s === masterAdbSerial && isMasterModalOpen && masterStudioCanvasEl) {
          masterStudioCanvasEl.style.display = 'block';
          if (masterStudioScreenEl) masterStudioScreenEl.style.display = 'none';
          if (masterStudioPlaceholderEl) masterStudioPlaceholderEl.style.display = 'none';
          drawJpegBufferToCanvas(masterStudioCanvasEl, buf);
        }
      }
      pendingBinaryFrames.clear();
    });
  }
});

socket.on('adb_screenshot', ({ serial, screenshot }) => {
  lastAdbScreenshots.set(serial, screenshot);
  pendingAdbFrames.set(serial, screenshot);

  if (!adbFrameRafPending) {
    adbFrameRafPending = true;
    requestAnimationFrame(() => {
      adbFrameRafPending = false;
      for (const [s, frame] of pendingAdbFrames) {
        const canvas = document.getElementById(`adb-canvas-${s}`);
        const img = document.getElementById(`adb-screen-${s}`);
        const placeholder = document.getElementById(`adb-placeholder-${s}`);

        if (img) {
          img.src = frame;
          img.style.display = 'block';
          if (canvas) canvas.style.display = 'none';
          if (placeholder) placeholder.style.display = 'none';
        }

        if (s === masterAdbSerial && isMasterModalOpen && masterStudioScreenEl) {
          masterStudioScreenEl.src = frame;
          masterStudioScreenEl.style.display = 'block';
          if (masterStudioCanvasEl) masterStudioCanvasEl.style.display = 'none';
          if (masterStudioPlaceholderEl) masterStudioPlaceholderEl.style.display = 'none';
        }
      }
      pendingAdbFrames.clear();
    });
  }
});

socket.on('action_started', (data) => {
  logFeed(`Dispatching to ${data.target} (${data.total} phone(s))...`);
});

socket.on('action_progress', (data) => {
  logFeed(`[${data.current}/${data.total}] ${data.sessionId}: ${data.status}`);
});

socket.on('action_completed', () => {
  if (fireBroadcastBtn) {
    fireBroadcastBtn.disabled = false;
    const span = fireBroadcastBtn.querySelector('span');
    if (span) span.textContent = 'Send to All';
  }
  logFeed('Dispatch completed across all phones.');
});

socket.on('operation_error', (data) => {
  logFeed(`Error: ${data.message}`);
  alert(data.message);
  if (fireBroadcastBtn) {
    fireBroadcastBtn.disabled = false;
    const span = fireBroadcastBtn.querySelector('span');
    if (span) span.textContent = 'Send to All';
  }
});
