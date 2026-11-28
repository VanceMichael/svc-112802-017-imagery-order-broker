// 运营台命令行：在 fixtures 来源资料之上提供观测委托与交付服务的查询/操作视图。
// 所有输出为 JSON，便于运营台或脚本接发业务记录。
import { TILE_STATUS_LABEL } from './domain/broker.mjs';
import { loadFixtureService } from './fixture-service.mjs';

const USAGE = `用法：
  npm run broker -- researcher <委托编号> [时刻]   研究员视图：每块地的取得状态
  npm run broker -- operator [时刻]                运营台视图：缺口视角、受影响成果、预约
  npm run broker -- plan <时段编号> <时刻>         撤回某合作方时段后的重分配方案（不落库）
  npm run broker -- cost                           各合作方按来源汇总的可计费照片
  npm run broker -- replay                         按业务时序回放来源事件，输出过程轨迹
时刻省略时使用资料中的最晚业务时刻。`;

function print(value) {
  console.log(JSON.stringify(value, null, 2));
}

async function main() {
  const [command, ...args] = process.argv.slice(2);
  if (!command || ['-h', '--help', 'help'].includes(command)) {
    console.log(USAGE);
    return;
  }

  const { service, trace } = await loadFixtureService();

  switch (command) {
    case 'researcher': {
      const [orderId, asOf] = args;
      if (!orderId) {
        throw new Error('researcher 需要委托编号参数');
      }
      print(service.researcherView(orderId, asOf).map(withLabel));
      break;
    }
    case 'operator': {
      const [asOf] = args;
      print(service.operatorView(asOf));
      break;
    }
    case 'plan': {
      const [passId, at] = args;
      if (!passId || !at) {
        throw new Error('plan 需要 时段编号 与撤回时刻 参数');
      }
      // 用独立副本做“试算”，不落库改变主服务状态。
      const sandbox = (await loadFixtureService()).service;
      const result = sandbox.withdrawPass(passId, at);
      print({
        withdrawn: result.pass.id,
        affectedBookings: result.affectedBookings.map((b) => b.id),
        reallocationPlan: result.reallocationPlan,
      });
      break;
    }
    case 'cost': {
      print(service.costReport());
      break;
    }
    case 'replay': {
      print(trace);
      break;
    }
    default:
      throw new Error(`未知命令：${command}\n${USAGE}`);
  }
}

function withLabel(view) {
  return { ...view, statusLabel: TILE_STATUS_LABEL[view.status] };
}

main().catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});
