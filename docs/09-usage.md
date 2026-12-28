# 09　使用说明

[打开英文查看器](https://lijiahang226.github.io/kernel-pipeline-lab/) · [设备流水与源码核验](10-device.md) · [数据契约](04-data.md) · [指标口径](05-analysis.md) · [交付判据](07-acceptance.md)

## 与 Agent 一起评审

选中操作或评审条目，用 **Save → Agent brief** 复制摘要或下载 Markdown。已有 HTML 可直接使用 `node collector/cli.mjs brief report.html`。详见[Agent 辅助评审](17-agent.md)。

## 查看一个算子

打开[在线查看器](https://lijiahang226.github.io/kernel-pipeline-lab/)，可从 [GitHub PR 或 commit](21-github.md) 开始，也可直接拖入本地文件。将算子清单或本工具生成的旧版算子 HTML 拖入页面。按 0 回到评审，按 1、2、3 查看三张图。按 4 进入 **Performance**。按[性能分析指南](16-performance.md)导入独立的设备计数器或调整 Roofline 参数。点 **Compare baseline…** 与另一实现对照。也可运行 `node collector/cli.mjs review operator.json`。详见[评审与基线对比](15-review.md)。

分析 Cube 和 Vector 混合算子时，先阅读[从 TIR 生成三图](14-tir.md)。使用 `tir` 处理 PrimFunc，生成的 JSON 和 HTML 均可在查看器中重开。

如需离线使用，下载 [Releases](https://github.com/lijiahang226/kernel-pipeline-lab/releases/latest) 中的 Offline 压缩包，解压后打开其中的 `index.html`。从仓库源码构建时请先执行 `npm ci` 和 `npm run build`，详见[构建步骤](../README.md#build-and-test)。`tir`、`extract` 命令和完整测试另需 Python 3.10 或更新版本。

默认展示合成的 blend 算子。拖入一份或两份源码后可看[源码三图与批量对比](18-source.md)。[Split Tone 清单](../examples/split-tone.json)可单独导入。设备报告另含活动时间和指令等待。清单说明、文件配对与 `flow` 命令见[三图联动](12-operator.md)。

## 查看一次流水

用桌面版 Chrome 或 Edge 打开 `offline.html` 或离线发布包中的 `index.html`。这个文件已包含样例、样式和分析代码，可以单独复制到离线机器。页面不需要服务、账号或 NPU。界面右上角显示当前来源，点击它能看到运行条件、记录数、覆盖状态、构建标识和告警。

1. 点 **Timeline demo** 查看 `row_gain` 合成样例。选中 B 的第二轮计算，点右下表格 Compute gaps 行中 A 的 24，选择一个空白区间，再点相邻事件。按 A 或 B 对照对应任务。
2. 切到 Load overlap，点 B 的 24 可回查对应的读入与计算。点 Record 查看原始键、时间、前驱和后继。前驱列只有一个明确前驱时可直接跳转，多条边或推断边会先打开明细。
3. 点 Window，填入 24 和 60，点 Apply。两版 Active compute 分别为 24 和 36，Load overlap 分别为 0 和 24。窗口左闭右开，图和统计按窗口裁剪，事件表仍显示原始起止。Reset 恢复各自导出范围。
4. 左右键换迭代，上下键换当前表中的任务，Tab 聚焦，回车确认。超过三轮时点击轮次数字跳转。没有迭代标识时可以按轨道和事件定位。More 展开全部轨道的活动并集时长和计算占窗口的比例。
5. 点 Open → Choose files，或把文件拖入页面。支持一个单版或双版 0.1 包、两个单版 0.1 包，或一个受支持的调度 JSON。也支持[指令与生成代码](11-instructions.md)。也可单独打开一份 [PipeTimeline 采集](10-device.md)，可同时选择配套 CSV。A、B 以文件列表的传入顺序或包内顺序为准。需要明确指定顺序时使用下方的 compare 命令。

**保存**　Save → Trace JSON 导出整个已加载的数据包，Offline HTML 保存带当前核心、窗口、选中事件和标注方式的独立报告。两者均包含窗口之外的完整数据及位置引用。保存前先检查数据范围和分享权限。打开其他文件不会覆盖原文件。重新打开 `offline.html` 或点首页的 **Open example** 可恢复内置样例。

## 导入 TileLang 循环调度

适配目标是 [TileLang](https://github.com/tile-ai/tilelang) 的 Python 循环求解器在 `verbose=True` 下输出的 `schedule_info.json`。使用实际求解调用的 JSON，确认版本和目标循环。文件本身没有提交号，适配器只能核对字段和约束。不要把其他来源的文件改名导入。常规编译未必生成这个文件。

选择上述 JSON 后，按真实输入填写工作负载、循环次数、构建、固定条件、变化参数和取值。可参照[元数据示例](../examples/plan-meta.json)。仅在所有任务每轮都执行且轮数明确时勾选确认项。任务角色按原始任务编号顺序填写，例如 `load, compute, store`。不确定时留空，查看器使用任务编号，不推断读入或计算。

| 信息 | 本版的处理 |
| --- | --- |
| 任务时序 | `start_times[t] + i × minimal_II` 加上 `latencies[t]` 得到区间终点。保留初始偏移，阶段不再叠加。每个任务自己的 `iis[t]` 不作为循环间隔 |
| 任务引用 | `t1.stage1.i0` 指原任务 1、相对发射阶段 1、逻辑迭代 0。手动阶段另附 `manualN`。事件表轮次从 1 开始 |
| 资源归属 | 已知单一资源位映射为对应流水，复合资源保留掩码。`loop` 表示逻辑循环，不能推导真实核、物理槽位或源码位置 |
| 数据依赖 | 非负距离 d 连接 i 与 i+d。延迟达到生产者时长时记录 ready，较短约束只保留发射先后 order。模型的 ready 仅说明约束关系 |
| 缺失信息 | 负距离涉及缓冲区版本，保留缺失告警。寄存器、互斥与存储约束不生成确定前驱。完整覆盖只针对已确认展开的任务区间，不承诺依赖完整 |

## 命令行

在项目根目录用 Node.js 22.18 及以上版本运行。已在 Node.js 24 上验证。查看和转换使用同一份 TypeScript 校验代码，首次使用先执行 `npm ci` 安装锁定依赖。

```sh
node collector/cli.mjs check examples/input-slots.json
node collector/cli.mjs inspect examples/input-slots.json
node collector/cli.mjs example --out example-copy.json
```

如果有两份固定循环计划，分别准备与各自文件配套的元数据。更换下列输入文件名，按实际变化参数设置 `--vary`。

```sh
node collector/cli.mjs export auto/schedule_info.json --meta auto-meta.json --out auto.json
node collector/cli.mjs export manual/schedule_info.json --meta manual-meta.json --out manual.json
node collector/cli.mjs compare auto.json manual.json --vary stage_policy --out pair.json
```

运行 `inspect` 可查看核组、单位、来源、覆盖情况和逐核指标。`null` 表示无法计算。写出时要求目标不存在，文件系统需支持同目录硬链接。退出码 0 表示成功，2 表示命令或格式错误，3 表示证据不足、依赖冲突或不可比，4 表示文件操作错误。受限数据可单独打开查看，命令行不会为不可比条件写出正式比较包。

## 文件限制与可信范围

- 通用事件包和调度文件只接受 UTF-8 JSON。时间等整数字段采用十进制整数写法，最大为 `2^53−1`，禁止重复键。浏览器一次选择的文件总计不超过 64 MiB。每次运行最多显示 1024 个核心、每个核心 128 个轨道。调度展开上限是 25 万事件、50 万条边，仍受字节预算约束。
- 结构、版本或工作负载不匹配时拒绝导入。单包内某次运行有重复 ID、悬空边、错误时间或越界轮次，页面会隔离该运行并提示。明确因果环或时间冲突会停用关联边。推断边只供查看。
- 统计按所选子核和窗口计算。`load`、`compute`、`store` 是识别的语义角色，其他值按原名保留。缺轨、无分母等结果显示为短横线。分组显示时柱高反映该时间桶内的发起数量，点击列出原始事件。可缩小 Window 进一步查看，统计始终使用原始区间。
- 输入身份不同的文件需要分开查看。来源、粒度、导出工具、时钟、核心、窗口、固定条件或覆盖不匹配时关闭差值。不同来源和时钟分轴显示。通用事件包的摘要和行号来自导出方。对已有直接位置，可在 Record 中手动选择描述文件和源码核对。
- 设备入口支持已核对的 PipeTimeline、InstrTimeline 文件结构和相应的规范化设备包。无法直接读取采集目录、私有二进制、汇总计数器或普通 profiler CSV。模拟数据和模型计划不能给出设备加速比。

## 本地开发

```sh
npm ci --ignore-scripts
npm run build
npm test
```

构建会校验类型，再将 [页面](../viewer/shell.html)、[样式](../viewer/style.css)、[交互](../viewer/app.ts)、交换格式和样例打包到根目录的 `offline.html`，然后加入 [GitHub 导入](../viewer/github-pane.ts)和[链接分享](../viewer/share.ts)生成 `index.html`。请修改源文件并重新构建。设计目录中的 HTML 继续作为视觉基线。单元测试覆盖 [解析与索引](../viewer/trace.ts)、[区间算法](../viewer/analysis.ts)、[计划适配](../collector/schedule.ts)、[流水导入](../collector/pipe.ts)和[源码核验](../viewer/source.ts)。
