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

## 本地处置系统

`src/` 下的模型只处理合成记录与本地模拟的限制，不扫描网络、不发送任何分析流量。

- `src/validate.mjs` 校验五个来源的字段、区间与引用，拒绝格式错误。
- `src/attribute.mjs` 判定归属：观察区间 × 协议 × 两侧端点 × 映射租期 × 接入绑定租期。
  只有窗口内可能对应的设备唯一、且每条映射都有绑定可查时才给出确定来源；
  两台都可能、只能确定其中一台、或地址尚未绑定设备时保留待核查范围，
  不会把整个共享出口地址当成某台设备。
- `src/corrections.mjs` 叠加缩窄与更正：`narrow` 逐级收敛窗口，`corrected` 可用新时间界限
  或接入证据改正判断，并保留每条判断当时依据的事实。接入证据必须与绑定资料一致才被采纳。
  交集为空或不成立的更正不会清空窗口，只记为冲突等待核查。
- `src/containment.mjs` 对账处置：`requested` 待下发、`applied` 已确认、`corrected` 撤回，
  解除同样需要回执。限制只落在发出时仍能管住该设备的接入位置，设备离开后旧限制不作用于它，
  也不被同址新设备继承；已获准的健康上报列为豁免。撤回按（观察，令牌）精确进行。
- `src/engine.mjs` 汇总归属、更正历史、设备视图与总览；`at` 参数可回看任一时刻。
- `src/session.mjs` 在重复演练中提交观察、确认、更正与处置，状态可回放、可撤销。

```sh
node src/cli.mjs                      # 总览
node src/cli.mjs review               # 仍待核查的观察
node src/cli.mjs attribution o1       # 某观察的归属、待核查范围与依据
node src/cli.mjs device desk-1        # 某设备当前归属、受限范围、解除途中的旧范围
node src/cli.mjs at 31 overview       # 回看 31 时刻
```

`applied` 只表示回执，证据补齐不会自动让限制生效；归属更正与限域确认交错时，
结果只取决于各条动作的时刻与依据。`npm test` 覆盖上述判定与对账规则。

