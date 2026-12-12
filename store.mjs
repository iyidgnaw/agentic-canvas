import fs from "node:fs";
import path from "node:path";

export const SCHEMA_VERSION = 1;

const ID_RE = /^[a-zA-Z][a-zA-Z0-9_-]*$/;
const KINDS = new Set(["question", "answer", "note"]);
const STATUSES = new Set(["pending", "streaming", "answered", "merged", "done", "draft"]);
const EDGE_KINDS = new Set(["answer", "followup", "reference", "merged", "synthesizes"]);

export function nowIso() {
  return new Date().toISOString();
}

export function newId(prefix) {
  const t = Date.now().toString(36);
  const r = Math.random().toString(36).slice(2, 7);
  return `${prefix}_${t}_${r}`;
}

export function readJson(file) {
  return JSON.parse(fs.readFileSync(file, "utf8"));
}

export function validateTopic(data) {
  const errors = [];
  if (!data || typeof data !== "object") return ["topic must be an object"];
  if (data.schema_version !== SCHEMA_VERSION) {
    errors.push(`schema_version must be ${SCHEMA_VERSION}`);
  }
  if (!data.meta || typeof data.meta.title !== "string" || !data.meta.title.trim()) {
    errors.push("meta.title is required");
  }
  if (!Array.isArray(data.nodes) || data.nodes.length === 0) {
    errors.push("nodes must be a non-empty array");
  }
  const ids = new Set();
  const nodes = Array.isArray(data.nodes) ? data.nodes : [];
  for (const n of nodes) {
    if (!n || typeof n !== "object") {
      errors.push("node must be an object");
      continue;
    }
    if (typeof n.id !== "string" || !ID_RE.test(n.id)) {
      errors.push(`invalid node id: ${String(n.id)}`);
    } else if (ids.has(n.id)) {
      errors.push(`duplicate node id: ${n.id}`);
    } else {
      ids.add(n.id);
    }
    if (!KINDS.has(n.kind)) errors.push(`node ${n.id}: invalid kind ${String(n.kind)}`);
    if (typeof n.title !== "string" || !n.title.trim()) errors.push(`node ${n.id}: title is required`);
    if (typeof n.body_md !== "string") errors.push(`node ${n.id}: body_md must be a string`);
    if (n.status != null && !STATUSES.has(n.status)) {
      errors.push(`node ${n.id}: invalid status ${String(n.status)}`);
    }
    if (n.parent != null && typeof n.parent !== "string") {
      errors.push(`node ${n.id}: parent must be a string or null`);
    }
  }
  for (const n of nodes) {
    if (n.parent != null && !ids.has(n.parent)) {
      errors.push(`node ${n.id}: parent ${n.parent} does not exist`);
    }
  }
  if (Array.isArray(data.edges)) {
    for (const e of data.edges) {
      if (!e || !ids.has(e.from) || !ids.has(e.to)) {
        errors.push(`edge ${JSON.stringify(e)} references a missing node`);
        continue;
      }
      if (e.kind != null && !EDGE_KINDS.has(e.kind)) {
        errors.push(`edge ${e.from}->${e.to}: invalid kind ${String(e.kind)}`);
      }
      if (e.kind === "synthesizes" && e.from === e.to) {
        errors.push(`edge ${e.from}->${e.to}: synthesizes self-loop`);
      }
    }
    const syn = data.edges.filter((e) => e && e.kind === "synthesizes" && ids.has(e.from) && ids.has(e.to));
    if (syn.length) {
      const adj = new Map();
      for (const e of syn) {
        if (!adj.has(e.from)) adj.set(e.from, []);
        adj.get(e.from).push(e.to);
      }
      const visiting = new Set();
      const visited = new Set();
      const dfs = (id) => {
        if (visiting.has(id)) return true;
        if (visited.has(id)) return false;
        visiting.add(id);
        for (const next of adj.get(id) || []) {
          if (dfs(next)) return true;
        }
        visiting.delete(id);
        visited.add(id);
        return false;
      };
      for (const id of adj.keys()) {
        if (dfs(id)) {
          errors.push("synthesizes edges contain a cycle");
          break;
        }
      }
    }
  }
  if (Array.isArray(data.main_path)) {
    for (const id of data.main_path) {
      if (!ids.has(id)) errors.push(`main_path references missing node ${id}`);
    }
  }
  return errors;
}

export function saveJsonAtomic(file, data) {
  const dir = path.dirname(file);
  fs.mkdirSync(dir, { recursive: true });
  const tmp = path.join(dir, `.${path.basename(file)}.${process.pid}.tmp`);
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + "\n", "utf8");
  fs.renameSync(tmp, file);
}

export class TopicStore {
  constructor(file) {
    this.file = path.resolve(file);
    this.dir = path.dirname(this.file);
    this.historyDir = path.join(this.dir, "history");
    this.ensureHistory();
  }

  ensureHistory() {
    fs.mkdirSync(this.historyDir, { recursive: true });
  }

  read() {
    return readJson(this.file);
  }

  write(data, op = "write", { snapshot = true, bumpRevision = true } = {}) {
    if (snapshot) this.snapshot(op);
    data.meta = data.meta || {};
    if (bumpRevision) data.meta.revision = (data.meta.revision || 0) + 1;
    data.meta.updated = nowIso();
    saveJsonAtomic(this.file, data);
    return data;
  }

  snapshot(op = "write") {
    if (!fs.existsSync(this.file)) return null;
    const stamp = new Date().toISOString().replace(/[:.]/g, "-");
    const safe = String(op).replace(/[^a-zA-Z0-9_-]+/g, "-").slice(0, 40) || "op";
    const target = path.join(this.historyDir, `${stamp}-${safe}.json`);
    fs.copyFileSync(this.file, target);
    return target;
  }

  listHistory() {
    if (!fs.existsSync(this.historyDir)) return [];
    return fs
      .readdirSync(this.historyDir)
      .filter((f) => f.endsWith(".json"))
      .map((f) => {
        const full = path.join(this.historyDir, f);
        const st = fs.statSync(full);
        return { file: f, path: full, mtime: st.mtimeMs, size: st.size };
      })
      .sort((a, b) => b.mtime - a.mtime);
  }

  undo() {
    const entries = this.listHistory();
    if (entries.length === 0) return { ok: false, message: "没有可撤销的快照" };
    const latest = entries[0];
    const data = readJson(latest.path);
    saveJsonAtomic(this.file, data);
    const usedDir = path.join(this.historyDir, "used");
    fs.mkdirSync(usedDir, { recursive: true });
    fs.renameSync(latest.path, path.join(usedDir, latest.file));
    return { ok: true, restored: latest.file, data };
  }

  watch(cb, { debounceMs = 250 } = {}) {
    let timer = null;
    const watcher = fs.watch(this.file, { persistent: true }, () => {
      clearTimeout(timer);
      timer = setTimeout(() => {
        try {
          cb(this.read());
        } catch (err) {
          cb(null, err);
        }
      }, debounceMs);
    });
    return () => watcher.close();
  }
}

export function findNode(data, id) {
  return data.nodes.find((n) => n.id === id) || null;
}

export function contextAround(text, quote, before = 2400, after = 2400) {
  if (!quote) {
    const head = text.slice(0, before + after);
    return head.length < text.length ? head + "\n\n…（后略）" : head;
  }
  const idx = text.indexOf(quote);
  if (idx < 0) {
    const head = text.slice(0, before + after);
    return head.length < text.length ? head + "\n\n…（后略）" : head;
  }
  const start = Math.max(0, idx - before);
  const end = Math.min(text.length, idx + quote.length + after);
  return (
    (start > 0 ? "…（前略）\n\n" : "") +
    text.slice(start, end) +
    (end < text.length ? "\n\n…（后略）" : "")
  );
}

export function publicTopic(data) {
  return data;
}
