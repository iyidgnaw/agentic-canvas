# Agentic Canvas

本地优先的讨论画布，为长篇问答而生。一个话题一个 JSON 文件，一个节点就是一次提问或一次回答。选中一段文字可以追问、改写，或者把回答合并回它来源的节点——整段讨论以一张图的形式一直在眼前，而不是滚动的聊天记录。

它有两个去处：**DeepSeek Harness 右侧边栏里的 Canvas tab**（由你正在对话的那个 agent 来操作它），或者一个不需要 agent 的 **standalone 浏览器视图**。

选中一段就提问：问题先落成节点，agent 把答案写回来，图跟着长出来。

![选中 → 追问 → 答案成为新节点](assets/ask.gif)

给它一堆互相压着的节点，说一句「整理」——按阅读路径重新排开：

![压在一起的节点被重排成从左往右的流](assets/arrange.gif)

## 只有一个 agent，不是两个

画布自己没有模型：没有 provider key、没有设置面板、没有在你正对话的那个 loop 旁边再跑一个 agent loop。

画布是一个**工具面**。在 DSH 里它注册 13 个 `canvas_*` 工具，「回答这个问题」「改写那段」「整理一下布局」「把这张图挂到这个节点上」都只是那场对话里的工具调用。在画布里提问会落成一个 `pending` 节点，**同时**变成聊天里的一条消息——答案回来成为一个新节点，画布从文件重绘。

standalone 保留画面和编辑器，并明确告诉你：回答需要 agent。

## 两个去处

| | DeepSeek Harness | Standalone |
|:--|:--|:--|
| 打开 | 右侧边栏 → **Canvas**（或 tab 条的添加菜单） | `npx agentic-canvas serve topic.canvas.json` |
| 追问 / 改写 / 合并 | 发进当前会话，由 agent 用工具改画布 | 不可用，画布会明确说明 |
| 平移缩放 / 阅读 / 编辑 / 拖节点 | 有 | 有 |
| 全屏（聊天折叠） | 有，tab 条上的 **Fullscreen** | — |
| 实时更新 | 文件监听 → SSE | 文件监听 → SSE |

在节点里选中文字，工具条给 **追问 / 改写 / 编辑**。追问会等你在输入框按回车；改写和合并直接发出去，因为点下去就已经是决定。输入框里已经有你打的字时，不会替你发送。

## 文件

```text
<topic>/
├── topic.canvas.json    # 画布本体：nodes / edges / main_path / view / ui
├── history/             # 每次写之前的快照；撤销读最新一份
├── diagrams/            # 挂在节点上的 svg 与交互 html
└── canvas.html          # 可选：静态快照
```

```json
{
  "schema_version": 1,
  "meta": { "title": "KV cache", "revision": 3 },
  "nodes": [
    { "id": "q1", "kind": "question", "round": 1, "title": "为什么吃显存",
      "body_md": "decode 每一步都要重算前面的 attention 吗？", "parent": null,
      "status": "pending", "x": 80, "y": 80, "w": 560, "h": 220 },
    { "id": "a1", "kind": "answer", "round": 1, "title": "回答",
      "body_md": "不重算，k / v 被存下来了，而这就是显存开销。", "parent": "q1",
      "status": "done", "x": 780, "y": 80, "w": 560, "h": 320 }
  ],
  "edges": [{ "from": "q1", "to": "a1", "label": "回答", "kind": "answer" }],
  "main_path": ["q1", "a1"],
  "view": { "x": 0, "y": 0, "k": 1, "focus": null, "selected": null, "reader": null },
  "ui": { "theme": "auto", "reading_mode": false, "show_merged": false }
}
```

`kind`：`question` / `answer` / `note`；`status`：`pending` / `answered` / `merged` / `done`。节点可以带 `anchor.quote`（追问锚定的原文）和 `diagrams`（`diagrams/` 里的文件）。

布局是确定性的：`horizontal`（默认，主链从左往右读、追问挂在它所属节点下面）/ `layered` / `radial` / `grid` / `compact`。

## 工具

在 DSH 里给每个会话注册。参数可以是绝对路径、相对工作目录的路径，或画布标题。

| 工具 | 作用 |
|:--|:--|
| `canvas_list` / `canvas_state` | 列出画布；读紧凑状态（节点、边、相机、ui） |
| `canvas_node` | 读一个节点全文（默认截 600 字） |
| `canvas_create` / `canvas_update` / `canvas_delete` | 建节点（带 parent 自动连边）/ 改写 / 删除 |
| `canvas_answer` | 回答一个问题：追加 answer 节点并把 question 标成 answered |
| `canvas_edge` | 连边 / 删边 |
| `canvas_arrange` | 重排布局，确定性算法，不调用模型 |
| `canvas_focus` / `canvas_highlight` / `canvas_ui` | 相机跟到某节点 / 高亮几秒 / 切主题与阅读模式 |
| `canvas_attach_diagram` | 把 SVG / 交互 HTML（例如 Archify 导出）挂到节点上 |

多个 agent 可以驱动同一份文件：面板、CLI、agent 的文件工具都汇聚到 `topic.canvas.json`，谁后写谁发布 `topic`，所有打开的面板一起重绘。

## 安装

DSH（0.2.x，带右侧边栏）：**Plugins → Add plugin** 指向本目录，或用 `plugin_manager` 的 `install_bundle`。bundle 自带 patch。

手动安装：

```sh
ln -s /path/to/agentic-canvas ~/.dsh/profiles/node_modules/dsh-agentic-canvas
```

```yaml
# ~/.dsh/profiles/web/cordis.patch.yml
- insert:
    - id: dsh-agentic-canvas
      name: 'dsh-agentic-canvas'
```

不装 DSH：

```sh
git clone https://github.com/iyidgnaw/dsh-agentic-canvas.git
cd agentic-canvas
node bin/canvas.mjs serve examples/demo.topic.canvas.json --port 8787
node bin/canvas.mjs build examples/demo.topic.canvas.json   # → 一个只读 HTML 文件
```

## 代码结构

![整张图](assets/canvas.png)

```text
lib/page.js       渲染页：注入画布 JSON，改一行 API 基址
lib/api.js        HTTP API（一份实现，两种宿主共用）
lib/store.js      读写 / 快照 / 几何补齐 / 布局算法
lib/channels.js   每张画布一条 SSE 通道 + 文件监听
lib/tools.js      agent 用的 canvas_* 工具
lib/serve.js      standalone 宿主
index.js          DSH 宿主半：路由 + 工具注册
client.js         DSH 浏览器半：canvas tab
renderer/         template.html + vendored marked —— 两个宿主画的是同一页
```

## 边界

- 一张画布属于一个工作目录；静态资源限制在它自己的目录内。
- 没有协同编辑：写入按文件串行，后写覆盖先写。
- 面板按自己的宽度框住整张图、从第一个节点开始；standalone 存的视角留给 standalone。
- 渲染器模板是契约：需要数据占位符和那行 API 基址；缺了宿主会明确报错，而不是画半个画布。

## 致谢

Markdown 渲染用 [marked](https://github.com/markedjs/marked)（MIT），vendor 在 `renderer/vendor/`。图可以由 [Archify](https://github.com/tt-a1i/archify) 生成，画布只把它们当普通文件挂到节点上。见 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)。

## 许可

MIT，见 [LICENSE](LICENSE)。
