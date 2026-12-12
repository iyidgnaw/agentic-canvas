# 讨论画布

在一问一答的节点图上做技术讨论：画布在右侧边栏，聊天在左边，画布上的操作由会话里的 agent 用 `canvas_*` 工具完成。

## 它做什么

- 右侧边栏多一个 **Canvas** tab，与 Files / Terminal / Browser 并列；可拖宽，也可以点 **Fullscreen** 让它铺满整个窗口（聊天折叠到背后）。
- 面板列出当前会话工作目录下的 `*.canvas.json`（按改动时间倒序），选中即渲染：平移、缩放、小地图、阅读模式、节点内 Archify 图、划词追问都在。主题跟随 DSH 的明暗配色。
- 画布里选中一段点 **追问**：问题先落成 `pending` 节点写进 JSON，这段提问出现在聊天输入框里，回车才发送。
- 选中一段点 **改写**、对某个回答点 **合并**、或者在画布底部输入框直接下指令：这些会**直接发进当前会话**，由 agent 用 `canvas_*` 工具改画布并在聊天里解释。
- agent 写回后，文件监听把新内容推给画布，画布自动重绘，不用刷新页面。

## 工具

会话里的 agent 拿到 13 个 `canvas_*` 工具：`canvas_list`、`canvas_state`、`canvas_node`、`canvas_create`、`canvas_update`、`canvas_delete`、`canvas_answer`、`canvas_edge`、`canvas_arrange`、`canvas_focus`、`canvas_highlight`、`canvas_ui`、`canvas_attach_diagram`。

所以「整理一下布局」「把 q2 的结论并到 a1」「给这个回答配张图」这些话在聊天里说就行，不需要你手动改 JSON。

## 怎么用

1. 打开右侧边栏（会话标题栏的展开按钮），在向导页里点 **Canvas**；或从 tab 条的添加菜单里选它。
2. 工作目录下没有画布时，面板会提示：在 `tmp/<topic>/` 下放一个 `topic.canvas.json` 即可，agent 也能建。
3. 想只看画布：点右侧边栏头部的 **Fullscreen**，聊天折叠，再点一次恢复。

## 边界与已知限制

- 渲染器随插件发货（`renderer/template.html`），可用 `templatePath` 指到别的模板；模板若缺了数据占位符或 API 基址那一行，面板会明确报错而不是静默画半个画布。
- 面板内不叫模型：改写 / 合并会转成聊天消息。
- 面板只读当前会话工作目录内的画布与画布目录旁的静态资源。
- 面板打开时相机按面板宽度重新适配，且不把视角写回 JSON —— 保存的视角留给 standalone。
- 同一个仓库里的 `npx dsh-canvas serve` 能在没有 DSH 的情况下看 / 编辑同一份文件（不回答追问）。
