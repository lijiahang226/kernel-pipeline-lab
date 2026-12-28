# 13　从 TileLang 源码与编译输出自动绘图

[查看器](https://lijiahang226.github.io/kernel-pipeline-lab/) · [三图操作](12-operator.md) · [命令行](09-usage.md) · [提取器](../collector/extract.py) · [数据格式](../spec/flow.schema.json)

## 一次生成三张图

在项目根目录运行 `extract`。需要 Node.js 22.18 或以上和 Python 3.10 或以上。Windows 使用 `python`，其他系统使用 `python3`。提取器只使用标准库，不导入待分析的算子，也不启动编译或设备任务。从源码仓库首次使用时先执行 `npm ci` 和 `npm run build`，生成 HTML 导出所需的 `index.html`。

输入为同一构建的 TileLang Python 文件、编译器生成的 Ascend C 文本及本次特化参数。编译后可从内核对象的 `get_kernel_source()` 保存 `tl_kernel.asc`。单独的设备二进制缺少这里使用的源码结构。原始源码留在本地，报告只保存分析字段、标识符、条件表达式、行号和摘要。分享前仍需审查。

下面的 [Split Tone](12-operator.md) 是专门为解析器编写的合成输入。`.asc` 是手写的编译格式片段，只用于核对提取规则。实际使用时请换成同一次构建的配套文件。

```sh
node collector/cli.mjs extract examples/split_tone.py --generated examples/split_tone.asc --origin "Synthetic split tone" --out split-tone.html
```

- `--params` 提供当前文件无法静态求出的命名整数，包括布局属性、动态形状和本次路径的标量值。常量、分配尺寸、读写、地址偏移、同步和图形布局由工具推导。
- `--active` 声明采用有效任务路径。遇到无法静态判断且没有 else 的保护条件时，按条件为真提取并在页面逐条列出。默认遇到这种条件会停止。无法确定选择哪个分支时，提供对应标量值。请核对实际输入满足假设。
- `--revision` 和 `--origin` 是可选的来源说明。文件 SHA-256 由工具计算，提交号由调用者提供。输出改为 `.json` 可以保存清单，之后由 **Open** 导入或用 `flow` 绑定其他材料。

## 加入设备时间

若已有同一运行条件的 PipeTimeline 原始导出，直接在提取命令中带上配套文件。

```sh
node collector/cli.mjs extract ../review/operator.py --generated ../review/tl_kernel.asc --activity ../review/pipe/trace.json --info ../review/pipe/OpBasicInfo.csv --log ../review/pipe/profile.log --artifact ../review/pipe/aicore_binary.o --out ../review/operator-device.html
```

已有规范化数据时，可直接传 `--activity activity.json` 和 `--instr instructions.json`，转换方法见[设备流水](10-device.md)与[指令定位](11-instructions.md)。原始活动导入会检查文件类型、内核名及可用的 Block Dim。两份采集均提供时核对二进制摘要，指令输入还要核对生成代码摘要和被排除的 VF 分支。仅有活动时间线无法验证具体分支或单个操作的源码身份。调用者还须确认形状、运行参数和构建来源一致。

**Activity** 只计算同一子核记录区间的并集和交集。**Instructions** 只在附带有效指令包时出现。如遇 `P02`，检查原始文件配对、单位与回放范围。若记录仍超出同批任务时间，保留原始材料，单独使用通过校验的活动记录。不裁掉越界指令，也不用计划时长替换设备时间。

## 如何复核结果

把输出扩展名换为 `.json`，与 [split-tone.json](../examples/split-tone.json) 对比。提取器应识别任务开头两次系数读取、每行五个操作，以及六处同步。五行展开成 27 个操作。检查 `samples` 的两个读者和下一行覆盖的顺序。核对方法见[三图操作](12-operator.md)。

## 当前支持范围

- 解析一个匹配的 `@T.prim_func` 与 `__global__ __vector__` 入口，支持直线代码或单层零起点 `T.serial` 循环，最多 16 轮。识别静态 `T.alloc_shared`、连续 GM 与 UB 搬运、SIMD 读写和单个 SIMD 块的宏调用。
- 使用生成代码的对齐搬运、显式 UB 地址、向量访存以及 notify / wait 配对。核对搬运方向、名字、长度、向量读写集合和轮换槽位。生成代码可能把取模变成按位与，按实际槽地址确认。源码行指向对应调用点，宏内部的算术合并到一个向量节点。
- 每个缓冲都需要能由搬运操作定位的基地址。`bytes` 为单槽容量，`slots` 为槽数。`updates` 保留原地更新，`protects` 标明同一同步保护的一组分配。重复读取只比较同一作用域内可识别的相同输入切片。无法区分的同名同尺寸搬运会拒绝匹配。
- 暂未覆盖任意 Python 执行、混合 Cube/Vector、通用多层调度、纯中间 UB 别名或复杂动态地址。`F07` 表示提取未能确认输入或结构，优先检查特化参数、分支和编译器输出。未支持的路径仍可使用[显式清单](12-operator.md)。
