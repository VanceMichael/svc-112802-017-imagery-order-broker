// 成像结果（照片）领域：
// - 照片由 来源 channel + 尝试 attempt + 照片编号 id 共同核对。
// - 同一条目重复上报为幂等，不重复计入成本；纠正回执覆盖旧事实，但不会恢复旧的可领取状态。
// - 合格条件：云量不超过委托上限，且当前有效许可允许该项目使用。
import { effectiveLicense, licenseAllows } from './licenses.mjs';
import { toTime, withinTwelveHours } from './time.mjs';

export class CaptureRegistry {
  constructor() {
    this._byKey = new Map();
  }

  static keyOf(channel, attempt, id) {
    return `${channel}|${attempt}|${id}`;
  }

  // 上报或纠正照片。返回 { capture, outcome }，outcome 为 created / duplicate / corrected。
  ingest(record) {
    validateCapture(record);
    const key = CaptureRegistry.keyOf(record.channel, record.attempt, record.id);
    const existing = this._byKey.get(key);
    if (existing) {
      const changed = JSON.stringify(normalize(existing)) !== JSON.stringify(normalize(record));
      if (!changed) {
        return { capture: existing, outcome: 'duplicate' };
      }
      const corrected = { ...existing, ...record, correctedAt: new Date().toISOString() };
      this._byKey.set(key, corrected);
      return { capture: corrected, outcome: 'corrected' };
    }
    const capture = { ...record, timeMs: toTime(record.time).getTime() };
    this._byKey.set(key, capture);
    return { capture, outcome: 'created' };
  }

  importHistorical(record) {
    validateCapture(record);
    const key = CaptureRegistry.keyOf(record.channel, record.attempt, record.id);
    const capture = { ...record, timeMs: toTime(record.time).getTime() };
    this._byKey.set(key, capture);
    return capture;
  }

  get(id) {
    for (const capture of this._byKey.values()) {
      if (capture.id === id) {
        return capture;
      }
    }
    return undefined;
  }

  all() {
    return [...this._byKey.values()];
  }

  forTile(tile) {
    return this.all().filter((capture) => capture.tile === tile);
  }
}

function normalize(capture) {
  const { timeMs: _ignore, correctedAt: _drop, ...rest } = capture;
  return rest;
}

function validateCapture(record) {
  for (const field of ['id', 'channel', 'attempt', 'tile', 'lookAngle', 'time', 'license']) {
    if (record[field] === undefined || record[field] === null || record[field] === '') {
      throw new TypeError(`成像记录缺少字段 ${field}：${record.id ?? '(无编号)'}`);
    }
  }
  if (!Number.isFinite(record.cloudBp) || record.cloudBp < 0) {
    throw new TypeError(`云量必须是非负数字：${record.id}`);
  }
  if (!['L', 'R'].includes(record.lookAngle)) {
    throw new TypeError(`视角编号只能是 L 或 R：${record.id}`);
  }
}

// 单张照片对某委托是否“准用”（云量 + 当前授权）。
export function captureEligibleForOrder(capture, order, licenseIndex, asOf) {
  if (capture.tile !== undefined && order.tiles && !order.tiles.includes(capture.tile)) {
    return false;
  }
  if (capture.cloudBp > order.maxCloudBp) {
    return { ok: false, reason: 'cloud', detail: `云量 ${capture.cloudBp} 超过上限 ${order.maxCloudBp}` };
  }
  const licenseRecord = effectiveLicense(capture, licenseIndex, asOf);
  if (!licenseRecord) {
    return { ok: false, reason: 'license-missing', detail: `照片 ${capture.id} 找不到有效许可` };
  }
  if (!licenseAllows(licenseRecord, order.project)) {
    return { ok: false, reason: 'license-denied', detail: `有效许可 ${licenseRecord.id} 不允许项目 ${order.project}` };
  }
  return { ok: true, reason: null, license: licenseRecord };
}

// 某地块上对委托准用的全部照片。
export function eligibleCaptures(registry, order, tile, licenseIndex, asOf) {
  return registry
    .forTile(tile)
    .map((capture) => ({ capture, check: captureEligibleForOrder(capture, order, licenseIndex, asOf) }))
    .filter((entry) => entry.check.ok)
    .map((entry) => entry.capture);
}

// 在准用照片中寻找满足“相反视角且成像时间相差 12 小时内”的配对。
// 优先返回时间差最小的一对，保证结果稳定。
export function findStereoPair(captures) {
  const left = captures.filter((capture) => capture.lookAngle === 'L');
  const right = captures.filter((capture) => capture.lookAngle === 'R');
  let best = null;
  for (const l of left) {
    for (const r of right) {
      if (!withinTwelveHours(l.time, r.time)) {
        continue;
      }
      const gap = Math.abs(l.timeMs - r.timeMs);
      if (!best || gap < best.gap) {
        best = { gap, left: l, right: r };
      }
    }
  }
  return best ? { left: best.left, right: best.right, gapHours: best.gap / 3_600_000 } : null;
}
