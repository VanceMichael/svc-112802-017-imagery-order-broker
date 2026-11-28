// 交付领域：
// - 交付回执按编号幂等：重复或纠正回执不重复报成本、不恢复旧的可领取状态。
// - 单幅委托：领取的每张照片当前仍须准用（云量 + 授权）。
// - 成对委托：两张照片必须当前都准用、视角相反且成像时间相差 12 小时内。
// - 单幅即使合格也不能交给成对项目（凑面积/凑单张都不算成对成果）。
// - 授权收窄后已经领取的照片失效，需要告知领取方失效原因与替代进度。
import { captureEligibleForOrder, findStereoPair } from './captures.mjs';
import { parseTime, toTime } from './time.mjs';

export class DeliveryRegistry {
  constructor() {
    this._deliveries = new Map();
  }

  record(input) {
    if (this._deliveries.has(input.id)) {
      const existing = this._deliveries.get(input.id);
      // 幂等：同一回执编号重复提交直接返回，不重复计成本、不改状态。
      return { delivery: existing, outcome: 'duplicate' };
    }
    validateDelivery(input);
    const delivery = {
      ...input,
      captures: [...input.captures],
      confirmedAtMs: parseTime(input.confirmedAt).getTime(),
    };
    this._deliveries.set(delivery.id, delivery);
    return { delivery, outcome: 'created' };
  }

  importHistorical(input) {
    validateDelivery(input);
    const delivery = {
      ...input,
      captures: [...input.captures],
      confirmedAtMs: parseTime(input.confirmedAt).getTime(),
    };
    this._deliveries.set(delivery.id, delivery);
    return delivery;
  }

  get(id) {
    return this._deliveries.get(id);
  }

  all() {
    return [...this._deliveries.values()];
  }

  forOrder(orderId, tile = null) {
    return this.all().filter(
      (d) => d.order === orderId && (tile === null || d.tile === tile),
    );
  }
}

function validateDelivery(input) {
  for (const field of ['id', 'order', 'tile', 'confirmedAt']) {
    if (input[field] === undefined || input[field] === null || input[field] === '') {
      throw new TypeError(`交付回执缺少字段 ${field}`);
    }
  }
  if (!Array.isArray(input.captures) || input.captures.length === 0) {
    throw new TypeError(`交付回执 ${input.id} 必须包含至少一张照片`);
  }
}

// 动态评估一份交付在 asOf 时刻是否仍然成立，并给出每张照片的失效原因。
export function evaluateDelivery(delivery, order, captureRegistry, licenseIndex, asOf) {
  const captures = delivery.captures.map((id) => captureRegistry.get(id)).filter(Boolean);
  const missing = delivery.captures.filter((id) => !captureRegistry.get(id));
  const problems = [];

  for (const captureId of missing) {
    problems.push({ captureId, code: 'missing', detail: '照片记录不存在' });
  }
  for (const capture of captures) {
    if (capture.tile !== delivery.tile) {
      problems.push({
        captureId: capture.id,
        code: 'tile-mismatch',
        detail: `照片地块 ${capture.tile} 与交付地块 ${delivery.tile} 不一致`,
      });
    }
    const check = captureEligibleForOrder(capture, order, licenseIndex, asOf);
    if (!check.ok) {
      problems.push({ captureId: capture.id, code: check.reason, detail: check.detail });
    }
  }

  if (order.stereoPair) {
    if (delivery.captures.length !== 2) {
      problems.push({
        captureId: null,
        code: 'pair-size',
        detail: `成对项目需要恰好一对照片，实际 ${delivery.captures.length} 张`,
      });
    } else {
      const pair = findStereoPair(captures);
      if (!pair) {
        problems.push({
          captureId: null,
          code: 'pair-broken',
          detail: '两张照片不构成相反视角且 12 小时内的配对',
        });
      }
    }
  }

  return {
    valid: problems.length === 0,
    problems,
    captures,
  };
}

// 失效通知（授权收窄、复核不合格等导致已领取成果失效时产生）。
export class NotificationRegistry {
  constructor() {
    this._items = new Map();
  }

  // 以 交付编号+照片编号 为幂等键，避免纠正回执重复通知。
  notify(deliveryId, captureId, code, detail, asOf) {
    const key = `${deliveryId}|${captureId ?? '-'}|${code}`;
    const existing = this._items.get(key);
    if (existing) {
      return { notification: existing, outcome: 'duplicate' };
    }
    const notification = {
      id: key,
      deliveryId,
      captureId,
      code,
      detail,
      atMs: toTime(asOf).getTime(),
      replacement: null,
    };
    this._items.set(key, notification);
    return { notification, outcome: 'created' };
  }

  updateReplacement(deliveryId, captureId, code, replacement) {
    const key = `${deliveryId}|${captureId ?? '-'}|${code}`;
    const notification = this._items.get(key);
    if (notification) {
      notification.replacement = replacement;
    }
    return notification;
  }

  all() {
    return [...this._items.values()];
  }

  forOrder(orderId, deliveries) {
    const ids = new Set(deliveries.map((d) => d.id));
    return this.all().filter((n) => ids.has(n.deliveryId));
  }
}
