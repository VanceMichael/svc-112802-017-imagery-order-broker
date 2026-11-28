// 合作方时段（机会）与承诺（预约）领域：
// - 时段有覆盖片区、总许可份额 maxTiles、是否允许共享报价 shareable。
// - 承诺不能超出合作方已确认的机会（覆盖片区 + 份额）。
// - 共享时段：同一地块的一次拍摄可被多份委托共享，按“不同地块数”占用份额；
//   非共享时段：每条预约各占一个份额，同一地块不允许重复承诺。
// - 合作方撤回尚未执行的机会后，挂在该时段上的承诺回到缺口池，由运营台重新争取。
import { parseTime, toTime } from './time.mjs';

export const BOOKING_STATUS = Object.freeze({
  PENDING: 'pending', // 待合作方确认
  CONFIRMED: 'confirmed', // 运营台已承诺、合作方已确认
  EXECUTED: 'executed', // 成像完成
  RELEASED: 'released', // 已有等价合格照片，主动释放占用
  WITHDRAWN: 'withdrawn', // 随合作方撤回而失效
});

const ACTIVE = new Set([
  BOOKING_STATUS.PENDING,
  BOOKING_STATUS.CONFIRMED,
  BOOKING_STATUS.EXECUTED,
]);

export class PassRegistry {
  constructor() {
    this._passes = new Map();
    this._bookings = new Map();
  }

  registerPass(record) {
    validatePass(record);
    if (this._passes.has(record.id)) {
      throw new Error(`合作方时段编号重复：${record.id}`);
    }
    const pass = {
      ...record,
      covers: [...record.covers],
      fromAtMs: parseTime(record.fromAt).getTime(),
      withdrawn: false,
    };
    this._passes.set(pass.id, pass);
    return pass;
  }

  getPass(id) {
    return this._passes.get(id);
  }

  passes() {
    return [...this._passes.values()];
  }

  // 运营台为可能满足缺口的合作方时段做承诺。
  book(input, { historical = false } = {}) {
    const pass = this._passes.get(input.passRef);
    if (!pass) {
      throw new Error(`时段不存在：${input.passRef}`);
    }
    if (pass.withdrawn) {
      throw new Error(`时段 ${pass.id} 已撤回，不能再做承诺`);
    }
    if (!pass.covers.includes(input.tile)) {
      throw new Error(`时段 ${pass.id} 不覆盖地块 ${input.tile}`);
    }
    const look = input.lookAngle ?? 'ANY';
    if (!['L', 'R', 'ANY'].includes(look)) {
      throw new TypeError(`预约视角只能是 L、R 或 ANY：${input.id}`);
    }
    if (this._bookings.has(input.id)) {
      throw new Error(`预约编号重复：${input.id}`);
    }

    const active = this.activeBookings(pass.id);
    if (!pass.shareable) {
      if (active.some((b) => b.tile === input.tile)) {
        throw new Error(
          `非共享时段 ${pass.id} 的地块 ${input.tile} 已被预约，不能重复承诺`,
        );
      }
    }
    if (this.usedSlots(pass.id) >= pass.maxTiles &&
      !this._coveredByShareableSlot(pass, active, input)) {
      throw new Error(`时段 ${pass.id} 的 ${pass.maxTiles} 个许可份额已全部占用`);
    }

    const booking = {
      id: input.id,
      passRef: pass.id,
      order: input.order,
      tile: input.tile,
      lookAngle: look,
      captureRef: input.captureRef ?? null,
      status: input.captureRef
        ? BOOKING_STATUS.EXECUTED
        : BOOKING_STATUS.PENDING,
      atMs: toTime(input.at).getTime(),
      at: input.at,
      historical,
    };
    this._bookings.set(booking.id, booking);
    return booking;
  }

  _coveredByShareableSlot(pass, active, input) {
    // 共享时段里只有“同一地块且同一视角条件”的承诺才能并入同一次拍摄，
    // 不额外占用份额；视角不同意味着另一次拍摄，需要新份额。
    return Boolean(
      pass.shareable &&
        active.some((b) => b.tile === input.tile && b.lookAngle === (input.lookAngle ?? 'ANY')),
    );
  }

  // 合作方确认预约。
  confirm(bookingId) {
    const booking = this._requireBooking(bookingId);
    if (booking.status !== BOOKING_STATUS.PENDING) {
      throw new Error(`预约 ${bookingId} 当前状态 ${booking.status} 不能确认`);
    }
    booking.status = BOOKING_STATUS.CONFIRMED;
    return booking;
  }

  // 合作方提交实际成像结果，预约执行完成。
  complete(bookingId, captureRef) {
    const booking = this._requireBooking(bookingId);
    if (![BOOKING_STATUS.PENDING, BOOKING_STATUS.CONFIRMED].includes(booking.status)) {
      throw new Error(`预约 ${bookingId} 当前状态 ${booking.status} 不能登记成像完成`);
    }
    booking.status = BOOKING_STATUS.EXECUTED;
    booking.captureRef = captureRef;
    return booking;
  }

  // 已有等价合格照片时释放尚未执行的预约，把真实可用名额让给其他订单。
  release(bookingId, reason) {
    const booking = this._requireBooking(bookingId);
    if (booking.status === BOOKING_STATUS.EXECUTED) {
      throw new Error(`预约 ${bookingId} 已成像完成，不能释放`);
    }
    if (!ACTIVE.has(booking.status)) {
      return booking;
    }
    booking.status = BOOKING_STATUS.RELEASED;
    booking.releasedReason = reason;
    return booking;
  }

  // 合作方撤回还没有执行的机会。
  withdrawPass(passId, at) {
    const pass = this._requirePass(passId);
    if (pass.withdrawn) {
      throw new Error(`时段 ${passId} 已撤回`);
    }
    const active = this.activeBookings(passId);
    if (active.some((b) => b.status === BOOKING_STATUS.EXECUTED)) {
      throw new Error(`时段 ${passId} 已有完成的成像，不能整体撤回`);
    }
    pass.withdrawn = true;
    pass.withdrawnAt = at;
    const affected = [];
    for (const booking of active) {
      booking.status = BOOKING_STATUS.WITHDRAWN;
      booking.withdrawnAt = at;
      affected.push(booking);
    }
    return { pass, affected };
  }

  getBooking(id) {
    return this._bookings.get(id);
  }

  bookings() {
    return [...this._bookings.values()];
  }

  bookingsForOrder(orderId) {
    return this.bookings().filter((b) => b.order === orderId);
  }

  activeBookings(passId = null) {
    return this.bookings()
      .filter((b) => (passId ? b.passRef === passId : true) && ACTIVE.has(b.status));
  }

  // 时段已占用份额：
  // - 共享时段按“地块 + 视角条件”分组计数（同地块不同视角是两次拍摄，各占一份；
  //   同地块同视角的多份委托共享一次拍摄）；
  // - 非共享时段按预约条数计数。
  usedSlots(passId) {
    const pass = this._requirePass(passId);
    const active = this.activeBookings(passId);
    if (pass.shareable) {
      return new Set(active.map((b) => `${b.tile}|${b.lookAngle}`)).size;
    }
    return active.length;
  }

  availableSlots(passId) {
    const pass = this._requirePass(passId);
    if (pass.withdrawn) {
      return 0;
    }
    return Math.max(0, pass.maxTiles - this.usedSlots(passId));
  }

  _requireBooking(id) {
    const booking = this._bookings.get(id);
    if (!booking) {
      throw new Error(`预约不存在：${id}`);
    }
    return booking;
  }

  _requirePass(id) {
    const pass = this._passes.get(id);
    if (!pass) {
      throw new Error(`时段不存在：${id}`);
    }
    return pass;
  }
}

function validatePass(record) {
  for (const field of ['id', 'channel', 'fromAt', 'maxTiles']) {
    if (record[field] === undefined || record[field] === null || record[field] === '') {
      throw new TypeError(`时段缺少字段 ${field}`);
    }
  }
  if (!Array.isArray(record.covers) || record.covers.length === 0) {
    throw new TypeError(`时段 ${record.id} 必须覆盖至少一个片区`);
  }
  if (!Number.isInteger(record.maxTiles) || record.maxTiles <= 0) {
    throw new TypeError(`时段 ${record.id} 的份额必须是正整数`);
  }
}

// 承诺优先级：更早承诺的订单先保；承诺时刻相同按受理回执先后。
export function sortByCommitmentPriority(bookings, orderRegistry) {
  return [...bookings].sort((a, b) => {
    if (a.atMs !== b.atMs) {
      return a.atMs - b.atMs;
    }
    const oa = orderRegistry.get(a.order);
    const ob = orderRegistry.get(b.order);
    return (oa?.receiptSeq ?? Number.MAX_SAFE_INTEGER) -
      (ob?.receiptSeq ?? Number.MAX_SAFE_INTEGER);
  });
}
