# 11　从实测指令回到生成代码

[打开英文查看器](https://lijiahang226.github.io/kernel-pipeline-lab/) · [流水活动](10-device.md) · [指令包结构](../spec/instr.schema.json) · [验收范围](07-acceptance.md)

## 查看一份已有的采集

在 **Open → Choose files** 里选择原始 InstrTimeline `trace.json`，也可同时选同次执行的 `OpBasicInfo.csv` 和完整的控制台日志 `.log` 或 `.out`。建议三者一起导入。也可直接打开 CLI 保存的单个指令 JSON。

1. 检查右上角是否显示 **Device · InstrTimeline**。顶部提示 **Partial capture** 表示采集器报告丢数。**Coverage unknown** 表示无法证明采集完整。点击右上角可检查摘要、映射数量和未计入指令的 Warp 条目数。
2. 选择子核，点一条指令。**Same PC** 会列出当前窗口内同一子核、相同指令名和相同程序地址的记录，时间轴用轮廓标记重复出现的位置。编号按首次出现分配，只在当前文件内有效。相同地址可以在循环中重复执行，不能直接当作迭代号。
3. 观察 Events 里记录的指令及持续时间。按 **Z** 放大，**0** 恢复。点击 `traceEvents[i]` 可以回查从零开始的原始序号。Observed activity 按选中子核取区间并集，包含同步指令。最后一行统计窗口内同名指令，允许包含不同地址。
4. 如果显示 `tl_kernel.asc #行号`，点击查看生成代码位置。含产物和代码摘要的包允许选择本地文件，点击 **Check and show line** 后检查高亮行。查看器在本次打开期间记住已核验文件，切换采集后需要重选。缺少摘要时仍能看到已有的行号。

## 准备可核验的文件

在授权的设备环境中使用已有的 TileLang 程序。保留实际编译配置、输入、参考输出和日志。在本次核对的环境中，`tilelang.compile` 可传 `compile_flags=["-g"]`，用 `kernel.get_kernel_source()` 保存同次生成代码，避免日后重新生成的文件与产物错配。先确认目标 kernel 名称与执行结果。

[msOpProf 使用指南](https://www.hiascend.com/en-sg/document/detail/en/CANNCommunityEdition/920/devaids/optool/docs/en/user_guide/msopprof_user_guide.md)区分 PipeTimeline 与 InstrTimeline，二者需要分开采集。以下命令使用示意选项，执行前按本机 `msprof op --help` 核对支持范围。示例中的文件和算子名需要换成实际值。应用重放会重复执行程序，要求输入、状态和输出路径可重复使用。

```sh
msprof op --kernel-name=example_kernel --aic-metrics=InstrTimeline \
  --instr-timeline-pipe='cube|vector' --launch-count=1 --warm-up=0 \
  --replay-mode=application --output=./capture python example.py > capture.log 2>&1
```

此处的采集用于检查事件与代码位置，不能用于推断无插桩性能。收集其他流水应修改管线选择，保留各自的独立记录。不同次运行的轨道不能拼在同一时钟上。

在项目根目录用 Node.js 转换。下方 `../run` 代表存放同次采集文件的本地目录，可按实际位置替换。`dump/aicore_binary.o` 对应采集工具留存的目标产物。

```sh
node collector/cli.mjs instr ../run/trace.json --info ../run/OpBasicInfo.csv \
  --log ../run/capture.log --artifact ../run/dump/aicore_binary.o \
  --source ../run/tl_kernel.asc --out ../run/instructions.json
node collector/cli.mjs inspect ../run/instructions.json
node collector/cli.mjs check ../run/instructions.json
```

- `instr` 和 `pipe` 分别接受指令和流水活动，文件类型不匹配时拒绝转换。`--info` 与 `--artifact` 可选。`--source` 仅适用于含明确行号的指令输入，同时需要 `--artifact`。代码采用 UTF-8，最大 8 MiB。转换程序不会执行产物或代码。
- `--log` 需要 `--info`，日志最大 4 MiB。只接受一组摘要信息。核对算子名、任务时长、设备号及 PID。应用重放可能使 CSV 的 PID 为 `NA`、日志对应项为空。日志检测到丢数时整体降级为 partial，未发现告警也只保留 unknown。PID 为空时配对依据更少，应特别检查文件来源。
- `check` 对部分覆盖和覆盖未知均返回 3。图中的空白不能认定为空泡，SET、WAIT、GET 和 RLS 等同步或资源操作也不能算作矩阵运算。重复采集可以核对计数，不能用一次采集填补另一次的缺口。

## 证据边界

解析器识别 schemaVersion 1 下含 `args.pc_addr` 和 `args.code` 的完整时长事件。时间换算沿用[流水输入规则](10-device.md)。对同一条记录，仅当调试栈里有唯一、可识别的 `tl_kernel.asc` 行时才保留该行。它指向生成的 Ascend C 代码，无法据此确定原始 Python DSL 行号。Warp 活动和排序元数据仅计入排除条目数，其他未知结构会报错。

本地文件核验检查所选代码是否与转换时提供的文件逐字节一致。产物、生成文件和采集之间的关联由提供者确认。调试信息准确性需要另用同次产物和起始地址复核，例如通过 `llvm-symbolizer` 查询相对地址。

保存的 JSON 与 HTML 保留全部指令区间、算子名、局部位置编号、行号和输入文件摘要，省去原始地址、调试路径、日志和源码正文。窗口外的其他事件也会一并导出。分享前检查数据授权。
