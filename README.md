# Agentic Canvas

A local-first discussion canvas for long-form Q&A. One topic is one JSON file; one node is one question or one answer. Select text to ask a follow-up, rewrite a passage, or merge an answer back into the node it came from — and the whole discussion stays visible as a map instead of a scroll.

It runs in two places: as a **tab in the DeepSeek Harness sidebar**, where the agent you are already talking to operates it, or as a **standalone viewer** you can `npx`-run with no agent at all.

Ask a question about any passage — the question becomes a node, the agent answers it, and the map grows:

![Selecting a passage, asking, and the answer landing as a new node](assets/ask.gif)

Hand it a messy pile of nodes and say "tidy this up" — it lays the graph out along the reading path:

![Overlapping nodes re-laid into a left-to-right flow](assets/arrange.gif)

## One agent, not two

The canvas has no model of its own: no provider key, no settings dialog, no second agent loop ticking next to the one you are talking to.

Instead the canvas is a **tool surface**. In DSH it registers thirteen `canvas_*` tools, so "answer this question", "rewrite that paragraph", "tidy the layout", "hang this diagram on that node" are just tool calls in the conversation you were already having. A question asked inside the canvas becomes a `pending` node **and** a message in the chat — the answer comes back as a new node, and the canvas redraws from the file.

Standalone keeps the picture and the editor, and says plainly that answering needs an agent.

## Two faces

| | In DeepSeek Harness | Standalone |
|:--|:--|:--|
| Open it | Right sidebar → **Canvas** (or the tab strip's add menu) | `npx agentic-canvas serve topic.canvas.json` |
| Ask / rewrite / merge | Sent to the session's agent, which edits the canvas with tools | Not available — the canvas says so |
| Pan, zoom, read, edit, drag nodes | Yes | Yes |
| Fullscreen (chat folded away) | Yes, the tab strip's **Fullscreen** | — |
| Live updates | SSE from the file watcher | SSE from the file watcher |

Select text inside a node and the toolbar offers **追问 / 改写 / 编辑** (ask / rewrite / edit). Ask waits for you to press Enter; rewrite and merge are sent immediately, because clicking was already the decision. If the input box already has text in it, nothing is sent on your behalf.

## The file

```text
<topic>/
├── topic.canvas.json    # the canvas: nodes / edges / main_path / view / ui
├── history/             # a snapshot before every write; undo reads the newest
├── diagrams/            # SVGs and interactive HTML hung on nodes
└── canvas.html          # optional static build
```

```json
{
  "schema_version": 1,
  "meta": { "title": "KV cache", "revision": 3 },
  "nodes": [
    { "id": "q1", "kind": "question", "round": 1, "title": "Why does it use memory",
      "body_md": "Does decode recompute attention over the whole prefix?", "parent": null,
      "status": "pending", "x": 80, "y": 80, "w": 560, "h": 220 },
    { "id": "a1", "kind": "answer", "round": 1, "title": "Answer",
      "body_md": "No — k and v are kept, and that is what costs memory.", "parent": "q1",
      "status": "done", "x": 780, "y": 80, "w": 560, "h": 320 }
  ],
  "edges": [{ "from": "q1", "to": "a1", "label": "answer", "kind": "answer" }],
  "main_path": ["q1", "a1"],
  "view": { "x": 0, "y": 0, "k": 1, "focus": null, "selected": null, "reader": null },
  "ui": { "theme": "auto", "reading_mode": false, "show_merged": false }
}
```

`kind` is `question` / `answer` / `note`; `status` is `pending` / `answered` / `merged` / `done`. A node may carry `anchor.quote` (the passage a follow-up hangs on) and `diagrams` (files in `diagrams/`).

Layout is deterministic: `horizontal` (the default — the chain reads left to right, follow-ups stack under the node they belong to), `layered`, `radial`, `grid`, `compact`.

## Tools

Registered for every session in DSH. Arguments take an absolute path, a path relative to the session's working directory, or a canvas title.

| Tool | Purpose |
|:--|:--|
| `canvas_list` / `canvas_state` | List canvases; read the compact state (nodes, edges, camera, ui). |
| `canvas_node` | Read one node in full (600 characters by default). |
| `canvas_create` / `canvas_update` / `canvas_delete` | Create (auto-links to its parent) / rewrite / delete a node. |
| `canvas_answer` | Answer a question: append an answer node and mark the question answered. |
| `canvas_edge` | Link or unlink two nodes. |
| `canvas_arrange` | Re-lay the graph — deterministic, no model call. |
| `canvas_focus` / `canvas_highlight` / `canvas_ui` | Move the camera to a node / flash a highlight / switch theme and reading mode. |
| `canvas_attach_diagram` | Hang an SVG/HTML diagram (for example an Archify export) on a node. |

More than one agent can drive the same file: the panel, the CLI and the agent's own file tools all converge on `topic.canvas.json`, and whichever writes last publishes `topic` to every open panel.

## Install

In DeepSeek Harness (0.2.x with the right sidebar): **Plugins → Add plugin**, pointing at this directory, or the `plugin_manager` tool with `install_bundle`. The bundle ships its own patch.

Manual installation:

```sh
ln -s /path/to/agentic-canvas ~/.dsh/profiles/node_modules/dsh-agentic-canvas
```

```yaml
# ~/.dsh/profiles/web/cordis.patch.yml
- insert:
    - id: dsh-agentic-canvas
      name: 'dsh-agentic-canvas'
```

Without DSH:

```sh
git clone https://github.com/iyidgnaw/dsh-agentic-canvas.git
cd agentic-canvas
node bin/canvas.mjs serve examples/demo.topic.canvas.json --port 8787
node bin/canvas.mjs build examples/demo.topic.canvas.json   # → a single read-only HTML file
```

## How it is put together

![The whole graph](assets/canvas.png)

```text
lib/page.js       the renderer page: inject the canvas, rewrite one API line
lib/api.js        the HTTP API (one implementation, both hosts)
lib/store.js      read / write / snapshot / geometry / layout algorithm
lib/channels.js   one SSE channel + file watcher per canvas
lib/tools.js      the agent's canvas_* tools
lib/serve.js      the standalone host
index.js          the DSH host half: routes + tool registration
client.js         the DSH browser half: the canvas tab
renderer/         template.html + vendored marked — the page both hosts draw
```

## Limits

- A canvas lives in one working directory; assets are confined to its own folder.
- No collaborative editing: writes are serialized per file, last write wins.
- The panel frames the graph for its own width, anchored at the first node; the camera a standalone window saved stays with standalone.
- The renderer template is a contract: it needs its data placeholder and its API-base line, and the host fails loudly rather than drawing half a canvas.

## Credits

Markdown rendering by [marked](https://github.com/markedjs/marked) (MIT), vendored in `renderer/vendor/`. Diagrams can be produced by [Archify](https://github.com/tt-a1i/archify); they are plain files hung on a node. See [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).

## License

MIT. See [LICENSE](LICENSE).
