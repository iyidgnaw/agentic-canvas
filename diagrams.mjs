import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { findNode, nowIso } from "./store.mjs";

const execFileAsync = promisify(execFile);
const COMPONENT_TYPES = new Set(["frontend", "backend", "database", "cloud", "security", "messagebus", "external"]);

function archifyBin() {
  return process.env.ARCHIFY_BIN || path.join(os.homedir(), ".claude/skills/archify/bin/archify.mjs");
}

function safeId(value, index) {
  const raw = String(value || `n${index}`).trim();
  let id = raw.replace(/[^a-zA-Z0-9_-]+/g, "_").replace(/^_+|_+$/g, "");
  if (!id) id = `n${index}`;
  if (!/^[a-zA-Z]/.test(id)) id = `n${id}`;
  return id;
}

function slug() {
  return `diagram-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
}

function run(args, opts) {
  return execFileAsync(process.execPath, args, {
    cwd: opts.cwd,
    timeout: opts.timeout || 180000,
    maxBuffer: 20 * 1024 * 1024,
    signal: opts.signal,
    env: { ...process.env, NO_PROXY: "*", no_proxy: "*" },
  });
}

export async function createArchifyDiagram(args, data, ctx = {}) {
  const { topicDir, signal } = ctx;
  if (!topicDir) return { ok: false, error: "缺少 topicDir" };
  const title = String(args.title || "").trim();
  if (!title) return { ok: false, error: "title 必填" };
  const type = args.type === "workflow" ? "workflow" : "architecture";
  const rawNodes = Array.isArray(args.nodes) ? args.nodes : [];
  const rawEdges = Array.isArray(args.edges) ? args.edges : [];
  if (rawNodes.length < 2) return { ok: false, error: "nodes 至少 2 个" };
  const node = args.attach_to ? findNode(data, args.attach_to) : null;
  if (!node) return { ok: false, error: "attach_to 节点不存在" };

  const idMap = new Map();
  const used = new Set();
  const nodes = rawNodes.map((n, i) => {
    const original = String(n.id ?? n.label ?? `n${i}`);
    let id = safeId(original, i);
    while (used.has(id)) id = `${id}_${i}`;
    used.add(id);
    idMap.set(original, id);
    return {
      id,
      label: String(n.label || original),
      ...(n.sublabel ? { sublabel: String(n.sublabel) } : {}),
      type: COMPONENT_TYPES.has(n.type) ? n.type : "backend",
      ...(n.tag ? { tag: String(n.tag) } : {}),
    };
  });
  const edges = rawEdges
    .map((e, i) => {
      const from = idMap.get(String(e.from));
      const to = idMap.get(String(e.to));
      if (!from || !to) return null;
      return { id: `e${i}`, from, to, ...(e.label ? { label: String(e.label) } : {}) };
    })
    .filter(Boolean);

  const dir = path.join(topicDir, "diagrams");
  fs.mkdirSync(dir, { recursive: true });
  const stem = slug();
  const candidateRel = `diagrams/${stem}.candidate.json`;
  const outputRel = `diagrams/${stem}.html`;
  const svgRel = `diagrams/${stem}.svg`;

  let candidate;
  if (type === "workflow") {
    const maxCols = 6;
    const laneCount = Math.max(1, Math.ceil(nodes.length / maxCols));
    const lanes = Array.from({ length: laneCount }, (_, i) => ({ id: `lane${i + 1}`, label: i === 0 ? "流程" : `流程 ${i + 1}` }));
    const wfNodes = nodes.map((n, i) => ({ ...n, lane: `lane${Math.floor(i / maxCols) + 1}`, col: i % maxCols }));
    candidate = {
      schema_version: 2,
      diagram_type: "workflow",
      meta: { title, output: outputRel, quality_profile: "showcase", locale: "zh-CN" },
      lanes,
      nodes: wfNodes,
      edges,
    };
  } else {
    candidate = {
      schema_version: 1,
      diagram_type: "architecture",
      meta: { title, output: outputRel, quality_profile: "showcase", locale: "zh-CN" },
      layout: { mode: "auto" },
      components: nodes,
      connections: edges,
    };
  }

  fs.writeFileSync(path.join(topicDir, candidateRel), JSON.stringify(candidate, null, 2) + "\n");
  const bin = archifyBin();
  if (!fs.existsSync(bin)) return { ok: false, error: `Archify 未安装：${bin}` };

  try {
    const { stdout } = await run([bin, "finalize", type, candidateRel, outputRel, "--quality", "showcase", "--json"], {
      cwd: topicDir,
      signal,
    });
    let receipt = null;
    try { receipt = JSON.parse(stdout.slice(stdout.indexOf("{"))); } catch {}
    if (!receipt || receipt.ok === false) {
      const diags = receipt?.diagnostics?.map((d) => d.message).join("\n") || stdout.slice(0, 2000);
      return { ok: false, error: `Archify finalize 失败：\n${diags}` };
    }
  } catch (err) {
    return { ok: false, error: `Archify finalize 失败：${err.message}` };
  }

  const exportBin = path.join(path.dirname(bin), "export-svg.mjs");
  if (!fs.existsSync(exportBin)) return { ok: false, error: `Archify export-svg 未找到：${exportBin}` };
  try {
    await run([exportBin, outputRel, svgRel, "auto"], { cwd: topicDir, timeout: 120000, signal });
  } catch (err) {
    return { ok: false, error: `Archify SVG 导出失败：${err.message}` };
  }

  node.diagrams = Array.isArray(node.diagrams) ? node.diagrams : [];
  node.diagrams.push({ svg: svgRel, html: outputRel, caption: title });
  node.updated = nowIso();
  node.revision = (node.revision || 0) + 1;
  return {
    ok: true,
    kind: "topic",
    snapshot: true,
    result: { id: node.id, svg: svgRel, html: outputRel, caption: title },
  };
}
