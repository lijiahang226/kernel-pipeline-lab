# 08　示例出处、许可与发布检查

[文档目录](../README.md) · [验证计划](07-acceptance.md) · [项目许可](../LICENSE)

## 数据从哪里来

| 文件 | 设计目的 | 如何核对 |
| --- | --- | --- |
| [单槽](../examples/blend_serial.py)和[双槽](../examples/blend.py) | 逐行计算 A + 2 × B，保持读写量，改变重叠机会 | 对比相同的 rounds 和 width，见[示例与核对](18-source.md#示例与核对) |
| [Split Tone](../examples/split_tone.py) | 让一次输入搬运服务两个消费者 | 原创[手写编译格式片段](../examples/split_tone.asc)与源码配对。按[提取说明](13-extract.md)重建[清单](../examples/split-tone.json) |
| [Pack](../examples/pack.py)和[Vector](../examples/vector.py) | 分别观察局部搬运和向量指令关系 | 检查[局部区域](../tests/regions.test.mjs)和[指令测试](../tests/vector.test.mjs) |
| [槽位时间轴](../examples/input-slots.json) | 在小规模计划中手算区间并集和交集 | 对照[指标口径](05-analysis.md)与[设计稿](../design/README.md) |

这些输入均为教学和测试而独立编写。页面默认示例在构建时从 Blend 源码解析。测试中的代码片段、TIR 节点、设备记录和 GitHub 响应为合成数据。它们不代表部署中的算子、编译产物或设备实测。

[昇腾社区处理器页](https://www.hiascend.com/zh/hardware/processor)的 **获取产品资源 → 技术白皮书** 提供公开下载。950DT 和 950PR 的默认核数、峰值算力和带宽取自[华为《昇腾950 NPU架构白皮书》表 3-1，第 13–14 页](https://public-download.obs.cn-east-2.myhuaweicloud.com/ascend/%E6%98%87%E8%85%BE950%20NPU%E6%9E%B6%E6%9E%84%E7%99%BD%E7%9A%AE%E4%B9%A6.pdf#page=13)中的五个档位。其他速率、效率和成本见[模型假设](19-estimate.md#参数与假设)。芯片名称仅用于标识参数，项目独立开发。

发布前分别检查仓库、网页和离线包。芯片规格仅采用公开资料，设备编号、机器地址、实测记录和私有调参值不得用作默认设置或示例。外部分析输入和导出的报告应保存在源码目录外。

构建时检查网页和离线包中的非回环 IPv4 地址、PCI 设备地址、常见设备标识和性能采集文件名。自动检查只能识别部分格式。修改预设时，还需逐项核对公开出处、算力精度和带宽单位。分享链接默认省略自定义计时和 Roofline 设置，仍包含算子参数和芯片选择。离线报告保留当前分析设置，转发前需另外检查。

## 代码与第三方组件

本项目的原创部分采用 [Apache-2.0](../LICENSE)。第三方组件沿用各自许可。语言和调度格式参考 [TileLang](https://github.com/tile-ai/tilelang) 的公开接口。设备记录按[公开工具说明](10-device.md)和独立构造的数据解析。页面不内置算子编译器或厂商工具。

- 浏览器加载的 Python 语法解析器使用 `@lezer/python`、`@lezer/common`、`@lezer/lr` 和 `@lezer/highlight`。四个包的 MIT 许可及版权声明见[第三方声明](../THIRD_PARTY_NOTICES.txt)。[构建脚本](../build.mjs)按[锁文件](../package-lock.json)核对版本与依赖集合，在 HTML 中嵌入项目和依赖许可。离线包另外提供独立文本。
- TypeScript 和 esbuild 用于开发和构建。设计文件包含自制 SVG 和 Sketch 图层。SVG 使用 Inkscape 处理，Sketch 结构用 `@sketch-hq/sketch-file-format` 核对。仓库不分发设计软件或字体文件。
- 新增代码、设计素材和样例时记录来源、许可、改动与分发范围。请用最小合成输入复现问题，避免上传外部项目的实现、截图或报告。

## 发布前复核

1. 从干净目录运行 `npm ci` 和 `npm test`。核对合成清单可从配套文本重建，确认项目与第三方许可均随产物分发。
2. 用 `npm run site -- ../lab-site` 生成公开站点，或用 `npm run package -- ../lab-offline` 生成离线包。输出目录要在项目之外且尚未创建。按离线包中的 `manifest.json` 核对文件和摘要。仓库忽略根目录的 HTML 生成物，在线入口由 [Pages 工作流](../.github/workflows/pages.yml)构建和部署。
3. 检查 Git 待提交文件、历史、发布附件、HTML 内嵌数据和设计文件元数据。排除本地路径、访问凭据、设备导出、调试日志、个人标识及未经授权的输入。不要直接压缩工作目录。
4. 确认发布人有权分发代码与示例，并按适用的保密及权属约定复核发布范围。硬件的公开参数与用户自己的部署、输入和测量记录应分开处理。

## 分享时会带出什么

本地拖放由浏览器解析，不上传文件。公开链接模式向 GitHub 请求仓库、版本和路径。分享链接包含可读取的来源标识、参数及模型设置，任何拿到链接的人都可以尝试复算。离线报告和 Agent 摘要可能列出内核名、行号、分支、形状、来源摘要或设备记录。发布前请逐份检查。详见[分享与复算](21-github.md)。
