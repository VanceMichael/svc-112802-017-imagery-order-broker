# 卫星影像委托的重拍与分片交付

资料采用虚构海岸观测分片和模拟成像方的业务回报，不含真实地图座标或设备控制。

## 本地运行

运行环境使用 Node.js 22.23.4。程序只使用 Node.js 标准库。

```shell
npm ci --offline --ignore-scripts --no-audit --no-fund
npm test
npm run records -- capture CAP-3
```

检索命令读取对应来源的合成资料，返回原始 JSON 记录。省略最后一个参数可查看该资料类型的全部记录。

[来源资料字段](docs/records.md)
[业务规则与服务设计](docs/business-rules.md)

## 观测委托与交付服务

`lib/domain/` 实现委托、合作方时段/承诺、成像结果、许可修订与交付复核的领域服务；
`lib/fixture-service.mjs` 把来源资料按业务时序回放装载，服务在每个事件点即时重算缺口、
占用与已领取成果的有效性。

```shell
npm run broker -- researcher AO-5        # 研究员视图：每块地的取得状态与原因
npm run broker -- operator               # 运营台视图：缺口视角、受影响成果、预约
npm run broker -- plan PASS-c <时刻>     # 试算撤回某时段后的重分配方案（不落库）
npm run broker -- cost                   # 各合作方按来源汇总的可计费照片
npm run broker -- replay                 # 业务事件回放轨迹（含预约释放/失效通知）
```
