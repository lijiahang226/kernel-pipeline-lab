# 16　性能上限、利用率与瓶颈排查

[下载离线包](https://github.com/lijiahang226/kernel-pipeline-lab/releases/latest) · [算子评审](15-review.md) · [TIR 导出](14-tir.md)

## 先确定问题和证据范围

| 想回答的问题 | 从哪里开始 | 能得到的结果 |
| --- | --- | --- |
| 降低搬运量值得优先尝试吗 | 打开算子报告，按 4 进入 **Performance** | 同一逻辑 block 或任务的 GM 请求量、已计入的计算量、Roofline 和各资源耗时下限 |
| 哪些子核上能看到运算 | 打开已经关联 PipeTimeline 和任务时长的算子报告 | 每个子核的记录区间占比。点条形图回到 **Pipeline → Activity** |
| 实机上哪条流水最忙 | 用 **Open** 导入 `kernel_details.csv` 和同次采集的 `profiler_info.json` | 分别查看 Cube、Vector 的流水计数器中位数、范围和逐次值 |
| 实测吞吐距离预期上限多远 | 在计数器报告的 **Roofline** 补充每次调用的总工作量和匹配的设备参数 | 已计工作量除以耗时中位数，以及该速率占模型上限的比例 |

数字键 0 返回 **Review**。直接双击 **Save → Offline HTML** 导出的文件可恢复页面与最后一次有效的模型参数。用 **Open** 导入旧版 HTML 会提取算子或计数器数据并重新分析。Trace JSON 保留输入数据，完整 HTML 保存模型设置。公开源码的分析链接也会保存已设置的 Roofline 参数和手填工作量。

## 读取 Roofline

**Performance → Roofline** 提供与[源码估算](19-estimate.md#参数与假设)相同的五档昇腾 950 预设。支持的源码默认沿用 **Target chip**，其他输入可在 Roofline 页单独选择。切换预设会保留已填工作量。仍可直接修改速率。**Reset preset** 或 **Reset example** 恢复初始值并清空手填工作量。

- 整次调用使用整颗芯片的峰值。单块按一组 Cube 和参与的 Vector 核分配算力，纯向量任务按单个 Vector 核分配。带宽按全芯片组数均分。Roofline 的 GFLOP/s 和 GB/s 字段四舍五入到整数，流水估算保留完整精度。
- 预设采用 BF16/FP16 Cube 和 FP32 Vector 峰值。对其他或混合精度的 GEMM，页面提示手动填写速率。请另行核对向量工作量精度。并发度、缓存和尾块会改变实际份额。
- Roofline 只计算理想重叠下的时间下限。此处修改不影响 **Pipeline** 的效率、延迟或带宽。单个逻辑 block 的工作量不能除以整个 kernel 的执行时间。

- 混合 TIR 对路径上已合并的每次浮点 GEMM 计 `2 × M × N × K`，一次乘加计两次浮点运算。只自动统计两个输入精度一致且整段路径同精度的 bfloat16、float16、float32 或 float64。累计到已有输出不会再计一次同尺寸矩阵计算。
- GM 请求量来自图中的读写字节。重复请求仍会计入。缓存、访问粒度和额外内部流量可能使物理 HBM 流量不同。
- **Vector FLOP** 需要给出当前范围内的有效浮点运算次数。默认留空。掩码、有效元素数、循环次数和每条指令的操作数都影响该值。工具不会把 SIMD 节点数直接当作 FLOP。只有搬运量时显示搬运耗时下限，暂不绘制 Roofline。
- 计数器报告另有 **GM bytes**、**GEMM FLOP** 两个字段。这里填写一个完整调用的总量，每个入选调用应具有相同工作量。没有可靠总量时保留空白。若用物理内存流量建模，应填同一调用匹配带宽层级的实测字节。切勿按核名关联另一份 TIR。

设 `B` 为字节数，`C`、`V` 为已计 Cube、Vector FLOP，`BW` 为 GB/s，`Pc`、`Pv` 为 GFLOP/s，单位均采用十进制。模型假设资源理想重叠，未知项从本次计算中排除。

| 量 | 计算方法 |
| --- | --- |
| 强度 | `(C + V) / B`，单位 FLOP/B |
| 搬运、计算耗时下限 | `B / BW`、`C / Pc`、`V / Pv`，单位 ns |
| 总时间下限 | 三项中的最大值 `T` |
| 固定运算配比的算力平台 | `(C + V) / max(C / Pc, V / Pv) / 1000`，单位 TFLOP/s |
| 当前强度的吞吐上限 | `(C + V) / T / 1000`，单位 TFLOP/s |
| 估算达到率 | `T / 实测耗时中位数(ns)`，仅用于同口径完整调用 |

蓝点是当前强度下的模型上限。橙点需要设备耗时和手填工作量。超过上限会出现警告，请先核对精度、范围和字节口径。模型未覆盖同步、争用、指令发射限制和漏计的工作。只有 GEMM 时，页面会显示 **GEMM only**。

**Resource floors** 给出第一项与第二项持平所需的需求降幅。假设 GM 需要 100 ns，Cube 需要 80 ns，其他成本固定，则流量减少 20% 时两者持平。继续减流量也无法单独使这个模型低于 80 ns。这里的 20% 不能作为实际加速承诺。

## 查看设备计数器

1. 选择 `kernel_details.csv`，按提示从同一次采集选择 `profiler_info.json`，需要按标记筛选时再选 `trace_view.json`。也可一次拖入两份或三份文件。浏览器总计上限 64 MiB。
2. 选择 **Kernel group**。分组检查核名、设备、Stream、核类型、block 数量和可用的形状、格式等字段。输入为 N/A 时请根据工作负载记录确认，核名相同无法证明启动条件相同。
3. 仅用 CSV 和配置时，填写按升序排列的数据行号，例如 `3,8,13`。第一行数据编号为 1。留空表示该组所有记录。提供时间线时改填 **CPU marker**，可选择跳过最早的若干次匹配。工具不自行判定预热。
4. **Utilization** 显示每组的中位数及最小、最大值。**Calls** 保留每次读数和原始数据行号。破折号表示没有记录。点顶部 **Pipe counters** 查看来源摘要、采集配置和选择依据。

工具要求 `config.experimental_config` 中的 `_profiler_level` 为 Level1 或 Level2，`_aic_metrics` 为 `ACL_AICORE_PIPE_UTILIZATION`，并且入选行实际包含 MAC 或 Vector 占比。配置检查无法证明文件同源。请保留采集命令、原文件、版本与启动参数。

按标记筛选时，时间线须提供同一线程上互不重叠的 CPU 标记和精确字符串时间戳。工具在标记内查找同线程的 LaunchKernel，通过 `connection_id` 查找异步设备事件，再按核名、Stream、Task 和开始时间匹配 CSV。每个标记必须匹配一次所选设备任务。时长差应小于 1 ns，以兼容 CSV 的纳秒分辨率。任何歧义都会中止本次筛选。

## 如何排查

**Cube MAC**、**Vector** 分别展示 `aic_mac_ratio`、`aiv_vec_ratio`。两者分母对应各自引擎。`cube_utilization(%)` 作为独立导出列展示，含义请对照实际采集版本的 [CANN 流水指标说明](https://www.hiascend.com/en-sg/document/detail/en/canncommercial/850/devaids/optool/atlasopdev_16_0099.html)。不同流水可以同时工作，各百分比不能相加。

**Pipe ratios** 用青色标出每个引擎上中位数最高的正占比流水，并列时都标出。只有在所有入选调用上都有读数的流水参与比较。高占比可能来自充分利用，单凭占比不能判断存在阻塞。

### 先检查单次流水

**Pipeline evidence** 列出各指标所需的输入。整次调用的比例缺少事件顺序与子核身份。要检查持续存在的流水问题，请打开已有的[算子级设备时间线](10-device.md)，或在带设备记录的报告中查看 **Recorded pipeline**。无需多次调用或耗时波动即可分析。

### 补充检查调用间波动

展开 **Call variation** 查看分布。这里的提示只在同组调用之间比较耗时。

**Call durations** 显示耗时中位数、P95 和最大值。点击最大值旁的行号进入 **Calls** 并选中对应记录。分位数使用升序样本的零基位置 `(n − 1) × p` 做线性插值。

同组至少有 8 次调用时，页面用两个条件筛选偏慢记录。耗时须同时严格超过 `Q3 + 1.5 × (Q3 − Q1)` 和 `1.05 × 中位数`。第一个条件使用组内离散程度，第二个条件避免大量重复值或很小的抖动产生提示。点击 **How calls are flagged** 查看本组四分位数。判定使用原始精度，显示值经过舍入。

点橙色数量查看所有偏慢记录。右侧表格对照这组和其余调用的各流水中位数，差值单位为百分点。缺少部分读数的计数器仍在左侧标明样本数，不参与分组对照。**Slow calls only** 只筛选明细，顶部统计始终覆盖原始选择。点击行号后可通过 **Save → Agent brief** 保留这一行的读数。

这是一条相对本组的筛选规则。耗时稳定的低效率实现可能没有提示。输入形状、分支、预热和调度差异也可能产生慢调用。对照源码前可从下列证据开始。

| 流水 | 回到图中看什么 |
| --- | --- |
| FIXP | 累加器写回、格式转换、Cube 到 Vector 的依赖和长等待 |
| MTE2 / MTE3 | 读写粒度、重复加载、输出暂存与最后读者 |
| MAC / Vector | 分块尺寸、补齐与有效元素占比、掩码、重复计算 |
| Scalar | 迭代中的分支和地址计算 |

**Recorded activity** 只合并同一物理子核、同一流水的已记录区间，排除标记，分母取任务时长。没有时长时不计算占比，缺少对应计算流水时显示破折号。采集不完整时，空白不能证明硬件空闲。请分别用匹配输入的输出核验和未插桩计时确认改动效果。

## 命令行

在项目根目录执行。输出路径须未被占用。

```sh
node collector/cli.mjs review operator.json --performance --out performance.html
node collector/cli.mjs review operator.json --model limits.json --out findings.json
node collector/cli.mjs counters kernel_details.csv --profiler-info profiler_info.json --kernel my_kernel --rows 3,8,13 --out counters.json
node collector/cli.mjs inspect counters.json
node collector/cli.mjs counters kernel_details.csv --profiler-info profiler_info.json --kernel my_kernel --trace trace_view.json --marker my_region --skip 1 --out counters.html
```

`review` 导出的分析 JSON 在 `performance` 中包含范围、模型和各子核占比，供脚本读取。重新导入请用原始算子 JSON 或报告 HTML。`counters` 导出的 JSON 可直接导入。它仅包含所选调用的数值、分组摘要、来源摘要和选择信息。分享前检查核名、形状、标记、来源和数据权限。

示例 `limits.json` 如下。三个速率为必填正整数，上限为 10⁹。工作量字段可省略，填写时使用正的安全整数。

```json
{"cubeGflops":4000,"vectorGflops":400,"bandwidthGBs":80}
```

`review` 可补充 `vectorFlops`。`counters` 可用 `--model launch.json` 直接打开整次调用的 Roofline。此时需要 HTML 输出、三个速率、`gmBytes` 以及 `cubeFlops` 和 `vectorFlops` 中的至少一项。不要将本页的演示参数直接用作设备标称值。
