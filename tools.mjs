import { findNode, newId, nowIso } from "./store.mjs";
import { arrange } from "./layout.mjs";
import { createArchifyDiagram } from "./diagrams.mjs";

const ID_RE = /^[a-zA-Z][a-zA-Z0-9_-]*$/;

export const TOOL_DEFS = [
  {
    name: "canvas_get_state",
    description: "读取画布的紧凑状态：节点(id/kind/title/round/status/parent/位置/尺寸)、边、相机 view、UI 状态。不含正文，token 很省。",
    parameters: {
      type: "object",
      properties: {
        include_preview: { type: "boolean", description: "是否附带每个节点的正文前 80 字" },
      },
      additionalProperties: false,
    },
  },
  {
    name: "canvas_get_node",
    description: "读取单个节点的完整信息；默认只返回正文前 600 字，需要全文时传 include_body=true。",
    parameters: {
      type: "object",
      properties: {
        id: { type: "string" },
        include_body: { type: "boolean" },
      },
      required: ["id"],
      additionalProperties: false,
    },
  },
  {
    name: "canvas_create_node",
    description: "创建一个节点（question / answer / note），可直接指定位置、尺寸和样式；带 parent 时自动连边。",
    parameters: {
      type: "object",
      properties: {
        kind: { type: "string", enum: ["question", "answer", "note"] },
        title: { type: "string" },
        body_md: { type: "string" },
        parent: { type: "string" },
        round: { type: "number" },
        x: { type: "number" },
        y: { type: "number" },
        w: { type: "number" },
        h: { type: "number" },
        style: {
          type: "object",
          properties: {
            tone: { type: "string", enum: ["amber", "green", "blue", "rose", "slate"] },
            opacity: { type: "number", minimum: 0.1, maximum: 1 },
            collapsed: { type: "boolean" },
          },
          additionalProperties: false,
        },
        anchor: {
          type: "object",
          properties: { quote: { type: "string" } },
          additionalProperties: false,
        },
      },
      required: ["kind", "title"],
      additionalProperties: false,
    },
  },
  {
    name: "canvas_create_note",
    description: "从若干 source node 整理出一篇学习笔记（note，快照）。先读 sources 写完整 md，再调用本工具；会创建 source→note 的 synthesizes 边。note 默认 status=draft，parent 默认第一个 source。",
    parameters: {
      type: "object",
      properties: {
        title: { type: "string" },
        body_md: { type: "string" },
        source_ids: { type: "array", minItems: 1, items: { type: "string" } },
        parent: { type: "string" },
        status: { type: "string", enum: ["draft", "done"] },
        x: { type: "number" },
        y: { type: "number" },
        w: { type: "number" },
        h: { type: "number" },
      },
      required: ["title", "body_md", "source_ids"],
      additionalProperties: false,
    },
  },
  {
    name: "canvas_update_node",
    description: "修改节点的标题、正文、状态、位置、尺寸、样式或锚点。只传需要改的字段。",
    parameters: {
      type: "object",
      properties: {
        id: { type: "string" },
        patch: {
          type: "object",
          properties: {
            title: { type: "string" },
            body_md: { type: "string" },
            status: { type: "string", enum: ["pending", "answered", "merged", "done", "streaming", "draft"] },
            x: { type: "number" },
            y: { type: "number" },
            w: { type: "number" },
            h: { type: "number" },
            style: {
              type: "object",
              properties: {
                tone: { type: "string", enum: ["amber", "green", "blue", "rose", "slate"] },
                opacity: { type: "number", minimum: 0.1, maximum: 1 },
                collapsed: { type: "boolean" },
              },
              additionalProperties: false,
            },
            anchor: {
              type: "object",
              properties: { quote: { type: "string" } },
              additionalProperties: false,
            },
          },
          additionalProperties: false,
        },
      },
      required: ["id", "patch"],
      additionalProperties: false,
    },
  },
  {
    name: "canvas_delete_node",
    description: "删除一个没有子节点的节点及其边。有子节点时先处理子节点。",
    parameters: {
      type: "object",
      properties: { id: { type: "string" } },
      required: ["id"],
      additionalProperties: false,
    },
  },
  {
    name: "canvas_create_edge",
    description: "在两个节点之间创建一条边。",
    parameters: {
      type: "object",
      properties: {
        from: { type: "string" },
        to: { type: "string" },
        label: { type: "string" },
        kind: { type: "string", enum: ["answer", "followup", "reference", "merged"] },
      },
      required: ["from", "to"],
      additionalProperties: false,
    },
  },
  {
    name: "canvas_delete_edge",
    description: "按 id 或 from/to 删除一条边。",
    parameters: {
      type: "object",
      properties: {
        id: { type: "string" },
        from: { type: "string" },
        to: { type: "string" },
      },
      additionalProperties: false,
    },
  },
  {
    name: "canvas_answer_question",
    description: "为指定 question 节点创建 answer 节点并连边，同时把 question 标为 answered。写学习回答时优先用这个工具。",
    parameters: {
      type: "object",
      properties: {
        question_id: { type: "string" },
        body_md: { type: "string" },
        title: { type: "string" },
      },
      required: ["question_id", "body_md"],
      additionalProperties: false,
    },
  },
  {
    name: "canvas_create_diagram",
    description: "用 Archify 生成一张可交互图并挂到指定 node。需要画图时必须用这个工具；不要输出 ASCII/字符画，不要让用户自己画或贴 markdown。先写正文拿到 answer id，再调用本工具，attach_to=answer id。",
    parameters: {
      type: "object",
      properties: {
        type: { type: "string", enum: ["architecture", "workflow"] },
        title: { type: "string" },
        nodes: {
          type: "array",
          minItems: 2,
          items: {
            type: "object",
            properties: {
              id: { type: "string" },
              label: { type: "string" },
              sublabel: { type: "string" },
              type: { type: "string", enum: ["frontend", "backend", "database", "cloud", "security", "messagebus", "external"] },
              tag: { type: "string" },
            },
            required: ["id", "label"],
            additionalProperties: false,
          },
        },
        edges: {
          type: "array",
          items: {
            type: "object",
            properties: {
              from: { type: "string" },
              to: { type: "string" },
              label: { type: "string" },
            },
            required: ["from", "to"],
            additionalProperties: false,
          },
        },
        attach_to: { type: "string" },
      },
      required: ["type", "title", "nodes", "edges", "attach_to"],
      additionalProperties: false,
    },
  },
  {
    name: "canvas_arrange",
    description: "按当前图结构重新排布所有节点。strategy: compact（默认，双列蛇形）/ layered（单列分层）/ force（自然图布局）/ radial（径向）/ grid（网格）。会写入每个节点的 x/y。",
    parameters: {
      type: "object",
      properties: {
        strategy: { type: "string", enum: ["compact", "force", "layered", "radial", "grid"] },
      },
      additionalProperties: false,
    },
  },
  {
    name: "canvas_set_view",
    description: "控制相机和可见状态：平移 x/y、缩放 k、聚焦某个节点 focus_node、选中 selected、打开阅读面板 reader。UI 会立即应用。",
    parameters: {
      type: "object",
      properties: {
        x: { type: "number" },
        y: { type: "number" },
        k: { type: "number", minimum: 0.15, maximum: 3 },
        focus_node: { type: "string" },
        selected: { type: "string" },
        reader: { type: "string" },
      },
      additionalProperties: false,
    },
  },
  {
    name: "canvas_focus_node",
    description: "把相机居中到某个节点并选中它。",
    parameters: {
      type: "object",
      properties: { id: { type: "string" } },
      required: ["id"],
      additionalProperties: false,
    },
  },
  {
    name: "canvas_set_ui",
    description: "控制画布 UI：主题 theme(auto/light/dark)、阅读模式 reading_mode、是否显示已合并节点 show_merged。",
    parameters: {
      type: "object",
      properties: {
        theme: { type: "string", enum: ["auto", "light", "dark"] },
        reading_mode: { type: "boolean" },
        show_merged: { type: "boolean" },
      },
      additionalProperties: false,
    },
  },
  {
    name: "canvas_highlight",
    description: "高亮一组节点或一段文字，用于引导阅读；不会改动内容。",
    parameters: {
      type: "object",
      properties: {
        node_ids: { type: "array", items: { type: "string" } },
        quote: { type: "string" },
      },
      required: ["node_ids"],
      additionalProperties: false,
    },
  },
  {
    name: "canvas_open_reader",
    description: "在右侧阅读面板打开某个节点。",
    parameters: {
      type: "object",
      properties: { id: { type: "string" } },
      required: ["id"],
      additionalProperties: false,
    },
  },
];

function preview(text, n = 80) {
  return String(text || "").replace(/[#*`>\n]/g, " ").replace(/\s+/g, " ").trim().slice(0, n);
}

function sourcesOf(data, id) {
  return (data.edges || [])
    .filter((e) => e.to === id && e.kind === "synthesizes")
    .map((e) => findNode(data, e.from))
    .filter(Boolean);
}

export function nodeSummary(n, includePreview = false, data = null) {
  return {
    id: n.id,
    kind: n.kind,
    title: n.title,
    round: n.round,
    status: n.status,
    parent: n.parent || null,
    x: n.x,
    y: n.y,
    w: n.w,
    h: n.h,
    anchor: n.anchor?.quote || null,
    ...(n.kind === "note" && data ? { sources: sourcesOf(data, n.id).map((s) => ({ id: s.id, title: s.title, kind: s.kind })) } : {}),
    ...(includePreview ? { preview: preview(n.body_md) } : {}),
  };
}

export function compactState(data, includePreview = false) {
  return {
    meta: { title: data.meta?.title, revision: data.meta?.revision || 0 },
    view: data.view || null,
    ui: data.ui || null,
    nodes: (data.nodes || []).map((n) => nodeSummary(n, includePreview, data)),
    edges: data.edges || [],
    main_path: data.main_path || [],
  };
}

function ok(result, kind = "none", snapshot = false) {
  return { ok: true, result, kind, snapshot };
}
function fail(error) {
  return { ok: false, error, kind: "none", snapshot: false };
}

function addEdge(data, from, to, label, kind) {
  data.edges = data.edges || [];
  if (data.edges.some((e) => e.from === from && e.to === to)) return null;
  const edge = { id: newId("e"), from, to, label: label || "", kind: kind || "reference" };
  data.edges.push(edge);
  return edge;
}

export async function executeTool(name, args = {}, data, ctx = {}) {
  const now = nowIso();
  switch (name) {
    case "canvas_get_state":
      return ok(compactState(data, Boolean(args.include_preview)), "none", false);

    case "canvas_get_node": {
      const n = findNode(data, args.id);
      if (!n) return fail("node 不存在");
      const body = String(n.body_md || "");
      return ok({
        ...n,
        body_md: args.include_body ? body : clip(body, 600),
        body_chars: body.length,
        ...(n.kind === "note" ? { sources: sourcesOf(data, n.id).map((s) => ({ id: s.id, title: s.title, kind: s.kind })) } : {}),
      });
    }

    case "canvas_create_node": {
      if (!["question", "answer", "note"].includes(args.kind)) return fail("kind 必须是 question / answer / note");
      if (!args.title) return fail("title 必填");
      const parent = args.parent ? findNode(data, args.parent) : null;
      if (args.parent && !parent) return fail("parent 不存在");
      const id = args.id && ID_RE.test(args.id) ? args.id : newId(args.kind === "question" ? "q" : args.kind === "answer" ? "a" : "n");
      if (findNode(data, id)) return fail("id 已存在");
      const node = {
        id,
        kind: args.kind,
        title: String(args.title),
        body_md: String(args.body_md || ""),
        round: Number(args.round) || (parent?.round || 1),
        parent: args.parent || null,
        status: args.kind === "question" ? "pending" : args.kind === "note" ? "draft" : "done",
        revision: 1,
        created: now,
        updated: now,
        x: Number.isFinite(args.x) ? args.x : (parent ? parent.x + (parent.w || 560) + 120 : 200),
        y: Number.isFinite(args.y) ? args.y : (parent ? parent.y : 200),
        w: Number(args.w) || 560,
        h: Number(args.h) || (args.kind === "question" ? 220 : 520),
        ...(args.style ? { style: args.style } : {}),
        ...(args.anchor ? { anchor: args.anchor } : {}),
      };
      data.nodes.push(node);
      if (node.parent) {
        addEdge(
          data,
          node.parent,
          id,
          node.kind === "question" ? "追问" : node.kind === "answer" ? "回答" : "关联",
          node.kind === "question" ? "followup" : node.kind === "answer" ? "answer" : "reference",
        );
      }
      return ok({ id, kind: node.kind, title: node.title }, "topic", true);
    }

    case "canvas_create_note": {
      const title = String(args.title || "").trim();
      if (!title) return fail("title 必填");
      const sourceIds = Array.isArray(args.source_ids) ? [...new Set(args.source_ids.map(String))] : [];
      if (!sourceIds.length) return fail("source_ids 至少 1 个");
      const sources = sourceIds.map((id) => findNode(data, id)).filter(Boolean);
      if (sources.length !== sourceIds.length) return fail("source_ids 中有不存在的节点");
      const parentId = args.parent ? String(args.parent) : sourceIds[0];
      if (!sourceIds.includes(parentId)) return fail("parent 必须在 source_ids 中");
      const parent = findNode(data, parentId);
      const id = newId("n");
      const now = nowIso();
      const note = {
        id,
        kind: "note",
        round: Math.max(0, ...data.nodes.map((n) => Number(n.round) || 0)) + 1,
        title,
        body_md: String(args.body_md || ""),
        parent: parentId,
        status: args.status === "done" ? "done" : "draft",
        revision: 1,
        created: now,
        updated: now,
        x: Number.isFinite(args.x) ? args.x : (parent?.x || 0) + (parent?.w || 560) + 120,
        y: Number.isFinite(args.y) ? args.y : (parent?.y || 0),
        w: Number(args.w) || 560,
        h: Number(args.h) || 420,
        style: { tone: "blue" },
      };
      data.nodes.push(note);
      for (const s of sources) addEdge(data, s.id, id, "整理", "synthesizes");
      return ok({ id, sources: sourceIds }, "topic", true);
    }

    case "canvas_update_node": {
      const n = findNode(data, args.id);
      if (!n) return fail("node 不存在");
      const p = args.patch || {};
      let content = false;
      if (p.title != null) { n.title = String(p.title); content = true; }
      if (p.body_md != null) { n.body_md = String(p.body_md); content = true; }
      if (p.status != null) { n.status = p.status; content = true; }
      if (p.anchor != null) { n.anchor = p.anchor; content = true; }
      if (Number.isFinite(p.x)) n.x = p.x;
      if (Number.isFinite(p.y)) n.y = p.y;
      if (Number.isFinite(p.w)) n.w = Math.max(220, p.w);
      if (Number.isFinite(p.h)) n.h = Math.max(120, p.h);
      if (p.style) {
        n.style = { ...(n.style || {}), ...p.style };
        content = content || p.style.collapsed !== undefined;
      }
      n.revision = (n.revision || 0) + 1;
      n.updated = now;
      return ok({ id: n.id, changed: Object.keys(p) }, content ? "topic" : "layout", content);
    }

    case "canvas_delete_node": {
      const n = findNode(data, args.id);
      if (!n) return fail("node 不存在");
      const children = data.nodes.filter((x) => x.parent === n.id);
      if (children.length) return fail(`还有 ${children.length} 个子节点，先处理它们`);
      data.nodes = data.nodes.filter((x) => x.id !== n.id);
      data.edges = (data.edges || []).filter((e) => e.from !== n.id && e.to !== n.id);
      return ok({ deleted: n.id }, "topic", true);
    }

    case "canvas_create_edge": {
      if (!findNode(data, args.from) || !findNode(data, args.to)) return fail("from/to 节点不存在");
      const edge = addEdge(data, args.from, args.to, args.label, args.kind);
      if (!edge) return fail("边已存在");
      return ok({ id: edge.id }, "topic", true);
    }

    case "canvas_delete_edge": {
      const before = (data.edges || []).length;
      data.edges = (data.edges || []).filter((e) => {
        if (args.id && e.id === args.id) return false;
        if (args.from && args.to && e.from === args.from && e.to === args.to) return false;
        return true;
      });
      if (data.edges.length === before) return fail("没有匹配的边");
      return ok({ deleted: before - data.edges.length }, "topic", true);
    }

    case "canvas_answer_question": {
      const q = findNode(data, args.question_id);
      if (!q || q.kind !== "question") return fail("question 不存在");
      if (!args.body_md) return fail("body_md 必填");
      const id = newId("a");
      const answer = {
        id,
        kind: "answer",
        round: q.round || 1,
        title: String(args.title || ("回答：" + String(q.title || "问题").replace(/^追问[:：]\s*/, ""))),
        body_md: String(args.body_md),
        parent: q.id,
        status: "done",
        revision: 1,
        created: now,
        updated: now,
        x: (q.x || 0) + (q.w || 560) + 120,
        y: q.y || 0,
        w: 560,
        h: 520,
      };
      data.nodes.push(answer);
      q.status = "answered";
      q.updated = now;
      q.revision = (q.revision || 0) + 1;
      addEdge(data, q.id, id, "回答", "answer");
      return ok({ id, question_id: q.id }, "topic", true);
    }

    case "canvas_create_diagram":
      return await createArchifyDiagram(args, data, ctx);

    case "canvas_arrange": {
      const strategy = args.strategy || "compact";
      arrange(data, strategy);
      return ok({ strategy, nodes: data.nodes.length }, "layout", true);
    }

    case "canvas_set_view": {
      data.view = data.view || {};
      if (Number.isFinite(args.x)) data.view.x = args.x;
      if (Number.isFinite(args.y)) data.view.y = args.y;
      if (Number.isFinite(args.k)) data.view.k = Math.max(0.15, Math.min(3, args.k));
      if (args.focus_node) {
        const n = findNode(data, args.focus_node);
        if (!n) return fail("focus_node 不存在");
        data.view.focus = n.id;
        data.view.selected = n.id;
      }
      if (args.selected !== undefined) {
        if (args.selected && !findNode(data, args.selected)) return fail("selected 节点不存在");
        data.view.selected = args.selected || null;
      }
      if (args.reader !== undefined) {
        if (args.reader && !findNode(data, args.reader)) return fail("reader 节点不存在");
        data.view.reader = args.reader || null;
      }
      return ok({ view: data.view }, "view", false);
    }

    case "canvas_focus_node": {
      const n = findNode(data, args.id);
      if (!n) return fail("node 不存在");
      data.view = data.view || {};
      data.view.focus = n.id;
      data.view.selected = n.id;
      return ok({ focus: n.id }, "view", false);
    }

    case "canvas_set_ui": {
      data.ui = data.ui || {};
      if (args.theme !== undefined) data.ui.theme = args.theme;
      if (args.reading_mode !== undefined) data.ui.reading_mode = Boolean(args.reading_mode);
      if (args.show_merged !== undefined) data.ui.show_merged = Boolean(args.show_merged);
      return ok({ ui: data.ui }, "ui", false);
    }

    case "canvas_highlight": {
      const ids = Array.isArray(args.node_ids) ? args.node_ids.filter((id) => findNode(data, id)) : [];
      return ok({ node_ids: ids, quote: args.quote || "" }, "highlight", false);
    }

    case "canvas_open_reader": {
      const n = findNode(data, args.id);
      if (!n) return fail("node 不存在");
      data.view = data.view || {};
      data.view.reader = n.id;
      data.view.selected = n.id;
      return ok({ reader: n.id }, "view", false);
    }

    default:
      return fail(`未知工具: ${name}`);
  }
}

function clip(text, max) {
  return text.length <= max ? text : text.slice(0, max) + "…";
}
