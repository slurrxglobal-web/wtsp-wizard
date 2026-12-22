import { app, BrowserWindow, ipcMain, Menu, shell } from 'electron';
import path from 'path';
import { fileURLToPath } from 'url';
import updaterPkg from 'electron-updater';
import { createStudioServer } from '../src/server/app.js';

const { autoUpdater } = updaterPkg;
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

let mainWindow = null;
let studioServer = null;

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

  studioServer = createStudioServer({
    port: 0, // Dynamic free loopback port so desktop app never hits EADDRINUSE
    host: '127.0.0.1',
    dataRoot: app.getPath('userData')
  });

  const activePort = await studioServer.start();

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
    if (app.isPackaged) {
      setTimeout(() => autoUpdater.checkForUpdates().catch(() => {}), 3000);
    }
  });

  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    shell.openExternal(url);
    return { action: 'deny' };
  });

  await mainWindow.loadURL(`http://127.0.0.1:${activePort}`);
}

// IPC Handlers
ipcMain.handle('app:version', () => app.getVersion());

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
    if (studioServer) await studioServer.stop().catch(() => {});
    autoUpdater.quitAndInstall(false, true);
  });
});

app.whenReady().then(() => {
  configureAutoUpdater();
  createDesktopWindow();
});

let isQuitting = false;
app.on('before-quit', async (e) => {
  if (isQuitting) return;
  isQuitting = true;
  if (studioServer) {
    e.preventDefault();
    await studioServer.stop().catch(() => {});
    app.quit();
  }
});

app.on('window-all-closed', () => {
  app.quit();
});
