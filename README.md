# 共享出口后的流量归属与限域处置

共享出口演练材料包含分配时间、NAT 映射、接入绑定、被动流量观察及处置回执，地址和资产均为本地示例。

使用 Node.js 22.23.4。运行 `npm test` 检查资料，运行 `npm run data` 查看数据源及记录数。
`npm run data -- bindings` 只输出这个来源的记录。

## 输入资料

每个来源使用 UTF-8 NDJSON，每行一个对象。id 为源内的记录或业务标识，是否可重复由来源定义决定。多来源记录按各自时间字段解释。

- `data/bindings.ndjson`。可用字段为 `id endpoint address access since until`。地址和接入位置租用时间区间为左闭右开。
- `data/translations.ndjson`。可用字段为 `id proto onAddress onPort offAddress offPort remote since until`。on 是共享出口侧，off 是本地端。remote 是日志记的下游端点，本地及端口映射区间左闭右开。
- `data/observations.ndjson`。可用字段为 `id low high proto onAddress onPort remote flag`。low/high 是传感器能确定的观察区间，左闭右开。flag 是分析设备输出的合成原因类别。
- `data/actions.ndjson`。可用字段为 `id at observation kind access details`。kind 为 narrow、requested、applied 或 corrected，details 是处置端或核查方原始声明。
- `data/health.ndjson`。可用字段为 `id endpoint service remote`。已获准的必要运行流，限制后仍应通过。

`src/data.mjs` 提供按来源读取原始对象的入口，`data/format.json` 保存导出字段和引用的对应关系。
