# Wtsp Wizard — Desktop USB Android Phone Farm

A standalone **Windows Desktop Application** (`.exe`) for controlling **10–20+ USB Android phones** simultaneously with hardware-accelerated screen mirroring (`scrcpy-server` + `FFmpeg`), real-time touch/long-press/swipe/key mirroring, targeted WhatsApp dispatch, and built-in GitHub auto-updates.

---

## Core Capabilities

- **Standalone Windows Desktop App (Electron)**: Runs natively in its own desktop window with no browser tabs or manual `localhost` setup. Bundles `adb.exe`, `scrcpy-server`, and `ffmpeg` internally so it works on any Windows PC out of the box.
- **Built-in Auto-Updater (`electron-updater`)**: Checks GitHub Releases (`slurrxglobal-web/wtsp-wizard`) automatically and via the **Check Updates** button in the titlebar, so every installed PC updates cleanly in-app.
- **High-FPS Hardware Video Streaming**: Streams Master up to `1080p @ 60 FPS` and Slaves at `540p @ 15 FPS` over raw binary WebSocket frames into GPU `<canvas>` elements (`createImageBitmap`).
- **Low-Latency Touch, Hold, Swipe & Keys**: Persistent interactive `adb shell` input pipe with hand cursor, visual `HOLD` indicator + real Android long-press support, mouse-wheel scrolling, and per-device vs Master isolation.
- **Targeted WhatsApp Dispatch**: Enter a target number and custom message (supports `{Hi|Hello}` variations + random delay jitter) to open the chat on all phones via `wa.me` and tap the native Send button via UIAutomator.
- **1-Click System Refresh**: Restarts all video streams, ADB scans, and shell pipes immediately.

---

## USB Phone Setup Checklist

1. Enable **Developer Options** on each phone (Settings > About Phone > tap **Build Number** 7 times).
2. Enable **USB Debugging** and **Stay Awake** (on Xiaomi/Redmi/Poco, also enable **USB Debugging (Security settings)**).
3. Connect phones via **powered USB 3.0 hubs** and data-capable cables, accept **Allow USB debugging (Always allow)**, and click **Scan Phones**.

---

## Development & Building Releases

```bash
# Install dependencies
npm install

# Run automated unit & concurrency tests
npm test

# Launch desktop app in development mode
npm run desktop

# Build standalone Windows installer (dist/Wtsp-Wizard-Setup-<version>.exe)
npm run build:win
```

### Publishing an Auto-Update to All Installed PCs
1. Bump `"version"` in `package.json` (e.g. `1.0.1`).
2. Run `npm run release:win` with `GH_TOKEN` (or upload `dist/Wtsp-Wizard-Setup-1.0.1.exe` + `latest.yml` to GitHub Releases). Any installed PC detects and installs the update in-app via **Check Updates**.

### Remote License Lock & Kill-Switch (`control.json`)
Edit `control.json` in the GitHub repository (`main` branch):
- **Lock a specific PC**: Add its Device ID (shown in the titlebar, e.g. `WW-XXXX-XXXX`) to `"blockedDevices"`.
- **Lock all external PCs at once**: Set `"globalEnabled": false` (IDs in `"adminBypassDevices"` remain unlocked).
