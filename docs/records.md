# 来源资料

每个资料类型对应 `fixtures/` 下同名的 UTF-8 JSON 文件。顶层是记录数组，`id` 是这份来源资料内的行号。
文件中的时间字符串如果含 `Z` 则使用 UTC，其他完整时刻含本地偏移。资料保留各来源分别报告的事实，某个来源版本可能先于另一个来源取得。
不同来源的业务字段按下表对应。空值表示该记录未提供该字段。

| 文件 | 字段说明 |
| --- | --- |
| `order.json` | tiles 是离散观测地块标识，stereoPair 指成对观测要求，deliveryBefore 为承诺交付时限 |
| `pass.json` | covers 列出成像方可预约的片区，channel 指成像来源，maxTiles 为总许可份额 |
| `capture.json` | attempt 与 channel 定位订单委托，cloudBp 为来源回报中的云量，lookAngle 是观测方向编号 |
| `license.json` | className 和 allowedProjects 标注图片可以交付的用途与项目 |
| `delivery.json` | order 引用委托，captures 是领取者实际收到的影像行号。 |
| `booking.json` | passRef 是合作方机会，order、tile 指预约的委托和地块，captureRef 是实际拍摄记录。 |
