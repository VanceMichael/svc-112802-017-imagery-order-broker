import assert from 'node:assert/strict';
import { test } from 'node:test';
import { BrokerService, BrokerError, TILE_STATUS } from '../lib/domain/broker.mjs';

function makeService() {
  const service = new BrokerService();
  service.registerOrder({
    id: 'AO-1', project: 'p-alpha', tiles: ['T1', 'T2'], stereoPair: true,
    deliveryBefore: '2026-12-11T00:00Z', maxCloudBp: 1000,
  });
  service.registerOrder({
    id: 'AO-2', project: 'p-beta', tiles: ['T1'], stereoPair: false,
    deliveryBefore: '2026-12-11T00:00Z', maxCloudBp: 1000,
  });
  service.upsertLicense({ id: 'L1', className: '共享许可', allowedProjects: ['p-alpha', 'p-beta'] });
  service.registerPass({
    id: 'PS-1', channel: 'ch-east', covers: ['T1', 'T2'], maxTiles: 2,
    fromAt: '2026-12-10T10:00Z', shareable: true,
  });
  service.registerPass({
    id: 'PS-2', channel: 'ch-north', covers: ['T1'], maxTiles: 1,
    fromAt: '2026-12-10T11:00Z', shareable: false,
  });
  return service;
}

test('承诺不能超出合作方已确认的机会：不覆盖片区直接拒绝', () => {
  const service = makeService();
  assert.throws(
    () => service.commitBooking({
      id: 'B1', passRef: 'PS-2', order: 'AO-1', tile: 'T2', at: '2026-12-09T00:00Z',
    }),
    (error) => error.code === undefined || error.message.includes('不覆盖'),
  );
});

test('非共享时段同一地块只能承诺一次，且按预约条数占用份额', () => {
  const service = makeService();
  service.commitBooking({ id: 'B1', passRef: 'PS-2', order: 'AO-1', tile: 'T1', lookAngle: 'L', at: '2026-12-09T00:00Z' });
  assert.equal(service.passes.availableSlots('PS-2'), 0);
  assert.throws(() => service.commitBooking({
    id: 'B2', passRef: 'PS-2', order: 'AO-2', tile: 'T1', at: '2026-12-09T01:00Z',
  }));
});

test('共享时段同地块同视角的多份委托共享一次拍摄，只占一个份额', () => {
  const service = makeService();
  service.commitBooking({ id: 'B1', passRef: 'PS-1', order: 'AO-1', tile: 'T1', lookAngle: 'L', at: '2026-12-09T00:00Z' });
  service.commitBooking({ id: 'B2', passRef: 'PS-1', order: 'AO-2', tile: 'T1', lookAngle: 'L', at: '2026-12-09T01:00Z' });
  assert.equal(service.passes.usedSlots('PS-1'), 1);
  assert.equal(service.passes.availableSlots('PS-1'), 1);

  // 同地块另一视角是另一次拍摄，需要第二个份额。
  service.commitBooking({ id: 'B2R', passRef: 'PS-1', order: 'AO-1', tile: 'T1', lookAngle: 'R', at: '2026-12-09T01:30Z' });
  assert.equal(service.passes.usedSlots('PS-1'), 2);

  // 份额占满后，新地块无法再承诺。
  assert.throws(() => service.commitBooking({
    id: 'B3', passRef: 'PS-1', order: 'AO-1', tile: 'T2', at: '2026-12-09T02:00Z',
  }));
});

test('补拍前发现等价合格照片：拒绝新承诺，避免占用新观测机会', () => {
  const service = makeService();
  service.ingestCapture({
    id: 'C1', channel: 'ch-west', attempt: 'a1', tile: 'T1', cloudBp: 100,
    lookAngle: 'L', time: '2026-12-09T08:00Z', license: 'L1',
  });
  const assessment = service.assessBooking({ passRef: 'PS-1', order: 'AO-2', tile: 'T1', at: '2026-12-09T09:00Z' });
  assert.equal(assessment.redundant, true);
  assert.deepEqual(assessment.equivalent.captures, ['C1']);
  assert.throws(() => service.commitBooking({
    id: 'B9', passRef: 'PS-1', order: 'AO-2', tile: 'T1', at: '2026-12-09T09:00Z',
  }), (error) => error instanceof BrokerError && error.code === 'REDUNDANT_BOOKING');
});

test('等价照片到达时自动释放未执行预约，名额让给其他订单', () => {
  const service = makeService();
  // PS-1 只有两个份额，T1/T2 先被 AO-1 占满。
  service.commitBooking({ id: 'B1', passRef: 'PS-1', order: 'AO-1', tile: 'T1', lookAngle: 'L', at: '2026-12-09T00:00Z' });
  service.commitBooking({ id: 'B2', passRef: 'PS-1', order: 'AO-1', tile: 'T2', lookAngle: 'R', at: '2026-12-09T00:01Z' });
  assert.equal(service.passes.availableSlots('PS-1'), 0);

  // T1 的合格单幅对 AO-2 到位 → 与 AO-1 的成对缺口不等价，不释放。
  let result = service.ingestCapture({
    id: 'C1', channel: 'ch-west', attempt: 'a1', tile: 'T1', cloudBp: 100,
    lookAngle: 'L', time: '2026-12-09T08:00Z', license: 'L1',
  });
  assert.equal(result.releasedBookings.length, 0);

  // T2 的合格配对到位（同一地块 L/R 且 12 小时内）→ B2 被释放，PS-1 出现空名额。
  service.ingestCapture({
    id: 'C2', channel: 'ch-west', attempt: 'a1', tile: 'T2', cloudBp: 100,
    lookAngle: 'L', time: '2026-12-09T09:00Z', license: 'L1',
  });
  result = service.ingestCapture({
    id: 'C3', channel: 'ch-west', attempt: 'a1', tile: 'T2', cloudBp: 100,
    lookAngle: 'R', time: '2026-12-09T09:30Z', license: 'L1',
  });
  assert.deepEqual(result.releasedBookings.map((r) => r.bookingId), ['B2']);
  assert.equal(service.passes.availableSlots('PS-1'), 1);
});

test('合作方撤回未执行机会后，按承诺优先级重分配剩余时段', () => {
  const service = makeService();
  service.registerPass({
    id: 'PS-3', channel: 'ch-south', covers: ['T1'], maxTiles: 2,
    fromAt: '2026-12-10T12:00Z', shareable: true,
  });
  // 先把更早的 PS-1 份额占满，使重分配只能落到 PS-3。
  service.commitBooking({ id: 'B0', passRef: 'PS-1', order: 'AO-1', tile: 'T2', lookAngle: 'L', at: '2026-12-08T23:00Z' });
  service.commitBooking({ id: 'B00', passRef: 'PS-1', order: 'AO-1', tile: 'T1', lookAngle: 'R', at: '2026-12-08T23:01Z' });
  // 承诺挂在即将撤回的 PS-2（非共享、单份额）。
  service.commitBooking({ id: 'B1', passRef: 'PS-2', order: 'AO-1', tile: 'T1', lookAngle: 'L', at: '2026-12-09T00:00Z' });
  const withdrawal = service.withdrawPass('PS-2', '2026-12-09T05:00Z');
  assert.equal(withdrawal.affectedBookings[0].status, 'withdrawn');
  const plan = withdrawal.reallocationPlan;
  assert.equal(plan[0].action, 'recommit');
  assert.equal(plan[0].passRef, 'PS-3');
  const executed = service.executeReallocation(plan, { at: '2026-12-09T05:05Z' });
  assert.equal(executed[0].result, 'booked');
});

test('撤回重分配时已有等价照片的缺口标记为 already-covered，不再争取时段', () => {
  const service = makeService();
  service.commitBooking({ id: 'B1', passRef: 'PS-2', order: 'AO-2', tile: 'T1', at: '2026-12-09T00:00Z' });
  // 先撤回，再到合格照片：缺口已被等价成果覆盖，不应再争取新时段。
  const withdrawal = service.withdrawPass('PS-2', '2026-12-09T05:00Z');
  service.ingestCapture({
    id: 'C1', channel: 'ch-west', attempt: 'a1', tile: 'T1', cloudBp: 100,
    lookAngle: 'L', time: '2026-12-09T08:00Z', license: 'L1',
  });
  const plan = service.buildReallocationPlan(withdrawal.affectedBookings, new Date('2026-12-09T09:00Z'));
  assert.equal(plan[0].action, 'already-covered');
});

test('同承诺时刻按受理回执先后排序，且更早承诺的订单先保覆盖', () => {
  const service = new BrokerService();
  // 先受理 O-EARLY，再受理 O-LATE；两个订单都要 T1 单幅。
  service.registerOrder({
    id: 'O-EARLY', project: 'p1', tiles: ['T1'], stereoPair: false,
    deliveryBefore: '2026-12-11T00:00Z', maxCloudBp: 1000,
  });
  service.registerOrder({
    id: 'O-LATE', project: 'p2', tiles: ['T1'], stereoPair: false,
    deliveryBefore: '2026-12-11T00:00Z', maxCloudBp: 1000,
  });
  service.upsertLicense({ id: 'L1', className: '共享许可', allowedProjects: ['p1', 'p2'] });

  // 两条承诺同一时刻挂在同一个非共享时段的两个不同地块名额上（份额=2）。
  service.registerPass({
    id: 'PS-FULL', channel: 'ch-north', covers: ['T1', 'T2'], maxTiles: 2,
    fromAt: '2026-12-10T14:00Z', shareable: false,
  });
  service.passes.book({
    id: 'BE', passRef: 'PS-FULL', order: 'O-EARLY', tile: 'T1', at: '2026-12-09T00:00Z',
  }, { historical: true });
  service.passes.book({
    id: 'BL', passRef: 'PS-FULL', order: 'O-LATE', tile: 'T2', at: '2026-12-09T00:00Z',
  }, { historical: true });

  // 撤回后只剩一个可承诺时段，且只有一个名额。
  service.registerPass({
    id: 'PS-OPEN', channel: 'ch-south', covers: ['T1'], maxTiles: 1,
    fromAt: '2026-12-10T15:00Z', shareable: false,
  });
  const withdrawal = service.withdrawPass('PS-FULL', '2026-12-09T06:00Z');
  const plan = withdrawal.reallocationPlan;
  assert.deepEqual(plan.map((entry) => entry.order), ['O-EARLY', 'O-LATE']);
  assert.equal(plan[0].action, 'recommit');
  assert.equal(plan[1].action, 'no-capacity'); // 晚受理的订单抢不到唯一名额
});

test('成像到达时自动联动同地块同视角的全部在途预约，一次拍摄服务多份委托', () => {
  const service = makeService();
  service.commitBooking({ id: 'B1', passRef: 'PS-1', order: 'AO-1', tile: 'T1', lookAngle: 'L', at: '2026-12-09T00:00Z' });
  service.commitBooking({ id: 'B2', passRef: 'PS-1', order: 'AO-2', tile: 'T1', lookAngle: 'L', at: '2026-12-09T01:00Z' });
  const result = service.ingestCapture({
    id: 'CS', channel: 'ch-east', attempt: 'shot-9', tile: 'T1', cloudBp: 200,
    lookAngle: 'L', time: '2026-12-10T10:05Z', license: 'L1',
  });
  assert.deepEqual(result.linkedBookings.sort(), ['B1', 'B2']);
  assert.equal(service.passes.getBooking('B1').captureRef, 'CS');
  assert.equal(service.passes.getBooking('B2').captureRef, 'CS');
  // 两条预约共享同一张照片，时段只占一个份额。
  assert.equal(service.passes.usedSlots('PS-1'), 1);
});

test('成像时刻晚于最晚交付的时段不能承诺', () => {
  const service = new BrokerService();
  service.registerOrder({
    id: 'AO-L', project: 'p-alpha', tiles: ['T1'], stereoPair: false,
    deliveryBefore: '2026-12-10T00:00Z', maxCloudBp: 1000,
  });
  service.registerPass({
    id: 'PS-L', channel: 'ch-x', covers: ['T1'], maxTiles: 1,
    fromAt: '2026-12-10T01:00Z', shareable: true,
  });
  assert.throws(() => service.commitBooking({
    id: 'BL', passRef: 'PS-L', order: 'AO-L', tile: 'T1', at: '2026-12-09T00:00Z',
  }), (error) => error instanceof BrokerError && error.code === 'AFTER_DEADLINE');
});
