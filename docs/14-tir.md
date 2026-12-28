# 14　从 TIR 生成 Cube 和 Vector 混合流水图

[使用说明](09-usage.md) · [单核源码提取](13-extract.md) · [报告格式](../spec/tir.schema.json)

## 导出一次编译的输入

在可信的 TileLang 构建环境中，取实际传给 `tilelang.compile` 的 `tirx.PrimFunc`。序列化时要保留 `tl.tileop.ascend_copy`、`tl.tileop.gemm` 和 `SIMD_VF`。如果需要核对矩阵指令和同步位置，再从同一次编译返回的内核对象取生成代码。

```python
from pathlib import Path
import tvm

Path("kernel.tir.json").write_text(tvm.ir.save_json(prim_func), encoding="utf-8")
Path("tl_kernel.asc").write_text(compiled.get_kernel_source(), encoding="utf-8")
```

`tir` 命令读取 TVM 的索引式 JSON 节点表。`prim_func.script()` 文本、IRModule、后端二进制、旧式 TVM 节点表与普通 Python 文件不能直接代替这份输入。仅有 Python 源码和生成代码的 Vector 算子可以使用 [extract](13-extract.md)。

创建 `launch.json`，填入路径选择和形状计算实际使用的整数变量与一维控制数组。名称必须与 TIR 相同。下面用一个合成的分区混合任务示意格式。共 5 行，前 2 行和后 3 行各为一区。请按自己的 TIR 改键名和值。

```json
{
  "rows": 5,
  "bounds": [0, 2, 5],
  "enabled": [1, 0]
}
```

输入只包含路径所需的值，不需要权重、缓存内容或完整张量。固定形状且无外部控制量时使用 `{}`。参数缺失、名称拼错、访问越界、假设不成立或当前路径未用到传入的键时，命令会停止。控制量取自真实启动参数还是来自假设，需要在 `--origin` 标清。

## 生成与复核

在项目根目录运行。需要 Node.js 22.18+ 和 Python 3.10+，离线解析端只使用 Python 标准库。HTML 导出依赖构建后的 `index.html`。

```sh
npm ci
npm run build
node collector/cli.mjs tir kernel.tir.json --inputs launch.json --block 0 --generated tl_kernel.asc --origin "Synthetic partition example" --out mixed.html
node collector/cli.mjs tir kernel.tir.json --inputs launch.json --block 0 --out mixed.json
node collector/cli.mjs inspect mixed.json
```

`--block` 从 0 开始，默认取 0。更换 block 或控制输入时换一个输出名，现有文件不会被覆盖。`--revision` 可记录源码提交。`--generated` 可选，不提供时没有生成代码行号和 **Sync sites**。把 `mixed.json` 拖入查看器可重新计算三张图。原始 TIR 先经过命令行解析。

## 读图顺序

1. **Dataflow** 展示选中操作上下游各两跳。点节点、用下拉框或左右键切换，按 1、2、3 切换视图。查看 TIR 节点编号、源码行、迭代路径、读写对象及双向传递。GM 流量按当前 block 的请求字节统计。双目标传递只计一次，普通 Vector DMA 合计两核请求。**Shared reads** 指同一搬运中两个 Vector 的多维输入切片交集。**Repeated reads** 还会列出同一 GM 对象在两次写入之间完全相同的读切片。它们不能直接换算成可节省的时间或 HBM 实际流量。
2. **Buffers** 根据存储指针标识分配对象。每次写入创建一个版本，刻度是读操作，原地更新把同一格分开画。点击条带可跳转到生产者、读者和下一次写入。UB 按一个 Vector 统计，L1、L0A、L0B、L0C 按一个 Cube 分开统计。峰值按逻辑槽去重，同一分配的两个版本只占一份空间。部分写入保守保留旧值依赖。图中没有物理地址、对齐、隐式编译器临时量或 DMA 完成时间，不能仅凭条带空隙证明复用安全。
3. **Pipeline → Plan** 以同一引擎顺序、生产者到读者、覆盖前所有读者和前一写入为约束。同名 GM 写入保守排序。每个操作占一个逻辑槽，槽号从 0 开始，框内数字为操作编号。两个 Vector 的同一操作合并显示。**Same slot** 是可尝试重叠的操作。编译器可能重排操作并引入额外同步。
4. **Sync sites** 按事件号列出生成代码中的静态 `asc_sync_intra_arrive/wait` 行，包含未走到的分支。**MMAD sites** 只筛选形状和累加模式相同的指令。同名内核、相同尺寸和事件号都不能证明具体动态配对。不可据此删除等待。

有同名内核的 PipeTimeline 时可追加 `--activity activity.json`。请先用 [pipe 命令](10-device.md) 搭配 `OpBasicInfo.csv` 转换，或直接向 `tir` 传入 `--activity trace.json --info OpBasicInfo.csv`，按需加 `--log`、`--artifact`。**Activity** 在原始采集时间轴上按物理 core 分开显示记录到的子核。它不把逻辑 block 编号当作物理 core，也不把时间空白归因为等待。提供同名证据时仍要自行核对构建及启动输入。

## 当前边界

- 输入面向 Ascend TIRX 的索引式 JSON 节点表。支持 `blockIdx.x`、一或两个 `cthread`、整数表达式、有界串行和展开循环、可求值分支、显式 L0 GEMM、双向双目标传递和使用 `tl.access_ptr` 的 SIMD 作用域。寄存器内循环按作用域聚合。不同子核之间的任意分支分歧、隐式矩阵分块及复杂别名均超出本版范围。
- 解析器不导入算子或执行输入代码。最大 TIR 16 MiB、控制输入 1 MiB、生成代码 8 MiB、节点 25 万，每个 block 最多 512 个展开操作。长序列先选代表性输入，不能把短路径报告外推为完整执行。
- 报告携带 TIR、启动参数文件和可选生成代码的 SHA-256。报告包含操作名、行号、路径及区域摘要，导入设备活动后也会保留设备记录。对外分享之前检查这些信息。
