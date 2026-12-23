export function setupSocketHandlers(io, sessionManager, actionDispatcher, adbBridge, puppeteerFleet, studioApiKey = null) {

  if (studioApiKey) {
    io.use((socket, next) => {
      const token = socket.handshake.auth?.apiKey || socket.handshake.headers['x-api-key'] || socket.handshake.query?.apiKey;
      if (token === studioApiKey || token === `Bearer ${studioApiKey}`) {
        return next();
      }
      return next(new Error('Unauthorized: Invalid or missing STUDIO_API_KEY'));
    });
  }

  // Track per-client-per-device keyframe wait after transient WebSocket backpressure
  const awaitingKeyframe = new Set();

  // ── Baileys (fast broadcast) session events ────────────────────────────────
  sessionManager.on('session_update', (session) => io.emit('session_update', session));
  sessionManager.on('session_removed', (sessionId) => io.emit('session_removed', sessionId));
  sessionManager.on('qr', ({ id, qr }) => io.emit('session_qr', { id, qr }));
  sessionManager.on('action_started', (data) => io.emit('action_started', data));
  sessionManager.on('action_progress', (data) => io.emit('action_progress', data));
  sessionManager.on('action_completed', (data) => io.emit('action_completed', data));
  sessionManager.on('chats_updated', ({ id, chats }) => io.emit('chats_updated', { id, chats }));
  sessionManager.on('messages_updated', ({ id, messages }) => io.emit('messages_updated', { id, messages }));

  // ── ADB / Scrcpy H.264 events ─────────────────────────────────────────────
  if (adbBridge) {
    adbBridge.on('devices_updated', (devices) => {
      io.emit('adb_devices_update', devices);
    });

    adbBridge.on('diagnostics_updated', (issues) => {
      io.emit('adb_diagnostics', issues);
    });

    adbBridge.on('device_fault', (fault) => {
      io.emit('adb_device_fault', fault);
    });

    adbBridge.on('stream_meta', (meta) => {
      io.emit('adb_stream_meta', meta);
    });

    adbBridge.on('stream_config_updated', (cfg) => {
      io.emit('adb_stream_config', cfg);
    });

    adbBridge.on('screenshot', ({ serial, screenshot }) => {
      io.emit('adb_screenshot', { serial, screenshot });
    });

    adbBridge.on('h264_packet', (pkt) => {
      const { serial, codec, width, height, isConfig, isKeyFrame, pts, data } = pkt;
      for (const sock of io.sockets.sockets.values()) {
        const key = `${sock.id}:${serial}`;
        const buffered = sock.conn?.transport?.socket?._socket?.writableLength || 0;

        if (!isConfig && !isKeyFrame) {
          if (awaitingKeyframe.has(key)) continue;
          if (buffered > 512 * 1024) {
            awaitingKeyframe.add(key);
            continue;
          }
        } else if (isKeyFrame) {
          awaitingKeyframe.delete(key);
        }

        sock.emit('adb_h264', { serial, codec, width, height, isConfig, isKeyFrame, pts, data });
      }
    });

    adbBridge.on('master_changed', (masterSerial) => {
      io.emit('adb_master_changed', { masterSerial });
    });

    adbBridge.on('reports_updated', (snap) => {
      io.emit('adb_reports_update', snap);
    });

    adbBridge.on('action_started', (data) => io.emit('action_started', data));
    adbBridge.on('action_progress', (data) => io.emit('action_progress', data));
    adbBridge.on('action_completed', (data) => io.emit('action_completed', data));
  }

  // ── Puppeteer events ──────────────────────────────────────────────────────
  if (puppeteerFleet) {
    puppeteerFleet.on('screenshot', ({ id, screenshot }) => io.emit('puppet_screenshot', { id, screenshot }));
    puppeteerFleet.on('session_update', (session) => io.emit('puppet_session_update', session));
    puppeteerFleet.on('session_removed', (id) => io.emit('puppet_session_removed', id));
    puppeteerFleet.on('action_started', (data) => io.emit('action_started', data));
    puppeteerFleet.on('action_progress', (data) => io.emit('action_progress', data));
    puppeteerFleet.on('action_completed', (data) => io.emit('action_completed', data));
  }

  const sendCachedKeyframes = (socket) => {
    if (!adbBridge) return;
    for (const dev of adbBridge.getAllDevices()) {
      const cache = adbBridge.getStreamCache(dev.serial);
      if (!cache) continue;
      if (cache.configPacket) {
        socket.emit('adb_h264', {
          serial: dev.serial,
          codec: cache.codec,
          width: cache.width,
          height: cache.height,
          isConfig: true,
          isKeyFrame: false,
          pts: 0,
          data: cache.configPacket
        });
      }
      if (cache.keyframePacket) {
        socket.emit('adb_h264', {
          serial: dev.serial,
          codec: cache.codec,
          width: cache.width,
          height: cache.height,
          isConfig: false,
          isKeyFrame: true,
          pts: 1,
          data: cache.keyframePacket
        });
      }
    }
  };

  // ── Socket connection handler ─────────────────────────────────────────────
  io.on('connection', (socket) => {
    socket.emit('initial_state', {
      sessions: sessionManager.getAllSessions(),
      chats: sessionManager.getAllChats(),
      messages: sessionManager.getAllMessages(),
      adbDevices: adbBridge ? adbBridge.getAllDevices() : [],
      adbStreamConfig: adbBridge ? adbBridge.getStreamConfig() : null,
      adbDiagnostics: adbBridge ? adbBridge.pendingDiagnostics : [],
      adbReports: adbBridge?.reports ? adbBridge.reports.getSnapshot() : null,
      puppetSessions: puppeteerFleet ? puppeteerFleet.getAllSessions() : []
    });

    sendCachedKeyframes(socket);

    socket.on('adb_request_sync', () => {
      sendCachedKeyframes(socket);
    });

    // ── Puppeteer events ────────────────────────────────────────────────────
    socket.on('puppet_create', async ({ id, label }) => {
      try {
        if (!puppeteerFleet) return;
        await puppeteerFleet.createSession(id, label);
        socket.emit('puppet_session_update', puppeteerFleet._sanitize(id));
      } catch (err) {
        socket.emit('operation_error', { message: `Puppeteer: ${err.message}` });
      }
    });

    socket.on('puppet_batch', async ({ count = 5 }) => {
      try {
        if (!puppeteerFleet) return;
        await puppeteerFleet.batchCreate(count);
      } catch (err) {
        socket.emit('operation_error', { message: `Puppeteer Batch: ${err.message}` });
      }
    });

    socket.on('puppet_clear_all', async () => {
      try {
        if (!puppeteerFleet) return;
        await puppeteerFleet.closeAllSessions();
        io.emit('initial_state', {
          sessions: sessionManager.getAllSessions(),
          chats: sessionManager.getAllChats(),
          messages: sessionManager.getAllMessages(),
          adbDevices: adbBridge ? adbBridge.getAllDevices() : [],
          puppetSessions: []
        });
      } catch (err) {
        socket.emit('operation_error', { message: err.message });
      }
    });

    socket.on('puppet_close', async ({ id }) => {
      try {
        if (!puppeteerFleet) return;
        await puppeteerFleet.closeSession(id);
      } catch (err) {
        socket.emit('operation_error', { message: err.message });
      }
    });

    socket.on('puppet_set_master', ({ id }) => {
      if (puppeteerFleet) puppeteerFleet.setMaster(id);
    });

    socket.on('puppet_click', async ({ masterId, xPct, yPct }) => {
      if (!puppeteerFleet) return;
      await puppeteerFleet.mirrorClick(masterId || puppeteerFleet.getMaster(), xPct, yPct);
    });

    socket.on('puppet_single_click', async ({ id, xPct, yPct }) => {
      if (!puppeteerFleet || !id) return;
      await puppeteerFleet.singleClick(id, xPct, yPct);
    });

    socket.on('puppet_type', async ({ masterId, text }) => {
      if (!puppeteerFleet) return;
      await puppeteerFleet.mirrorType(masterId || puppeteerFleet.getMaster(), text);
    });

    socket.on('puppet_key', async ({ masterId, key }) => {
      if (!puppeteerFleet) return;
      await puppeteerFleet.mirrorKey(masterId || puppeteerFleet.getMaster(), key);
    });

    socket.on('puppet_scroll', async ({ masterId, xPct, yPct, deltaY }) => {
      if (!puppeteerFleet) return;
      await puppeteerFleet.mirrorScroll(masterId || puppeteerFleet.getMaster(), xPct, yPct, deltaY);
    });

    socket.on('puppet_broadcast', async (payload) => {
      if (!puppeteerFleet) return;
      try {
        await puppeteerFleet.broadcastMessage(payload);
      } catch (err) {
        socket.emit('operation_error', { message: `Broadcast: ${err.message}` });
      }
    });

    // ── ADB / Android Farm socket events ────────────────────────────────────
    socket.on('adb_scan', async () => {
      if (adbBridge) {
        const devices = await adbBridge.scanDevices(true, true);
        socket.emit('adb_devices_update', devices);
      }
    });

    socket.on('adb_refresh', async () => {
      if (adbBridge) {
        const devices = await adbBridge.resetAllStreams();
        socket.emit('adb_devices_update', devices);
      }
    });

    socket.on('adb_connect_tcp', async ({ address }) => {
      if (!adbBridge) return;
      try {
        const result = await adbBridge.connectTcpDevice(address);
        socket.emit('adb_connect_result', result);
      } catch (err) {
        socket.emit('operation_error', { message: `ADB Connect: ${err.message}` });
      }
    });

    socket.on('adb_set_master', ({ serial }) => {
      if (adbBridge) adbBridge.setMaster(serial);
    });

    socket.on('adb_stream_config', async (payload) => {
      if (!adbBridge) return;
      try {
        const cfg = await adbBridge.setStreamConfig(payload);
        io.emit('adb_stream_config', cfg);
      } catch (err) {
        socket.emit('operation_error', { message: `Stream Settings: ${err.message}` });
      }
    });

    // Real-time binary pointer injection (<2ms latency)
    socket.on('adb_touch', ({ action, xPct, yPct, targetSerials, pointerId }) => {
      if (!adbBridge) return;
      adbBridge.touchEvent(action, xPct, yPct, targetSerials, pointerId);
    });

    socket.on('adb_scroll', ({ xPct, yPct, hScroll, vScroll, targetSerials }) => {
      if (!adbBridge) return;
      adbBridge.scrollEvent(xPct, yPct, hScroll, vScroll, targetSerials).catch(() => {});
    });

    socket.on('adb_tap', async ({ xPct, yPct, targetSerials }) => {
      if (adbBridge) await adbBridge.mirrorTap(xPct, yPct, targetSerials);
    });

    socket.on('adb_single_tap', async ({ serial, xPct, yPct }) => {
      if (adbBridge) await adbBridge.singleTap(serial, xPct, yPct);
    });

    socket.on('adb_text', async ({ text, targetSerials }) => {
      if (adbBridge) await adbBridge.mirrorText(text, targetSerials);
    });

    socket.on('adb_key', async ({ keyCode, targetSerials }) => {
      if (adbBridge) await adbBridge.mirrorKey(keyCode, targetSerials);
    });

    socket.on('adb_single_key', async ({ serial, keyCode }) => {
      if (adbBridge && serial) await adbBridge.singleKey(serial, keyCode);
    });

    socket.on('adb_swipe', async ({ x1Pct, y1Pct, x2Pct, y2Pct, durationMs, targetSerials }) => {
      if (adbBridge) await adbBridge.mirrorSwipe(x1Pct, y1Pct, x2Pct, y2Pct, durationMs, targetSerials);
    });

    socket.on('adb_single_swipe', async ({ serial, x1Pct, y1Pct, x2Pct, y2Pct, durationMs }) => {
      if (adbBridge && serial) await adbBridge.singleSwipe(serial, x1Pct, y1Pct, x2Pct, y2Pct, durationMs);
    });

    socket.on('adb_long_press', async ({ xPct, yPct, durationMs, targetSerials }) => {
      if (adbBridge) await adbBridge.mirrorLongPress(xPct, yPct, durationMs, targetSerials);
    });

    socket.on('adb_single_long_press', async ({ serial, xPct, yPct, durationMs }) => {
      if (adbBridge && serial) await adbBridge.singleLongPress(serial, xPct, yPct, durationMs);
    });

    socket.on('adb_launch_wa', async (payload = {}) => {
      if (!adbBridge) return;
      const targetSerials = payload?.targetSerials || (payload?.serial ? [payload.serial] : null);
      await adbBridge.launchWhatsApp(targetSerials);
    });

    socket.on('adb_wake_all', async (payload = {}) => {
      if (adbBridge) await adbBridge.wakeAllScreens(payload?.targetSerials || null);
    });

    socket.on('adb_screen_power', async ({ on, targetSerials }) => {
      if (adbBridge) await adbBridge.setScreenPower(on, targetSerials);
    });

    socket.on('adb_rotate', async ({ targetSerials }) => {
      if (adbBridge) await adbBridge.rotateDevices(targetSerials);
    });

    socket.on('adb_install_apk', async ({ filePath, targetSerials }) => {
      if (!adbBridge) return;
      try {
        await adbBridge.installApk(filePath, targetSerials);
      } catch (err) {
        socket.emit('operation_error', { message: `APK Install: ${err.message}` });
      }
    });

    socket.on('adb_push_file', async ({ filePath, remoteDir, targetSerials }) => {
      if (!adbBridge) return;
      try {
        await adbBridge.pushFile(filePath, remoteDir, targetSerials);
      } catch (err) {
        socket.emit('operation_error', { message: `Send File: ${err.message}` });
      }
    });

    socket.on('adb_fault_check', async () => {
      if (!adbBridge) return;
      const report = await adbBridge.runFaultCheck();
      socket.emit('adb_fault_report', report);
    });

    socket.on('adb_broadcast', async (payload) => {
      if (!adbBridge) return;
      try {
        await adbBridge.broadcastWhatsApp(payload);
      } catch (err) {
        socket.emit('operation_error', { message: `Android Broadcast: ${err.message}` });
      }
    });

    socket.on('adb_wa_msg_action', async (payload) => {
      if (!adbBridge) return;
      try {
        await adbBridge.executeWhatsAppMessageAction(payload);
      } catch (err) {
        socket.emit('operation_error', { message: `Message Action: ${err.message}` });
      }
    });

    socket.on('adb_wa_msg_abort', () => {
      if (adbBridge) adbBridge.abortWhatsAppMessageAction();
    });

    socket.on('adb_wa_discover', async (payload = {}) => {
      if (!adbBridge) return;
      try {
        const res = await adbBridge.discoverFleetWhatsAppInstances(payload?.targetSerials || null);
        socket.emit('adb_wa_discovered', res);
      } catch (err) {
        socket.emit('operation_error', { message: `WhatsApp Clone Scan: ${err.message}` });
      }
    });

    socket.on('adb_reports_clear', () => {
      if (!adbBridge?.reports) return;
      adbBridge.reports.clear();
    });

    // ── Baileys session events ──────────────────────────────────────────────
    socket.on('create_session', async ({ id, label }) => {
      try {
        await sessionManager.initSession(id, label);
      } catch (err) {
        socket.emit('operation_error', { message: err.message, id });
      }
    });

    socket.on('remove_session', async ({ id }) => {
      try {
        await sessionManager.removeSession(id);
      } catch (err) {
        socket.emit('operation_error', { message: err.message, id });
      }
    });

    socket.on('clear_unpaired', async () => {
      try {
        await sessionManager.clearUnpairedSessions();
        socket.emit('initial_state', { sessions: sessionManager.getAllSessions() });
      } catch (err) {
        socket.emit('operation_error', { message: err.message });
      }
    });

    socket.on('mirror_send', async (payload) => {
      try {
        await actionDispatcher.mirrorSendMessage(payload);
      } catch (err) {
        socket.emit('operation_error', { message: err.message });
      }
    });

    socket.on('mirror_join', async (payload) => {
      try {
        await actionDispatcher.mirrorJoinGroup(payload);
      } catch (err) {
        socket.emit('operation_error', { message: err.message });
      }
    });

    socket.on('mirror_react', async (payload) => {
      try {
        await actionDispatcher.mirrorReact(payload);
      } catch (err) {
        socket.emit('operation_error', { message: err.message });
      }
    });

    socket.on('disconnect', () => {
      const prefix = `${socket.id}:`;
      for (const k of Array.from(awaitingKeyframe)) {
        if (k.startsWith(prefix)) awaitingKeyframe.delete(k);
      }
    });
  });
}
