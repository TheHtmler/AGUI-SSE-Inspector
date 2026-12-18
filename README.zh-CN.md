[English](README.md) · **简体中文** · [繁體中文](README.zh-TW.md) · [日本語](README.ja.md)

# AG-UI SSE Inspector

![Chrome Manifest V3](https://img.shields.io/badge/manifest-v3-blue)
![License: MIT](https://img.shields.io/badge/license-MIT-green)

一个用于实时检查、调试和聚合 [AG-UI 协议](https://github.com/ag-ui-protocol/ag-ui)事件流的 Chrome DevTools 扩展（Manifest V3）。

AG-UI 后端以 SSE 或 NDJSON 事件的形式流式输出智能体活动——文本消息、工具调用、状态补丁、推理过程等。这类流在 Network 面板里很难跟踪：事件以原始数据块的形式到达，而你真正关心的内容其实是数百个增量（delta）*聚合之后*的结果。AG-UI SSE Inspector 在源头捕获事件流，列出每个事件，并为你还原出最终的消息、工具调用和状态。

![事件视图——带分类徽章的实时 AG-UI 事件流与 JSON 负载详情](docs/screenshots/events-view.png)

## 功能特性

**实时事件捕获**
- 在 `document_start` 阶段于页面主世界（MAIN world）中 hook `fetch()` 和 `EventSource`，即使流在 DevTools 打开之前就已开始，也能完整捕获。
- 可识别 `text/event-stream`、`application/x-ndjson`、`text/x-ndjson`、`application/stream+json` 和 `application/jsonl`——同时检查响应的 `Content-Type` 和请求的 `Accept` 头（对返回 `*/*` 的代理很有用）。
- 通过嗅探流的前几个字节，自动区分 SSE 与 NDJSON 两种帧格式。

**事件视图（Events）**
- 每个事件都带有按类别着色的事件类型徽章（lifecycle / text / tool / state / reasoning）。
- 支持按事件类型、连接和关键词组合筛选。连续文本、思考内容或工具参数被拆成多帧时，搜索完整短语会列出命中的每一帧，包括重连回放的原始帧。
- 详情面板提供语法高亮、可折叠的 JSON 树；自动展开 JSON 编码的字符串，对格式损坏的 JSON 做尽力而为的美化输出。

**聚合视图（Aggregated）**

可按卡片类型筛选，也可搜索完整正文、工具名、参数、返回值、状态和历史内容。输入 `session:1234` 或 `run:abc` 可匹配对应编号。列表会显示命中片段并高亮关键词。

将流式增量还原为最终结果：
- 文本与推理消息 → 拼接文本、`REASONING` 和无消息编号的 `THINKING` 增量，并以 Markdown 渲染。
- 工具调用 → 从增量中重建参数（同时兼容增量式和累积式两种 delta 模式），并与工具结果一起展示。
- `STATE_SNAPSHOT` + `STATE_DELTA` → 通过 JSON Patch（RFC 6902）合并。
- Activity 快照 + 增量 → 以同样方式合并。
- 按会话隔离状态和工具结果。在同一 `runId` 从 `RUN_STARTED` 开始回放时，只折叠位置和内容相同的帧。同一毫秒内的连续增量会保留。

**稳定可靠的 hook**
- hook 通过属性 getter 固定自身，页面脚本和其他扩展无法在事后覆盖它。
- 状态栏指示器实时显示 hook 健康状态；看门狗会在 hook 丢失时自动重新注入。
- 页面侧队列最多保留 5,000 条记录。若状态栏显示 `dropped`，表示部分记录已在面板读取前被挤出队列，聚合结果可能不完整。

**历史消息捕获**
- 在实时流之外，还能识别会话历史的 JSON 响应（pydantic-ai 的 `message_history` 结构，或原始 AG-UI 事件数组）。
- 历史直接在 **Aggregated** 视图中还原——消息、带结果的工具调用、最新状态快照——并带 `HISTORY` 徽标；不伪造任何合成事件。
- 当实时流续跑线程而未携带自己的快照时，用最新的历史 `STATE_SNAPSHOT` 作为状态聚合的基线。
- 选中流式连接时，只合并同一会话的历史。通用连接使用 `threadId` 和 `conversation_id` 匹配。选中历史连接时，只显示该历史。
- 工具栏 **History** 开关可按页面关闭嗅探；**Import** 支持手动导入历史 JSON 文件。

**调试 Marvy 会话**

1. 在连接列表选择会话对应的实时流或 `GET /api/sessions/{sessionId}/messages`。插件按站点和会话编号归并历史页，支持向前、向后和定位分页。收到 `full=1` 时，用该响应替换已收集的分页。
2. 在 **Events** 中筛选 `HISTORY_LOADED` 查看每页的原始内容和累计消息数。请求失败、响应超限或格式异常时会显示 `HISTORY_CAPTURE_FAILED`。
3. 在 **Aggregated** 中查看子智能体的任务、派发来源、工具参数和状态。嵌套审批会显示父工具编号，`retry-prompt` 会关联到原调用，`run_stopped` 和 `run_error` 会分别标出停止和错误。

插件捕获页面实际加载的历史页。会话分页接口的解压后响应上限为 64 MiB，通用 JSON 历史的上限为 5 MiB。空页会记录为 0 条消息。若插件是在会话打开后加载的，刷新会话页可重新捕获历史。

**极简占用**
- `permissions` 为空数组；`<all_urls>` 主机权限仅用于向你检查的页面注入捕获 hook。
- 纯 JavaScript 实现，无依赖，无构建步骤。

## 安装

### 从 Chrome 应用商店安装

即将上线。

### 从源码安装（开发者模式）

1. 克隆本仓库：
   ```bash
   git clone https://github.com/TheHtmler/AGUI-SSE-Inspector.git
   ```
2. 在 Chrome 中打开 `chrome://extensions`（Edge 为 `edge://extensions`）。
3. 开启**开发者模式**（右上角开关）。
4. 点击**加载已解压的扩展程序**，选择克隆下来的文件夹。
5. 打开 DevTools，即可看到 **AG-UI SSE** 面板。

支持 Chrome、Edge 及其他兼容 Manifest V3 DevTools 扩展的 Chromium 浏览器。

## 使用方法

1. 打开一个与 AG-UI 智能体通信的页面（例如使用 CopilotKit 或 AG-UI `HttpAgent` 构建的应用）。
2. 打开 DevTools → 切换到 **AG-UI SSE** 标签页。
3. 触发一次智能体运行。事件会实时出现在 **Events** 标签页中；点击任意一行可查看完整负载。
4. 切换到 **Aggregated** 标签页，查看还原后的消息、工具调用、状态和 Activity。
5. 两个页签共享关键词和连接，各自保留类型筛选。搜索忽略大小写和首尾空格。清空搜索框可移除关键词，**Clear** 会清空捕获内容。
6. 刷新页面会开始一次全新的捕获——上一次加载的事件、聚合卡片和连接都会被清除。勾选 **Preserve log** 可跨刷新保留它们，此时会插入 `PAGE_NAVIGATED` 标记事件来标示每次加载的起点。

> 提示：hook 会注入到所有框架（`all_frames`），因此运行在 iframe 中的智能体同样可以被捕获。

**查看任意事件的完整 JSON 负载：**

![事件详情——选中事件的完整 JSON 负载](docs/screenshots/event-detail.png)

**流式增量，聚合成最终结果：**

![聚合视图——从增量重建的消息、工具调用、推理和状态](docs/screenshots/aggregated-view.png)

## 工作原理

```
┌─ 被检查页面（MAIN world）──────────────────┐
│ injected.js hook fetch / EventSource       │
│   → 解析 SSE 与 NDJSON 数据块               │
│   → 将事件推入 __AGUI_SSE_QUEUE__          │
└──────────────────┬─────────────────────────┘
                   │ 通过 chrome.devtools.inspectedWindow.eval 轮询
┌──────────────────▼─────────────────────────┐
│ devtools.js  — 注册面板、hook 看门狗与重新注入 │
│ panel.js     — 事件列表、JSON 树、聚合引擎     │
└────────────────────────────────────────────┘
```

- **`injected.js`**——内容脚本，先于任何页面脚本在页面主世界中运行。它包装 `window.fetch` 和 `window.EventSource`，将流式响应旁路给解析器，并把解析出的事件推入 `window.__AGUI_SSE_QUEUE__`。
- **`devtools/devtools.js`**——创建 DevTools 面板并对 hook 做健康检查；当内容脚本未能运行时（例如在扩展加载之前就已打开的页面），回退到 `eval` 方式注入。
- **`devtools/panel.js`**——以自适应间隔轮询队列（事件流动时自动加速），渲染事件列表与 JSON 树，并运行聚合引擎（消息拼接、工具参数重建、RFC 6902 JSON Patch）。

## 开发

没有构建步骤——直接编辑文件，然后在 `chrome://extensions` 点击重新加载按钮，再重新打开 DevTools 即可。

```
├── manifest.json          # MV3 清单
├── injected.js            # 页面上下文 hook：拦截 fetch / EventSource + 历史消息嗅探
├── devtools/
│   ├── devtools.js        # 面板注册 + hook 看门狗
│   ├── history.js         # 历史载荷检测与转换（纯函数，可用 Node 测试）
│   ├── panel.html/.css/.js
├── tests/                 # node --test 单元测试 + 手动验证 demo 页
└── icons/
```

## 隐私

所有处理都在你的浏览器本地完成。本扩展不收集任何数据，自身也不发起任何网络请求——它只观察被检查页面本就在产生的事件流。

## 参与贡献

欢迎提交 Issue 和 Pull Request——无论是 bug 报告、功能建议还是翻译。对于较大的改动，请先开 Issue 讨论你的想法。

## 许可证

[MIT](LICENSE) © 2026 TheHtmler
