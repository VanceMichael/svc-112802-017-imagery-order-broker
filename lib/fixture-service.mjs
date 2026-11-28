// 把 fixtures/ 下的来源资料按业务时序回放进 BrokerService。
// 资料保留各来源分别报告的事实，服务在每个事件点即时重算资格、占用与交付，
// 因此可以观察到“等价照片到达 → 补拍预约释放 → 名额让给其他订单”的真实过程。
import { readRecords } from './records.mjs';
import { BrokerService } from './domain/broker.mjs';
import { BOOKING_STATUS } from './domain/passes.mjs';

export async function loadFixtureService() {
  const [
    orderRecords,
    passRecords,
    licenseRecords,
    bookingRecords,
    captureRecords,
    deliveryRecords,
  ] = await Promise.all([
    readRecords('order'),
    readRecords('pass'),
    readRecords('license'),
    readRecords('booking'),
    readRecords('capture'),
    readRecords('delivery'),
  ]);

  const service = new BrokerService();

  // 委托先受理，回执顺序按资料行号固定。
  orderRecords.forEach((record, index) => {
    service.orders.importHistorical(record, index + 1);
  });
  passRecords.forEach((record) => service.registerPass(record));

  // 基础许可先全部生效；修订许可随后在 reportedAt 事件点收窄用途。
  for (const record of licenseRecords.filter((r) => !r.reportedAt)) {
    service.upsertLicense(record);
  }

  // 业务事件按发生时刻排序后回放。
  const events = [];
  for (const record of licenseRecords.filter((r) => r.reportedAt)) {
    events.push({ at: Date.parse(record.reportedAt), kind: 'license', record });
  }
  for (const record of bookingRecords) {
    events.push({ at: Date.parse(record.at), kind: 'booking', record });
  }
  for (const record of captureRecords) {
    events.push({ at: Date.parse(record.time), kind: 'capture', record });
  }
  for (const record of deliveryRecords) {
    events.push({ at: Date.parse(record.confirmedAt), kind: 'delivery', record });
  }
  events.sort((a, b) => a.at - b.at);

  const trace = [];
  for (const event of events) {
    if (event.kind === 'license') {
      const review = service.upsertLicense(event.record);
      trace.push({ at: event.record.reportedAt, type: 'license-revision', ...summarize(review) });
    } else if (event.kind === 'booking') {
      const order = service.orders.get(event.record.order);
      // 历史预约是来源已确认的业务事实：直接入库，不做“等价照片”拦截。
      service.passes.book({
        id: event.record.id,
        passRef: event.record.passRef,
        order: event.record.order,
        tile: event.record.tile,
        lookAngle: order.stereoPair ? 'ANY' : 'ANY',
        captureRef: event.record.captureRef,
        at: event.record.at,
      }, { historical: true });
      trace.push({ at: event.record.at, type: 'booking', bookingId: event.record.id });
    } else if (event.kind === 'capture') {
      const result = service.ingestCapture(event.record, event.record.time);
      trace.push({
        at: event.record.time,
        type: 'capture',
        captureId: event.record.id,
        outcome: result.outcome,
        linkedBookings: result.linkedBookings,
        releasedBookings: result.releasedBookings,
      });
    } else {
      // 历史交付是来源事实，入库即可；统一在回放结束后按当前事实复核，
      // 避免按事件中途尚不完整的资料产生“缺许可”之类的假通知。
      service.deliveries.importHistorical(event.record);
      trace.push({ at: event.record.confirmedAt, type: 'delivery', deliveryId: event.record.id });
    }
  }

  const review = service._reevaluate(new Date(events[events.length - 1].at));
  service._tick(new Date(events[events.length - 1].at).toISOString());
  trace.push({ at: new Date(events[events.length - 1].at).toISOString(), type: 'final-review', ...summarize(review) });

  return { service, trace };
}

function summarize(review) {
  return {
    released: review.released.map((r) => r.bookingId),
    notifications: review.notifications.map((n) => ({ deliveryId: n.deliveryId, code: n.code, captureId: n.captureId })),
  };
}

export { BOOKING_STATUS };
