import { AntiBanGuard } from './AntiBanGuard.js';
import { TOUCH_ACTION } from './ScrcpyStream.js';

function decodeXmlEntities(str) {
  return String(str || '')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&#(\d+);/g, (_m, dec) => {
      try { return String.fromCodePoint(parseInt(dec, 10)); } catch { return ''; }
    })
    .replace(/&#x([0-9a-fA-F]+);/g, (_m, hex) => {
      try { return String.fromCodePoint(parseInt(hex, 16)); } catch { return ''; }
    });
}

function getAttr(tag, name) {
  const re = new RegExp(`\\b${name}="([^"]*)"`, 'i');
  const m = tag.match(re);
  return m ? decodeXmlEntities(m[1]) : '';
}

/**
 * Parses `pm list users` output into Android user profiles (Primary 0, Dual App 95/999, Work 10+).
 */
export function parseUsersList(stdout) {
  const users = [];
  const regex = /UserInfo\{(\d+):([^:}]+):/g;
  let m;
  while ((m = regex.exec(String(stdout || ''))) !== null) {
    users.push({ userId: parseInt(m[1], 10), name: m[2].trim() });
  }
  if (users.length === 0) users.push({ userId: 0, name: 'Primary' });
  return users;
}

/**
 * Checks whether an Android package name is WhatsApp, WhatsApp Business, or a WhatsApp clone.
 */
export function isWhatsAppPackage(pkg) {
  const clean = String(pkg || '').replace(/^package:/i, '').trim().toLowerCase();
  if (!clean) return false;
  return clean === 'com.whatsapp' ||
    clean === 'com.whatsapp.w4b' ||
    clean.includes('whatsapp');
}

/**
 * Detects whether the visible WhatsApp screen is an un-logged-in onboarding/registration prompt.
 */
export function isWhatsAppLoginScreen(nodes) {
  if (!Array.isArray(nodes) || nodes.length === 0) return false;
  const combined = nodes
    .map(n => `${n.text || ''} ${n.contentDesc || ''}`)
    .join(' ')
    .toLowerCase();

  return (
    combined.includes('agree and continue') ||
    combined.includes('welcome to whatsapp') ||
    combined.includes('verify your phone number') ||
    combined.includes('enter your phone number') ||
    combined.includes('choose your language to get started')
  );
}

/**
 * Parses `uiautomator dump` XML into structured UI node descriptors with center bounds.
 */
export function parseUiNodes(xml) {
  const nodes = [];
  const tagRegex = /<node\b[^>]*>/g;
  let match;
  while ((match = tagRegex.exec(String(xml || ''))) !== null) {
    const tag = match[0];
    const boundsStr = getAttr(tag, 'bounds');
    const bMatch = boundsStr.match(/\[(\d+),(\d+)\]\[(\d+),(\d+)\]/);
    if (!bMatch) continue;

    const x1 = parseInt(bMatch[1], 10);
    const y1 = parseInt(bMatch[2], 10);
    const x2 = parseInt(bMatch[3], 10);
    const y2 = parseInt(bMatch[4], 10);
    if (x2 <= x1 || y2 <= y1) continue;

    nodes.push({
      text: getAttr(tag, 'text'),
      contentDesc: getAttr(tag, 'content-desc'),
      resourceId: getAttr(tag, 'resource-id'),
      className: getAttr(tag, 'class'),
      clickable: getAttr(tag, 'clickable') === 'true',
      checkable: getAttr(tag, 'checkable') === 'true',
      checked: getAttr(tag, 'checked') === 'true',
      bounds: {
        x1,
        y1,
        x2,
        y2,
        cx: Math.round((x1 + x2) / 2),
        cy: Math.round((y1 + y2) / 2)
      }
    });
  }
  return nodes;
}

const EMOJI_DESC_ALIASES = {
  '👍': ['thumbs up', 'like', '👍'],
  '❤️': ['red heart', 'heart', 'love', '❤️', '❤'],
  '😂': ['tears of joy', 'laugh', 'lol', '😂'],
  '😮': ['open mouth', 'surprised', 'wow', '😮'],
  '😢': ['crying', 'sad', 'tear', '😢'],
  '🙏': ['folded hands', 'pray', 'thank', '🙏']
};

const ACTION_MATCHERS = {
  reply: { labels: ['reply'], ids: ['menuitem_reply', 'action_reply'] },
  copy: { labels: ['copy'], ids: ['menuitem_copy', 'action_copy'] },
  forward: { labels: ['forward'], ids: ['menuitem_forward', 'action_forward'] },
  pin: { labels: ['pin', 'unpin'], ids: ['menuitem_pin', 'action_pin'] },
  star: { labels: ['star', 'unstar'], ids: ['menuitem_star', 'action_star'] },
  share: { labels: ['share'], ids: ['menuitem_share', 'action_share'] },
  report: { labels: ['report'], ids: ['menuitem_report', 'action_report'] },
  delete: { labels: ['delete'], ids: ['menuitem_delete', 'action_delete'] },
  info: { labels: ['info', 'message info'], ids: ['menuitem_info', 'action_info'] }
};

/**
 * Finds the best UI node matching a WhatsApp message action or reaction emoji.
 */
export function findMenuActionNode(nodes, action, emoji = '') {
  if (!Array.isArray(nodes) || nodes.length === 0) return null;

  if (action === 'react') {
    const cleanEmoji = String(emoji || '👍').trim();
    const baseEmoji = cleanEmoji.replace(/\uFE0F/g, '');
    const aliases = EMOJI_DESC_ALIASES[cleanEmoji] || EMOJI_DESC_ALIASES[baseEmoji] || [cleanEmoji, baseEmoji];

    return nodes.find(n => {
      const text = n.text.trim();
      const desc = n.contentDesc.toLowerCase();
      if (text && (text === cleanEmoji || text.replace(/\uFE0F/g, '') === baseEmoji)) return true;
      return aliases.some(a => desc.includes(a.replace(/\uFE0F/g, '').toLowerCase()));
    }) || null;
  }

  const spec = ACTION_MATCHERS[action];
  if (!spec) return null;

  const exact = nodes.find(n => {
    const t = n.text.trim().toLowerCase();
    const d = n.contentDesc.trim().toLowerCase();
    return spec.labels.includes(t) || spec.labels.includes(d);
  });
  if (exact) return exact;

  return nodes.find(n => {
    const rid = n.resourceId.toLowerCase();
    const t = n.text.trim().toLowerCase();
    const d = n.contentDesc.trim().toLowerCase();
    if (spec.ids.some(id => rid.endsWith(id))) return true;
    return spec.labels.some(lbl => t.startsWith(`${lbl} `) || d.startsWith(`${lbl} `));
  }) || null;
}

export function findOverflowMenuNode(nodes) {
  return nodes.find(n => {
    const d = n.contentDesc.trim().toLowerCase();
    return d === 'more options' || d.includes('more options') || d === 'overflow';
  }) || null;
}

/**
 * Picks the bottom-most message bubble inside an open WhatsApp chat (avoiding top bar & bottom input box).
 */
export function findLastMessageTarget(nodes, screenW = 1080, screenH = 1920) {
  const minY = Math.round(screenH * 0.12);
  let maxY = Math.round(screenH * 0.86);

  const inputEntry = nodes.find(n =>
    n.resourceId.includes(':id/entry') || n.resourceId.includes(':id/input_layout')
  );
  if (inputEntry && inputEntry.bounds.y1 > minY + 120) {
    maxY = inputEntry.bounds.y1 - 12;
  }

  const candidates = nodes.filter(n => {
    const b = n.bounds;
    if (b.y1 < minY || b.y2 > maxY) return false;
    if (b.x2 - b.x1 < 60 || b.y2 - b.y1 < 28) return false;
    const rid = n.resourceId.toLowerCase();
    return (
      rid.includes('message_text') ||
      rid.includes('conversation_text') ||
      rid.includes('caption') ||
      rid.includes('main_layout') ||
      rid.includes(':id/image') ||
      rid.includes(':id/video_frame') ||
      rid.includes('bubble')
    );
  });

  const pool = candidates.length > 0
    ? candidates
    : nodes.filter(n => {
        const b = n.bounds;
        const w = b.x2 - b.x1;
        const h = b.y2 - b.y1;
        return b.y1 >= minY && b.y2 <= maxY && w > screenW * 0.15 && w < screenW * 0.88 && h >= 42 && h <= screenH * 0.45 && n.text.trim().length > 0;
      });

  if (pool.length === 0) {
    return {
      x: Math.round(screenW * 0.45),
      y: Math.round(Math.min(maxY - 60, screenH * 0.70)),
      xPct: 45,
      yPct: Math.min(80, Math.round((Math.min(maxY - 60, screenH * 0.70) / screenH) * 100))
    };
  }

  pool.sort((a, b) => b.bounds.y2 - a.bounds.y2);
  const chosen = pool[0].bounds;
  return {
    x: chosen.cx,
    y: chosen.cy,
    xPct: (chosen.cx / screenW) * 100,
    yPct: (chosen.cy / screenH) * 100
  };
}

/**
 * Finds the bottom-most message bubble matching any given inappropriate/spam keyword(s),
 * skipping outgoing messages with status ticks when incomingOnly is enabled.
 */
export function findMatchingMessageTarget(nodes, {
  matchKeywords = '',
  incomingOnly = true,
  screenW = 1080,
  screenH = 1920
} = {}) {
  if (!Array.isArray(nodes) || nodes.length === 0) return null;

  const keywords = String(matchKeywords || '')
    .split(/[\r\n,|]+/)
    .map(k => k.trim().toLowerCase())
    .filter(Boolean);

  const minY = Math.round(screenH * 0.12);
  let maxY = Math.round(screenH * 0.86);
  const inputEntry = nodes.find(n =>
    n.resourceId.includes(':id/entry') || n.resourceId.includes(':id/input_layout')
  );
  if (inputEntry && inputEntry.bounds.y1 > minY + 120) {
    maxY = inputEntry.bounds.y1 - 12;
  }

  // Delivery tick icons (:id/status) appear only on outgoing messages sent by the local user
  const statusTicks = nodes.filter(n => /:id\/status$/i.test(n.resourceId || ''));

  const textCandidates = nodes.filter(n => {
    const b = n.bounds;
    if (b.y1 < minY || b.y2 > maxY) return false;
    if (b.x2 - b.x1 < 50 || b.y2 - b.y1 < 22) return false;
    const rid = (n.resourceId || '').toLowerCase();
    if (rid.includes('conversation_contact_name') || rid.includes('toolbar') || rid.includes('date_divider') || rid.includes('unread')) {
      return false;
    }
    const content = `${n.text || ''} ${n.contentDesc || ''}`.trim();
    if (!content) return false;

    const looksLikeTextMsg =
      rid.includes('message_text') ||
      rid.includes('conversation_text') ||
      rid.includes('caption') ||
      (n.text && n.text.trim().length > 0 && b.x2 - b.x1 > screenW * 0.15);
    if (!looksLikeTextMsg) return false;

    if (incomingOnly) {
      const overlapsOutgoingTick = statusTicks.some(t =>
        t.bounds.cy >= b.y1 - 18 && t.bounds.cy <= b.y2 + 40
      );
      const rightAligned = b.x1 > screenW * 0.28 && b.x2 > screenW * 0.85;
      if (overlapsOutgoingTick || rightAligned) return false;
    }

    if (keywords.length > 0) {
      const lower = content.toLowerCase();
      return keywords.some(kw => lower.includes(kw));
    }
    return true;
  });

  if (textCandidates.length === 0) return null;

  textCandidates.sort((a, b) => b.bounds.y2 - a.bounds.y2);
  const chosen = textCandidates[0];
  return {
    x: chosen.bounds.cx,
    y: chosen.bounds.cy,
    xPct: (chosen.bounds.cx / screenW) * 100,
    yPct: (chosen.bounds.cy / screenH) * 100,
    matchedText: (chosen.text || chosen.contentDesc || '').trim()
  };
}

export class WhatsAppAndroidBot {
  constructor(adbBridge) {
    this.adb = adbBridge;
    this.cancelRequested = false;
  }

  abort() {
    this.cancelRequested = true;
  }

  async _dumpNodes(serial) {
    try {
      const xmlBuf = await this.adb._runAdbArgs(['-s', serial, 'exec-out', 'uiautomator', 'dump', '/dev/tty'], 7000);
      return parseUiNodes(xmlBuf.toString('utf8'));
    } catch {
      return [];
    }
  }

  async _tapNode(serial, node) {
    if (!node) return false;
    const dev = this.adb.devices.get(serial);
    const w = dev?.resolution?.width || 1080;
    const h = dev?.resolution?.height || 1920;
    const xPct = (node.bounds.cx / w) * 100;
    const yPct = (node.bounds.cy / h) * 100;
    await this.adb.singleTap(serial, xPct, yPct);
    return true;
  }

  async _longPress(serial, xPct, yPct, durationMs = 680) {
    const stream = this.adb.scrcpyStreams.get(serial);
    const dev = this.adb.devices.get(serial);
    if (stream && stream.isControlConnected() && stream.width > 0 && stream.height > 0) {
      const { x, y } = this.adb._pctToCoords(dev, xPct, yPct, stream.width, stream.height);
      stream.sendTouch(TOUCH_ACTION.DOWN, x, y, -2n, 1.0);
      await new Promise(r => setTimeout(r, durationMs));
      stream.sendTouch(TOUCH_ACTION.UP, x, y, -2n, 0);
      return true;
    }
    await this.adb.singleLongPress(serial, xPct, yPct, durationMs);
    return true;
  }

  async _findAndTapAction(serial, action, emoji = '') {
    let nodes = await this._dumpNodes(serial);
    let node = findMenuActionNode(nodes, action, emoji);

    if (!node && action !== 'react') {
      const overflow = findOverflowMenuNode(nodes);
      if (overflow) {
        await this._tapNode(serial, overflow);
        await new Promise(r => setTimeout(r, 420));
        nodes = await this._dumpNodes(serial);
        node = findMenuActionNode(nodes, action, emoji);
      }
    }

    if (!node) return false;
    await this._tapNode(serial, node);
    return true;
  }

  async executeOnDevice(serial, opts) {
    const {
      action,
      emoji = '👍',
      targetMode = 'last',
      xPct = 45,
      yPct = 70,
      replyText = '',
      forwardTarget = '',
      deleteMode = 'me',
      pinDuration = '7 days',
      matchKeywords = '',
      reportMode = 'report_only',
      incomingOnly = true,
      instance = null
    } = opts;

    const dev = this.adb.devices.get(serial);
    if (!dev) throw new Error('Device not connected');

    if (instance) {
      await this.adb.launchWhatsAppInstance(serial, instance);
      await new Promise(r => setTimeout(r, 1100));
    }

    let chatNodes = await this._dumpNodes(serial);
    if (isWhatsAppLoginScreen(chatNodes)) {
      return { serial, action, status: 'skipped', reason: 'WhatsApp account not logged in' };
    }

    let pressXPct = xPct;
    let pressYPct = yPct;
    let matchedPreview = '';

    const w = dev.resolution?.width || 1080;
    const h = dev.resolution?.height || 1920;

    if (targetMode === 'keyword' || (targetMode !== 'coords' && String(matchKeywords || '').trim().length > 0)) {
      const matchedTarget = findMatchingMessageTarget(chatNodes, {
        matchKeywords,
        incomingOnly,
        screenW: w,
        screenH: h
      });
      if (!matchedTarget) {
        return {
          serial,
          action,
          status: 'skipped',
          reason: String(matchKeywords || '').trim()
            ? `No incoming message matched keywords (${String(matchKeywords).trim()})`
            : 'No incoming text message found to report'
        };
      }
      pressXPct = matchedTarget.xPct;
      pressYPct = matchedTarget.yPct;
      matchedPreview = matchedTarget.matchedText || '';
    } else if (targetMode === 'last') {
      const smartIncoming = action === 'report'
        ? findMatchingMessageTarget(chatNodes, { matchKeywords: '', incomingOnly: true, screenW: w, screenH: h })
        : null;
      const lastTarget = smartIncoming || findLastMessageTarget(chatNodes, w, h);
      pressXPct = lastTarget.xPct;
      pressYPct = lastTarget.yPct;
      matchedPreview = smartIncoming?.matchedText || '';
    }

    await this._longPress(serial, pressXPct, pressYPct, 680);
    await new Promise(r => setTimeout(r, 420));

    const tapped = await this._findAndTapAction(serial, action, emoji);
    if (!tapped) {
      await this.adb.singleKey(serial, 4);
      throw new Error(`Could not locate "${action}" option on screen`);
    }

    if (action === 'reply') {
      const msg = AntiBanGuard.parseSpintax(replyText || 'Ok');
      await new Promise(r => setTimeout(r, 350));
      await this.adb.mirrorText(msg, [serial]);
      await new Promise(r => setTimeout(r, 300));
      await this.adb._tapWhatsAppSendButton(serial);
    } else if (action === 'forward') {
      if (forwardTarget && String(forwardTarget).trim()) {
        await new Promise(r => setTimeout(r, 650));
        let fwdNodes = await this._dumpNodes(serial);
        const searchBtn = fwdNodes.find(n =>
          n.contentDesc.toLowerCase().includes('search') ||
          n.resourceId.includes('menuitem_search') ||
          n.resourceId.includes('search_src_text')
        );
        if (searchBtn) {
          await this._tapNode(serial, searchBtn);
          await new Promise(r => setTimeout(r, 350));
        }
        await this.adb.mirrorText(String(forwardTarget).trim(), [serial]);
        await new Promise(r => setTimeout(r, 700));

        fwdNodes = await this._dumpNodes(serial);
        const devH = dev.resolution?.height || 1920;
        const contactRow = fwdNodes.find(n =>
          n.bounds.y1 > Math.round(devH * 0.16) &&
          n.bounds.y2 < Math.round(devH * 0.85) &&
          (n.resourceId.includes('contactpicker_row_name') || n.resourceId.includes('row_container') || (n.text.trim().length > 0 && n.text.toLowerCase().includes(String(forwardTarget).trim().toLowerCase())))
        );
        if (contactRow) {
          await this._tapNode(serial, contactRow);
          await new Promise(r => setTimeout(r, 400));
          await this.adb._tapWhatsAppSendButton(serial);
        }
      }
    } else if (action === 'delete') {
      await new Promise(r => setTimeout(r, 450));
      const delNodes = await this._dumpNodes(serial);
      const wantEveryone = deleteMode === 'everyone';
      const btn = delNodes.find(n => {
        const t = n.text.trim().toLowerCase();
        return wantEveryone
          ? t.includes('delete for everyone')
          : (t.includes('delete for me') || t === 'delete');
      });
      if (btn) await this._tapNode(serial, btn);
    } else if (action === 'pin') {
      await new Promise(r => setTimeout(r, 450));
      const pinNodes = await this._dumpNodes(serial);
      const durKey = String(pinDuration || '7 days').toLowerCase();
      const radio = pinNodes.find(n => n.text.toLowerCase().includes(durKey));
      if (radio) {
        await this._tapNode(serial, radio);
        await new Promise(r => setTimeout(r, 250));
      }
      const confirmBtn = pinNodes.find(n => n.text.trim().toLowerCase() === 'pin');
      if (confirmBtn) await this._tapNode(serial, confirmBtn);
    } else if (action === 'report') {
      await new Promise(r => setTimeout(r, 500));
      const repNodes = await this._dumpNodes(serial);
      const wantBlock = reportMode === 'report_and_block' || opts.blockContact === true;

      // Locate "Block contact and clear chat" checkbox directly or via nearby label row
      let blockCb = repNodes.find(n =>
        (n.checkable || /checkbox/i.test(n.className || '')) &&
        /block|clear chat/i.test(`${n.text || ''} ${n.contentDesc || ''}`)
      );
      if (!blockCb) {
        const blockLabel = repNodes.find(n => /block/i.test(`${n.text || ''} ${n.contentDesc || ''}`) && n.bounds?.y2 > 0);
        if (blockLabel) {
          blockCb = repNodes.find(n =>
            (n.checkable || /checkbox/i.test(n.className || '')) &&
            n.bounds.cy >= blockLabel.bounds.y1 - 24 &&
            n.bounds.cy <= blockLabel.bounds.y2 + 24
          ) || blockLabel;
        }
      }

      if (blockCb) {
        if ((wantBlock && !blockCb.checked) || (!wantBlock && blockCb.checked)) {
          await this._tapNode(serial, blockCb);
          await new Promise(r => setTimeout(r, 250));
        }
      }

      const confirmBtn =
        repNodes.find(n => {
          const t = n.text.trim().toLowerCase();
          return t === 'report' || (wantBlock && t.includes('report and block'));
        }) ||
        repNodes.find(n => /button1$/i.test(n.resourceId || ''));
      if (confirmBtn) await this._tapNode(serial, confirmBtn);

      return {
        serial,
        action,
        status: 'done',
        reportMode: wantBlock ? 'report_and_block' : 'report_only',
        reason: `${wantBlock ? 'Reported & Blocked' : 'Reported only'}${matchedPreview ? ` ("${matchedPreview.slice(0, 32)}")` : ''}`
      };
    }

    return { serial, action, status: 'done' };
  }

  async executeFleet(opts) {
    const serials = this.adb._resolveTargets(opts.targetSerials);
    if (serials.length === 0) {
      return { success: false, message: 'No Android devices connected.', results: [] };
    }

    const waAccountMode = opts.waAccountMode || 'active'; // 'active' | 'primary' | 'all_clones'
    const workItems = [];

    for (const serial of serials) {
      if (waAccountMode === 'active') {
        workItems.push({ serial, instance: null, label: 'Active Screen' });
      } else {
        const instances = await this.adb.discoverWhatsAppInstances(serial);
        if (waAccountMode === 'primary') {
          const primary = instances.find(x => x.userId === 0 && x.packageName === 'com.whatsapp') || instances[0] || { userId: 0, packageName: 'com.whatsapp', label: 'WhatsApp (Primary)' };
          workItems.push({ serial, instance: primary, label: primary.label });
        } else {
          const list = instances.length > 0 ? instances : [{ userId: 0, packageName: 'com.whatsapp', label: 'WhatsApp (Primary)' }];
          for (const inst of list) {
            workItems.push({ serial, instance: inst, label: inst.label });
          }
        }
      }
    }

    this.cancelRequested = false;
    const minDelay = Number.isFinite(Number(opts.minDelay)) ? Math.max(200, Number(opts.minDelay)) : 600;
    const maxDelay = Number.isFinite(Number(opts.maxDelay)) ? Math.max(minDelay, Number(opts.maxDelay)) : 1600;
    const actionLabel = opts.action === 'react' ? `React ${opts.emoji || '👍'}` : `WA ${opts.action}`;
    const run = this.adb.reports.startRun({ type: actionLabel, target: opts.forwardTarget || opts.replyText || 'Chat Message', total: workItems.length });
    const results = [];

    this.adb.emit('action_started', {
      type: `wa_${opts.action}`,
      total: workItems.length,
      target: actionLabel
    });

    for (let i = 0; i < workItems.length; i++) {
      if (this.cancelRequested) break;
      const item = workItems[i];
      const dev = this.adb.devices.get(item.serial);
      try {
        const res = await this.executeOnDevice(item.serial, { ...opts, instance: item.instance });
        results.push({ ...res, waInstance: item.label });
        this.adb.reports.recordItem({
          runId: run.id,
          actionType: actionLabel,
          serial: item.serial,
          phoneModel: dev?.model || '',
          waInstance: item.label,
          target: opts.forwardTarget || opts.replyText || opts.targetMode || 'last',
          status: res.status === 'skipped' ? 'skipped' : 'success',
          error: res.reason || ''
        });
        this.adb.emit('action_progress', { current: i + 1, total: workItems.length, sessionId: `${item.serial} (${item.label})`, status: res.status });
      } catch (err) {
        results.push({ serial: item.serial, waInstance: item.label, action: opts.action, status: 'failed', error: err.message });
        this.adb.reports.recordItem({
          runId: run.id,
          actionType: actionLabel,
          serial: item.serial,
          phoneModel: dev?.model || '',
          waInstance: item.label,
          target: opts.forwardTarget || opts.replyText || opts.targetMode || 'last',
          status: 'failed',
          error: err.message
        });
        this.adb.emit('action_progress', { current: i + 1, total: workItems.length, sessionId: `${item.serial} (${item.label})`, status: `failed: ${err.message}` });
      }

      if (i < workItems.length - 1 && !this.cancelRequested) {
        await AntiBanGuard.jitter(minDelay, maxDelay);
      }
    }

    this.adb.reports.finishRun(this.cancelRequested);
    this.adb.emit('action_completed', { results, aborted: this.cancelRequested });
    return { success: true, count: results.length, aborted: this.cancelRequested, results };
  }
}
