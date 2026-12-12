# Agentic Canvas

A local-first canvas for long-form Q&A. One topic is one JSON file; each answer is a node. You can select text to ask a follow-up, edit a node inline, merge a follow-up back into its source, and let an agent create, move, restyle, and connect nodes through tools.

The canvas is a single static HTML page served by a small local Node process. No database, no framework, no build pipeline. Markdown rendering is the only vendored dependency.

![Agentic Canvas demo](assets/demo.png)

## Features

- Infinite canvas with pan, zoom, minimap, fit, search, and a reading panel
- One node per question or answer; follow-ups can branch or merge back
- Learning notes synthesized from selected nodes, with source edges and follow-up support
- Select text inside an answer or note to **ask**, **rewrite**, or **edit**
- Inline node editing with revision checks
- Agent loop with tool calling: nodes, edges, layout, camera, theme, reader, highlights
- Optional [Archify](https://github.com/tt-a1i/archify) diagram generation embedded as SVG/HTML
- Local server with SSE updates, history snapshots, undo, and provider settings
- Providers: `mock` (no key), `openai-compatible`, `anthropic` (API key or bearer token)

## Quickstart

Requires Node.js 20.11 or newer.

```bash
git clone https://github.com/iyidgnaw/agentic-canvas.git
cd agentic-canvas

# Build the demo as a standalone HTML file
node build.mjs examples/demo.topic.canvas.json examples/demo.canvas.html

# Or run the interactive canvas
node serve.mjs examples/demo.topic.canvas.json --port 8787
```

Open http://127.0.0.1:8787/.

The default provider is `mock`, so the full ask/edit/agent loop works without an API key. To use a real model, open the ⚙ settings in the top right.

## Configuration

The server reads provider settings from `config.json` at the repository root, or from environment variables. Environment variables win.

| Variable | Meaning |
|:--|:--|
| `CANVAS_LLM_PROVIDER` | `mock`, `openai-compatible`, or `anthropic` |
| `CANVAS_LLM_BASE_URL` | API base URL |
| `CANVAS_LLM_API_KEY` | Provider key |
| `CANVAS_LLM_AUTH_MODE` | `x-api-key` or `bearer` (Anthropic-compatible gateways) |
| `CANVAS_LLM_MODEL` | Model name |
| `CANVAS_LLM_MAX_TOKENS` | Per-call output cap (not context length) |

Settings written from the UI go to `config.json`, which is gitignored. The key stays server-side and is never returned to the browser.

Examples:

```text
# Anthropic
provider: anthropic
base_url: https://api.anthropic.com
model:    claude-sonnet-5-5
auth:     x-api-key

# OpenAI-compatible
provider: openai-compatible
base_url: https://api.openai.com/v1
model:    gpt-4o-mini

# Any Anthropic-compatible gateway that uses bearer auth
provider: anthropic
base_url: https://gateway.example.com/provider
model:    your-model-id
auth:     bearer
```

## Agent tools

`GET /api/tools` returns the full JSON Schema. The agent can call:

| Tool | Purpose |
|:--|:--|
| `canvas_get_state` | Compact node/edge/view/UI state |
| `canvas_get_node` | One node; summary by default, full body on request |
| `canvas_create_node` | Create question/answer/note with optional position, size, style, anchor |
| `canvas_update_node` | Edit title/body/status/position/size/style/anchor |
| `canvas_delete_node` | Delete a node with no children |
| `canvas_create_edge` | Create an edge |
| `canvas_delete_edge` | Delete an edge |
| `canvas_answer_question` | Create an answer for a question and link it |
| `canvas_create_note` | Synthesize a note from source nodes and add `synthesizes` edges |
| `canvas_create_diagram` | Generate an Archify diagram and attach it to a node |
| `canvas_arrange` | Re-layout: compact, layered, force, radial, or grid |
| `canvas_set_view` | Camera x/y/zoom, focus, selection, reader |
| `canvas_focus_node` | Center on a node |
| `canvas_set_ui` | Theme, reading mode, merged-node visibility |
| `canvas_highlight` | Highlight nodes or a quote |
| `canvas_open_reader` | Open the reading panel |

Positions, sizes, camera, theme, and selection are data in the topic JSON. The agent can change them, and the UI applies them; the layout is not hard-coded in the renderer.

## Notes

A note is a **snapshot synthesized from one or more nodes**, not a live view. Sources are recorded as edges; the note body is independent and can be edited, asked about, or merged into.

```json
{
  "id": "n1",
  "kind": "note",
  "title": "KV cache notes",
  "body_md": "...",
  "parent": "a1",
  "status": "draft",
  "revision": 1,
  "style": { "tone": "blue" }
}
```

```json
{ "from": "a1", "to": "n1", "kind": "synthesizes", "label": "整理" }
```

- `synthesizes` goes **source → note**
- `parent` is the primary source for layout; a note can have many sources
- `POST /api/notes` or `canvas_create_note` creates the note and source edges
- A question can anchor to a note; an answer can merge back into it
- `GET /api/state` and `canvas_get_node` return derived `sources` for notes
- Re-synthesizing rewrites the note and bumps `revision`; sources do not auto-update it

## Diagrams

`canvas_create_diagram` accepts a small graph spec:

```json
{
  "type": "architecture",
  "title": "Request path",
  "attach_to": "a1",
  "nodes": [
    { "id": "client", "label": "Client", "type": "external" },
    { "id": "api", "label": "API", "type": "backend" }
  ],
  "edges": [{ "from": "client", "to": "api", "label": "HTTPS" }]
}
```

The server translates it into Archify JSON, runs `archify finalize` and `export-svg`, then attaches the HTML/SVG to the node. The canvas shows the SVG preview; clicking it opens the full interactive diagram inside an iframe overlay.

Archify is optional. If it is not installed, text editing and the rest of the agent loop still work; diagram calls return an installation error. The default lookup path is `~/.claude/skills/archify/bin/archify.mjs`; set `ARCHIFY_BIN` to override it.

## Data model

```json
{
  "schema_version": 1,
  "meta": { "title": "Topic", "revision": 0 },
  "nodes": [
    {
      "id": "q1",
      "kind": "question",
      "round": 1,
      "title": "Question",
      "body_md": "Markdown",
      "parent": "a1",
      "status": "pending",
      "anchor": { "quote": "selected source text" },
      "x": 80, "y": 80, "w": 560, "h": 220,
      "style": { "tone": "amber", "opacity": 1, "collapsed": false },
      "revision": 1
    }
  ],
  "edges": [{ "from": "q1", "to": "a1", "label": "answer", "kind": "answer" }],
  "main_path": ["q1", "a1"],
  "view": { "x": 0, "y": 0, "k": 1, "selected": null, "reader": null },
  "ui": { "theme": "auto", "reading_mode": false, "show_merged": false }
}
```

`kind` is `question`, `answer`, or `note`. `status` is `pending`, `answered`, `draft`, `merged`, or `done`. Edge kinds are `answer`, `followup`, `synthesizes`, `reference`, and `merged`. Every write creates a full JSON snapshot under `history/`; the Undo button restores the latest one.

## Security and privacy

- The server binds `127.0.0.1` by default.
- `config.json` is gitignored and mode 0600.
- The browser never receives the API key.
- Topic content is sent to the configured LLM provider when you ask the agent.
- There is no telemetry.
- Markdown is rendered with a small sanitizer; this is not a hardened sandbox. Do not open untrusted topic files.

## Status

Early. The core canvas, editing, merge, agent loop, and Archify integration are usable, but the API and JSON schema may change.

## License

MIT. See [LICENSE](LICENSE) and [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
