# 10　查看设备流水与核验源码

[打开英文查看器](https://lijiahang226.github.io/kernel-pipeline-lab/) · [常用操作](09-usage.md) · [验收范围](07-acceptance.md)

本文说明 PipeTimeline 的活动区间。含程序地址的指令记录请参阅[指令与生成代码](11-instructions.md)。两种模式均可在选择原始 JSON 和 CSV 时加选同次 .log 或 .out 控制台日志。检测到明确丢数时会显示 Partial capture。

## 从一份采集开始

1. 在本地找到同一次算子执行的 PipeTimeline `trace.json` 和可选的 `OpBasicInfo.csv`。点击 **Open → Choose files** 同时选择它们，或一起拖进页面。只有 JSON 也可查看。导入时先检查右上角的 Device · PipeTimeline、记录总数和文件摘要。
2. 在下拉框中选择一个子核。时间轴把同一核号下有记录的 Cube、Vector 0 和 Vector 1 对齐。点色条或下方 Events 表的行，按 **Z** 放大邻域，按 **0** 恢复全程。左右键换子核，上下键换事件。密集区域可用 Browse 查看原始记录。
3. 打开 **MTE2 overlap**。斜纹标出所选子核内已记录的 MTE2 与计算活动同时发生的区间。在 Observed activity 表中点击有重叠的行，查看每个区间涉及的事件。通过 `traceEvents[i]` 回查原文件，`i` 从 0 开始。
4. 用 **Window** 输入纳秒范围，最多三位小数。统计只用窗口内的区间，Events 保留事件原始边界。**Save → Trace JSON** 保存[规范化设备包](../spec/pipe.schema.json)，**Offline HTML** 另保留所选子核、事件、窗口与标注方式。

两种导出都会包含所有子核和窗口外的活动、文件摘要以及已导入的算子名。分享前检查这些信息的授权范围。浏览器不上传文件，原始采集、二进制和真实报告都应保存在项目以外。

## 单次执行内部的流水

打开设备时间线后，**Recorded pipeline** 跨当前窗口中的所有采样子核统计。切换子核只改变下方时间线，修改 **Window** 会重新裁剪所有子核的区间。带设备记录的算子报告在 **Review** 和 **Performance** 展示完整采集。这里的记录覆盖采样子核，与静态图选中的逻辑 block 没有直接对应关系。

| 指标 | 算法 | 默认橙色提示 |
| --- | --- | --- |
| Lowest transfer overlap | 同一子核上 GM 搬运与计算的交集时长除以搬运时长，显示最小值。搬运取 MTE2 和 MTE3 的并集。明细另列交集占计算时长的比例 | 低于 30% |
| Largest compute gap share | 合并相交或相邻的计算区间，统计首段开始至末段结束之间的间隔次数、总时长和最长一次。显示间隔总时长占该跨度的最大比例 | 至少 20% |
| Most time in WAIT | 每个子核单独合并 `WAIT_*` 指令区间，取合计最长的子核。占比分母为有时长依据的采集窗口，缺失时只显示已记录时长 | 至少 20% |
| Largest core time spread | Cube、Vector 0、Vector 1 分组。各组内用计算时长最大值减最小值，再除以最大值，显示组间最大比例。每组至少需要两个有计算记录的子核 | 至少 25% |

阈值是浏览数据的参考值，按原始精度判断，与调用次数或 P95 无关。工作分配、尾块、访存方式和缺失记录都会影响数值。计算时长是负载的代理量，不能替代实际分配的工作量。没有读数的子核不补零。两条流水都有记录且没有交集时才显示 0% 重叠。

在明细中点击子核名或最长间隔，可回到时间线。橙色斜纹标记计算间隔。**GM in gaps** 表示间隔内仍有 GM 搬运的时长。**Blank in gaps** 表示该子核在间隔内没有任何流水记录的时长，排除 MARK。其余时间可能有标量或同步等活动。缺少记录不能证明硬件空闲。下方 **MTE2 overlap** 只统计读搬运，口径比顶部的 GM 重叠更窄。

如果报告附带两次独立采集，页面使用 PipeTimeline 统计重叠、间隔和负载，用 InstrTimeline 统计等待。不要把两次采集的时间戳对齐。只有 InstrTimeline 时，计算仅认 MMAD、VF 和 VF_SIMT，搬运只认已识别的 GM 读写指令。没有等待记录和实际等待为零含义不同。指令采集不完整时，等待时长仅反映已记录的部分。

## 解释图上的数字

| 字段 | 口径 |
| --- | --- |
| Active | 每条流水在当前窗口内的区间并集长度。重复或交叠部分只算一次 |
| Any pipe | 对当前子核全部已记录流水再取并集。SCALAR 上的 `MarkStamp` 数字标记单列为 MARK，排除在活动统计之外 |
| MTE2 overlap | 先分别合并 MTE2 和 CUBE 或 VECTOR 活动，再取交集。Events 列在这一行表示交集区间数。它无法说明哪次搬运供给了哪次计算 |
| Coverage unknown | 缺少完整性或丢数证明。空白不能认定为空泡，不能据此推断实际利用率、依赖、循环轮次、A/B 差值或加速比 |

同一横坐标方便对照并行活动。统计不会叠加同组子核的用时，也不会推测未出现的子核。表格中的短横线表示证据不足或无适用项。

## 通过命令行转换

在项目根目录运行，输出文件名需要尚未存在。以下路径均为示意，实际采集及结果建议放在独立的本地目录。

```sh
node collector/cli.mjs inspect ../capture/trace.json
node collector/cli.mjs pipe ../capture/trace.json --info ../capture/OpBasicInfo.csv --artifact ../capture/main.so --out ../capture/pipe.json
node collector/cli.mjs inspect ../capture/pipe.json
node collector/cli.mjs check ../capture/pipe.json
```

`--info` 和 `--artifact` 均可省略。前者补充算子名和任务时长。后者只读取文件计算 SHA-256，不执行二进制。文件配对由使用者保证，时长检查和摘要本身无法证明它们来自同一次运行。`inspect` 按皮秒输出逐子核活动，`check` 对覆盖未知或有丢数的采集返回 3 和 Q01，`compare` 仅接受原有的 0.1 事件包。

## 输入范围

本版按已核对的 [msOpProf](https://www.hiascend.com/en-sg/document/detail/en/mindstudio/2620/optools/Operatordevelopmenttools/docs/en/user_guide/msopprof_user_guide.md) PipeTimeline 导出结构识别。工具版本号、文件名和芯片型号不能单独证明格式兼容。普通 Chrome trace、计数器表和二进制采集目录均不在这个入口的支持范围内。

- UTF-8 JSON 顶层只含 `schemaVersion` 为 1、`profilingType` 为 `op`、`displayTimeUnit` 为 `ns` 和非空的 `traceEvents`。每个事件要求 `ph` 为 `X`，`pid` 形如 `core0.cubecore`、`core0.veccore0` 或 `core0.veccore1`。`tid` 支持 MTE1、MTE2、MTE3、CUBE、VECTOR、SCALAR 和 FIXP。`name` 与流水同名，或为 SCALAR 上的数字标记。允许附加 `cname` 字符串。另行识别的 Warp 区间及排序元数据仅作排除计数，保留主记录原始序号。
- 按 [Chrome trace 时间戳约定](https://chromium.googlesource.com/devtools/devtools-frontend/%2B/b88894b14f63f84c460f66cff8918b2b4d079eae/front_end/models/trace/types/TraceEvents.ts)，`ts` 与 `dur` 的数值以微秒计。原始十进制数先相加得到终点，再分别把起点、终点四舍五入到整数皮秒，保留原始时间原点。舍入后区间为空或超出安全整数范围会拒绝导入。界面以纳秒显示，保存精度不代表设备采样精度。
- 可选 CSV 限 64 KiB，由一行表头和一行无引号数据组成，必须有 `Op Name` 和 `Task Duration(us)`。原始区间超出任务时长时拒绝配对。省略 CSV 时窗口从零到最后一个事件终点。
- 浏览器所选文件合计最多 64 MiB。CLI 单文件上限 64 MiB。每份采集最多 50 万条记录、1024 个子核。未知字段或格式会触发错误，转换器不跳过未识别事件。

## 核验已有的直接行号

这项操作适用于[通用事件包](../spec/trace.schema.json)中已有 `location.basis = direct` 的记录。只含流水活动的 PipeTimeline 没有直接行号。查看器不会从时间、指令顺序或同名文件猜测代码位置。

在 Record 详情中选择 **Build descriptor (.json)** 和 **Source file**，点击 **Check and show line**。构建描述文件应由可信的构建或采集流程提供。以下是[描述文件格式](../spec/source.schema.json)示例，重复字符只是摘要占位值。

```json
{
  "format": "kernel-pipeline/source-0.1",
  "build": "example-build",
  "artifactSha256": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
  "sourceSha256": "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
  "module": "example-module",
  "level": "ir",
  "fileSha256": "cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc"
}
```

`build`、产物摘要 `artifactSha256`、采集输入摘要 `sourceSha256` 须与运行记录一致。`module` 和 `level` 须与该事件位置一致，层级可为 `ir`、`generated` 或 `dsl`。`fileSha256` 对所选代码文件的原始字节计算，换行变化也会改变摘要。

描述文件上限 64 KiB，UTF-8 代码上限 8 MiB。查看器只展示目标行及上下文，行号从 1 开始。候选位置、摘要不匹配或越界时不显示代码。核验只能确认输入相互一致，无法证明描述文件的来源或映射本身的准确性。查看器不会执行代码，保存的报告也不会包含本地代码正文。
