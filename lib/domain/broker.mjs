// 观测委托与交付服务门面：
// 运营台用它向多个成像合作方接发业务记录，研究员持续提交新委托。
// 所有“当前是否可领取/可交付”的判断都基于 asOf 时刻的最新事实动态重算，
// 因此云量复核、授权收窄、纠正回执都会即时反映到缺口与占用上。
import {
  CaptureRegistry,
  captureEligibleForOrder,
  eligibleCaptures,
  findStereoPair,
} from './captures.mjs';
import { DeliveryRegistry, NotificationRegistry, evaluateDelivery } from './delivery.mjs';
import { buildLicenseIndex, effectiveLicense, licenseAllows } from './licenses.mjs';
import { OrderRegistry, requiredLooks } from './orders.mjs';
import {
  BOOKING_STATUS,
  PassRegistry,
  sortByCommitmentPriority,
} from './passes.mjs';
import { toTime } from './time.mjs';

export const TILE_STATUS = Object.freeze({
  DELIVERED: 'DELIVERED', // 已取得
  PENDING: 'PENDING', // 资料待补
  VIEW_ONLY: 'VIEW_ONLY', // 临时只可查看已授权单幅
  IMPOSSIBLE: 'IMPOSSIBLE', // 已无法在截止前补拍
});

export const TILE_STATUS_LABEL = Object.freeze({
  DELIVERED: '已取得',
  PENDING: '资料待补',
  VIEW_ONLY: '临时只可查看已授权单幅',
  IMPOSSIBLE: '已无法在截止前补拍',
});

export class BrokerError extends Error {
  constructor(code, message, details = {}) {
    super(message);
    this.name = 'BrokerError';
    this.code = code;
    this.details = details;
  }
}

export class BrokerService {
  constructor() {
    this.orders = new OrderRegistry();
    this.passes = new PassRegistry();
    this.captures = new CaptureRegistry();
    this.deliveries = new DeliveryRegistry();
    this.notifications = new NotificationRegistry();
    this._licenses = [];
    this._licenseIndex = buildLicenseIndex([]);
    this._clock = null;
    this._costLedger = new Map(); // channel -> Set(captureId)，纠正/重复不重复计费
  }

  // ---- 基础资料 --------------------------------------------------------

  registerOrder(input) {
    const order = this.orders.register(input);
    this._tick(input.receivedAt ?? input.at);
    return order;
  }

  registerPass(input) {
    const pass = this.passes.registerPass(input);
    this._tick(input.fromAt);
    return pass;
  }

  upsertLicense(record) {
    const idx = this._licenses.findIndex((item) => item.id === record.id);
    if (idx >= 0) {
      this._licenses[idx] = record;
    } else {
      this._licenses.push(record);
    }
    this._licenseIndex = buildLicenseIndex(this._licenses);
    if (record.reportedAt) {
      this._tick(record.reportedAt);
    }
    return this._reevaluate(this._clock ?? new Date());
  }

  // ---- 承诺（预约） ----------------------------------------------------

  // 补拍承诺前先判断是否已存在等价合格照片，避免占用新的观测机会。
  assessBooking(input) {
    const order = this._requireOrder(input.order);
    this._requireTile(order, input.tile);
    const asOf = this._now(input.at);
    const equivalent = this._equivalentDeliverable(order, input.tile, asOf);
    return {
      redundant: Boolean(equivalent),
      equivalent,
      pass: this.passes.getPass(input.passRef),
    };
  }

  commitBooking(input) {
    const order = this._requireOrder(input.order);
    this._requireTile(order, input.tile);
    const pass = this.passes.getPass(input.passRef);
    if (!pass) {
      throw new BrokerError('PASS_NOT_FOUND', `时段不存在：${input.passRef}`);
    }
    if (pass.fromAtMs > order.deliveryBeforeMs) {
      throw new BrokerError(
        'AFTER_DEADLINE',
        `时段 ${pass.id} 的成像时间晚于委托 ${order.id} 的最晚交付时间`,
      );
    }
    const asOf = this._now(input.at);
    const equivalent = this._equivalentDeliverable(order, input.tile, asOf);
    if (equivalent) {
      throw new BrokerError(
        'REDUNDANT_BOOKING',
        `委托 ${order.id} 的地块 ${input.tile} 已有等价合格照片，无需再占用 ${pass.id}`,
        { equivalent },
      );
    }
    const booking = this.passes.book(input);
    this._tick(input.at);
    return { booking, released: [] };
  }

  confirmBooking(bookingId) {
    return this.passes.confirm(bookingId);
  }

  // ---- 成像结果上报 ----------------------------------------------------

  // 按来源、尝试和照片编号核对；重复上报幂等，纠正回执覆盖事实但不恢复旧状态。
  ingestCapture(record, at = record.time) {
    const { capture, outcome } = this.captures.ingest(record);
    if (outcome === 'created') {
      this._bill(capture);
    }
    this._tick(at);
    const linked = this._linkBookings(capture);
    const review = this._reevaluate(this._now(at));
    return {
      capture,
      outcome,
      linkedBookings: linked,
      releasedBookings: review.released,
      notifications: review.notifications,
    };
  }

  _linkBookings(capture) {
    const linked = [];
    for (const booking of this.passes.activeBookings()) {
      if (booking.status === BOOKING_STATUS.EXECUTED) {
        continue;
      }
      if (booking.tile !== capture.tile) {
        continue;
      }
      const pass = this.passes.getPass(booking.passRef);
      if (pass.channel !== capture.channel || pass.withdrawn) {
        continue;
      }
      if (capture.timeMs < pass.fromAtMs) {
        continue;
      }
      if (booking.lookAngle !== 'ANY' && booking.lookAngle !== capture.lookAngle) {
        continue;
      }
      this.passes.complete(booking.id, capture.id);
      linked.push(booking.id);
    }
    return linked;
  }

  // ---- 合作方撤回与重新争取 --------------------------------------------

  // 合作方撤回还没有执行的机会；运营台据此重新决定缺口与剩余时段的争取次序。
  withdrawPass(passId, at) {
    this._tick(at);
    const { pass, affected } = this.passes.withdrawPass(passId, toTime(at).toISOString());
    const plan = this.buildReallocationPlan(affected, this._now(at));
    return { pass, affectedBookings: affected, reallocationPlan: plan };
  }

  // 按承诺优先级（更早承诺先保；同序按受理回执先后）生成剩余时段争取方案。
  buildReallocationPlan(affectedBookings, asOf = this._clock ?? new Date()) {
    const ordered = sortByCommitmentPriority(affectedBookings, this.orders);
    const plan = [];
    for (const booking of ordered) {
      const order = this.orders.get(booking.order);
      if (!order) {
        continue;
      }
      // 已有等价合格照片的缺口不再需要争取。
      const equivalent = this._equivalentDeliverable(order, booking.tile, asOf);
      if (equivalent) {
        plan.push({
          bookingId: booking.id,
          order: order.id,
          tile: booking.tile,
          lookAngle: booking.lookAngle,
          action: 'already-covered',
          equivalent,
        });
        continue;
      }
      const candidate = this._bestOpenPass(order, booking.tile, booking.lookAngle, asOf);
      if (!candidate) {
        plan.push({
          bookingId: booking.id,
          order: order.id,
          tile: booking.tile,
          lookAngle: booking.lookAngle,
          action: 'no-capacity',
        });
        continue;
      }
      plan.push({
        bookingId: booking.id,
        order: order.id,
        tile: booking.tile,
        lookAngle: booking.lookAngle,
        action: 'recommit',
        passRef: candidate.pass.id,
        availableSlots: candidate.availableSlots,
      });
    }
    return plan;
  }

  // 运营台执行重分配方案；份额在执行中实时扣减，超出的条目不承诺。
  executeReallocation(plan, options = {}) {
    const results = [];
    let seq = options.seed ?? 1;
    for (const entry of plan) {
      if (entry.action !== 'recommit') {
        results.push({ ...entry, result: 'skipped' });
        continue;
      }
      const id = `RBK-${String(seq++).padStart(3, '0')}`;
      try {
        const booking = this.passes.book({
          id,
          passRef: entry.passRef,
          order: entry.order,
          tile: entry.tile,
          lookAngle: entry.lookAngle,
          at: options.at ?? new Date().toISOString(),
        });
        results.push({ ...entry, result: 'booked', bookingId: booking.id });
      } catch (error) {
        results.push({ ...entry, result: 'capacity-lost', reason: error.message });
      }
    }
    return results;
  }

  // 时段能否满足某地块某视角的缺口：
  // - 只能对尚未到达成像时刻的时段做新承诺（已存在的承诺在途，不受影响）；
  // - 非共享时段同一地块不能重复承诺，且必须有空份额；
  // - 共享时段可以并入同地块同视角的已有拍摄/承诺，否则需要空份额。
  // 注意：只按覆盖片区判断是不够的——成对项目缺的视角必须由时段实际承诺/产出该视角，
  // 不能把同一片区两张不同视角的图按覆盖面积凑成一对。
  _bestOpenPass(order, tile, wantedLook = 'ANY', asOf = this._clock ?? new Date()) {
    const candidates = [];
    for (const pass of this.passes.passes()) {
      if (pass.withdrawn || !pass.covers.includes(tile)) {
        continue;
      }
      if (pass.fromAtMs > order.deliveryBeforeMs) {
        continue;
      }
      if (pass.fromAtMs <= asOf.getTime()) {
        continue; // 时段成像时刻已过，不能再做新承诺
      }
      const active = this.passes.activeBookings(pass.id);
      const sameTile = active.filter((b) => b.tile === tile);
      const sameLook = sameTile.some((b) => b.lookAngle === wantedLook ||
        b.lookAngle === 'ANY' || wantedLook === 'ANY');
      const sameTileCaptures = this.captures.forTile(tile)
        .filter((c) => c.channel === pass.channel && c.timeMs >= pass.fromAtMs)
        .some((c) => wantedLook === 'ANY' || c.lookAngle === wantedLook);

      let usable;
      if (pass.shareable) {
        const mergeable = sameLook || sameTileCaptures;
        usable = mergeable || this.passes.usedSlots(pass.id) < pass.maxTiles;
      } else {
        if (sameTile.length > 0) {
          usable = false; // 非共享时段地块已被占用
        } else {
          usable = this.passes.availableSlots(pass.id) > 0;
        }
      }
      if (usable) {
        candidates.push({ pass, availableSlots: this.passes.availableSlots(pass.id) });
      }
    }
    candidates.sort((a, b) => a.pass.fromAtMs - b.pass.fromAtMs);
    return candidates[0] ?? null;
  }

  // ---- 交付领取 --------------------------------------------------------

  // 运营台/研究员领取成果；不满足当前云量、授权或配对条件时拒绝领取。
  claimDelivery(input) {
    const order = this._requireOrder(input.order);
    this._requireTile(order, input.tile);
    const asOf = this._now(input.confirmedAt);
    if (asOf.getTime() > order.deliveryBeforeMs) {
      throw new BrokerError(
        'AFTER_DEADLINE',
        `委托 ${order.id} 已过最晚交付时间，不能再领取`,
      );
    }
    if (!order.stereoPair && input.captures.length !== 1) {
      throw new BrokerError(
        'SINGLE_ONLY',
        `单幅委托 ${order.id} 只能领取一张照片，收到 ${input.captures.length} 张`,
      );
    }
    const probe = {
      id: input.id ?? `PROBE-${Date.now()}`,
      order: order.id,
      tile: input.tile,
      captures: input.captures,
      confirmedAt: input.confirmedAt,
    };
    const evaluation = evaluateDelivery(probe, order, this.captures, this._licenseIndex, asOf);
    if (!evaluation.valid) {
      throw new BrokerError('NOT_DELIVERABLE', '成果当前不满足交付条件', {
        problems: evaluation.problems,
      });
    }
    const { delivery, outcome } = this.deliveries.record(probe);
    this._tick(input.confirmedAt);
    return { delivery, outcome };
  }

  // ---- 复核与重算 ------------------------------------------------------

  _reevaluate(asOf) {
    const released = [];
    const notifications = [];

    // 1) 已领取成果按当前事实复核，失效的发出通知（幂等，不重复报）。
    for (const delivery of this.deliveries.all()) {
      const order = this.orders.get(delivery.order);
      if (!order) {
        continue;
      }
      const evaluation = evaluateDelivery(
        delivery, order, this.captures, this._licenseIndex, asOf,
      );
      if (!evaluation.valid) {
        for (const problem of evaluation.problems) {
          const { notification, outcome } = this.notifications.notify(
            delivery.id, problem.captureId, problem.code, problem.detail, asOf,
          );
          if (outcome === 'created') {
            notifications.push(notification);
          }
        }
      }
      const replacement = this._equivalentDeliverable(order, delivery.tile, asOf);
      if (replacement) {
        for (const problem of evaluation.problems) {
          this.notifications.updateReplacement(
            delivery.id, problem.captureId, problem.code, replacement,
          );
        }
      }
    }

    // 2) 已有等价合格照片时，释放尚未执行的补拍预约，把名额让给其他订单。
    for (const booking of this.passes.activeBookings()) {
      if (booking.status === BOOKING_STATUS.EXECUTED) {
        continue;
      }
      const order = this.orders.get(booking.order);
      if (!order) {
        continue;
      }
      const equivalent = this._equivalentDeliverable(order, booking.tile, asOf);
      if (equivalent) {
        this.passes.release(
          booking.id,
          `地块 ${booking.tile} 已有等价合格照片，释放预约以让出时段份额`,
        );
        released.push({ bookingId: booking.id, equivalent });
      }
    }

    return { released, notifications };
  }

  // 某委托某地块当前是否已经具备等价合格成果（单幅准用照片 / 合格配对）。
  _equivalentDeliverable(order, tile, asOf) {
    const eligible = eligibleCaptures(this.captures, order, tile, this._licenseIndex, asOf);
    if (!order.stereoPair) {
      return eligible[0] ? { kind: 'single', captures: [eligible[0].id] } : null;
    }
    const pair = findStereoPair(eligible);
    return pair
      ? { kind: 'pair', captures: [pair.left.id, pair.right.id], gapHours: pair.gapHours }
      : null;
  }

  // ---- 研究员视图 ------------------------------------------------------

  // 每块地：已取得 / 资料待补 / 临时只可查看已授权单幅 / 已无法在截止前补拍。
  researcherView(orderId, asOfInput) {
    const order = this._requireOrder(orderId);
    const asOf = asOfInput ? toTime(asOfInput) : this._now();
    return order.tiles.map((tile) => this._tileStatus(order, tile, asOf));
  }

  _tileStatus(order, tile, asOf) {
    const base = {
      order: order.id,
      project: order.project,
      tile,
      stereoPair: order.stereoPair,
      deadline: new Date(order.deliveryBeforeMs).toISOString(),
      requiredLooks: requiredLooks(order, tile),
    };

    const validDelivery = this.deliveries
      .forOrder(order.id, tile)
      .map((delivery) => ({
        delivery,
        evaluation: evaluateDelivery(delivery, order, this.captures, this._licenseIndex, asOf),
      }))
      .find((entry) => entry.evaluation.valid);
    if (validDelivery) {
      return {
        ...base,
        status: TILE_STATUS.DELIVERED,
        label: TILE_STATUS_LABEL.DELIVERED,
        deliveryId: validDelivery.delivery.id,
        captures: validDelivery.delivery.captures,
      };
    }

    const equivalent = this._equivalentDeliverable(order, tile, asOf);
    const beforeDeadline = asOf.getTime() <= order.deliveryBeforeMs;

    // 逐视角判断缺口是否仍可关闭：
    // 已执行预约产出的合格照片、在途承诺（按视角）或尚未到达且可承诺的时段，都算有出路。
    const inFlightBookings = this.passes
      .bookingsForOrder(order.id)
      .filter((b) => b.tile === tile &&
        [BOOKING_STATUS.PENDING, BOOKING_STATUS.CONFIRMED].includes(b.status))
      .filter((b) => !this.passes.getPass(b.passRef)?.withdrawn);
    const executedBookings = this.passes
      .bookingsForOrder(order.id)
      .filter((b) => b.tile === tile && b.status === BOOKING_STATUS.EXECUTED);
    const eligibleNow = eligibleCaptures(this.captures, order, tile, this._licenseIndex, asOf);
    const coveredLooks = new Set(eligibleNow.map((c) => c.lookAngle));
    const executedLooks = new Set(
      executedBookings
        .map((b) => this.captures.get(b.captureRef))
        .filter((c) => c && coveredLooks.has(c.lookAngle))
        .map((c) => c.lookAngle),
    );
    const missingLooks = order.stereoPair
      ? requiredLooks(order, tile).filter((look) => !coveredLooks.has(look))
      : [];
    const fillableLooks = missingLooks.filter((look) => {
      const booked = inFlightBookings.some((b) => b.lookAngle === look || b.lookAngle === 'ANY');
      return executedLooks.has(look) || booked ||
        Boolean(this._bestOpenPass(order, tile, look, asOf));
    });
    const gapCloseable = order.stereoPair
      ? missingLooks.length === 0 || fillableLooks.length === missingLooks.length
      : eligibleNow.length > 0 ||
        executedBookings.length > 0 ||
        inFlightBookings.length > 0 ||
        Boolean(this._bestOpenPass(order, tile, 'ANY', asOf));

    if (equivalent || (beforeDeadline && gapCloseable)) {
      const reasons = [];
      if (equivalent) {
        reasons.push({ code: 'READY_TO_CLAIM', detail: '等价合格照片已具备，等待领取交付' });
      }
      if (inFlightBookings.length > 0) {
        reasons.push({ code: 'BOOKINGS_OPEN', detail: '已有承诺中的合作方时段', bookingIds: inFlightBookings.map((b) => b.id) });
      }
      if (!equivalent && missingLooks.length > 0) {
        reasons.push({
          code: 'LOOKS_REMAINING',
          detail: `仍需补拍视角 ${missingLooks.join('、')}，可争取视角 ${fillableLooks.join('、') || '无'}`,
          missingLooks,
          fillableLooks,
        });
      }
      if (!order.stereoPair && !equivalent && inFlightBookings.length === 0) {
        reasons.push({ code: 'SLOTS_AVAILABLE', detail: '存在可争取的合作方时段' });
      }
      return {
        ...base,
        status: TILE_STATUS.PENDING,
        label: TILE_STATUS_LABEL.PENDING,
        reasons,
        ready: equivalent,
      };
    }

    // 临时可查看：授权仍允许本项目使用的单张照片（可能因云量等暂不合格交付）。
    const viewable = this.captures.forTile(tile).filter((capture) => {
      const licenseRecord = effectiveLicense(capture, this._licenseIndex, asOf);
      return licenseRecord && licenseAllows(licenseRecord, order.project);
    });
    if (viewable.length > 0) {
      return {
        ...base,
        status: TILE_STATUS.VIEW_ONLY,
        label: TILE_STATUS_LABEL.VIEW_ONLY,
        viewableCaptures: viewable.map((capture) => {
          const check = captureEligibleForOrder(capture, order, this._licenseIndex, asOf);
          return {
            id: capture.id,
            lookAngle: capture.lookAngle,
            cloudBp: capture.cloudBp,
            time: capture.time,
            blockedBy: check.ok ? null : check.reason,
          };
        }),
      };
    }

    return {
      ...base,
      status: TILE_STATUS.IMPOSSIBLE,
      label: TILE_STATUS_LABEL.IMPOSSIBLE,
      reason: beforeDeadline
        ? '没有覆盖该地块且在截止前可成像的剩余时段'
        : '已超过最晚交付时间且未取得合格成果',
    };
  }

  // ---- 运营台视图 ------------------------------------------------------

  operatorView(asOfInput) {
    const asOf = asOfInput ? toTime(asOfInput) : this._now();
    return this.orders.all().map((order) => ({
      order: order.id,
      project: order.project,
      stereoPair: order.stereoPair,
      tiles: order.tiles.map((tile) => {
        const tileView = this._tileStatus(order, tile, asOf);
        const eligible = eligibleCaptures(this.captures, order, tile, this._licenseIndex, asOf);
        const pair = order.stereoPair ? findStereoPair(eligible) : null;
        const presentLooks = new Set(eligible.map((c) => c.lookAngle));
        const missingLooks = order.stereoPair
          ? requiredLooks(order, tile).filter((look) => !presentLooks.has(look))
          : [];
        const deliveries = this.deliveries.forOrder(order.id, tile).map((delivery) => ({
          id: delivery.id,
          captures: delivery.captures,
          evaluation: evaluateDelivery(delivery, order, this.captures, this._licenseIndex, asOf),
        }));
        return {
          tile,
          status: tileView.status,
          label: tileView.label,
          missingLooks,
          eligible: eligible.map((c) => ({
            id: c.id, lookAngle: c.lookAngle, cloudBp: c.cloudBp, time: c.time, channel: c.channel,
          })),
          pair: pair ? { left: pair.left.id, right: pair.right.id, gapHours: pair.gapHours } : null,
          deliveries,
          bookings: this.passes.bookingsForOrder(order.id).filter((b) => b.tile === tile),
          notifications: this.notifications.forOrder(order.id, this.deliveries.forOrder(order.id, tile)),
        };
      }),
    }));
  }

  // ---- 成本核对 --------------------------------------------------------

  // 每张照片只在首次上报时计一次成本；重复或纠正回执不重复报。
  costReport() {
    const report = {};
    for (const [channel, ids] of this._costLedger.entries()) {
      report[channel] = {
        billableCaptures: ids.size,
        captureIds: [...ids],
      };
    }
    return report;
  }

  _bill(capture) {
    if (!this._costLedger.has(capture.channel)) {
      this._costLedger.set(capture.channel, new Set());
    }
    this._costLedger.get(capture.channel).add(capture.id);
  }

  // ---- 内部工具 --------------------------------------------------------

  _requireOrder(orderId) {
    const order = this.orders.get(orderId);
    if (!order) {
      throw new BrokerError('ORDER_NOT_FOUND', `委托不存在：${orderId}`);
    }
    return order;
  }

  _requireTile(order, tile) {
    if (!order.tiles.includes(tile)) {
      throw new BrokerError('TILE_NOT_IN_ORDER', `委托 ${order.id} 不包含地块 ${tile}`);
    }
  }

  _tick(value) {
    if (!value) {
      return;
    }
    const ms = toTime(value).getTime();
    if (this._clock === null || ms > this._clock.getTime()) {
      this._clock = new Date(ms);
    }
  }

  _now(explicit) {
    if (explicit) {
      return toTime(explicit);
    }
    return this._clock ?? new Date();
  }
}
