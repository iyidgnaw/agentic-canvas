#!/usr/bin/env node
import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { TopicStore, findNode, newId, nowIso, validateTopic } from "./store.mjs";
import { buildHtml } from "./build.mjs";
import {
  loadConfig,
  publicConfig,
  saveConfig,
  runAgent,
  proposeMerge,
  proposeRewrite,
} from "./agent.mjs";
import { TOOL_DEFS, executeTool, compactState } from "./tools.mjs";
import { arrange, ensurePositions } from "./layout.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));

function parseArgs(argv) {
  const out = { file: null, port: 8787, host: "127.0.0.1" };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--port") out.port = Number(argv[++i]);
    else if (a === "--host") out.host = argv[++i];
    else if (!out.file) out.file = a;
  }
  return out;
}

const args = parseArgs(process.argv.slice(2));
if (!args.file) {
  console.error("用法: node tools/canvas/serve.mjs <topic.canvas.json> [--port 8787] [--host 127.0.0.1]");
  process.exit(2);
}

const store = new TopicStore(path.resolve(args.file));
let topic = store.read();
ensureVisualState(topic);
const beforeInit = JSON.stringify(topic);
const moved = ensurePositions(topic);
if (moved || JSON.stringify(topic) !== beforeInit) {
  store.write(topic, "init-layout", { snapshot: false, bumpRevision: false });
}
let html = "";
let lastSerialized = JSON.stringify(topic);
const proposals = new Map();
const clients = new Set();
const jobs = new Map();

function ensureVisualState(data) {
  data.view = data.view || { x: 0, y: 0, k: 1, selected: null, reader: null };
  data.ui = data.ui || { theme: "auto", reading_mode: false, show_merged: false };
  for (const n of data.nodes || []) {
    if (!n.w) n.w = 560;
    if (!n.h) n.h = n.kind === "question" ? 220 : 520;
  }
}

function rebuild() {
  const errors = validateTopic(topic);
  if (errors.length) throw new Error("topic 校验失败：\n- " + errors.join("\n- "));
  html = buildHtml(topic);
}
rebuild();

function json(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(body),
    "access-control-allow-origin": "*",
    "cache-control": "no-store",
  });
  res.end(body);
}

function text(res, status, body, type = "text/plain; charset=utf-8") {
  res.writeHead(status, {
    "content-type": type,
    "content-length": Buffer.byteLength(body),
    "access-control-allow-origin": "*",
    "cache-control": "no-store",
  });
  res.end(body);
}

function readBody(req, limit = 2 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on("data", (c) => {
      size += c.length;
      if (size > limit) { reject(new Error("请求体过大")); req.destroy(); return; }
      chunks.push(c);
    });
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8");
      if (!raw) return resolve({});
      try { resolve(JSON.parse(raw)); }
      catch { reject(new Error("请求体不是合法 JSON")); }
    });
    req.on("error", reject);
  });
}

function broadcast(event, data) {
  const payload = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
  for (const res of [...clients]) {
    try { res.write(payload); } catch { clients.delete(res); }
  }
}

function writeTopic(next, op, { snapshot = true, bumpRevision = true } = {}) {
  const errors = validateTopic(next);
  if (errors.length) throw new Error("topic 校验失败：\n- " + errors.join("\n- "));
  store.write(next, op, { snapshot, bumpRevision });
  topic = next;
  lastSerialized = JSON.stringify(topic);
  html = buildHtml(topic);
  broadcast("topic", topic);
  return topic;
}

function writeVisual(next, kind) {
  store.write(next, kind, { snapshot: false, bumpRevision: false });
  topic = next;
  lastSerialized = JSON.stringify(topic);
  html = buildHtml(topic);
  if (kind === "view") broadcast("view", topic.view);
  else if (kind === "ui") broadcast("ui", topic.ui);
}

function providerReady() {
  const cfg = loadConfig();
  return cfg.provider === "mock" || Boolean(cfg.api_key && (cfg.provider !== "openai-compatible" || cfg.base_url));
}

async function runAgentJob(jobId, { questionId = null, message = "" }) {
  let data = store.read();
  ensureVisualState(data);
  const q = questionId ? findNode(data, questionId) : null;
  if (questionId && !q) {
    broadcast("job_error", { job_id: jobId, message: "问题不存在" });
    return;
  }
  const controller = new AbortController();
  jobs.set(jobId, controller);
  broadcast("job_start", {
    job_id: jobId,
    question_id: questionId,
    round: q?.round || 1,
  });

  const commit = (r) => {
    if (r.kind === "topic") {
      writeTopic(data, "agent", { snapshot: r.snapshot !== false, bumpRevision: true });
    } else if (r.kind === "layout") {
      writeTopic(data, "layout", { snapshot: r.snapshot !== false, bumpRevision: false });
    } else if (r.kind === "view") {
      writeVisual(data, "view");
    } else if (r.kind === "ui") {
      writeVisual(data, "ui");
    } else if (r.kind === "highlight") {
      broadcast("highlight", r.result);
    }
  };

  try {
    const result = await runAgent({
      data,
      message,
      questionId,
      execute: async (name, toolArgs, meta) => {
        const r = await executeTool(name, toolArgs, data, { topicDir: store.dir, signal: meta?.signal });
        if (r.ok) commit(r);
        return r;
      },
      onStatus: (s) => broadcast("agent_status", { job_id: jobId, ...s }),
      signal: controller.signal,
    });
    const node = result.answerNodeId ? findNode(topic, result.answerNodeId) : null;
    broadcast("job_done", {
      job_id: jobId,
      topic,
      node,
      content: result.content || "",
      steps: result.steps,
      truncated: Boolean(result.truncated),
    });
  } catch (err) {
    if (controller.signal.aborted) {
      broadcast("job_cancelled", { job_id: jobId });
    } else {
      console.error(err);
      broadcast("job_error", { job_id: jobId, message: err.message || String(err) });
    }
  } finally {
    jobs.delete(jobId);
  }
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url || "/", `http://${req.headers.host || "127.0.0.1"}`);
  const method = req.method || "GET";

  if (method === "OPTIONS") {
    res.writeHead(204, {
      "access-control-allow-origin": "*",
      "access-control-allow-methods": "GET,POST,PUT,DELETE,OPTIONS",
      "access-control-allow-headers": "content-type",
      "access-control-max-age": "86400",
    });
    return res.end();
  }

  try {
    if (url.pathname === "/" || url.pathname === "/canvas.html") {
      return text(res, 200, html, "text/html; charset=utf-8");
    }

    if (url.pathname.startsWith("/diagrams/")) {
      const rel = decodeURIComponent(url.pathname.slice("/diagrams/".length));
      const diagramsDir = path.join(store.dir, "diagrams");
      const full = path.resolve(diagramsDir, rel);
      if (!full.startsWith(diagramsDir + path.sep)) return text(res, 403, "forbidden");
      if (!fs.existsSync(full) || !fs.statSync(full).isFile()) return text(res, 404, "not found");
      const ext = path.extname(full).toLowerCase();
      const type = ext === ".svg" ? "image/svg+xml" : ext === ".png" ? "image/png" : ext === ".html" ? "text/html; charset=utf-8" : "application/octet-stream";
      res.writeHead(200, { "content-type": type, "access-control-allow-origin": "*", "cache-control": "no-cache" });
      return fs.createReadStream(full).pipe(res);
    }

    if (url.pathname === "/api/events" && method === "GET") {
      res.writeHead(200, {
        "content-type": "text/event-stream; charset=utf-8",
        "cache-control": "no-cache, no-store",
        connection: "keep-alive",
        "access-control-allow-origin": "*",
      });
      res.write(": connected\n\n");
      clients.add(res);
      const hb = setInterval(() => { try { res.write(": hb\n\n"); } catch {} }, 20000);
      req.on("close", () => { clearInterval(hb); clients.delete(res); });
      return;
    }

    if (url.pathname === "/api/topic" && method === "GET") return json(res, 200, topic);
    if (url.pathname === "/api/state" && method === "GET") return json(res, 200, compactState(topic, true));
    if (url.pathname === "/api/tools" && method === "GET") return json(res, 200, TOOL_DEFS);
    if (url.pathname === "/api/config" && method === "GET") return json(res, 200, publicConfig());
    if (url.pathname === "/api/config" && method === "POST") {
      const body = await readBody(req);
      return json(res, 200, saveConfig(body));
    }

    if (url.pathname === "/api/questions" && method === "POST") {
      const body = await readBody(req);
      const parent = findNode(topic, body.parent_id);
      if (!parent) return json(res, 404, { error: "parent node 不存在" });
      const textBody = String(body.body_md || "").trim();
      if (!textBody) return json(res, 400, { error: "问题不能为空" });
      const now = nowIso();
      const round = Math.max(0, ...topic.nodes.map((n) => Number(n.round) || 0)) + 1;
      const node = {
        id: newId("q"),
        kind: "question",
        round,
        title: String(body.title || ("追问：" + textBody.slice(0, 40))).trim(),
        body_md: textBody,
        parent: parent.id,
        anchor: { quote: String(body.anchor?.quote || ""), created: now },
        status: "pending",
        revision: 1,
        created: now,
        updated: now,
        x: (parent.x || 0) + (parent.w || 560) + 120,
        y: parent.y || 0,
        w: 560,
        h: 220,
      };
      topic.nodes.push(node);
      topic.edges = topic.edges || [];
      topic.edges.push({ from: parent.id, to: node.id, label: "追问", kind: "followup" });
      writeTopic(topic, "question", { snapshot: true, bumpRevision: true });
      return json(res, 200, { ok: true, node, topic });
    }

    if (url.pathname === "/api/notes" && method === "POST") {
      const body = await readBody(req);
      const r = await executeTool("canvas_create_note", body, topic, { topicDir: store.dir });
      if (!r.ok) return json(res, 400, { error: r.error });
      writeTopic(topic, "note", { snapshot: r.snapshot !== false, bumpRevision: true });
      const node = findNode(topic, r.result.id);
      const sources = (topic.edges || [])
        .filter((e) => e.to === node.id && e.kind === "synthesizes")
        .map((e) => { const s = findNode(topic, e.from); return s ? { id: s.id, title: s.title, kind: s.kind } : null; })
        .filter(Boolean);
      return json(res, 200, { ok: true, node: { ...node, sources }, topic });
    }

    const askMatch = url.pathname === "/api/ask" && method === "POST";
    const agentMatch = url.pathname === "/api/agent" && method === "POST";
    if (askMatch || agentMatch) {
      const body = await readBody(req);
      if (!providerReady()) return json(res, 400, { error: "provider 未配置，先在设置里填 provider / base URL / key" });
      const jobId = newId("job");
      if (askMatch) {
        const q = findNode(topic, body.question_id);
        if (!q || q.kind !== "question") return json(res, 404, { error: "question 不存在" });
        if (q.status === "answered") return json(res, 409, { error: "这个问题已经回答过了" });
        setImmediate(() => runAgentJob(jobId, { questionId: q.id }));
      } else {
        const message = String(body.message || "").trim();
        if (!message) return json(res, 400, { error: "message 不能为空" });
        setImmediate(() => runAgentJob(jobId, { message }));
      }
      return json(res, 202, { ok: true, job_id: jobId });
    }

    if (url.pathname.startsWith("/api/nodes/") && method === "PUT") {
      const rest = url.pathname.slice("/api/nodes/".length);
      const parts = rest.split("/");
      const id = decodeURIComponent(parts[0]);
      const action = parts[1] || "";
      const body = await readBody(req);
      const node = findNode(topic, id);
      if (!node) return json(res, 404, { error: "node 不存在" });
      if (action === "position") {
        if (Number.isFinite(body.x)) node.x = body.x;
        if (Number.isFinite(body.y)) node.y = body.y;
        writeTopic(topic, "move", { snapshot: false, bumpRevision: false });
        return json(res, 200, { ok: true, topic });
      }
      if (action === "size") {
        if (Number.isFinite(body.w)) node.w = Math.max(220, body.w);
        if (Number.isFinite(body.h)) node.h = Math.max(120, body.h);
        writeTopic(topic, "resize", { snapshot: false, bumpRevision: false });
        return json(res, 200, { ok: true, topic });
      }
      if (action === "") {
        if (body.base_revision != null && Number(body.base_revision) !== Number(node.revision || 0)) {
          return json(res, 409, { error: "node 已被修改，请刷新后再保存" });
        }
        if (typeof body.body_md !== "string") return json(res, 400, { error: "body_md 必须是字符串" });
        node.body_md = body.body_md;
        if (body.title != null) node.title = String(body.title);
        if (body.style != null) node.style = { ...(node.style || {}), ...body.style };
        node.revision = (node.revision || 0) + 1;
        node.updated = nowIso();
        writeTopic(topic, "edit", { snapshot: true, bumpRevision: true });
        return json(res, 200, { ok: true, topic });
      }
      return json(res, 404, { error: "unknown node action" });
    }

    if (url.pathname === "/api/view" && method === "PUT") {
      const body = await readBody(req);
      topic.view = topic.view || { x: 0, y: 0, k: 1 };
      if (Number.isFinite(body.x)) topic.view.x = body.x;
      if (Number.isFinite(body.y)) topic.view.y = body.y;
      if (Number.isFinite(body.k)) topic.view.k = Math.max(0.15, Math.min(3, body.k));
      if (body.selected !== undefined) {
        if (body.selected && !findNode(topic, body.selected)) return json(res, 400, { error: "selected 不存在" });
        topic.view.selected = body.selected || null;
      }
      if (body.reader !== undefined) {
        if (body.reader && !findNode(topic, body.reader)) return json(res, 400, { error: "reader 不存在" });
        topic.view.reader = body.reader || null;
      }
      writeVisual(topic, "view");
      return json(res, 200, { ok: true, view: topic.view });
    }

    if (url.pathname === "/api/ui" && method === "PUT") {
      const body = await readBody(req);
      topic.ui = topic.ui || {};
      if (body.theme !== undefined) topic.ui.theme = body.theme;
      if (body.reading_mode !== undefined) topic.ui.reading_mode = Boolean(body.reading_mode);
      if (body.show_merged !== undefined) topic.ui.show_merged = Boolean(body.show_merged);
      writeVisual(topic, "ui");
      return json(res, 200, { ok: true, ui: topic.ui });
    }

    if (url.pathname.startsWith("/api/jobs/") && url.pathname.endsWith("/cancel") && method === "POST") {
      const id = decodeURIComponent(url.pathname.slice("/api/jobs/".length, -"/cancel".length));
      const controller = jobs.get(id);
      if (!controller) return json(res, 404, { error: "job 不存在或已结束" });
      controller.abort();
      broadcast("agent_status", { job_id: id, phase: "cancelled" });
      return json(res, 200, { ok: true });
    }

    if (url.pathname === "/api/arrange" && method === "POST") {
      const body = await readBody(req);
      arrange(topic, body.strategy || "force");
      writeTopic(topic, "arrange", { snapshot: true, bumpRevision: false });
      return json(res, 200, { ok: true, topic });
    }

    if (url.pathname === "/api/rewrite/propose" && method === "POST") {
      const body = await readBody(req);
      const node = findNode(topic, body.node_id);
      if (!node) return json(res, 404, { error: "node 不存在" });
      if (!providerReady()) return json(res, 400, { error: "provider 未配置" });
      const result = await proposeRewrite({ topic, node, quote: String(body.quote || ""), instruction: String(body.instruction || "") });
      const proposal_id = newId("p");
      proposals.set(proposal_id, { ...result, proposal_id, node_id: node.id, node_revision: node.revision || 0, created: nowIso() });
      return json(res, 200, { ok: true, proposal_id, ...result });
    }

    if (url.pathname === "/api/rewrite/apply" && method === "POST") {
      const body = await readBody(req);
      const p = proposals.get(body.proposal_id);
      if (!p || p.mode !== "rewrite") return json(res, 404, { error: "提案不存在或已过期" });
      const fresh = store.read();
      ensureVisualState(fresh);
      const node = findNode(fresh, p.node_id);
      if (!node) return json(res, 404, { error: "node 不存在" });
      if (Number(node.revision || 0) !== Number(p.node_revision || 0)) {
        return json(res, 409, { error: "node 已被修改，提案失效，请重新生成" });
      }
      node.body_md = p.after;
      node.revision = (node.revision || 0) + 1;
      node.updated = nowIso();
      writeTopic(fresh, "rewrite", { snapshot: true, bumpRevision: true });
      proposals.delete(p.proposal_id);
      return json(res, 200, { ok: true, topic: fresh });
    }

    if (url.pathname === "/api/merge/propose" && method === "POST") {
      const body = await readBody(req);
      const source = findNode(topic, body.source_id);
      const answer = findNode(topic, body.answer_id);
      if (!source || !answer) return json(res, 404, { error: "source 或 answer 不存在" });
      const question = answer.parent ? findNode(topic, answer.parent) : null;
      if (!question || !question.anchor) return json(res, 400, { error: "answer 没有锚定的追问" });
      if (!providerReady()) return json(res, 400, { error: "provider 未配置" });
      const result = await proposeMerge({ topic, source, anchor: question.anchor, question, answer });
      const proposal_id = newId("p");
      proposals.set(proposal_id, { ...result, proposal_id, source_id: source.id, answer_id: answer.id, source_revision: source.revision || 0, created: nowIso() });
      return json(res, 200, { ok: true, proposal_id, ...result });
    }

    if (url.pathname === "/api/merge/apply" && method === "POST") {
      const body = await readBody(req);
      const p = proposals.get(body.proposal_id);
      if (!p || p.mode !== "merge") return json(res, 404, { error: "提案不存在或已过期" });
      const fresh = store.read();
      ensureVisualState(fresh);
      const source = findNode(fresh, p.source_id);
      const answer = findNode(fresh, p.answer_id);
      if (!source || !answer) return json(res, 404, { error: "source 或 answer 不存在" });
      if (Number(source.revision || 0) !== Number(p.source_revision || 0)) {
        return json(res, 409, { error: "source 已被修改，提案失效，请重新生成" });
      }
      source.body_md = p.after;
      source.revision = (source.revision || 0) + 1;
      source.updated = nowIso();
      answer.status = "merged";
      answer.merged_into = source.id;
      answer.merged_at = nowIso();
      answer.revision = (answer.revision || 0) + 1;
      const edge = (fresh.edges || []).find((e) => e.from === source.id && e.to === (answer.parent || ""));
      if (edge) { edge.kind = "merged"; edge.label = "已合并"; }
      writeTopic(fresh, "merge", { snapshot: true, bumpRevision: true });
      proposals.delete(p.proposal_id);
      return json(res, 200, { ok: true, topic: fresh });
    }

    if (url.pathname === "/api/undo" && method === "POST") {
      const result = store.undo();
      if (!result.ok) return json(res, 400, { error: result.message });
      topic = store.read();
      ensureVisualState(topic);
      lastSerialized = JSON.stringify(topic);
      html = buildHtml(topic);
      broadcast("topic", topic);
      return json(res, 200, { ok: true, topic });
    }

    return json(res, 404, { error: "not found" });
  } catch (err) {
    console.error(err);
    return json(res, 500, { error: err.message || String(err) });
  }
});

store.watch((data, err) => {
  if (err) { console.error("watch error", err); return; }
  const serialized = JSON.stringify(data);
  if (serialized === lastSerialized) return;
  try {
    const errors = validateTopic(data);
    if (errors.length) throw new Error(errors.join("; "));
    topic = data;
    ensureVisualState(topic);
    lastSerialized = serialized;
    html = buildHtml(topic);
    broadcast("topic", topic);
  } catch (e) {
    console.error("外部修改无法加载:", e.message);
  }
});

server.listen(args.port, args.host, () => {
  const cfg = publicConfig();
  const provider = cfg.ready ? cfg.provider : `${cfg.provider}（未配置完成）`;
  console.log(`Canvas server: http://${args.host}:${args.port}/`);
  console.log(`topic: ${store.file}`);
  console.log(`provider: ${provider}`);
  console.log(`tools: ${TOOL_DEFS.length} 个（GET /api/tools）`);
  console.log("Ctrl-C 停止。");
});
