import assert from 'node:assert/strict';
import { test } from 'node:test';
import { BrokerService, BrokerError, TILE_STATUS } from '../lib/domain/broker.mjs';

function makeService() {
  const service = new BrokerService();
  service.registerOrder({
    id: 'ST', project: 'pair-proj', tiles: ['T1'], stereoPair: true,
    deliveryBefore: '2026-12-11T00:00Z', maxCloudBp: 1000,
  });
  service.registerOrder({
    id: 'SG', project: 'single-proj', tiles: ['T1'], stereoPair: false,
    deliveryBefore: '2026-12-11T00:00Z', maxCloudBp: 1000,
  });
  service.upsertLicense({ id: 'L1', className: '共享许可', allowedProjects: ['pair-proj', 'single-proj'] });
  return service;
}

test('重复上报幂等：不重复计成本，纠正回执覆盖事实但不恢复旧状态', () => {
  const service = makeService();
  const first = service.ingestCapture({
    id: 'C1', channel: 'ch', attempt: 'a1', tile: 'T1', cloudBp: 100,
    lookAngle: 'L', time: '2026-12-09T08:00Z', license: 'L1',
  });
  assert.equal(first.outcome, 'created');
  const again = service.ingestCapture({
    id: 'C1', channel: 'ch', attempt: 'a1', tile: 'T1', cloudBp: 100,
    lookAngle: 'L', time: '2026-12-09T08:00Z', license: 'L1',
  });
  assert.equal(again.outcome, 'duplicate');
  assert.equal(service.costReport().ch.billableCaptures, 1);

  // 纠正回执（云量复核超标）覆盖事实。
  const corrected = service.ingestCapture({
    id: 'C1', channel: 'ch', attempt: 'a1', tile: 'T1', cloudBp: 5000,
    lookAngle: 'L', time: '2026-12-09T08:00Z', license: 'L1',
  }, '2026-12-09T12:00Z');
  assert.equal(corrected.outcome, 'corrected');
  assert.equal(service.costReport().ch.billableCaptures, 1);
  assert.equal(service.captures.get('C1').cloudBp, 5000);
});

test('云量复核超标后，已领取交付失效并通知，未交付委托重看该照片', () => {
  const service = makeService();
  service.ingestCapture({
    id: 'C1', channel: 'ch', attempt: 'a1', tile: 'T1', cloudBp: 100,
    lookAngle: 'L', time: '2026-12-09T08:00Z', license: 'L1',
  });
  service.claimDelivery({
    id: 'D1', order: 'SG', tile: 'T1', captures: ['C1'], confirmedAt: '2026-12-09T09:00Z',
  });
  assert.equal(service.researcherView('SG')[0].status, TILE_STATUS.DELIVERED);

  service.ingestCapture({
    id: 'C1', channel: 'ch', attempt: 'a1', tile: 'T1', cloudBp: 9000,
    lookAngle: 'L', time: '2026-12-09T08:00Z', license: 'L1',
  }, '2026-12-09T12:00Z');

  const view = service.researcherView('SG')[0];
  assert.notEqual(view.status, TILE_STATUS.DELIVERED);
  const note = service.notifications.all().find((n) => n.deliveryId === 'D1' && n.code === 'cloud');
  assert.ok(note);
});

test('授权收窄：当前无权的照片不能继续领取，已领取成果失效并附替代进度', () => {
  const service = makeService();
  service.ingestCapture({
    id: 'C1', channel: 'ch', attempt: 'a1', tile: 'T1', cloudBp: 100,
    lookAngle: 'L', time: '2026-12-09T08:00Z', license: 'L1',
  });
  service.ingestCapture({
    id: 'C2', channel: 'ch', attempt: 'a2', tile: 'T1', cloudBp: 100,
    lookAngle: 'R', time: '2026-12-09T09:00Z', license: 'L1',
  });
  service.claimDelivery({
    id: 'DP', order: 'ST', tile: 'T1', captures: ['C1', 'C2'], confirmedAt: '2026-12-09T10:00Z',
  });

  // 收窄为只允许 single-proj，pair-proj 立即失去 C1/C2 的使用权。
  service.upsertLicense({
    id: 'L2', className: '修订项目许可', allowedProjects: ['single-proj'],
    revises: 'L1', affectedCaptures: ['C1', 'C2'], reportedAt: '2026-12-09T11:00Z',
  });
  assert.throws(() => service.claimDelivery({
    id: 'DP2', order: 'ST', tile: 'T1', captures: ['C1', 'C2'], confirmedAt: '2026-12-09T11:30Z',
  }), (error) => error instanceof BrokerError && error.code === 'NOT_DELIVERABLE');

  // 替代照片（仍由 L1 体系授权给 pair-proj）到位后，通知带上替代进度。
  service.ingestCapture({
    id: 'C3', channel: 'ch2', attempt: 'a3', tile: 'T1', cloudBp: 100,
    lookAngle: 'L', time: '2026-12-09T12:00Z', license: 'L1',
  });
  service.ingestCapture({
    id: 'C4', channel: 'ch2', attempt: 'a3', tile: 'T1', cloudBp: 100,
    lookAngle: 'R', time: '2026-12-09T12:30Z', license: 'L1',
  });
  const note = service.notifications.all().find((n) => n.deliveryId === 'DP');
  assert.ok(note);
  assert.deepEqual(note.replacement.captures, ['C3', 'C4']);
});

test('单幅即使合格也不能交付给成对项目', () => {
  const service = makeService();
  service.ingestCapture({
    id: 'C1', channel: 'ch', attempt: 'a1', tile: 'T1', cloudBp: 100,
    lookAngle: 'L', time: '2026-12-09T08:00Z', license: 'L1',
  });
  assert.throws(() => service.claimDelivery({
    id: 'DBAD', order: 'ST', tile: 'T1', captures: ['C1'], confirmedAt: '2026-12-09T09:00Z',
  }), (error) => error.code === 'NOT_DELIVERABLE');
});

test('单幅委托一次只能领取一张，不能把两张按覆盖面积凑交', () => {
  const service = makeService();
  service.ingestCapture({
    id: 'C1', channel: 'ch', attempt: 'a1', tile: 'T1', cloudBp: 100,
    lookAngle: 'L', time: '2026-12-09T08:00Z', license: 'L1',
  });
  service.ingestCapture({
    id: 'C2', channel: 'ch', attempt: 'a2', tile: 'T1', cloudBp: 100,
    lookAngle: 'R', time: '2026-12-09T08:30Z', license: 'L1',
  });
  assert.throws(() => service.claimDelivery({
    id: 'DBAD', order: 'SG', tile: 'T1', captures: ['C1', 'C2'], confirmedAt: '2026-12-09T09:00Z',
  }), (error) => error.code === 'SINGLE_ONLY');
});

test('配对必须相反视角且成像时间相差 12 小时内', () => {
  const service = makeService();
  const base = { channel: 'ch', attempt: 'a1', tile: 'T1', cloudBp: 100, license: 'L1' };
  service.ingestCapture({ ...base, id: 'CL', lookAngle: 'L', time: '2026-12-09T08:00Z' });
  // 同视角不能配对。
  service.ingestCapture({ ...base, id: 'CL2', lookAngle: 'L', time: '2026-12-09T09:00Z' });
  assert.throws(() => service.claimDelivery({
    id: 'D1', order: 'ST', tile: 'T1', captures: ['CL', 'CL2'], confirmedAt: '2026-12-09T10:00Z',
  }), (error) => error.code === 'NOT_DELIVERABLE');

  // 超过 12 小时不能配对。
  service.ingestCapture({ ...base, id: 'CR', lookAngle: 'R', time: '2026-12-09T21:00Z' });
  assert.throws(() => service.claimDelivery({
    id: 'D2', order: 'ST', tile: 'T1', captures: ['CL', 'CR'], confirmedAt: '2026-12-09T22:00Z',
  }), (error) => error.code === 'NOT_DELIVERABLE');

  // 12 小时内的相反视角可以交付。
  service.ingestCapture({ ...base, id: 'CR2', lookAngle: 'R', time: '2026-12-09T19:30Z' });
  const ok = service.claimDelivery({
    id: 'D3', order: 'ST', tile: 'T1', captures: ['CL', 'CR2'], confirmedAt: '2026-12-09T20:00Z',
  });
  assert.equal(ok.outcome, 'created');
});

test('交付回执编号幂等：重复提交不重复计成本、不产生重复通知', () => {
  const service = makeService();
  service.ingestCapture({
    id: 'C1', channel: 'ch', attempt: 'a1', tile: 'T1', cloudBp: 100,
    lookAngle: 'L', time: '2026-12-09T08:00Z', license: 'L1',
  });
  const input = { id: 'D1', order: 'SG', tile: 'T1', captures: ['C1'], confirmedAt: '2026-12-09T09:00Z' };
  assert.equal(service.claimDelivery(input).outcome, 'created');
  assert.equal(service.claimDelivery(input).outcome, 'duplicate');
  assert.equal(service.deliveries.all().length, 1);
});

test('研究员四态：已取得 / 资料待补 / 临时只可查看已授权单幅 / 截止前无法补拍', () => {
  const service = new BrokerService();
  service.registerOrder({
    id: 'O1', project: 'p', tiles: ['TA', 'TB', 'TC', 'TD'], stereoPair: true,
    deliveryBefore: '2026-12-11T00:00Z', maxCloudBp: 1000,
  });
  service.upsertLicense({ id: 'L1', className: '共享许可', allowedProjects: ['p'] });

  // TA：完整配对 → 已取得
  service.ingestCapture({ id: 'A1', channel: 'c', attempt: 'x', tile: 'TA', cloudBp: 100, lookAngle: 'L', time: '2026-12-09T08:00Z', license: 'L1' });
  service.ingestCapture({ id: 'A2', channel: 'c', attempt: 'x', tile: 'TA', cloudBp: 100, lookAngle: 'R', time: '2026-12-09T08:30Z', license: 'L1' });
  service.claimDelivery({ id: 'DA', order: 'O1', tile: 'TA', captures: ['A1', 'A2'], confirmedAt: '2026-12-09T09:00Z' });

  // TB：在途预约覆盖缺失视角 → 资料待补
  service.registerPass({ id: 'PB', channel: 'c', covers: ['TB'], maxTiles: 1, fromAt: '2026-12-10T10:00Z', shareable: true });
  service.commitBooking({ id: 'BB', passRef: 'PB', order: 'O1', tile: 'TB', lookAngle: 'R', at: '2026-12-09T00:00Z' });
  service.ingestCapture({ id: 'B1', channel: 'c2', attempt: 'x', tile: 'TB', cloudBp: 100, lookAngle: 'L', time: '2026-12-09T08:00Z', license: 'L1' });

  // TC：只有授权单幅（云量超标不能交付），且没有可争取时段 → 临时只可查看
  service.ingestCapture({ id: 'C1', channel: 'c3', attempt: 'x', tile: 'TC', cloudBp: 5000, lookAngle: 'L', time: '2026-12-09T08:00Z', license: 'L1' });

  // TD：什么都没有，也没有时段 → 截止前无法补拍
  const statuses = Object.fromEntries(service.researcherView('O1').map((v) => [v.tile, v.status]));
  assert.equal(statuses.TA, TILE_STATUS.DELIVERED);
  assert.equal(statuses.TB, TILE_STATUS.PENDING);
  assert.equal(statuses.TC, TILE_STATUS.VIEW_ONLY);
  assert.equal(statuses.TD, TILE_STATUS.IMPOSSIBLE);
});

test('超过最晚交付时间后不能再领取', () => {
  const service = makeService();
  service.ingestCapture({
    id: 'C1', channel: 'ch', attempt: 'a1', tile: 'T1', cloudBp: 100,
    lookAngle: 'L', time: '2026-12-09T08:00Z', license: 'L1',
  });
  assert.throws(() => service.claimDelivery({
    id: 'DLATE', order: 'SG', tile: 'T1', captures: ['C1'], confirmedAt: '2026-12-12T00:00Z',
  }), (error) => error.code === 'AFTER_DEADLINE');
});
