// 委托（订单）领域：
// - 委托包含地块、照片用途（项目）、最晚交付、可接受云量；
// - stereoPair=true 时每个地块需要同一地块相反视角且成像时间相差 12 小时内的一对。
// - 受理回执顺序由 receivedAt（或受理序号）记录，用于同优先级排序。
import { parseTime } from './time.mjs';

export class OrderRegistry {
  constructor() {
    this._orders = new Map();
    this._seq = 0;
  }

  register(input) {
    validateOrder(input);
    if (this._orders.has(input.id)) {
      throw new Error(`委托编号重复：${input.id}`);
    }
    const order = {
      ...input,
      tiles: [...input.tiles],
      deliveryBeforeMs: parseTime(input.deliveryBefore).getTime(),
      receiptSeq: ++this._seq,
      receivedAtMs: input.receivedAt ? parseTime(input.receivedAt).getTime() : Date.now(),
    };
    this._orders.set(order.id, order);
    return order;
  }

  importHistorical(input, receiptSeq) {
    validateOrder(input);
    const order = {
      ...input,
      tiles: [...input.tiles],
      deliveryBeforeMs: parseTime(input.deliveryBefore).getTime(),
      receiptSeq,
      receivedAtMs: input.receivedAt ? parseTime(input.receivedAt).getTime() : receiptSeq,
    };
    this._seq = Math.max(this._seq, receiptSeq);
    this._orders.set(order.id, order);
    return order;
  }

  get(id) {
    return this._orders.get(id);
  }

  all() {
    return [...this._orders.values()];
  }
}

function validateOrder(input) {
  for (const field of ['id', 'project', 'deliveryBefore', 'maxCloudBp']) {
    if (input[field] === undefined || input[field] === null || input[field] === '') {
      throw new TypeError(`委托缺少字段 ${field}`);
    }
  }
  if (!Array.isArray(input.tiles) || input.tiles.length === 0) {
    throw new TypeError(`委托 ${input.id} 必须包含至少一个地块`);
  }
  if (new Set(input.tiles).size !== input.tiles.length) {
    throw new TypeError(`委托 ${input.id} 的地块标识重复`);
  }
  if (!Number.isFinite(input.maxCloudBp) || input.maxCloudBp < 0) {
    throw new TypeError(`委托 ${input.id} 的云量上限非法`);
  }
}

// 委托在某地块上需要的视角。单幅委托不指定视角（任一视角即可）。
export function requiredLooks(order, tile) {
  if (!order.tiles.includes(tile)) {
    return [];
  }
  return order.stereoPair ? ['L', 'R'] : ['ANY'];
}
