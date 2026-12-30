# 21　从 GitHub 分析算子与分享链接

[打开分析首页](https://lijiahang226.github.io/kerneltempo/) · [下载离线包](https://github.com/lijiahang226/kerneltempo/releases/latest) · [本地输入](18-source.md) · [时间模型](19-estimate.md)

## 使用方法

1. 打开[在线查看器](https://lijiahang226.github.io/kerneltempo/)或本地构建的 `index.html`，粘贴公开仓库的 PR 或 commit 网页链接，点 **List files**。也可以通过 `?url=` 预填经过 URL 编码的链接，预填时不会自动请求。直接拖入本地文件或点 **Browse files** 走本地流程。
2. 在 **All Python** 中选择文件。绿色 **Likely kernel** 标出候选，蓝色背景、左侧竖线和单选按钮表示当前选择。点 **Likely kernels** 只看候选。两项旁的数字分别是 Python 文件总数和候选数。超过四份文件时可在 **Filter by path** 搜索文件名或路径。
3. 查看右侧的 **Compare**、**After only** 或 **Before only**，核对列表下方的文件名、提交号和版本。重命名或手动跨路径配对时会同时展示新旧路径。点 **Open pair** 载入两份源码，或点 **Open source** 单独分析一份。需要替换旧版时，展开 **Change Before** 或 **Add Before from GitHub**，粘贴包含完整 40 位提交号的 Python 文件永久链接。
4. 核对入口函数、芯片、逻辑块、shape、常量与控制数组。单份源码点 **Generate views**。双份源码点 **Compare pipelines** 或 **Multiple shapes**。输入表单中的建议值只用于举例。PR 无法唯一确定实际请求中的序列长度、状态页和初始状态。
5. 点 **Share → Copy link** 分享公开来源的分析。点 **Save → Offline HTML** 保存本次结果。报告保留完整提交号、源码摘要、选中流水和估算数据。重新计算其他输入需要再次提供源码。分享前检查报告中的路径、参数和源码信息。

## 如何判断候选

文件列表只使用 GitHub 变更片段。工具识别 `@T.prim_func`、`@tilelang.jit`、`T.Kernel` 或 `T.MixedKernel` 等语法，选中行下方会显示匹配依据，例如 **T.MixedKernel in diff**。单独导入 `tilelang.jit` 或路径包含 `tilelang` 不会触发绿色标记。删除的文件检查旧代码，其余文件参考新增行和上下文。候选排在前面，同类文件再按路径、文件名和测试目录排序。

GitHub 可能只返回算子内部的几行修改。没有标记时仍可从 **All Python** 选择文件。标记无法保证存在可解析的入口。点 **Open pair** 或 **Open source** 才会读取选中的文件并解析源码。筛选、换行和搜索均在本机完成。

搜索结果为空时点 **Clear filters**。搜索框按 Enter 定位已选行，方向键切换文件，选中行按 Enter 打开。切换文件会保留各自填写的旧版链接，收起旧版链接输入框即恢复默认配对。重新加载文件列表后需重新填写。

## 分享与静态部署

| 运行方式 | 如何分享 |
| --- | --- |
| 访问双方都能打开的站点 | 在结果页点 **Share**，核对当前输入和版本，点 **Copy link**。接收者打开后自动分析，无需选择文件或重填参数 |
| 双击本地 `index.html` | 点 **Copy analysis code**。接收者将完整分析码粘贴到首页的 GitHub 输入框，点 **Open analysis**。本地路径不会进入分析码 |
| 仅在本机运行的开发服务器 | `localhost` 和回环地址的链接只在本机有效。跨设备使用共同可达的站点或离线报告 |
| 本地文件、混合来源、已保存的报告或内置示例 | 点 **Share → Save offline HTML**，将文件交给接收者。无须上传源码或访问 GitHub |

若手头的分享链接仍指向旧站点，请将完整链接粘贴到 [KernelTempo 首页](https://lijiahang226.github.io/kerneltempo/) 的 GitHub 输入框，点 **Open analysis**。

链接的 `#kpl=1.` 片段保存固定的仓库、路径、提交号、文件摘要、入口、输入、芯片、逻辑块、时间模型参数、已设置的 Roofline 速率与工作量，以及视图选择。多组 shape 连同共享默认值、行覆盖、控制数组和所选行一起分享。链接含所有行，发送前请核对是否适合分享。压缩编码不能保密。接收者可看到这些信息，链接本身也可以被修改。

打开链接会直接从 GitHub 读取一份或两份固定版本的公开源码。路径和版本会发送给 GitHub，参数留在查看器内。接收者的浏览器校验文件摘要及入口函数，使用与本地表单相同的流程分析。PR 继续更新不会改变已有链接。接收者可继续点 **Edit inputs** 修改参数并生成新链接。复制最新结果请使用 **Share**，地址栏可能仍是打开时的版本。

链接上限为 8,192 个字符，未压缩的配置上限为 64 KiB。超限、历史版本无法读取、GitHub 限流或需要保留特定查看器版本时，请改用 **Save → Offline HTML**。链接会用站点当前的模型重算，离线 HTML 保存生成时的查看器和分析数据。

在项目根目录执行 `npm ci`，再执行 `npm run site -- ../kernel-pipeline-site`。指定项目外一个不存在的目录。产物只有 `index.html`，可放到双方能访问的 HTTPS 静态站点，无需分析后端或数据库。使用稳定的站点路径。此命令只生成文件，不会对外发布。站点需要允许该页面自带的内联脚本、样式及对 `https://api.github.com` 的访问。

## 不访问外部项目也能验证

[导入测试](../tests/github.test.mjs)使用虚构的变更片段和 API 响应模拟文件筛选、重命名和版本配对。[分享测试](../tests/share.test.mjs)用合成文件检查链接复算和内容摘要变化。可运行 `node --test tests/github.test.mjs tests/share.test.mjs`。想手动看两版图，直接依次拖入 [blend_serial.py](../examples/blend_serial.py) 和 [blend.py](../examples/blend.py)。

## 版本配对

| 链接或变更类型 | Before | After |
| --- | --- | --- |
| PR | 列表加载时两个版本的共同祖先（merge base） | 当时的 PR head |
| 普通提交 | 父提交 | 指定提交 |
| 合并提交 | 第一父提交，页面标为 First parent | 指定提交 |
| 新增文件、根提交 | 默认留空，可手选历史版本 | 新文件 |
| 删除文件 | 旧文件 | 留空 |
| GitHub 识别的重命名 | 旧路径 | 新路径 |

页面按 GitHub 提供的变更类型配对。若重构显示为删除和新增，工具不会凭文件名猜测。选中新增文件，补上历史永久链接，或先单独打开新版再用 **Add Before…** 添加本地旧版。手选版本仅适用于这次比较。入口名、张量接口或形状不兼容时，分别打开单版检查。

再次点 **List files** 会更新快照。已加载的选择使用固定的提交号读取文件。要复核一次历史比较，保留离线报告和两个固定版本的链接。

## 范围和限制

- 执行 `npm run build` 生成首页 `index.html` 和离线版 `offline.html`，旧入口 `github.html` 自动转到首页。离线发布包内的 `index.html` 仍为纯离线查看器。
- 联网入口只读取公开仓库的元数据、补丁和选中的文件。默认构建直接访问 GitHub。配置了[只读 Worker](../worker/README.md) 的 HTTPS 站点通过 Cloudflare 向 GitHub 请求公开数据。仓库名、提交号和文件路径会经过这两项服务。Worker 使用访问者的网络地址限流。不会向它提交本地源码、shape、芯片设置、分析结果或用户登录凭据。
- [GitHub REST 请求额度](https://docs.github.com/en/rest/using-the-rest-api/rate-limits-for-the-rest-api)有两种标识。**for the site** 表示全站共享应用额度，通常每小时 5,000 次。**for this network** 表示匿名请求按出口 IP 共享，通常每小时 60 次。页面显示最近一次响应中的额度和本地重置时间，不轮询。Worker 也会限制短时间内的请求。
- 首次列出 PR 文件通常需要两次请求，commit 需要一次。每份选中的源码再用一次。页面在内存中最多保留 12 个版本的文件列表和 12 份源码。重新列出 PR 时仍检查两端提交。提交未变时复用列表和已读的文件。完整提交号的 commit 和分享链接也可复用缓存。
- 额度用尽时，保持当前页面打开。若此前在本页读过同一 PR，可点 **Use cached files**，核对提交号后分析已读完整的文件。缓存可能落后于最新版本，刷新或关闭页面会清空它。首次读取的版本需要等额度恢复，或直接拖入本地源码。
- 当前读取[提交或差异接口](https://docs.github.com/en/rest/commits/commits)的首批文件。PR 最多列出 300 个变更文件，commit 最多列出 100 个。列表达到上限或数量不一致时显示可能不完整的提示。只读取所选的 UTF-8 Python 文件，每份最多 1 MiB。不会下载依赖树或执行 Python。
- 时间、重叠率、计算间隙、等待和活跃组差异均来自所选输入与静态模型。Vector 内部显示逻辑发射槽。结果不能替代硬件时间或证明实际加速。
