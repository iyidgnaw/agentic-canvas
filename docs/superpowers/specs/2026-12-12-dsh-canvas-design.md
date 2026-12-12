# dsh-canvas 设计

- 日期：2026-12-12
- 状态：已实现（v0.1.0，装机于 desktop profile）
- 关联：`~/llm` 的 `tools/canvas`（渲染器与数据格式的所有者）

---

## 1. 要解决的问题

`~/llm` 的学习讨论以 `topic.canvas.json` 为载体，画布本身要靠 `node tools/canvas/serve.mjs` 起一个本地服务才能交互。聊天在 DSH 里，画布在另一个浏览器标签页，中间的「追问 → agent 回答 → 写回画布」全靠手工搬运。

目标：**画布进 DSH 右侧边栏，聊天在左、画布在右；在画布里追问，问题就直接出现在聊天输入框；agent 写回后画布自己更新。**

## 2. 三个决定

| 决定 | 选择 | 理由 |
|:--|:--|:--|
| 面板位置 | `sidebar.right.pane.tab`（右侧边栏 tab） | DSH 原生停靠位，和 Files / Terminal / Browser 同级；可拖宽、可全屏、多开，聊天不被遮挡 |
| 渲染方式 | 复用 `tools/canvas/template.html`，同源 iframe | 平移缩放、minimap、划词追问、Archify 图内嵌都已在渲染器里跑熟；重写成 React 等于长期维护两份 |
| 追问进聊天 | 写 pending 节点 + 填进输入框，等回车 | agent 不被悄悄唤起；用户保留「发不发、改不改」的最后一道控制 |

## 3. 架构

```text
┌──────────── DSH Web 页面 ────────────┐
│ 左侧：聊天（原生）                    │
│ 右侧：canvas tab（client.js）          │
│   ├ 画布选择器 / 刷新 / 外链           │
│   ├ <iframe src=/plugin/dsh-canvas/page/<t>/canvas.html>
│   │     └─ 渲染器 template.html（原有全部交互）
│   └ EventSource ──┐                  │
└───────────────────┼──────────────────┘
                    │ 同源 HTTP / SSE
┌───────────────────┴── 宿主进程（index.js）──────────┐
│ GET  api/canvases?session=…  列出工作目录里的画布    │
│ GET  page/<token>/canvas.html 注入 JSON + 改 API 基址│
│ GET  page/<token>/<asset>     画布目录旁的静态资源    │
│ *    c/<token>/api/…          渲染器需要的读写接口    │
│ GET  c/<token>/api/events     SSE：topic / view / ask│
└──────────────────────────────────────────────────────┘
                         │
             topic.canvas.json（唯一内容源）
                         │
                 agent 用文件工具读写同一份 JSON
```

### 3.1 为什么要改模板里的一行

渲染器的服务端接口是「同源 + `/api/...` 前缀」，而 `/api` 在 DSH 上属于宿主自己。宿主在渲染页面时把模板里的

```js
const API = isFile ? "http://127.0.0.1:8787" : "";
```

改写成

```js
const API = isFile ? "http://127.0.0.1:8787" : "/plugin/dsh-canvas/c/<token>";
```

除此之外**不改动模板**：注入点仍是 `__CANVAS_DATA__` 与 `/*__MARKED__*/`，交互代码逐字保留。模板哪天不再有这一行，宿主直接报错（HTTP 500 + 明确文案），不静默画半个画布。

### 3.2 追问的数据流

```text
画布内点「追问」
  → POST c/<token>/api/questions     # pending 节点 + followup 边落盘（面板可见）
  → POST c/<token>/api/ask           # 不叫模型，只广播
      → SSE 'job_start'              # 画布进入处理中态
      → SSE 'ask'  {question_id, question, path}
          ├→ 面板：组 draft（哪张画布 / 哪个节点 / 问题原文 / 写回路径）
          │         → inputActions.setDraft()，等用户回车
          └→ iframe：无动作（它已收到 job_start）
用户回车 → agent 在聊天里回答 → agent 把 answer 节点写回 JSON
  → 宿主 fs.watch → 内容变了 → SSE 'topic' → 画布重绘
  → 该 question 不再是 pending → SSE 'job_done' → 画布解除忙碌态
```

`rewrite` / `merge` 的 propose 接口在面板内被明确拒绝（400 + 文案），因为那两条路径要模型，而这里的模型在聊天里。

### 3.3 状态与所有权

- **唯一内容源仍是 `topic.canvas.json`**：面板、渲染器、agent 三方写同一个文件，没有第二份状态。
- 读写串行化：每个画布文件一条 Promise 队列，写用临时文件 + rename。
- 每次节点级写入前 snapshot 到画布目录的 `history/`（与 `tools/canvas/store.mjs` 同约定），`/api/undo` 恢复最近一份。
- 面板只服务**当前会话工作目录**内的画布；静态资源限制在画布目录内，越界 404。

## 4. 边界

- 面板不拥有画布格式；格式归 `~/llm/tools/canvas`。本插件只实现渲染器已经会说的那套 API。
- 不做 agent 唤起：追问不会自动发消息；agent 的答案来自正常聊天回合。
- 不与 `serve.mjs` 互斥：两者可以同时开（独立进程、同一份 JSON），但同一时刻只有一个 SSE 订阅者会收到更新，另一侧靠重载。
- 主题：从 DSH 的 `theme` 服务取明暗，作为 `?theme=` 传给渲染器；画布自己的主题切换仍写 `ui.theme`。

## 5. 验证

- `tests/plugin.test.mjs`（宿主半，8 项）：画布列表、渲染页注入与 API 基址改写、state 的几何补齐、节点编辑/移动落盘、追问落 pending 节点与 followup 边、`ask` 只广播一条 SSE、画布旁资源可取而越界 404、模板契约失配时明确报错、非画布文件被拒。
- `tests/client.test.mjs`（浏览器半，5 项）：服务声明、tab 类型与向导项注册、body slot 的 key/locale、body 在无 fetch 结果时的渲染（工具栏 + loading）、无 theme/useInput 时不得抛错。
- 安装：`plugin_manager install_bundle`（target 为本目录），返回 `application: applied`；`set_plugin` 关闭再打开可让宿主半重新 import（实测：改代码后路由行为立即变化），不必重启 App。
- 浏览器实测（0.2.2-rc.5 实例，另开一个已认证的浏览器会话）：
  1. 右侧边栏向导列出 **Canvas**；点开后选中 `tmp/2026-12-05-transformer-basics/topic.canvas.json`，画布完整渲染（12 节点）。
  2. `POST /api/questions` 建 pending 节点 → iframe 节点数 12 → 13（SSE `topic` 生效）。
  3. `POST /api/ask` → 聊天输入框收到「画布追问：<rel> 的节点 <id> + 问题原文 + 写回路径」，画布进入「agent 正在处理…」。
  4. 脚本直接往 JSON 追加 answer 节点（模拟 agent 写回）→ 节点数 14、出现新答案、忙碌态解除（`job_done`）。
  5. 窄面板下渲染器自带头部按钮被挤成一字一行，已在 EMBED_TWEAKS 里加窄屏换行规则（实测头部两行、按钮不再竖排）。
- 测试后已把画布 JSON 还原为测试前快照，并清掉本次产生的 `history/` 快照。

## 6. 与 DSH 合一：只剩一个 loop（2026-12-12 追加）

**问题**：画布原来自带一个 agent loop（`serve.mjs` → `agent.mjs`，16 个 `canvas_*` 工具 + 一个直连 provider 的模型循环）。接进 DSH 后，画布内嵌的 loop 和 DSH 的 loop 并存，看起来是「两套大脑」。

**结论**：不是把两个 loop 合并，而是**把内嵌 loop 的驱动器拆掉、把它的工具面交给 DSH**。需要模型的事只有 DSH 会做；不需要模型的（适配、整理、高亮、编辑）留在面板本地，其中「整理」用的是 `layout.mjs` 的确定性算法，从来就不需要模型。

**落地**：

1. `lib/tools.js` 把 16 个工具收敛成 13 个注册到宿主 `ctx.tools`（输出统一成一段 JSON 文本，满足 harness 的 output schema 要求）。任何会话的 agent 都能直接驱动画布。
2. `lib/store.js` / `lib/channels.js` 抽出文件读写、快照、确定性布局、SSE 通道，路由与工具共用同一套写入路径与广播。
3. 画布 UI → 会话的两个入口，按「要不要用户确认」分开：
   - **追问**（想清楚再问）：落 `pending` 节点 + 填进输入框，等回车。
   - **改写 / 合并 / 画布底部指令**（点下去就是决定）：页面里注入的 bridge 把 `propose` 改投 `api/request-chat`，宿主广播 `ask{kind:'chat'}`，面板 `setDraft + submit()` 直接发进当前会话。输入框里已有内容时不替你发，只填入并提示。
4. `serve.mjs` 的内嵌 loop **保留**，作为「不装 DSH 时的兜底」；DSH 面板从不使用它（面板里的 `/api/config` 是假的，`propose` 一律转聊天）。
5. 面板相机与 standalone 解耦：渲染时把 view 复位成默认（渲染器据此自动适配），并拦掉面板发出的 `PUT /api/view`，同一份 JSON 不再被两种宽度互相覆盖。

**实测**（0.2.2-rc.5，另开一个已认证的浏览器会话）：

- 新会话里让 agent「只用 canvas_* 工具」列出画布节点 → 3 步内调 `canvas_list` / `canvas_state` 并答对标题（证明工具进得了 agent 的工具表）。
- 在画布里选中 `decode 不重算前面…` → 改写 → 输入要求 → 生成改写：对话框关闭、toast「画布改写已发进 DSH 聊天」、消息自动出现在该会话，agent 调 `canvas_update` 把 a1 的 `revision` 从 1 改到 2 并补上指定的那句；面板与文件同时更新。
- 右侧边栏的 **Fullscreen** 把面板铺到窗口宽度（实测 iframe 1279/1280 px），聊天折叠；退出后恢复。
- 重载插件用 `set_plugin` 关一次再开一次即可生效（无需重启 App）；`ctx.inject(['tools'])` 里缺 `output` 会让注册抛错——第一版漏了，是这条实测抓出来的。

## 7. 回归一个仓库（2026-12-12 收尾）

开源前把「画布系统」从 `~/llm/tools/canvas` 收进本仓库，`~/llm` 只留数据：

- `renderer/`（`template.html` + vendored marked）随包发货，宿主默认路径指向包内，不再依赖某个人的 home 目录；`templatePath` 仍可覆盖。
- `lib/page.js` / `lib/api.js` 抽出：渲染与 HTTP API 各只有一份实现，DSH 路由与 standalone 宿主共用。
- standalone 由 `lib/serve.js` + `bin/canvas.mjs` 承担，**内嵌 LLM loop（`agent.mjs` / `tools.mjs` / provider key 配置）退役**：需要模型的追问 / 改写 / 合并只在 DSH 面板里发生，standalone 对这类请求返回 409 并说明。
- 数据位置不变：`<topic>/topic.canvas.json` + `history/` + `diagrams/`，属于工作区，不属于插件。
- 仓库面向开源：MIT、英文 README + 中文 README、截图、`bin` 入口、`files` 清单、`exports` 补齐。
- 测试 29 项（宿主 8 / 浏览器 5 / 工具 12 / standalone 4）。

## 8. 后续

- 一次「改写」现在直接发送，没有撤销按钮：撤销要等 agent 解释完、或者用画布的 `撤销`（恢复 `history/` 最近一份快照）。
- 多个画布并排（一画布一 tab）只要 definition 加 `multiple: true` 并把选中的画布放进 tab 导航参数。
- 验收后可以把 `~/llm` 的 `CLAUDE.md` 的「讨论画布」段落补一行：DSH 面板也可直接读。
