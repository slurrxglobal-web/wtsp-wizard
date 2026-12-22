import fs from 'fs';
import path from 'path';
import { createRequire } from 'module';

const require = createRequire(import.meta.url);

function getResourceBinDirs() {
  const dirs = [];
  if (process.resourcesPath) {
    dirs.push(path.join(process.resourcesPath, 'bin'));
  }
  dirs.push(path.resolve(process.cwd(), 'resources', 'bin'));
  return dirs;
}

export function resolveAdbBinary() {
  const localAppData = process.env.LOCALAPPDATA || '';
  const candidates = [
    ...getResourceBinDirs().map(d => path.join(d, 'adb.exe')),
    'C:\\platform-tools\\adb.exe',
    localAppData ? path.join(localAppData, 'Android', 'Sdk', 'platform-tools', 'adb.exe') : '',
    'C:\\Program Files\\BlueStacks_nxt\\HD-Adb.exe',
    'C:\\Program Files\\BlueStacks\\HD-Adb.exe'
  ].filter(Boolean);

  for (const p of candidates) {
    if (fs.existsSync(p)) return p;
  }
  return 'adb';
}

export function resolveScrcpyServerBinary() {
  const candidates = [
    ...getResourceBinDirs().map(d => path.join(d, 'scrcpy-server')),
    'C:\\scrcpy\\scrcpy-server',
    'C:\\Program Files\\scrcpy\\scrcpy-server'
  ];

  for (const p of candidates) {
    if (fs.existsSync(p)) return p;
  }
  return null;
}

export function resolveFfmpegBinary() {
  for (const d of getResourceBinDirs()) {
    const p = path.join(d, 'ffmpeg.exe');
    if (fs.existsSync(p)) return p;
  }
  try {
    const ffmpegStatic = require('ffmpeg-static');
    if (typeof ffmpegStatic === 'string' && ffmpegStatic) {
      const unpacked = ffmpegStatic.replace('app.asar', 'app.asar.unpacked');
      if (fs.existsSync(unpacked)) return unpacked;
      if (fs.existsSync(ffmpegStatic)) return ffmpegStatic;
    }
  } catch {
    // fallback to PATH
  }
  return 'ffmpeg';
}
