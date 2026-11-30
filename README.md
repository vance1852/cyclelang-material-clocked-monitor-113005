# 拆解试验的带观测水位时序语言与双端部署

拆解演示的本地验证条件：给定规程与合成台架消息，判定每台次“哪段已满足、哪次为
确知缺失、哪些规则只因还有未完证据而等”，并可提交可重演最终告警、生成编译放置计划。

fixtures/program.txt 保存源声明或示例规程。fixtures/records.json 保存与之对应的合成工位或业务记录。

## 规程语言

```
for depart(box) from table:
  require empty(box) from clamp within 2..5;
for seal(box) from audit:
  require scan(box) from table before 3;
```

- `for <kind>(<bind,...>) from <device>:` 定义触发。每行的 `for` 可有绑定标识列表；
  `require` 引用的标识都必须出现在该列表内（可跨台次关联，例如 `for depart(a, b)`）。
- 存在窗：`within lo..hi`（闭合区间）、`before d`（相对触发、右开）、
  `until t`（绝对右开截止）。
- `duplicates absorb|alert|from <port>;` 规定同一绑定值重复触发的责任：
  吞掉、单独报告、或归责某端口。不同绑定值互不重复。
- **设备模板**：`addStationType(rules, {station, type})` 在设备类型定型后，把每条指向
  该类型的 `require` 在同一存在窗内复制一条对新站的观察。

## 语义

- **观测水位**：每台设备独立。`watermark=t` 承诺严格小于 `t` 的事件已完整。
- **没看见**：未观察到所需事件时，只有当事后确证窗内无事件才能判缺失——
  即水位覆盖到窗上界（开区间到 `hi-1`，闭区间到 `hi`）。
- **观察端承诺**：`commitCoverage(device, c)` 表示该端承诺覆盖到 `c`（含）。带截止的
  “没看见”只有在观察端覆盖该时段后才成立。仅凭低水位不能宣告缺失。
- **快端不代慢端**：义务所需设备的水位各自独立；一个高水位不能代替另一个低水位封窗。
- **数据不完整**：已过截止但仍可能缺源证据时，报告独立的 `dataIncomplete`，而不是缺失。

## 双端与保留

- `edge`：只提交最终告警（`finalize`），不可预览/撤销（`canRevise=false`）。
- `desk`：保存可撤销预览（`preview`/`revoke`，`canRevise=true`），并保留证据。
- 只有尚未闭合且未来仍可能需要的义务影响保留；已满足/确知缺失义务不贡献保留。
- 两个监视器可共享同一底层账本（`Monitor.shared`），保留按各自规则独立计算。

## 编译放置（`compile`）

在本地保存候选，或把尚未确定的部分移到能保留证据的接收端，须同时满足：

1. **含义**：迁移携带证据快照，`verifyPlan` 在快照上复算得到同一状态。
2. **最迟告知时限**：来不及在截止前迁走的义务留本地；截止晚于 `informBy` 报违规。
3. **留存限制**：本地未闭合义务不超过 `retentionLimit`，超出部分迁往远端。

## 运行

`openRun` 吸收迟来事件、源水位跃迁与已显示告警回读；`byBox()` 按台次给出已满足/
确知缺失/等待未完证据/数据不完整/重复触发。`commit()` 产出带脚本指纹与时序的最终
凭证，`replayCertificate` 可按所用脚本和时序重演。

```
node monitor.mjs inspect [资料目录]   摘要
node monitor.mjs run     [资料目录]   按台次报告
node monitor.mjs commit  [资料目录]   提交确知缺失，输出可重演凭证
node monitor.mjs replay  <凭证文件>   重演凭证
node monitor.mjs plan    [资料目录]   编译放置计划及含义校验
```

## 交换与资料

fixtures/wire.json 含两次 TCP 连接的分片，十六进制内容拼接后为 UTF-8 的换行分隔 JSON。
测试只用回环地址重新传送字节。`channel` 标明记录种类，`session` 是来源局部键，`record`
为原记录。分片边界没有消息含义（消息仅由换行界定，可能跨分片）。

使用 Node.js 24.22.2 和标准库。运行 `node --test` 核对输入、时序、双端与回环通信；
`input.mjs` 为读取入口，接受同结构资料目录。`manifest.json` 保存规程和记录原件的
SHA-256。
