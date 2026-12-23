import { app, BrowserWindow, ipcMain, Menu, shell, dialog } from 'electron';
import path from 'path';
import { fileURLToPath } from 'url';
import updaterPkg from 'electron-updater';
import { createStudioServer } from '../src/server/app.js';
import { LicenseGuard } from '../src/core/LicenseGuard.js';

const { autoUpdater } = updaterPkg;
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PUBLIC_INDEX = path.join(__dirname, '..', 'src', 'public', 'index.html');

let mainWindow = null;
let studioServer = null;
let licenseGuard = null;
let activeServerPort = null;

// Enforce single desktop instance
const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (mainWindow) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.focus();
    }
  });
}

function sendUpdateStatus(payload) {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send('updater:status', payload);
  }
}

function sendLicenseStatus(status) {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send('license:status', status);
  }
}

async function ensureServerStarted() {
  if (studioServer) return activeServerPort;
  studioServer = createStudioServer({
    port: 0,
    host: '127.0.0.1',
    dataRoot: app.getPath('userData')
  });
  activeServerPort = await studioServer.start();
  return activeServerPort;
}

async function stopStudioServer() {
  if (!studioServer) return;
  const srv = studioServer;
  studioServer = null;
  activeServerPort = null;
  await srv.stop().catch(() => {});
}

async function enforceLicenseState(status) {
  sendLicenseStatus(status);
  if (!mainWindow || mainWindow.isDestroyed()) return;

  if (status.locked) {
    if (studioServer) {
      await stopStudioServer();
      await mainWindow.loadFile(PUBLIC_INDEX);
      sendLicenseStatus(status);
    }
  } else {
    if (!studioServer) {
      const port = await ensureServerStarted();
      await mainWindow.loadURL(`http://127.0.0.1:${port}`);
      sendLicenseStatus(status);
    }
  }
}

function configureAutoUpdater() {
  autoUpdater.autoDownload = false;
  autoUpdater.autoInstallOnAppQuit = true;

  autoUpdater.on('checking-for-update', () => {
    sendUpdateStatus({ state: 'checking', message: 'Checking for updates...' });
  });

  autoUpdater.on('update-available', (info) => {
    sendUpdateStatus({
      state: 'available',
      version: info.version,
      message: `Update v${info.version} is available.`
    });
  });

  autoUpdater.on('update-not-available', () => {
    sendUpdateStatus({ state: 'not-available', message: 'You are on the latest version.' });
  });

  autoUpdater.on('download-progress', (progress) => {
    sendUpdateStatus({
      state: 'downloading',
      percent: Math.round(progress.percent || 0),
      message: `Downloading update... ${Math.round(progress.percent || 0)}%`
    });
  });

  autoUpdater.on('update-downloaded', (info) => {
    sendUpdateStatus({
      state: 'downloaded',
      version: info.version,
      message: `Update v${info.version} ready to install.`
    });
  });

  autoUpdater.on('error', (err) => {
    sendUpdateStatus({
      state: 'error',
      message: err?.message ? `Update check failed: ${err.message}` : 'Update check failed.'
    });
  });
}

async function createDesktopWindow() {
  Menu.setApplicationMenu(null);

  licenseGuard = new LicenseGuard({
    dataRoot: app.getPath('userData'),
    pollIntervalMs: 45000
  });

  const initialLicense = await licenseGuard.checkNow();

  mainWindow = new BrowserWindow({
    width: 1380,
    height: 860,
    minWidth: 1024,
    minHeight: 680,
    frame: false,
    backgroundColor: '#0d0e11',
    show: false,
    icon: path.join(__dirname, '..', 'build', 'icon.png'),
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false
    }
  });

  mainWindow.once('ready-to-show', () => {
    mainWindow.show();
    sendLicenseStatus(licenseGuard.getStatus());
    if (app.isPackaged && !licenseGuard.getStatus().locked) {
      setTimeout(() => autoUpdater.checkForUpdates().catch(() => {}), 3000);
    }
  });

  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    shell.openExternal(url);
    return { action: 'deny' };
  });

  if (initialLicense.locked) {
    await mainWindow.loadFile(PUBLIC_INDEX);
  } else {
    const port = await ensureServerStarted();
    await mainWindow.loadURL(`http://127.0.0.1:${port}`);
  }

  licenseGuard.on('status', (status) => {
    enforceLicenseState(status).catch(() => {});
  });
  licenseGuard.startPolling();
}

// IPC Handlers
ipcMain.handle('app:version', () => app.getVersion());
ipcMain.handle('license:get-status', () => (licenseGuard ? licenseGuard.getStatus() : { locked: false, deviceId: 'LOCAL' }));
ipcMain.handle('license:recheck', async () => {
  if (!licenseGuard) return { locked: false, deviceId: 'LOCAL' };
  const status = await licenseGuard.checkNow();
  await enforceLicenseState(status);
  return status;
});

ipcMain.on('window:control', (_event, action) => {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  if (action === 'minimize') mainWindow.minimize();
  else if (action === 'maximize') {
    if (mainWindow.isMaximized()) mainWindow.unmaximize();
    else mainWindow.maximize();
  } else if (action === 'close') mainWindow.close();
});

ipcMain.handle('updater:check', async () => {
  if (!app.isPackaged) {
    const info = { state: 'not-available', message: `v${app.getVersion()} (Development build)` };
    sendUpdateStatus(info);
    return info;
  }
  return autoUpdater.checkForUpdates();
});

ipcMain.handle('updater:download', async () => {
  if (!app.isPackaged) return null;
  return autoUpdater.downloadUpdate();
});

ipcMain.handle('updater:install', () => {
  if (!app.isPackaged) return;
  setImmediate(async () => {
    if (licenseGuard) licenseGuard.stopPolling();
    await stopStudioServer();
    autoUpdater.quitAndInstall(false, true);
  });
});

ipcMain.handle('dialog:pick-file', async (_event, options = {}) => {
  if (!mainWindow || mainWindow.isDestroyed()) return null;
  const res = await dialog.showOpenDialog(mainWindow, {
    title: options.title || 'Select File',
    properties: ['openFile'],
    filters: Array.isArray(options.filters) ? options.filters : [{ name: 'All Files', extensions: ['*'] }]
  });
  if (res.canceled || !res.filePaths || res.filePaths.length === 0) return null;
  return res.filePaths[0];
});

app.commandLine.appendSwitch('disable-renderer-backgrounding');
app.commandLine.appendSwitch('disable-background-timer-throttling');

app.whenReady().then(() => {
  configureAutoUpdater();
  createDesktopWindow();
});

let isQuitting = false;
app.on('before-quit', async (e) => {
  if (isQuitting) return;
  isQuitting = true;
  if (licenseGuard) licenseGuard.stopPolling();
  if (studioServer) {
    e.preventDefault();
    await stopStudioServer();
    app.quit();
  }
});

app.on('window-all-closed', () => {
  app.quit();
});
