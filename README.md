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
