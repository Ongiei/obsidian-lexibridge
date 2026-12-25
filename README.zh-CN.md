# LexiBridge

[English README](README.md)

> **English** — LexiBridge is a local-first dictionary toolkit for Obsidian. It creates vocabulary notes from an offline ECDICT database, offers optional Youdao enrichment, and can sync selected wordbooks or send notes to local AnkiConnect.

本地优先的 Obsidian 多词典源工具：使用 ECDICT 离线生成英汉词汇笔记，按需调用有道增强内容，可选择与欧路生词本同步，也可将单词笔记发送到 Anki。

> LexiBridge 目前处于 `0.x` 开发阶段，功能和数据结构仍可能调整。

兼容 Obsidian `1.8.7` 及以上版本。词典查询、笔记和阅读功能支持桌面端与移动端；ECDICT 大型数据包安装和 Anki 导出仅在桌面端提供。

## 数据来源

### ECDICT 本地词典

ECDICT 是默认释义来源。桌面端首次使用时从 [skywind3000/ECDICT](https://github.com/skywind3000/ECDICT) 下载约 63 MB 的 `ecdict.csv`，在本机转换并导入约 77 万条英汉词条。设置中可在 GitHub、ghproxy.net、gh-proxy.com、jsDelivr 和 Statically 节点之间测速与切换。下载完成后会按上游 commit 对应的 Git blob SHA 校验完整内容，镜像内容不一致时拒绝导入并保留当前词典。

数据保存在当前 Obsidian 环境的 IndexedDB 中，不写入 Vault。插件支持校验、检查更新、重新安装和删除；更新失败时会继续保留原有词典。

移动端当前不提供 ECDICT 直接安装，因为整包下载、解码和 IndexedDB 导入会造成较高的峰值内存与卡死风险。移动端的其他词典、笔记和阅读功能不受影响；后续需要分片下载与导入后再开放。

批量迁移只处理 `dict_source: eudic` 或带历史欧路同步提示块的笔记，完全使用本地 ECDICT，不访问在线词典。笔记不写入隐藏管理标记或同步 callout；可在设置中配置一个或多个受保护标题，例如 `## 笔记`，更新时按标题层级保留其下的手写内容。

### 有道在线增强

用户主动查词或创建笔记时，若 ECDICT 没有收录，可选择使用有道网页 JSON 接口补充音标、释义、词形、网络释义和例句。查词侧边栏可在 ECDICT 与有道之间切换；单词文件的右键菜单也提供按需增强入口。编辑器选词查询使用的词典来源可在设置中选择。

有道不会用于自动批处理。插件会串行请求、加入随机间隔、对服务端错误有限重试，并在遇到 403/429 时暂停五分钟。也可以关闭在线兜底，仅使用 ECDICT。

### 欧路生词本同步

欧路是可选的生词本同步连接器，不是通用查词来源。配置官方 Open API Token 后，每个选中的远端生词本会映射为单词文件夹下的独立子文件夹，同一个词可以同时存在于多个生词本。远端重命名会同步到本地文件夹；重命名已映射的本地子文件夹也会更新对应远端生词本。

下载的云端词条使用 API 返回的基础 `word` 和 `exp` 数据。分页按生词本并发读取，上传和删除按官方接口上限批量提交。删除、缺失基线或长期未同步后的大量差异会暂停自动同步，并在手动同步时展示完整清单。可选择保留双方改动、以本地为准或以云端为准；只有后两种方案会产生删除操作，并受单次删除上限保护。同步记录保留最近 200 条增删操作，可从设置中恢复本地文件。中断、断网或单文件失败时只保存已经成功的检查点，下次同步会继续未完成项目。

### Anki 导出

Anki 是可选的制卡出口。LexiBridge 通过本机 Anki Desktop 的 AnkiConnect 插件，把 Obsidian 单词笔记单向发送到 Anki；Obsidian 仍是卡片内容来源，Anki 负责复习进度、排程、暂停状态和 AnkiWeb 同步。

在 **Anki → 预览卡片** 中可用本地单词切换正反面，查看当前模板和样式。预览不连接 Anki，也不执行脚本、加载外部资源或模拟特殊过滤器。

同步会创建或更新专用笔记类型 `LexiBridge Vocabulary`，用稳定的 `LexiBridgeId` 字段识别本插件管理的笔记。更新时使用 AnkiConnect 的字段更新接口，不删除重建笔记，因此会保留已有 note/card ID 和复习历史。可在设置中编辑卡片正面、背面和 CSS；下次同步会更新对应 Anki 笔记类型。Markdown 文件中不会写入 Anki ID、HTML 注释、同步标记或同步 callout；历史 callout 也不会进入 Anki 卡片内容。

全量发送前会先显示只读预览。源 Markdown 文件缺失时默认保留 Anki 笔记不动；可在预览中显式添加 `lexibridge::source-missing` 标签、暂停缺失源卡片，或在二次确认后永久删除缺失源 Anki 笔记。插件不会自动删除 Anki 笔记，且零源扫描会拒绝暂停或删除操作。

## 核心功能

- 使用模板生成结构化词汇笔记，并保留用户指定标题下的内容。
- 在查词侧边栏切换 ECDICT 本地词典和有道在线结果。
- 识别单词变形并链接到对应词元笔记。
- 预览后为当前选区、章节或整篇 Markdown 文档添加安全的词库双链。
- 仅在当前前台 Obsidian 窗口的正文区域（阅读模式或 Live Preview）显示不写入 Markdown、颜色继承正文的虚拟链接；源码模式、侧边 TOC/Outline 和后台窗口不处理。鼠标停留片刻后显示紧凑预览，点击行为可设为显示预览、直接打开单词笔记，或将本文中的同一词条转换为真实短链接。
- 检查并按词条移除当前文档中指向单词文件夹的真实链接。
- 发现当前文档中的未建词条，选择少量单词后逐个查询并创建笔记。
- 使用本地 ECDICT 批量迁移已有欧路基础词条。
- 主动使用有道增强单个词条。
- 可选的欧路生词本双向同步。
- 可选将单词笔记发送到本机 Anki Desktop。

### 词库分片与迁移

在 **LexiBridge → 单词笔记** 选择 **每词独立笔记** 或 **按首字母分片**。所有分片直接保存到配置的词库目录，文件名为 `a.md`、`a-2.md`、`other.md` 等。每片收录到 200 词或 256 KiB 时，新词进入下一片。旧词在原位置更新。批量导入时，每个有变化的分片只写一次。

通过 **合并为分片** 或 **拆回独立笔记** 转换已有词库。迁移保留属性和手写内容，转写支持的入链，写入目标后将旧文件移入废纸篓。如果存在词条内部的相对链接、指向整个分片的链接，或其他无法安全转换的引用，按提示处理后重试。请只在一台设备上迁移，等官方 Sync 完成后再在其他设备修改词库。

在 **阅读** 中选择谁提供阅读释义。切到 **Note Definitions** 后，LexiBridge 关闭正文标记、悬浮预览、自动链接命令和收词时自动插入链接。手动查询、收词、欧路同步和 Anki 仍可用。请另行启用 Note Definitions 并注册词库目录。已有独立笔记可在 Note Definitions 把默认文件类型设为 **Atomic**，分片文件自带 `def-type: consolidated`。切回 LexiBridge 时，在社区插件中关闭 Note Definitions。 [Note Definitions 格式](https://github.com/dominiclet/obsidian-note-definitions#definition-rules)

在 **单词笔记 → 修复旧版分片 → 升级分片** 可将旧分片的编码注释移出正文。共用属性模板和逐词差异保存在文件顶部的 YAML 中，已有根目录分片原地更新。别名按 Note Definitions 格式写在每个词的标题下，只指向该词。逐词属性会保留、可在 LexiBridge 预览查看，拆回后恢复为单词笔记的 YAML。Obsidian 原生属性和 Bases 仍按整个文件处理。

### 官方 Obsidian Sync 排除

LexiBridge 的 **生词本同步** 页提供当前目录和官方设置说明。在 **Obsidian 设置 → Sync → 排除文件夹 → 管理** 选择词库目录，库内其他内容可以继续同步。每台设备单独设置。排除后，该设备的词库新增和修改不会经官方 Sync 传输，已上传的文件仍留在远端。 [官方 Sync 设置](https://help.obsidian.md/sync/settings)

## Installation and quick start (English)

1. Install [BRAT](https://github.com/TfTHacker/obsidian42-brat), then add `Ongiei/obsidian-lexibridge` and enable LexiBridge.
2. Open **Settings → LexiBridge → Dictionary**, test a download mirror, and install ECDICT.
3. Select a word and run **Query selected word**, or open the dictionary sidebar. Optional online lookup, wordbook sync, and AnkiConnect stay disabled until configured.

For manual installation, download `main.js`, `manifest.json`, and `styles.css` from [Releases](https://github.com/Ongiei/obsidian-lexibridge/releases/latest), place them in `.obsidian/plugins/lexibridge/`, then restart Obsidian.

## 安装

### BRAT（推荐）

1. 安装 [BRAT](https://github.com/TfTHacker/obsidian42-brat) 插件。
2. 添加仓库：`Ongiei/obsidian-lexibridge`。
3. 启用 LexiBridge。
4. 前往 **设置 → LexiBridge → 词典**，测速并下载 ECDICT。

LexiBridge 设置按词典、单词笔记、阅读、Anki、生词本同步和高级分类显示。

### 手动安装

1. 从 [Releases](https://github.com/Ongiei/obsidian-lexibridge/releases/latest) 下载 `main.js`、`manifest.json`、`styles.css`。
2. 放入 `.obsidian/plugins/lexibridge/`。
3. 重启 Obsidian 并启用插件。

## 命令

| 命令 | 功能 |
|------|------|
| 打开词典视图 | 打开本地优先的查词侧边栏 |
| 创建选中或光标处单词的词元笔记 | 使用本地词典或按需在线兜底创建笔记，适用于桌面端和移动端 |
| 查询选中或光标处单词 | 查询选区或光标所在单词，适用于桌面端和移动端 |
| 使用有道在线增强当前或选中词条 | 主动在线增强当前单词笔记或选中的已有词条；单词文件右键菜单也提供此操作 |
| 自动链接当前文档 | 预览并选择要写入整篇文档的词库链接 |
| 链接当前章节中的词库单词 | 只预览和处理光标所在章节 |
| 链接选区中的词库单词 | 只预览和处理当前选区 |
| 检查并移除当前文档中的词库链接 | 预览指向单词文件夹的 WikiLink，并将所选链接还原为显示文本 |
| 发现当前文档中尚未创建的词条 | 列出未建词条，最多选择 20 个并逐个经过现有写入预览 |
| 使用 ECDICT 批量迁移欧路词条 | 完全离线迁移已有欧路基础笔记 |
| 同步欧路生词本 | 检查差异并执行可选的欧路同步 |
| 测试 AnkiConnect 连接 | 只请求 AnkiConnect 版本号，不发送笔记内容 |
| 同步单词笔记到 Anki | 先读取本地词库和已管理 Anki 笔记，预览新增、更新、缺失源和冲突，再由用户确认发送 |
| 同步当前单词笔记到 Anki | 将当前单词笔记新增或更新到 Anki |

## 网络与隐私

| 功能 | 网络请求 | 发送内容 |
|------|----------|----------|
| ECDICT 安装或更新 | skywind3000/ECDICT 或所选加速节点 | 不发送 Vault 内容 |
| ECDICT 查词和批量迁移 | 无 | 无 |
| 有道在线增强 | `dict.youdao.com/jsonapi` | 当前主动查询的单词 |
| 欧路生词本同步 | 欧路官方 Open API | 同步范围内的单词和生词本操作 |
| AnkiConnect 测试连接 | 默认 `http://127.0.0.1:8765` | 不发送 Vault 内容 |
| Anki 导出 | 配置的 AnkiConnect 地址 | 选中的单词笔记内容、标签和来源链接 |
| AnkiWeb 同步触发 | 由本机 Anki Desktop 处理 | LexiBridge 不接触 AnkiWeb 凭据 |

插件不包含遥测。欧路 Token 以明文保存在插件 `data.json` 中，请勿公开分享该文件。

Vault access is limited to the configured word-note folder, the active note or selected text, and files explicitly selected by the user. LexiBridge does not enumerate unrelated vault notes.

## 开发验证

```bash
npm test
npm run lint
npm run build
npm run check:community
```

真实 AnkiConnect 验收需要先在 Anki Desktop 中启用 AnkiConnect：

```bash
npm run test:anki-manual
```

## 数据与依赖许可

ECDICT 数据来自 [skywind3000/ECDICT](https://github.com/skywind3000/ECDICT)，按 MIT License 使用。LexiBridge 直接下载上游 CSV 并仅在本机进行解析与索引。

项目工程结构源自 [Obsidian Sample Plugin](https://github.com/obsidianmd/obsidian-sample-plugin)，单词词形还原使用 MIT License 的 [wink-lemmatizer](https://github.com/winkjs/wink-lemmatizer)。各项目的名称和商标归其权利人所有。

## License

[0-BSD](LICENSE)
