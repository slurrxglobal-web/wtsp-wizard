# 🧙‍♂️ Wtsp Wizard — Multi-Phone WhatsApp Fleet & Action Mirror

[![Node.js Version](https://img.shields.io/badge/Node.js-22%2B-green.svg)](https://nodejs.org/)
[![Control Mode](https://img.shields.io/badge/Mode-USB%20Android%20%2B%20WhatsApp%20Web-blue.svg)](#architecture)
[![License](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)

**Wtsp Wizard** is a real-time multi-device WhatsApp fleet controller built to mirror taps, swipes, scroll gestures, keystrokes, and staggered broadcasts across **10–20+ USB Android phones** (or BlueStacks emulators) and **WhatsApp Web (Puppeteer)** instances from a single studio dashboard.

---

## ⚡ Core Highlights

### 1. USB / Wi-Fi Android Phone Farm (`AdbFleetBridge`)
- **Master → Slave Real-Time Mirroring**: Tap, drag-swipe, mouse-wheel scroll, type text, or press Android system keys (`Back`, `Home`, `Apps`, `Enter`, `Wake`) on the Master phone and replicate them across all connected phones automatically (scaled per-device to each screen's native resolution).
- **20-Phone Optimized Streaming**: Uses **FFmpeg JPEG downscaling** (`720px` Master, `340px` Slaves) with a **bounded 6-worker concurrency pool** and debounced post-action captures so 10–20 phones stream smoothly without saturating RAM/CPU.
- **Single-Phone Intervention**: Tapping or using navigation keys on any Slave card controls only that individual phone without affecting the rest of the fleet.
- **Quick Mirror Command Bar & Wi-Fi ADB**: Type/paste full strings to all phones at once, wake all screens (`☀️ Wake All`), launch WhatsApp per-device or fleet-wide, and optionally connect phones over Wi-Fi (`IP:5555`).
- **Staggered Anti-Ban Broadcast**: Supports Spintax (`{Hello|Hi|Hey}`), random delay jitter, and direct `wa.me` deep-link routing on Android.

### 2. WhatsApp Web Fleet (`PuppeteerFleet`) & Baileys Fallback
- Isolated Chrome browser profiles under `data/puppeteer_profiles/` and Baileys sessions under `sessions/baileys/`.
- Smart QR zoom, cursor follow toggle (`Follow Mouse: ON/OFF`), puzzle drag-and-drop card ordering (persisted in `localStorage`), and optional per-session `--proxy-server` support.

---

## 📱 USB 10–20 Phone Setup Checklist

1. **On Each Android Phone**:
   - Open **Settings → About Phone** and tap **Build Number** 7 times.
   - Open **Developer Options** and enable **USB Debugging** and **Stay Awake**.
   - *(Xiaomi / Redmi / Poco)* Also enable **USB Debugging (Security settings)** to allow mirrored taps and text input.
2. **Hardware & Host PC**:
   - Use **powered USB 3.0 hubs** (with external power adapter) and **data-capable USB cables**.
   - Install Google **Android Platform Tools** (`C:\platform-tools\adb.exe`) and OEM USB drivers (or use BlueStacks `HD-Adb.exe`, auto-detected).
   - Install **FFmpeg** on PATH for JPEG stream compression (auto-detected).
3. **Connect & Control**:
   - Plug phones via USB, accept **Allow USB debugging (Always allow)** on each phone, open `http://localhost:3000`, and click **🔍 Scan USB / ADB**.

---

## 🛠️ Installation & Usage

### Prerequisites
- [Node.js](https://nodejs.org/) **v22.12.0+** (required by installed Puppeteer)
- **ADB** (`adb` / `C:\platform-tools\adb.exe` / BlueStacks `HD-Adb.exe`)
- **FFmpeg** (recommended for compressed live streaming)

```bash
# Install dependencies
npm install

# Run automated unit & concurrency tests
npm test

# Start server
npm start
```

### Optional Security Environment Variables
- `PORT`: Server port (default `3000`)
- `STUDIO_API_KEY`: Protects both `/api/*` REST routes and Socket.io handshakes when set
- `ALLOWED_ORIGINS`: Comma-separated allowed CORS origins

---

## 🛡️ Responsible Usage & Disclaimer

This project is intended strictly for authorized testing, community operations, and internal team automation. Use appropriate delays, authentic accounts, and comply with applicable platform terms and local regulations.
