# 12　从一次输入搬运追到最后一次读

[查看器](https://lijiahang226.github.io/kernel-pipeline-lab/) · [源码](../examples/split_tone.py) · [手写编译格式示例](../examples/split_tone.asc) · [操作清单](../examples/split-tone.json)

## Split Tone

把 `split-tone.json` 拖入查看器。这个原创合成算例有 8 个独立任务，每个任务处理 5 行像素，每行 64 个 FP32 元素。每个任务开始时读取两组系数。每行读取一次像素，分别做乘法和加法，再写出两行结果。所有数字都来自静态解析与逻辑排程，没有真机采集。

1. 在 **Dataflow** 选第一行的 **Load Pixels**。沿两条读边找到 **Scale row** 和 **Shift row**。两者读同一版本的 `samples`，只有一次 GM 搬入。每行 256 B，每个任务搬入 `(2 + 5) × 256 = 1792 B`，写回 `5 × 2 × 256 = 2560 B`。若每行都重读两组系数，每任务会多请求 2048 B，8 个任务共多 16 KiB。
2. 在 **Buffers** 检查 `samples` 的第一版。等两个读者都完成，下一行才可覆盖同一槽。五块 UB 各 256 B，总声明量为 1280 B。分配来自手写地址示例，源码单独分析时没有物理地址证据。
3. 在 **Pipeline** 看从 0 起算的逻辑槽。第 2 槽搬入像素，第 3、4 槽分别计算。第 5 槽才可复用输入。整条路径占 23 槽。给 `scaled` 增加一槽的试算多用 256 B，逻辑计划降到 19 槽。这个差值不能换算成实测提速。

## 复核输入

在项目根目录运行以下命令，输出文件名必须未被占用。

```sh
node collector/cli.mjs inspect examples/split-tone.json
node collector/cli.mjs flow examples/split-tone.json --source examples/split_tone.py --out split-tone.html
node collector/cli.mjs review examples/split-tone.json
```

`--source` 校验文件原始字节，包括换行符。也可单独拖入 `split_tone.py`，使用默认输入查看 27 个展开操作并下钻向量指令。用[自动提取](13-extract.md)重新生成清单时，配套的 `.asc` 仅模拟解析器接受的文本结构。它没有经过编译，不用作设备证据。

### 清单如何编写

符合[自动提取范围](13-extract.md)的算子可以用 `extract` 直接生成。下面介绍手工标注方式。工具自动展开操作、连接读写、计算生命周期和重叠。换一份源码、形状或编译器后，先复核分支、行号、偏移和摘要。

- `revision`、`file`、`sha256` 和 `generated` 固定提交、Python 文件及其 SHA-256、生成代码 SHA-256。`rows` 表示单任务行数，`tasks` 表示相同任务数。尾任务不同则分开描述。
- `buffers` 按 UB 物理分配填写字节偏移和长度。别名与子视图合并到同一项，在 `note` 记录范围。当前不接受不同分配的区间交叠。
- `steps` 按生成代码顺序声明。`once` 取 1 表示任务开头执行一次，余下每行重复。`python` 和 `line` 分别指 Python 与生成代码。每个缓冲在其作用域内一个生产者，后继通过 `reads`、`writes` 和 `after` 声明读写及控制依赖。`x` 为从 0 开始的列，边从左到右，同列 `y` 至少相隔 2。
- 搬运声明 `region` 和 `bytes`。每行重用同一个模板时默认地址随行推进。只有同一任务或同一行中指向相同字节范围的多条读才共用一个键。重复只是审查线索。
- `guards` 指定生成代码的源端、目标和行号。`ready` 标记数据就绪，`reuse` 标记上行读完后再写，`order` 表示额外顺序约束，`drain` 的目标固定为 `exit`。说明文字由作者核对。计划按同流水顺序、生产者、前一次使用者、控制条件和守卫取最早可发起的逻辑步。
