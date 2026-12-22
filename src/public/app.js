// Wtsp Wizard — Multi-Device Fleet Controller (Real Android BlueStacks + Puppeteer Web)
const socket = io();

// ── State ────────────────────────────────────────────────────────────────────
let currentFleetMode     = 'android'; // 'android' | 'puppeteer'
let puppetSessions       = new Map(); // id -> session data
let puppetDisplayOrder   = JSON.parse(localStorage.getItem('wtsp_puppet_order') || '[]');
let masterSessionId      = null;

let adbDevices           = new Map(); // serial -> { serial, model, resolution, connectionType, status, isMaster }
let adbDisplayOrder      = JSON.parse(localStorage.getItem('wtsp_adb_order') || '[]');
let masterAdbSerial      = null;

let isMasterModalOpen    = false;
let isFollowMouseEnabled = true;      // Master cursor mirroring toggle
let draggedId            = null;      // Drag and drop tracking (works for both modes)

let lastAdbScreenshots    = new Map(); // serial -> dataUrl
let lastAdbBinaryFrames   = new Map(); // serial -> ArrayBuffer (JPEG)
let lastPuppetScreenshots = new Map(); // id -> dataUrl

function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

// Smooth mouse update animation frame tracking
let mouseRafPending = false;
let targetCursorX   = 0;
let targetCursorY   = 0;

// ── DOM Elements ────────────────────────────────────────────────────────────
const totalUnitsCountEl    = document.getElementById('totalUnitsCount');
const activeUnitsCountEl   = document.getElementById('activeUnitsCount');
const activeFilterCountEl  = document.getElementById('activeFilterCount');
const fleetStatusTextEl    = document.getElementById('fleetStatusText');
const phoneFarmGridEl      = document.getElementById('phoneFarmGrid');
const feedStreamEl         = document.getElementById('feedStream');
const themeSelectorEl      = document.getElementById('themeSelector');
const mainFleetTitleEl     = document.getElementById('mainFleetTitle');
const fleetHintTextEl      = document.getElementById('fleetHintText');

// Mode Switcher Elements
const modeAndroidBtn       = document.getElementById('modeAndroidBtn');
const modePuppetBtn        = document.getElementById('modePuppetBtn');
const androidCountBadge    = document.getElementById('androidCountBadge');
const puppetCountBadge     = document.getElementById('puppetCountBadge');
const androidHeaderActions = document.getElementById('androidHeaderActions');
const puppetHeaderActions  = document.getElementById('puppetHeaderActions');

// Action Buttons
const scanAdbBtn           = document.getElementById('scanAdbBtn');
const wakeAdbBtn           = document.getElementById('wakeAdbBtn');
const launchWaBtn          = document.getElementById('launchWaBtn');
const addSingleUnitBtn     = document.getElementById('addSingleUnitBtn');
const addBatchUnitsBtn     = document.getElementById('addBatchUnitsBtn');
const cleanAllBtn          = document.getElementById('cleanAllBtn');
const openMasterStudioBtn  = document.getElementById('openMasterStudioBtn');
const toggleFollowMouseBtn = document.getElementById('toggleFollowMouseBtn');
const modalFollowMouseBtn  = document.getElementById('modalFollowMouseBtn');

const androidQuickBarEl    = document.getElementById('androidQuickBar');
const quickTypeInputEl     = document.getElementById('quickTypeInput');
const quickTypeSendBtn     = document.getElementById('quickTypeSendBtn');
const quickTypeEnterBtn    = document.getElementById('quickTypeEnterBtn');
const wifiConnectInputEl   = document.getElementById('wifiConnectInput');
const wifiConnectBtn       = document.getElementById('wifiConnectBtn');
const modalQuickTypeBarEl  = document.getElementById('modalQuickTypeBar');
const modalQuickInputEl    = document.getElementById('modalQuickInput');
const modalQuickSendBtn    = document.getElementById('modalQuickSendBtn');
const modalQuickEnterBtn   = document.getElementById('modalQuickEnterBtn');

// Console Drawer Elements
const commandConsoleEl     = document.getElementById('commandConsole');
const toggleConsoleBtn     = document.getElementById('toggleConsoleBtn');
const collapseConsoleBtn   = document.getElementById('collapseConsoleBtn');

// Broadcast Inputs
const targetRecipientInput  = document.getElementById('targetRecipient');
const broadcastMessageInput = document.getElementById('broadcastMessage');
const fireBroadcastBtn      = document.getElementById('fireBroadcastBtn');
const minJitterInput        = document.getElementById('minJitter');
const maxJitterInput        = document.getElementById('maxJitter');
const humanTypingCheck      = document.getElementById('humanTypingCheck');

// Master Focus Studio Modal Elements
const masterStudioModalEl       = document.getElementById('masterStudioModal');
const closeMasterStudioBtn      = document.getElementById('closeMasterStudioBtn');
const masterFocusTitleEl        = document.getElementById('masterFocusTitle');
const masterStudioViewportEl    = document.getElementById('masterStudioViewport');
const masterStudioCanvasEl      = document.getElementById('masterStudioCanvas');
const masterStudioScreenEl      = document.getElementById('masterStudioScreen');
const masterStudioPlaceholderEl = document.getElementById('masterStudioPlaceholder');
const masterModalGhostCursorEl  = document.getElementById('masterModalGhostCursor');
const masterTouchRingEl         = document.getElementById('masterTouchRing');
const modalAndroidNavEl         = document.getElementById('modalAndroidNav');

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
  try {
    const blob = new Blob([buf], { type: 'image/jpeg' });
    const bitmap = await createImageBitmap(blob);
    if (canvas.width !== bitmap.width || canvas.height !== bitmap.height) {
      canvas.width = bitmap.width;
      canvas.height = bitmap.height;
    }
    const ctx = canvas.getContext('2d', { alpha: false });
    ctx.drawImage(bitmap, 0, 0);
    bitmap.close();
  } catch {}
}

function setSlaveCursorsState(stateClass, enabled) {
  document.querySelectorAll('.ghost-cursor').forEach(c => {
    const card = c.closest('.device-card');
    const currentMasterId = (currentFleetMode === 'android') ? `device-card-${masterAdbSerial}` : `device-card-${masterSessionId}`;
    if (card && card.id !== currentMasterId) {
      c.classList.toggle(stateClass, enabled);
    }
  });
}

// ── 1. Accurate Coordinates Helper ──────────────────────────────────────────
function calculateAccurateCoordinates(event, containerEl, imgEl, nativeWidth = 1080, nativeHeight = 1920) {
  const targetRect = (imgEl && imgEl.style.display !== 'none' && imgEl.offsetWidth > 0)
    ? imgEl.getBoundingClientRect()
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

  const xPct = Math.max(0, Math.min(100, (rawX / renderedW) * 100));
  const yPct = Math.max(0, Math.min(100, (rawY / renderedH) * 100));

  return { xPct, yPct };
}

function getNextPuppetId() {
  let i = 1;
  while (puppetSessions.has(`puppet_${String(i).padStart(2, '0')}`)) {
    i++;
  }
  return {
    id: `puppet_${String(i).padStart(2, '0')}`,
    label: `WhatsApp ${i}`
  };
}

// ── 2. Theme Engine ─────────────────────────────────────────────────────────
function initTheme() {
  const savedTheme = localStorage.getItem('wtsp_wizard_theme') || 'midnight';
  document.documentElement.setAttribute('data-theme', savedTheme);
  if (themeSelectorEl) themeSelectorEl.value = savedTheme;
}

if (themeSelectorEl) {
  themeSelectorEl.addEventListener('change', (e) => {
    const newTheme = e.target.value;
    document.documentElement.setAttribute('data-theme', newTheme);
    localStorage.setItem('wtsp_wizard_theme', newTheme);
    logFeed(`Applied visual theme: ${newTheme.toUpperCase()}`);
  });
}
initTheme();

// ── 3. Activity Feed Logger ─────────────────────────────────────────────────
function logFeed(msg) {
  if (!feedStreamEl) return;
  const time = new Date().toLocaleTimeString();
  feedStreamEl.textContent = `[${time}] ${msg}`;
}

// ── 4. Follow Mouse Toggle ──────────────────────────────────────────────────
function updateFollowMouseUI() {
  const text = isFollowMouseEnabled ? '🎯 Follow Mouse: ON' : '🚫 Follow Mouse: OFF';
  [toggleFollowMouseBtn, modalFollowMouseBtn].forEach(btn => {
    if (btn) {
      btn.textContent = text;
      if (isFollowMouseEnabled) {
        btn.classList.add('active-toggle');
        btn.classList.remove('inactive-toggle');
      } else {
        btn.classList.remove('active-toggle');
        btn.classList.add('inactive-toggle');
      }
    }
  });

  if (!isFollowMouseEnabled) {
    document.querySelectorAll('.ghost-cursor').forEach(c => c.classList.remove('visible'));
    if (masterModalGhostCursorEl) masterModalGhostCursorEl.style.display = 'none';
  }
}

function toggleFollowMouse() {
  isFollowMouseEnabled = !isFollowMouseEnabled;
  updateFollowMouseUI();
  logFeed(`Cursor mirroring ${isFollowMouseEnabled ? 'ENABLED' : 'DISABLED'}`);
}

if (toggleFollowMouseBtn) toggleFollowMouseBtn.addEventListener('click', toggleFollowMouse);
if (modalFollowMouseBtn) modalFollowMouseBtn.addEventListener('click', toggleFollowMouse);

function scheduleCursorUpdate(xPct, yPct) {
  if (!isFollowMouseEnabled) return;
  targetCursorX = xPct;
  targetCursorY = yPct;

  if (!mouseRafPending) {
    mouseRafPending = true;
    requestAnimationFrame(() => {
      document.querySelectorAll('.ghost-cursor').forEach(cursor => {
        const card = cursor.closest('.device-card');
        const currentMasterId = (currentFleetMode === 'android') ? `device-card-${masterAdbSerial}` : `device-card-${masterSessionId}`;
        if (card && card.id !== currentMasterId) {
          cursor.style.left = `${targetCursorX}%`;
          cursor.style.top  = `${targetCursorY}%`;
          cursor.classList.add('visible');
        }
      });
      mouseRafPending = false;
    });
  }
}

// ── 5. Mode Switcher (Android BlueStacks vs Puppeteer Web) ────────────────────
function switchFleetMode(mode) {
  currentFleetMode = mode;

  if (mode === 'android') {
    if (modeAndroidBtn) modeAndroidBtn.classList.add('active');
    if (modePuppetBtn) modePuppetBtn.classList.remove('active');
    if (androidHeaderActions) androidHeaderActions.style.display = 'flex';
    if (puppetHeaderActions) puppetHeaderActions.style.display = 'none';
    if (androidQuickBarEl) androidQuickBarEl.style.display = 'flex';
    if (modalAndroidNavEl) modalAndroidNavEl.style.display = 'flex';
    if (modalQuickTypeBarEl) modalQuickTypeBarEl.style.display = 'flex';
    if (mainFleetTitleEl) mainFleetTitleEl.textContent = 'USB Android Phone Fleet';
    if (fleetHintTextEl) fleetHintTextEl.textContent = 'Real USB Android • Tap, Swipe & Key Mirror • Independent Mobile IPs';
    logFeed('Switched to USB Android Phone Farm mode.');
  } else {
    if (modePuppetBtn) modePuppetBtn.classList.add('active');
    if (modeAndroidBtn) modeAndroidBtn.classList.remove('active');
    if (puppetHeaderActions) puppetHeaderActions.style.display = 'flex';
    if (androidHeaderActions) androidHeaderActions.style.display = 'none';
    if (androidQuickBarEl) androidQuickBarEl.style.display = 'none';
    if (modalAndroidNavEl) modalAndroidNavEl.style.display = 'none';
    if (modalQuickTypeBarEl) modalQuickTypeBarEl.style.display = 'none';
    if (mainFleetTitleEl) mainFleetTitleEl.textContent = 'Real WhatsApp Web Fleet';
    if (fleetHintTextEl) fleetHintTextEl.textContent = 'Web Companion Instances • Drag & drop cards to reorder';
    logFeed('Switched to WhatsApp Web (Puppeteer) mode.');
  }

  renderDeviceGrid();
}

if (modeAndroidBtn) modeAndroidBtn.addEventListener('click', () => switchFleetMode('android'));
if (modePuppetBtn) modePuppetBtn.addEventListener('click', () => switchFleetMode('puppeteer'));

// ── 6. Grid Rendering Engine ────────────────────────────────────────────────
function renderDeviceGrid() {
  if (androidCountBadge) androidCountBadge.textContent = adbDevices.size;
  if (puppetCountBadge) puppetCountBadge.textContent = puppetSessions.size;

  if (currentFleetMode === 'android') {
    renderAndroidGrid();
  } else {
    renderPuppetGrid();
  }
}

// ── 6A. Real Android / BlueStacks Grid Renderer ─────────────────────────────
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
  if (activeFilterCountEl) activeFilterCountEl.textContent = `${totalCount} Android Emulators / Phones (${connectedCount} Online)`;

  if (!masterAdbSerial || !adbDevices.has(masterAdbSerial)) {
    masterAdbSerial = adbDisplayOrder.length > 0 ? adbDisplayOrder[0] : null;
    if (masterAdbSerial) socket.emit('adb_set_master', { serial: masterAdbSerial });
  }

  if (totalCount > 0 && masterAdbSerial) {
    fleetStatusTextEl.innerHTML = `
      <div class="sync-status-badge">
        <span class="sync-dot"></span>
        <span>ANDROID SYNC // MASTER: ${masterAdbSerial.toUpperCase()}</span>
      </div>
    `;
    if (openMasterStudioBtn) openMasterStudioBtn.style.display = 'inline-flex';
  } else {
    fleetStatusTextEl.innerHTML = `<span class="status-indicator">STANDBY</span>`;
    if (openMasterStudioBtn) openMasterStudioBtn.style.display = 'none';
  }

  if (totalCount === 0) {
    phoneFarmGridEl.innerHTML = `
      <div style="grid-column: 1/-1; text-align: center; padding: 48px 16px; color: var(--text-muted);">
        <div style="font-size: 38px; margin-bottom: 10px;">📱</div>
        <p style="font-weight: 600; font-size: 15px; color: var(--text-primary);">No USB / Android Devices Connected Yet</p>
        <div class="usb-checklist-box">
          <strong style="color: var(--text-primary);">USB 10–20 Phone Quick Setup:</strong>
          <ol>
            <li>Phone Settings &rarr; About Phone &rarr; Tap <strong>Build Number</strong> 7 times.</li>
            <li>Developer Options &rarr; Enable <strong>USB Debugging</strong> &amp; <strong>Stay Awake</strong> (Xiaomi/Poco: also enable <em>USB Debugging (Security settings)</em>).</li>
            <li>Connect via USB cable, tap <strong>Allow USB Debugging (Always allow)</strong> on phone, then click <strong>🔍 Scan USB / ADB</strong>.</li>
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
          <span style="font-size: 10px; font-weight: 600;">${safeModel}</span>
          ${isMaster ? '<span class="master-indicator">MASTER</span>' : ''}
        </div>
        <span class="instance-tag tag-online">${escapeHtml((dev.connectionType || 'usb').toUpperCase())}</span>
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
          alt="Android Screen"
          style="display: ${cachedFrame ? 'block' : 'none'};"
        >
        <div class="puppet-placeholder" id="adb-placeholder-${safeSerial}" style="display: ${cachedFrame ? 'none' : 'flex'};">
          <div class="unpaired-icon" style="font-size: 32px;">📱</div>
          <div class="unpaired-title">${safeModel}</div>
          <div class="unpaired-subtitle" style="margin-top: 4px;">Streaming Android screen buffer...</div>
        </div>
      </div>

      <!-- Android Soft Navigation Bar -->
      <div class="android-soft-nav">
        <button class="android-nav-btn adb-key-btn" data-serial="${safeSerial}" data-key="4" title="Android Back">◀</button>
        <button class="android-nav-btn adb-key-btn" data-serial="${safeSerial}" data-key="3" title="Android Home">●</button>
        <button class="android-nav-btn adb-key-btn" data-serial="${safeSerial}" data-key="187" title="Android Recent Apps">■</button>
      </div>

      <div class="device-card-footer">
        <button class="btn-card btn-master ${isMaster ? 'is-active' : ''} adb-master-btn" data-serial="${safeSerial}">
          ${isMaster ? '★ Master' : 'Set Master'}
        </button>
        ${isMaster ? `
          <button class="btn-card highlight adb-expand-btn" data-serial="${safeSerial}" title="Open large master screen">
            ⛶
          </button>
        ` : ''}
        <button class="btn-card adb-open-wa-btn" data-serial="${safeSerial}" title="Launch WhatsApp">
          🚀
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
  attachDragAndDropEvents('android');
}

// ── 6B. Real WhatsApp Web (Puppeteer) Grid Renderer ─────────────────────────
function renderPuppetGrid() {
  const currentIds = Array.from(puppetSessions.keys());
  puppetDisplayOrder = puppetDisplayOrder.filter(id => puppetSessions.has(id));
  for (const id of currentIds) {
    if (!puppetDisplayOrder.includes(id)) puppetDisplayOrder.push(id);
  }

  const totalCount = puppetSessions.size;
  const connectedCount = Array.from(puppetSessions.values()).filter(s => s.status === 'connected').length;

  if (totalUnitsCountEl) totalUnitsCountEl.textContent = totalCount;
  if (activeUnitsCountEl) activeUnitsCountEl.textContent = connectedCount;
  if (activeFilterCountEl) activeFilterCountEl.textContent = `${totalCount} Real WhatsApp Instances (${connectedCount} Online)`;

  if (!masterSessionId || !puppetSessions.has(masterSessionId)) {
    masterSessionId = puppetDisplayOrder.length > 0 ? puppetDisplayOrder[0] : null;
    if (masterSessionId) socket.emit('puppet_set_master', { id: masterSessionId });
  }

  if (totalCount > 0 && masterSessionId) {
    fleetStatusTextEl.innerHTML = `
      <div class="sync-status-badge">
        <span class="sync-dot"></span>
        <span>SYNC ACTIVE // MASTER: ${masterSessionId.toUpperCase()}</span>
      </div>
    `;
    if (openMasterStudioBtn) openMasterStudioBtn.style.display = 'inline-flex';
  } else {
    fleetStatusTextEl.innerHTML = `<span class="status-indicator">STANDBY</span>`;
    if (openMasterStudioBtn) openMasterStudioBtn.style.display = 'none';
  }

  if (totalCount === 0) {
    phoneFarmGridEl.innerHTML = `
      <div style="grid-column: 1/-1; text-align: center; padding: 60px 16px; color: var(--text-muted);">
        <div style="font-size: 32px; margin-bottom: 12px;">🌐</div>
        <p style="font-weight: 600; font-size: 14px; color: var(--text-primary);">No WhatsApp Web Instances Active</p>
        <p style="font-size: 12px; margin-top: 6px; color: var(--text-muted);">
          Click <strong>+ Add Device</strong> for 1 instance, or <strong>+ Batch (5)</strong> to launch 5 real WhatsApp Web browsers.
        </p>
      </div>
    `;
    return;
  }

  phoneFarmGridEl.innerHTML = '';

  puppetDisplayOrder.forEach((id) => {
    const unit = puppetSessions.get(id);
    if (!unit) return;

    const isMaster = unit.id === masterSessionId;
    const card = document.createElement('div');
    card.className = `device-card ${isMaster ? 'is-master' : ''}`;
    card.id = `device-card-${unit.id}`;
    card.setAttribute('draggable', 'false');
    card.setAttribute('data-id', unit.id);

    const isQr = (unit.status === 'qr_ready');
    const isConn = (unit.status === 'connected');

    const statusLabel = isConn ? 'Online'
      : isQr ? 'Scan QR'
      : unit.status === 'loading' ? 'Loading...'
      : 'Offline';

    const statusTag = isConn ? 'online' : isQr ? 'standby' : 'offline';
    const rawName = unit.accountName
      ? `${unit.label || unit.id} (${unit.accountName})`
      : (unit.label || unit.id);
    const displayName = escapeHtml(rawName);
    const safeId = escapeHtml(unit.id);
    const cachedFrame = lastPuppetScreenshots.get(unit.id);

    card.innerHTML = `
      <div class="phone-notch"><div class="phone-notch-pill"></div></div>
      <div class="device-card-header" title="Drag header to reorder">
        <div class="instance-label">
          <span style="font-size: 10px; font-weight: 600;">${displayName}</span>
          ${isMaster ? '<span class="master-indicator">MASTER</span>' : ''}
        </div>
        <span class="instance-tag tag-${statusTag}">${statusLabel}</span>
      </div>

      <div class="phone-screen-viewport puppet-viewport" id="viewport-${safeId}" data-puppet-id="${safeId}">
        <div class="ghost-cursor" id="cursor-${safeId}"></div>
        <img
          id="puppet-screen-${safeId}"
          class="puppet-live-screen ${isQr ? 'qr-zoom' : ''}"
          src="${cachedFrame || ''}"
          alt="WhatsApp Web Live"
          style="display: ${cachedFrame ? 'block' : 'none'};"
        >
        <div class="puppet-placeholder" id="puppet-placeholder-${safeId}" style="display: ${cachedFrame ? 'none' : 'flex'};">
          <div class="unpaired-icon" style="font-size: 26px;">🌐</div>
          <div class="unpaired-title">${escapeHtml(unit.label || unit.id)}</div>
          <div class="unpaired-subtitle" style="margin-top: 4px;">${
            unit.status === 'loading' ? 'Launching Chrome & WhatsApp Web...' :
            isQr ? 'Point phone camera at QR code' :
            isConn ? 'Connected — streaming live screen...' :
            'Initializing session'
          }</div>
        </div>
      </div>

      <div class="device-card-footer">
        <button class="btn-card btn-master ${isMaster ? 'is-active' : ''} puppet-master-btn" data-id="${safeId}">
          ${isMaster ? '★ Master' : 'Set Master'}
        </button>
        ${isMaster ? `
          <button class="btn-card highlight master-expand-btn" data-id="${safeId}" title="Expand master">
            ⛶
          </button>
        ` : ''}
        <button class="btn-card danger puppet-close-btn" data-id="${safeId}" title="Close">&times;</button>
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

  attachPuppetInteractiveEvents();
  attachDragAndDropEvents('puppeteer');
}

// ── 7. Android Interactive Events (Taps, Keys & Gestures) ────────────────────
function attachAndroidInteractiveEvents() {
  // Set Master Android
  document.querySelectorAll('.adb-master-btn').forEach(btn => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      const serial = btn.getAttribute('data-serial');
      masterAdbSerial = serial;
      socket.emit('adb_set_master', { serial });
      logFeed(`⭐ DESIGNATED MASTER ANDROID: ${serial}`);
      renderDeviceGrid();
    });
  });

  // Expand Master Android Modal
  document.querySelectorAll('.adb-expand-btn').forEach(btn => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      openMasterStudio();
    });
  });

  // Launch WhatsApp on specific device
  document.querySelectorAll('.adb-open-wa-btn').forEach(btn => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      const serial = btn.getAttribute('data-serial');
      socket.emit('adb_launch_wa', { serial });
      logFeed(`🚀 Launching WhatsApp on ${serial}...`);
    });
  });

  // Android Soft Key Navigation Buttons (Master mirrors to all, Slave affects only that phone)
  document.querySelectorAll('.adb-key-btn').forEach(btn => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      const serial = btn.getAttribute('data-serial');
      const keyCode = parseInt(btn.getAttribute('data-key'), 10);
      const keyName = keyCode === 4 ? 'Back' : keyCode === 3 ? 'Home' : keyCode === 187 ? 'Recent Apps' : 'Enter';

      if (serial === masterAdbSerial) {
        socket.emit('adb_key', { keyCode });
        logFeed(`Master [${keyName}] -> Mirrored to all Android phones`);
      } else {
        socket.emit('adb_single_key', { serial, keyCode });
        logFeed(`Single [${keyName}] on [${serial}]`);
      }
    });
  });

  // Tap, Press & Hold (Long Press), Drag-Swipe & Wheel-Scroll on Android Viewport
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
          logFeed(`Master swipe -> Mirrored to all ${adbDevices.size} phones`);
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
          logFeed(`✊ Master Press & Hold (${Math.round(endCoords.xPct)}%, ${Math.round(endCoords.yPct)}%) -> Mirrored`);
        } else {
          socket.emit('adb_single_long_press', { serial, xPct: endCoords.xPct, yPct: endCoords.yPct, durationMs: holdDur });
          logFeed(`✊ Single Press & Hold on [${serial}]`);
        }
      } else {
        if (serial === masterAdbSerial) {
          socket.emit('adb_tap', { xPct: endCoords.xPct, yPct: endCoords.yPct });
          logFeed(`Master tap (${Math.round(endCoords.xPct)}%, ${Math.round(endCoords.yPct)}%) -> Mirrored to all phones`);
        } else {
          socket.emit('adb_single_tap', { serial, xPct: endCoords.xPct, yPct: endCoords.yPct });
          logFeed(`Single tap on [${serial}] (${Math.round(endCoords.xPct)}%, ${Math.round(endCoords.yPct)}%)`);
        }
      }
    });

    vp.addEventListener('pointercancel', () => { pointerStart = null; clearPressVisuals(); });
    vp.addEventListener('pointerleave', () => { if (!pointerStart) clearPressVisuals(); });

    vp.addEventListener('wheel', (e) => {
      e.preventDefault();
      const swipeDown = e.deltaY < 0; // wheel up = scroll up (finger drags down)
      const y1Pct = swipeDown ? 35 : 70;
      const y2Pct = swipeDown ? 70 : 35;
      if (serial === masterAdbSerial) {
        socket.emit('adb_swipe', { x1Pct: 50, y1Pct, x2Pct: 50, y2Pct, durationMs: 220 });
      } else {
        socket.emit('adb_single_swipe', { serial, x1Pct: 50, y1Pct, x2Pct: 50, y2Pct, durationMs: 220 });
      }
    }, { passive: false });
  });

  // Ghost Cursor Mirroring on Android Grid
  if (masterAdbSerial && adbDevices.has(masterAdbSerial)) {
    const masterVp = document.getElementById(`viewport-${masterAdbSerial}`);
    if (masterVp) {
      masterVp.addEventListener('mousemove', (e) => {
        if (!isFollowMouseEnabled) return;
        const rect = masterVp.getBoundingClientRect();
        const xPct = ((e.clientX - rect.left) / rect.width) * 100;
        const yPct = ((e.clientY - rect.top)  / rect.height) * 100;
        scheduleCursorUpdate(xPct, yPct);
      });

      masterVp.addEventListener('mouseleave', () => {
        document.querySelectorAll('.ghost-cursor').forEach(c => c.classList.remove('visible'));
      });
    }
  }
}

// ── 8. Puppeteer Interactive Events ─────────────────────────────────────────
function attachPuppetInteractiveEvents() {
  document.querySelectorAll('.puppet-master-btn').forEach(btn => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      const id = btn.getAttribute('data-id');
      masterSessionId = id;
      socket.emit('puppet_set_master', { id: masterSessionId });
      logFeed(`⭐ DESIGNATED MASTER CONTROLLER: ${id.toUpperCase()}`);
      renderDeviceGrid();
    });
  });

  document.querySelectorAll('.master-expand-btn').forEach(btn => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      openMasterStudio();
    });
  });

  document.querySelectorAll('.puppet-close-btn').forEach(btn => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      const id = btn.getAttribute('data-id');
      if (confirm(`Close WhatsApp instance "${id}"?`)) {
        socket.emit('puppet_close', { id });
        logFeed(`Closing session: ${id}`);
      }
    });
  });

  document.querySelectorAll('.puppet-viewport').forEach(vp => {
    const sessionId = vp.getAttribute('data-puppet-id');

    vp.addEventListener('click', (e) => {
      const cardImg = document.getElementById(`puppet-screen-${sessionId}`);
      const { xPct, yPct } = calculateAccurateCoordinates(e, vp, cardImg, 1280, 820);

      if (sessionId === masterSessionId) {
        socket.emit('puppet_click', { masterId: sessionId, xPct, yPct });
        logFeed(`Master tap at (${Math.round(xPct)}%, ${Math.round(yPct)}%) -> Mirrored across all WhatsApp instances`);
      } else {
        socket.emit('puppet_single_click', { id: sessionId, xPct, yPct });
        logFeed(`Single tap on [${sessionId}] at (${Math.round(xPct)}%, ${Math.round(yPct)}%) (No mirroring)`);
      }
    });

    vp.addEventListener('wheel', (e) => {
      if (sessionId === masterSessionId) {
        e.preventDefault();
        const rect = vp.getBoundingClientRect();
        const xPct = ((e.clientX - rect.left) / rect.width) * 100;
        const yPct = ((e.clientY - rect.top)  / rect.height) * 100;
        socket.emit('puppet_scroll', { masterId: sessionId, xPct, yPct, deltaY: e.deltaY });
      }
    }, { passive: false });
  });

  if (masterSessionId && puppetSessions.has(masterSessionId)) {
    const masterVp = document.getElementById(`viewport-${masterSessionId}`);
    if (masterVp) {
      masterVp.addEventListener('mousemove', (e) => {
        if (!isFollowMouseEnabled) return;
        const rect = masterVp.getBoundingClientRect();
        const xPct = ((e.clientX - rect.left) / rect.width) * 100;
        const yPct = ((e.clientY - rect.top)  / rect.height) * 100;
        scheduleCursorUpdate(xPct, yPct);
      });

      masterVp.addEventListener('mouseleave', () => {
        document.querySelectorAll('.ghost-cursor').forEach(c => c.classList.remove('visible'));
      });
    }
  }
}

// ── 9. Drag and Drop Reordering (Header-only drag so viewport swipes work) ──
function attachDragAndDropEvents(mode) {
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
      if (draggedId && draggedId !== targetId) {
        card.classList.add('drag-over');
      }
    });

    card.addEventListener('dragleave', () => {
      card.classList.remove('drag-over');
    });

    card.addEventListener('drop', (e) => {
      e.preventDefault();
      card.classList.remove('drag-over');
      const targetId = card.getAttribute('data-id');

      if (!draggedId || draggedId === targetId) return;

      const orderArray = (mode === 'android') ? adbDisplayOrder : puppetDisplayOrder;
      const fromIndex = orderArray.indexOf(draggedId);
      const toIndex = orderArray.indexOf(targetId);

      if (fromIndex !== -1 && toIndex !== -1) {
        orderArray.splice(fromIndex, 1);
        orderArray.splice(toIndex, 0, draggedId);
        localStorage.setItem(mode === 'android' ? 'wtsp_adb_order' : 'wtsp_puppet_order', JSON.stringify(orderArray));
        logFeed(`Reordered tile [${draggedId}] to position ${toIndex + 1}`);
        renderDeviceGrid();
      }
    });
  });
}

// ── 10. Big Pop-up Master Studio Modal Logic ────────────────────────────────
function openMasterStudio() {
  const activeMaster = (currentFleetMode === 'android') ? masterAdbSerial : masterSessionId;
  if (!activeMaster) return;

  isMasterModalOpen = true;

  if (masterFocusTitleEl) {
    masterFocusTitleEl.textContent = (currentFleetMode === 'android')
      ? `Master Android Studio [${activeMaster}]`
      : `Master WhatsApp Studio [${activeMaster.toUpperCase()}]`;
  }

  const cachedBin = (currentFleetMode === 'android') ? lastAdbBinaryFrames.get(activeMaster) : null;
  const cachedFrame = (currentFleetMode === 'android')
    ? lastAdbScreenshots.get(activeMaster)
    : lastPuppetScreenshots.get(activeMaster);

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

  if (masterStudioModalEl) {
    masterStudioModalEl.classList.add('show');
  }
  logFeed(`⛶ Opened expanded Master Studio for [${activeMaster}]`);
}

function closeMasterStudio() {
  isMasterModalOpen = false;
  if (masterStudioModalEl) {
    masterStudioModalEl.classList.remove('show');
  }
}

if (openMasterStudioBtn) openMasterStudioBtn.addEventListener('click', openMasterStudio);
if (closeMasterStudioBtn) closeMasterStudioBtn.addEventListener('click', closeMasterStudio);

// Tap / Press & Hold / Drag-Swipe / Wheel mirroring inside Master Studio Modal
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
    if (e.button !== 0 || currentFleetMode !== 'android' || !masterAdbSerial) return;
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
    if (currentFleetMode === 'android') {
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
        logFeed(`🎯 Master Studio Swipe -> Mirrored to all Android phones`);
      } else if (wasHold) {
        const holdDur = Math.max(550, Math.min(1800, heldMs));
        socket.emit('adb_long_press', { xPct: endCoords.xPct, yPct: endCoords.yPct, durationMs: holdDur });
        logFeed(`✊ Master Studio Press & Hold (${Math.round(endCoords.xPct)}%, ${Math.round(endCoords.yPct)}%) -> Mirrored`);
      } else {
        socket.emit('adb_tap', { xPct: endCoords.xPct, yPct: endCoords.yPct });
        logFeed(`🎯 Master Studio Tap (${Math.round(endCoords.xPct)}%, ${Math.round(endCoords.yPct)}%) -> Replicating to all Android phones`);
      }
    }
  });

  masterStudioViewportEl.addEventListener('pointercancel', () => { modalPointerStart = null; clearModalPress(); });
  masterStudioViewportEl.addEventListener('pointerleave', () => { if (!modalPointerStart) clearModalPress(); });

  masterStudioViewportEl.addEventListener('click', (e) => {
    if (currentFleetMode === 'puppeteer') {
      if (!masterSessionId) return;
      const { xPct, yPct } = calculateAccurateCoordinates(e, masterStudioViewportEl, masterStudioScreenEl, 1280, 820);

      socket.emit('puppet_click', { masterId: masterSessionId, xPct, yPct });
      logFeed(`🎯 Master Studio Click (${Math.round(xPct)}%, ${Math.round(yPct)}%) -> Replicating to all background instances`);
    }
  });

  masterStudioViewportEl.addEventListener('wheel', (e) => {
    if (currentFleetMode === 'android' && masterAdbSerial) {
      e.preventDefault();
      const swipeDown = e.deltaY < 0;
      socket.emit('adb_swipe', {
        x1Pct: 50, y1Pct: swipeDown ? 35 : 70,
        x2Pct: 50, y2Pct: swipeDown ? 70 : 35,
        durationMs: 220
      });
    }
  }, { passive: false });

  // Modal Mousemove for Ghost Cursor
  masterStudioViewportEl.addEventListener('mousemove', (e) => {
    const activeMaster = (currentFleetMode === 'android') ? masterAdbSerial : masterSessionId;
    if (!activeMaster || !isFollowMouseEnabled) return;
    const rect = masterStudioViewportEl.getBoundingClientRect();
    const xPct = ((e.clientX - rect.left) / rect.width) * 100;
    const yPct = ((e.clientY - rect.top)  / rect.height) * 100;
    scheduleCursorUpdate(xPct, yPct);
  });

  masterStudioViewportEl.addEventListener('mouseleave', () => {
    document.querySelectorAll('.ghost-cursor').forEach(c => c.classList.remove('visible'));
  });
}

// Modal Android Soft Keys
document.querySelectorAll('.modal-adb-key').forEach(btn => {
  btn.addEventListener('click', (e) => {
    e.stopPropagation();
    const keyCode = parseInt(btn.getAttribute('data-key'), 10);
    socket.emit('adb_key', { keyCode });
    const keyName = keyCode === 4 ? 'Back' : keyCode === 3 ? 'Home' : keyCode === 187 ? 'Recent Apps' : keyCode === 224 ? 'Wake' : 'Enter';
    logFeed(`Master Studio pressed [${keyName}] -> Mirrored to all devices`);
  });
});

// Quick Type & Wi-Fi Connect Helpers
function sendQuickAndroidText(inputEl, pressEnter = false) {
  if (!inputEl) return;
  const text = inputEl.value.trim();
  if (!text) return;
  if (adbDevices.size === 0) {
    alert('No Android devices connected');
    return;
  }
  socket.emit('adb_text', { text });
  if (pressEnter) {
    const delayMs = Math.max(300, Math.min(2000, text.length * 35));
    setTimeout(() => socket.emit('adb_key', { keyCode: 66 }), delayMs);
  }
  logFeed(`⌨️ Sent text to ${adbDevices.size} Android phone(s)${pressEnter ? ' + Enter' : ''}`);
  inputEl.value = '';
}

if (quickTypeSendBtn) quickTypeSendBtn.addEventListener('click', () => sendQuickAndroidText(quickTypeInputEl, false));
if (quickTypeEnterBtn) quickTypeEnterBtn.addEventListener('click', () => sendQuickAndroidText(quickTypeInputEl, true));
if (quickTypeInputEl) {
  quickTypeInputEl.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      sendQuickAndroidText(quickTypeInputEl, true);
    }
  });
}

if (modalQuickSendBtn) modalQuickSendBtn.addEventListener('click', () => sendQuickAndroidText(modalQuickInputEl, false));
if (modalQuickEnterBtn) modalQuickEnterBtn.addEventListener('click', () => sendQuickAndroidText(modalQuickInputEl, true));
if (modalQuickInputEl) {
  modalQuickInputEl.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      sendQuickAndroidText(modalQuickInputEl, true);
    }
  });
}

if (wifiConnectBtn && wifiConnectInputEl) {
  wifiConnectBtn.addEventListener('click', () => {
    const address = wifiConnectInputEl.value.trim();
    if (!address) {
      alert('Enter phone IP:5555 (e.g. 192.168.1.50:5555)');
      return;
    }
    logFeed(`🔗 Connecting Wi-Fi ADB: ${address}...`);
    socket.emit('adb_connect_tcp', { address });
  });
}

// Global Keypress Mirroring
window.addEventListener('keydown', (e) => {
  if (e.ctrlKey || e.metaKey || e.altKey) return;
  if (['INPUT', 'TEXTAREA', 'SELECT'].includes(e.target.tagName)) return;

  if (e.key === 'Escape') {
    if (isMasterModalOpen) closeMasterStudio();
    return;
  }

  if (currentFleetMode === 'android') {
    if (!masterAdbSerial) return;
    if (e.key.length === 1) {
      socket.emit('adb_text', { text: e.key });
    } else if (e.key === 'Backspace') {
      socket.emit('adb_key', { keyCode: 67 });
    } else if (e.key === 'Enter') {
      socket.emit('adb_key', { keyCode: 66 });
    }
  } else {
    if (!masterSessionId) return;
    if (e.key.length === 1) {
      socket.emit('puppet_type', { masterId: masterSessionId, text: e.key });
    } else if (['Enter', 'Backspace', 'Escape', 'ArrowDown', 'ArrowUp', 'ArrowLeft', 'ArrowRight', 'Tab'].includes(e.key)) {
      socket.emit('puppet_key', { masterId: masterSessionId, key: e.key });
    }
  }
});

// ── 11. Header Action Buttons ───────────────────────────────────────────────
if (scanAdbBtn) {
  scanAdbBtn.addEventListener('click', () => {
    logFeed('🔍 Scanning USB Android phones & ADB ports...');
    socket.emit('adb_scan');
  });
}

if (wakeAdbBtn) {
  wakeAdbBtn.addEventListener('click', () => {
    logFeed('☀️ Waking all connected Android phone screens...');
    socket.emit('adb_wake_all');
  });
}

if (launchWaBtn) {
  launchWaBtn.addEventListener('click', () => {
    logFeed('🚀 Launching WhatsApp on all Android devices...');
    socket.emit('adb_launch_wa');
  });
}

if (addSingleUnitBtn) {
  addSingleUnitBtn.addEventListener('click', () => {
    const next = getNextPuppetId();
    socket.emit('puppet_create', { id: next.id, label: next.label });
    logFeed(`🚀 Launching real WhatsApp instance [${next.id}]...`);
  });
}

if (addBatchUnitsBtn) {
  addBatchUnitsBtn.addEventListener('click', () => {
    logFeed(`⚡ Spawning Batch of 5 Real WhatsApp Web instances...`);
    socket.emit('puppet_batch', { count: 5 });
  });
}

if (cleanAllBtn) {
  cleanAllBtn.addEventListener('click', () => {
    if (confirm('Close and clean ALL running WhatsApp Web instances?')) {
      socket.emit('puppet_clear_all');
      logFeed('🧹 Closing all WhatsApp instances...');
    }
  });
}

if (fireBroadcastBtn) {
  fireBroadcastBtn.addEventListener('click', () => {
    const message = broadcastMessageInput ? broadcastMessageInput.value.trim() : '';
    const target  = targetRecipientInput  ? targetRecipientInput.value.trim()  : '';

    if (!message) {
      alert('Please enter a message template to broadcast');
      return;
    }

    if (currentFleetMode === 'android') {
      if (adbDevices.size === 0) {
        alert('No Android devices active');
        return;
      }
      const minDelay = minJitterInput ? parseFloat(minJitterInput.value) * 1000 : 1000;
      const maxDelay = maxJitterInput ? parseFloat(maxJitterInput.value) * 1000 : 2500;

      fireBroadcastBtn.disabled = true;
      fireBroadcastBtn.textContent = 'Dispatching...';
      logFeed(`🚀 Staggered Android broadcast to ${adbDevices.size} phones ${target ? `(Target: ${target})` : '(Open Chats)'}...`);

      socket.emit('adb_broadcast', {
        target,
        message,
        minDelay,
        maxDelay
      });
    } else {
      if (puppetSessions.size === 0) {
        alert('No WhatsApp instances active');
        return;
      }
      const minDelay = minJitterInput ? parseFloat(minJitterInput.value) * 1000 : 1000;
      const maxDelay = maxJitterInput ? parseFloat(maxJitterInput.value) * 1000 : 2500;
      const simulateTyping = humanTypingCheck ? humanTypingCheck.checked : true;

      fireBroadcastBtn.disabled = true;
      fireBroadcastBtn.textContent = 'Dispatching...';
      logFeed(`🚀 Initiating fleet broadcast to ${puppetSessions.size} instances ${target ? `(Target: ${target})` : '(Open Chats)'}...`);

      socket.emit('puppet_broadcast', {
        target,
        message,
        minDelay,
        maxDelay,
        simulateTyping
      });
    }
  });
}

// ── 12. Socket.io Event Listeners ───────────────────────────────────────────
socket.on('initial_state', ({ puppetSessions: initialPuppet, adbDevices: initialAdb }) => {
  puppetSessions.clear();
  adbDevices.clear();

  if (initialPuppet) initialPuppet.forEach(p => puppetSessions.set(p.id, p));
  if (initialAdb) initialAdb.forEach(d => adbDevices.set(d.serial, d));

  renderDeviceGrid();
  logFeed(`Connected to studio. [${adbDevices.size} Android Devices | ${puppetSessions.size} Web Sessions]`);
});

// Android Event Listeners
socket.on('adb_devices_update', (devices) => {
  adbDevices.clear();
  devices.forEach(d => adbDevices.set(d.serial, d));
  for (const serial of lastAdbScreenshots.keys()) {
    if (!adbDevices.has(serial)) lastAdbScreenshots.delete(serial);
  }
  for (const serial of lastAdbBinaryFrames.keys()) {
    if (!adbDevices.has(serial)) lastAdbBinaryFrames.delete(serial);
  }
  renderDeviceGrid();
  logFeed(`Android Fleet updated: ${adbDevices.size} USB/ADB phone(s).`);
});

socket.on('adb_master_changed', ({ masterSerial }) => {
  if (masterSerial && adbDevices.has(masterSerial) && masterAdbSerial !== masterSerial) {
    masterAdbSerial = masterSerial;
    renderDeviceGrid();
  }
});

socket.on('adb_connect_result', (res) => {
  logFeed(res.success ? `✅ Wi-Fi ADB: ${res.message}` : `⚠️ Wi-Fi ADB failed: ${res.message}`);
  if (res.success && wifiConnectInputEl) wifiConnectInputEl.value = '';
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

        if (s === masterAdbSerial && currentFleetMode === 'android' && isMasterModalOpen) {
          if (masterStudioCanvasEl) {
            masterStudioCanvasEl.style.display = 'block';
            if (masterStudioScreenEl) masterStudioScreenEl.style.display = 'none';
            if (masterStudioPlaceholderEl) masterStudioPlaceholderEl.style.display = 'none';
            drawJpegBufferToCanvas(masterStudioCanvasEl, buf);
          }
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

        if (s === masterAdbSerial && currentFleetMode === 'android') {
          if (masterStudioScreenEl) {
            masterStudioScreenEl.src = frame;
            masterStudioScreenEl.style.display = 'block';
            if (masterStudioCanvasEl) masterStudioCanvasEl.style.display = 'none';
          }
          if (masterStudioPlaceholderEl) {
            masterStudioPlaceholderEl.style.display = 'none';
          }
        }
      }
      pendingAdbFrames.clear();
    });
  }
});

// Puppeteer Event Listeners
socket.on('puppet_session_update', (session) => {
  puppetSessions.set(session.id, session);
  renderDeviceGrid();
  logFeed(`Instance [${session.id}] status: ${session.status.toUpperCase()}`);
});

socket.on('puppet_session_removed', (id) => {
  puppetSessions.delete(id);
  lastPuppetScreenshots.delete(id);
  renderDeviceGrid();
  logFeed(`Instance [${id}] decommissioned.`);
});

socket.on('puppet_screenshot', ({ id, screenshot }) => {
  lastPuppetScreenshots.set(id, screenshot);
  const cardImg = document.getElementById(`puppet-screen-${id}`);
  const placeholder = document.getElementById(`puppet-placeholder-${id}`);
  const unit = puppetSessions.get(id);

  if (cardImg) {
    cardImg.src = screenshot;
    cardImg.style.display = 'block';
    if (unit && unit.status === 'qr_ready') {
      cardImg.classList.add('qr-zoom');
    } else {
      cardImg.classList.remove('qr-zoom');
    }
    if (placeholder) placeholder.style.display = 'none';
  }

  if (id === masterSessionId && currentFleetMode === 'puppeteer') {
    if (masterStudioScreenEl) {
      masterStudioScreenEl.src = screenshot;
      masterStudioScreenEl.style.display = 'block';
    }
    if (masterStudioPlaceholderEl) {
      masterStudioPlaceholderEl.style.display = 'none';
    }
  }
});

socket.on('action_started', (data) => {
  logFeed(`📡 Fleet action started (${data.total} devices) -> Target: ${data.target}`);
});

socket.on('action_progress', (data) => {
  logFeed(`Progress [${data.current}/${data.total}]: ${data.sessionId} -> ${data.status.toUpperCase()}`);
});

socket.on('action_completed', () => {
  if (fireBroadcastBtn) {
    fireBroadcastBtn.disabled = false;
    fireBroadcastBtn.textContent = 'Dispatch to Fleet';
  }
  logFeed(`✅ Broadcast transmission completed successfully across all devices.`);
});

socket.on('operation_error', (data) => {
  logFeed(`[Error] ${data.message}`);
  alert(data.message);
  if (fireBroadcastBtn) {
    fireBroadcastBtn.disabled = false;
    fireBroadcastBtn.textContent = 'Dispatch to Fleet';
  }
});

// Console drawer toggle shortcut
function toggleConsole() {
  if (commandConsoleEl) commandConsoleEl.classList.toggle('collapsed');
}
if (toggleConsoleBtn) toggleConsoleBtn.addEventListener('click', toggleConsole);
if (collapseConsoleBtn) collapseConsoleBtn.addEventListener('click', toggleConsole);

document.addEventListener('keydown', (e) => {
  if (e.altKey && e.key.toLowerCase() === 'c') {
    e.preventDefault();
    toggleConsole();
  }
});
