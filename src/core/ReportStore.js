import fs from 'fs';
import path from 'path';
import { EventEmitter } from 'events';

const MAX_LOG_ENTRIES = 500;

/**
 * Tracks live and historical automation execution results per phone, cloned WhatsApp
 * instance, and recipient number with persistence and CSV export support.
 */
export class ReportStore extends EventEmitter {
  constructor(options = {}) {
    super();
    this.dataRoot = options.dataRoot || null;
    this.filePath = this.dataRoot ? path.join(this.dataRoot, 'automation-reports.json') : null;
    this.entries = this._load();
    this.activeRun = null;
  }

  _load() {
    if (!this.filePath) return [];
    try {
      if (fs.existsSync(this.filePath)) {
        const parsed = JSON.parse(fs.readFileSync(this.filePath, 'utf8'));
        if (Array.isArray(parsed?.entries)) return parsed.entries.slice(0, MAX_LOG_ENTRIES);
      }
    } catch {}
    return [];
  }

  _save() {
    if (!this.filePath) return;
    try {
      fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
      fs.writeFileSync(this.filePath, JSON.stringify({ entries: this.entries }, null, 2));
    } catch {}
  }

  startRun({ type, target, total }) {
    const run = {
      id: `run_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
      type: type || 'automation',
      target: target || '-',
      total: Number(total) || 0,
      completed: 0,
      succeeded: 0,
      failed: 0,
      skipped: 0,
      status: 'running',
      startedAt: Date.now(),
      finishedAt: null
    };
    this.activeRun = run;
    this.emit('updated', this.getSnapshot());
    return run;
  }

  recordItem({
    runId = null,
    actionType,
    serial,
    phoneModel = '',
    waInstance = 'Active Screen',
    target = '-',
    status, // 'success' | 'failed' | 'skipped'
    error = ''
  }) {
    const normalized = status === 'sent' || status === 'done' || status === 'success' || status === 'succeeded'
      ? 'success'
      : status === 'skipped'
        ? 'skipped'
        : 'failed';

    const entry = {
      id: `row_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
      runId: runId || this.activeRun?.id || null,
      timestamp: Date.now(),
      actionType: String(actionType || 'automation'),
      serial: String(serial || '-'),
      phoneModel: String(phoneModel || ''),
      waInstance: String(waInstance || 'Active Screen'),
      target: String(target || '-'),
      status: normalized,
      error: String(error || '')
    };

    this.entries.unshift(entry);
    if (this.entries.length > MAX_LOG_ENTRIES) {
      this.entries.length = MAX_LOG_ENTRIES;
    }

    if (this.activeRun && (!runId || this.activeRun.id === runId)) {
      this.activeRun.completed++;
      if (normalized === 'success') this.activeRun.succeeded++;
      else if (normalized === 'skipped') this.activeRun.skipped++;
      else this.activeRun.failed++;
    }

    this._save();
    this.emit('updated', this.getSnapshot());
    return entry;
  }

  finishRun(aborted = false) {
    if (this.activeRun) {
      this.activeRun.status = aborted ? 'aborted' : 'completed';
      this.activeRun.finishedAt = Date.now();
    }
    this._save();
    const snap = this.getSnapshot();
    this.emit('updated', snap);
    return snap;
  }

  clear() {
    this.entries = [];
    this.activeRun = null;
    this._save();
    const snap = this.getSnapshot();
    this.emit('updated', snap);
    return snap;
  }

  getSummary() {
    let total = 0;
    let succeeded = 0;
    let failed = 0;
    let skipped = 0;
    for (const e of this.entries) {
      total++;
      if (e.status === 'success') succeeded++;
      else if (e.status === 'skipped') skipped++;
      else failed++;
    }
    const executed = succeeded + failed;
    return {
      total,
      succeeded,
      failed,
      skipped,
      successRate: executed > 0 ? Math.round((succeeded / executed) * 100) : 0
    };
  }

  getSnapshot() {
    return {
      activeRun: this.activeRun ? { ...this.activeRun } : null,
      summary: this.getSummary(),
      entries: this.entries.slice(0, 200)
    };
  }
}
