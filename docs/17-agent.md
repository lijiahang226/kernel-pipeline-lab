# 17　让 Agent 辅助评审算子

选择源码中的向量步骤并打开 **Vector instructions**。点选指令，关闭后导出 **Agent brief**。摘要中的 `vector` 给出子核、循环实例、读写量、依赖前驱及附近最多 24 条记录。核对字段口径见[Vector 指令级分析](20-vector.md)。

[下载离线包](https://github.com/lijiahang226/kernel-pipeline-lab/releases/latest) · [Agent 技能](../skills/kernel-pipeline-lab/SKILL.md) · [评审](15-review.md) · [性能指标](16-performance.md)

## 从网页开始

只有 `.py` 时，先按[源码三图](18-source.md)生成静态报告。摘要中的 `sourcePlan` 记录目标预设和参数，`pythonLine` 对应原文件。在对话中说明哪些值来自实际调用，哪些只是示例。不能把逻辑槽换算成设备等待时间。

在 **Compare** 页面点选时间条后直接导出，`activeView` 为 `Compare`。以 `selectedOperation.side`、`file`、`sourceSha256`、`op` 和 `pythonLine` 确认位置，`vector` 属于同一次选择。报告主体和顶层源码摘要属于 After，差值始终为 After 减 Before。没有选中时间条时省略选中操作。其余标签显示 After。若需要讨论 Before，请返回 Compare 再导出。

1. 用 **Open** 导入一份报告。选中要讨论的 Review 发现、数据流操作、Buffer 或时间线事件。做版本对比时，先用 **Compare baseline…** 载入相同启动范围的基线。
2. 点 **Save → Agent brief**。预览 Markdown 摘要。点 **Copy brief** 粘贴到对话中，或点 **Download .md** 保存为附件。浏览器未授权剪贴板时可直接手动复制选中文字。
3. 附上具体问题。有了摘要，其他 Agent 也能分析，无需访问网页、安装项目或连接设备。

可以这样问。

> 先看我选中的读操作。两条 Vector 流水读了相交地址，哪些字节确实有机会少搬？结合最后一个读者和 UB 峰值，给一个最值得验证的建议，并标出对应行号。

在计数器页点击偏慢记录数量，再点 **Calls** 中的某个 CSV 行号。可让 Agent 核对这次调用与其余样本有哪些流水占比差异，哪些可能与算子实现有关，还缺哪些排除输入或调度差异的证据。

网页只在本机生成预览和文件，不调用模型、不上传数据，也不启动采集。摘要排除了原始源码文件、整条事件流和全量明细。它可能含选中一行的计数器、核名、条件表达式、参数、形状、行号、摘要值和基线标识。转交给外部服务前请检查内容和权限。

## 让本地 Agent 直接读报告

支持 Agent Skills 的客户端可以直接读取 [SKILL.md](../skills/kernel-pipeline-lab/SKILL.md)。对 Codex，可将整个 `skills/kernel-pipeline-lab` 目录复制到 `$CODEX_HOME/skills`，在新会话中使用 `$kernel-pipeline-lab`。安装版本若找不到源码目录，在对话中指出项目根目录，或将 `KERNEL_PIPELINE_LAB_HOME` 指向该目录。

> $kernel-pipeline-lab 用当前目录的 candidate.html 和 baseline.html 评审这次改动。先确认工作量和输入范围一致，再比较 GM 搬运、UB 峰值和依赖链。给出最重要的问题、应保留的优化和证据缺口。仅使用已有文件。

只有离线网页时，直接使用上一节的方法。源码项目内的 CLI 与网页共用分析代码。Node.js 22.18 或以上版本即可从已有报告生成摘要，下面的命令不会执行报告里的脚本。

```sh
node collector/cli.mjs brief examples/split-tone.json
node collector/cli.mjs brief report.html --out ../review/agent-brief.md
node collector/cli.mjs review candidate.json --baseline baseline.json --out ../review/comparison.html
node collector/cli.mjs brief ../review/comparison.html
```

输出目录需要存在，输出文件名需未被占用。`brief` 接收单份算子、计数器或时间线的规范 JSON 或由本工具保存的 HTML。HTML 中保存的基线、模型参数和窗口会参与分析。仅有 JSON 时按默认视图处理。导航页不包含报告数据。`review` 导出的 findings JSON 已是分析结果，可以直接交给 Agent。

## 摘要里的数字怎么核对

| 证据 | 核对位置 | 解释边界 |
| --- | --- | --- |
| `findings` 中 `focus` 为真 | **Review** 中选中的条目。操作编号从 1 开始，位置区分 Python 行号、TIR 节点与生成代码行号 | 最多保留 8 条发现，每条最多 3 个定位点。需要所有细节时用原始报告 |
| `selectedBuffer` | **Buffers** 中一个写入版本的生产者、计划中最晚读取的操作和下一次写入 | 同时最晚的读者最多列出 3 个。计划顺序无法证明设备上的真实完成时间 |
| `bufferTrial` 和 `comparison` | **Buffer rotation** 与基线差值 | 改动单个 Buffer 的模拟结果与两份实现的结构差值分别展示。两者都不能证明加速或正确性 |
| `roofline` | **Performance** 的工作量、带宽和峰值假设 | 示例参数未校准。按 block 计算的工作量不能直接套用整个 kernel 的耗时 |
| `pipesPercent` | 计数器报告的 **Utilization** 和 **Calls** | 各流水可重叠。行号从首行数据算起，只列出前 20 个入选行号，中位数覆盖全部入选有效读数 |
| `pipeline`、`runs[].pipeline` | 算子附带的设备采集或独立设备时间线。在目标窗口查看最低重叠、最大间隔占比、等待并集、最长等待、同类核差异与选中核 | 使用 ps 和百分比。分别解读 activity 与 instructions，检查覆盖和丢数。对照 `gapTransferPs` 和 `blankPs`，不要把间隔都解释成整核空闲 |
| `slowCalls`、`focusedCall` | 耗时阈值、偏慢记录数量和前 20 个偏慢行号，以及选中的单次调用 | 样本不足时阈值和计数为 null。慢调用筛选仅影响明细。仅完整指标提供 `slowMedian` 和 `otherMedian`，均为百分比 |
| `runs` | 时间线当前子核和半开窗口 | 单位随运行记录给出。未知量用 null 表示。出现 `comparisonBlockedBy` 时逐份解读 |

如果只有源码或编译产物，按[Vector 算子](13-extract.md)或[混合 TIR](14-tir.md)准备已有输入。缺少动态记录时，先分析数据依赖和存储复用，注明哪些判断还需设备证据。
