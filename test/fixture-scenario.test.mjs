import assert from 'node:assert/strict';
import { test } from 'node:test';
import { loadFixtureService } from '../lib/fixture-service.mjs';
import { TILE_STATUS } from '../lib/domain/broker.mjs';

// 夹具讲述的完整故事：
// LIC-A2 把 CAP-1 收窄为 water-map 专用；AO-5（成对）的 H3 已领取成果因此失效，
// 但 CAP-5/CAP-6 组成新的合格配对；AO-5 的 H4 只有 L 视角，补拍无门；
// AO-6（单幅）继续使用 CAP-1 不受影响。
test('夹具场景：授权收窄后成对成果失效并给出替代进度，单幅项目继续可用', async () => {
  const { service } = await loadFixtureService();

  const ao5 = Object.fromEntries(service.researcherView('AO-5').map((v) => [v.tile, v]));
  const ao6 = Object.fromEntries(service.researcherView('AO-6').map((v) => [v.tile, v]));

  // H3：原交付失效，但等价配对 CAP-5(L)+CAP-6(R) 已具备，处于“资料待补/可领取”。
  assert.equal(ao5.H3.status, TILE_STATUS.PENDING);
  assert.deepEqual(ao5.H3.ready.captures, ['CAP-5', 'CAP-6']);
  assert.ok(ao5.H3.ready.gapHours <= 12);

  // H4：CAP-4 是合格单幅但成对项目不能按单张交付，且 R 视角已无法在截止前补拍。
  assert.equal(ao5.H4.status, TILE_STATUS.VIEW_ONLY);
  const viewable = ao5.H4.viewableCaptures.map((c) => c.id);
  assert.ok(viewable.includes('CAP-4'));
  const cap2 = ao5.H4.viewableCaptures.find((c) => c.id === 'CAP-2');
  assert.equal(cap2.blockedBy, 'cloud');

  // 单幅项目 AO-6：H3 仍然已取得；H4 有可领取单幅；H5 等在途预约。
  assert.equal(ao6.H3.status, TILE_STATUS.DELIVERED);
  assert.deepEqual(ao6.H3.captures, ['CAP-1']);
  assert.equal(ao6.H4.status, TILE_STATUS.PENDING);
  assert.deepEqual(ao6.H4.ready.captures, ['CAP-4']);
  assert.equal(ao6.H5.status, TILE_STATUS.PENDING);

  const notifications = service.notifications.all();
  assert.equal(notifications.length, 1);
  assert.equal(notifications[0].deliveryId, 'DEL-19');
  assert.equal(notifications[0].captureId, 'CAP-1');
  assert.equal(notifications[0].code, 'license-denied');
  assert.deepEqual(notifications[0].replacement.captures, ['CAP-5', 'CAP-6']);

  // AO-6 的 DEL-20 仍然有效，不产生通知。
  assert.equal(service.notifications.forOrder('AO-6', service.deliveries.forOrder('AO-6')).length, 0);
});

test('夹具场景：运营台视图能看到缺口视角、受影响成果与另一项目可继续使用的原因', async () => {
  const { service } = await loadFixtureService();
  const view = service.operatorView();
  const ao5 = view.find((o) => o.order === 'AO-5');
  const h4 = ao5.tiles.find((t) => t.tile === 'H4');
  assert.deepEqual(h4.missingLooks, ['R']);
  assert.equal(h4.status, TILE_STATUS.VIEW_ONLY);

  const h3 = ao5.tiles.find((t) => t.tile === 'H3');
  const invalidDelivery = h3.deliveries.find((d) => d.id === 'DEL-19');
  assert.equal(invalidDelivery.evaluation.valid, false);
  assert.ok(invalidDelivery.evaluation.problems.some((p) => p.code === 'license-denied'));
  assert.ok(h3.pair);
  assert.equal(h3.pair.left, 'CAP-5');
  assert.equal(h3.pair.right, 'CAP-6');

  // AO-6 的 CAP-1 交付仍然成立，因为 LIC-A2 明确允许 water-map。
  const ao6 = view.find((o) => o.order === 'AO-6');
  const h3m = ao6.tiles.find((t) => t.tile === 'H3');
  assert.equal(h3m.deliveries[0].evaluation.valid, true);
});

test('夹具场景：成本按照片只计一次，来源分别汇总', async () => {
  const { service } = await loadFixtureService();
  const report = service.costReport();
  assert.equal(report['partner-east'].billableCaptures, 4);
  assert.equal(report['partner-north'].billableCaptures, 2);
});

test('夹具场景：共享时段按不同地块占份额，非共享时段按预约条数占份额', async () => {
  const { service } = await loadFixtureService();
  // PASS-c（共享，maxTiles 2）：H3、H5 两个地块各占一份。
  assert.equal(service.passes.usedSlots('PASS-c'), 2);
  assert.equal(service.passes.availableSlots('PASS-c'), 0);
  // PASS-b（非共享，maxTiles 2）：仅 H3 一条已执行预约。
  assert.equal(service.passes.usedSlots('PASS-b'), 1);
  assert.equal(service.passes.availableSlots('PASS-b'), 1);
});

test('夹具场景：成对配对必须满足相反视角且 12 小时内，跨合作方也成立', async () => {
  const { service } = await loadFixtureService();
  const view = service.operatorView();
  const h3 = view.find((o) => o.order === 'AO-5').tiles.find((t) => t.tile === 'H3');
  // CAP-5 来自 partner-east，CAP-6 来自 partner-north，时间相差 12 分钟。
  assert.equal(h3.pair.left, 'CAP-5');
  assert.equal(h3.pair.right, 'CAP-6');
  assert.ok(h3.pair.gapHours <= 12);
});
