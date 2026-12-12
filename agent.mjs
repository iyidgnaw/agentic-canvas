import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { contextAround, findNode, nowIso } from "./store.mjs";
import { TOOL_DEFS, executeTool, compactState } from "./tools.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const CONFIG_PATH = path.join(HERE, "config.json");
const PROVIDERS = new Set(["mock", "openai-compatible", "anthropic"]);
const DEFAULTS = {
  provider: "mock",
  base_url: "",
  model: "mock",
  api_key: "",
  auth_mode: "x-api-key",
  max_tokens: 4096,
  temperature: 0.4,
};

export function configPath() { return CONFIG_PATH; }

export function loadConfig() {
  let fileCfg = {};
  try {
    if (fs.existsSync(CONFIG_PATH)) fileCfg = JSON.parse(fs.readFileSync(CONFIG_PATH, "utf8"));
  } catch { fileCfg = {}; }
  const cfg = { ...DEFAULTS, ...fileCfg };
  if (process.env.CANVAS_LLM_PROVIDER) cfg.provider = process.env.CANVAS_LLM_PROVIDER;
  if (process.env.CANVAS_LLM_BASE_URL) cfg.base_url = process.env.CANVAS_LLM_BASE_URL;
  if (process.env.CANVAS_LLM_API_KEY) cfg.api_key = process.env.CANVAS_LLM_API_KEY;
  if (process.env.CANVAS_LLM_AUTH_MODE) cfg.auth_mode = process.env.CANVAS_LLM_AUTH_MODE;
  if (process.env.CANVAS_LLM_MODEL) cfg.model = process.env.CANVAS_LLM_MODEL;
  if (process.env.CANVAS_LLM_MAX_TOKENS) cfg.max_tokens = Number(process.env.CANVAS_LLM_MAX_TOKENS) || cfg.max_tokens;
  if (process.env.CANVAS_LLM_TEMPERATURE) cfg.temperature = Number(process.env.CANVAS_LLM_TEMPERATURE);
  return cfg;
}

export function publicConfig() {
  const cfg = loadConfig();
  return {
    provider: cfg.provider,
    base_url: cfg.base_url,
    model: cfg.model,
    auth_mode: cfg.auth_mode,
    max_tokens: cfg.max_tokens,
    temperature: cfg.temperature,
    has_key: Boolean(cfg.api_key),
    ready: cfg.provider === "mock" || Boolean(cfg.api_key && (cfg.provider !== "openai-compatible" || cfg.base_url)),
  };
}

export function saveConfig(patch = {}) {
  let current = {};
  try {
    if (fs.existsSync(CONFIG_PATH)) current = JSON.parse(fs.readFileSync(CONFIG_PATH, "utf8"));
  } catch { current = {}; }
  const next = { ...DEFAULTS, ...current };
  if (patch.provider !== undefined) {
    if (!PROVIDERS.has(patch.provider)) throw new Error("provider 必须是 mock / openai-compatible / anthropic");
    next.provider = patch.provider;
  }
  if (patch.base_url !== undefined) next.base_url = String(patch.base_url || "").trim().replace(/\/+$/, "");
  if (patch.model !== undefined) next.model = String(patch.model || "").trim();
  if (patch.api_key !== undefined && String(patch.api_key).trim() !== "") next.api_key = String(patch.api_key).trim();
  if (patch.auth_mode !== undefined) {
    if (!["x-api-key", "bearer"].includes(patch.auth_mode)) throw new Error("auth_mode 必须是 x-api-key / bearer");
    next.auth_mode = patch.auth_mode;
  }
  if (patch.max_tokens !== undefined) next.max_tokens = Math.max(64, Math.min(32000, Number(patch.max_tokens) || 4096));
  if (patch.temperature !== undefined) next.temperature = Math.max(0, Math.min(2, Number(patch.temperature)));
  fs.mkdirSync(path.dirname(CONFIG_PATH), { recursive: true });
  fs.writeFileSync(CONFIG_PATH, JSON.stringify(next, null, 2) + "\n", { mode: 0o600 });
  try { fs.chmodSync(CONFIG_PATH, 0o600); } catch {}
  return publicConfig();
}

function joinUrl(base, suffix) {
  return String(base || "").replace(/\/+$/, "") + suffix;
}

function clip(text, max = 12000) {
  const s = String(text || "");
  return s.length <= max ? s : s.slice(0, max) + "\n\n…（已截断）";
}

function estimateTokens(text) {
  return Math.ceil(String(text || "").length / 2.5);
}

function systemPrompt() {
  return [
    "你是这个学习画布的 Canvas Agent。你可以直接调用工具操作画布上的所有视觉元素。",
    "",
    "工具使用原则：",
    "1. 先 canvas_get_state 看结构；需要正文时用 canvas_get_node，默认只拿摘要，确有必要再 include_body=true。",
    "2. 不要一次拉全量正文；只取和当前任务相关的节点。",
    "3. 回答学习问题时用中文，技术术语保留英文；不确定就明说，不要编造。",
    "4. 你可以创建/修改/删除节点，连边，移动/缩放节点，控制相机、主题、阅读模式、阅读面板、高亮。",
    "5. 整理布局时保证节点不重叠、阅读路径自然；不要机械地排成一条竖线，按结构选 force / layered / radial。",
    "6. 破坏性操作（删除、改写、合并）前说明理由；系统有撤销。",
    "7. 只做用户要求的事，不要顺手改无关内容。",
    "8. 需要画图时必须调用 canvas_create_diagram（Archify）：不要输出 ASCII/字符画，不要让用户自己画或贴 markdown。流程是先用 canvas_answer_question 写正文并拿到 answer id，再为每张图调用 canvas_create_diagram，attach_to=answer id。",
    "9. 需要整理学习笔记时，先读取相关 node，写完整 md，再调用 canvas_create_note；note 是快照，来源以后变化不会自动更新。note 也可以被追问，answer 可以 merge 回 note。",
    "",
    "回答要完整；能用工具落盘就不要只在聊天里说。",
  ].join("\n");
}

function questionContext(data, questionId) {
  const q = findNode(data, questionId);
  if (!q) return { q: null, source: null, context: "" };
  const source = q.parent ? findNode(data, q.parent) : null;
  const quote = q.anchor?.quote || "";
  const context = source ? contextAround(source.body_md || "", quote, 2200, 2200) : "";
  return { q, source, context };
}

function buildUserPrompt({ data, message, questionId }) {
  if (questionId) {
    const { q, source, context } = questionContext(data, questionId);
    if (!q) return `问题 ${questionId} 不存在。`;
    return [
      `画布：${data.meta?.title || ""}`,
      `任务：回答 question_id=${q.id}`,
      `问题：${q.body_md || q.title}`,
      source ? `source node：${source.id} / ${source.title}` : "",
      q.anchor?.quote ? `锚定文字：\n> ${q.anchor.quote}` : "",
      context ? `source 上下文：\n${clip(context, 7000)}` : "",
      "请用 canvas_answer_question 写完整回答；写完后用 canvas_set_view 聚焦新 answer，并让它靠近 source，保持可读。",
    ].filter(Boolean).join("\n\n");
  }
  return [
    `画布：${data.meta?.title || ""}（${data.nodes?.length || 0} nodes, ${(data.edges || []).length} edges）`,
    `用户指令：${message}`,
    "请先 canvas_get_state 了解结构，再决定调用哪些工具。",
  ].join("\n\n");
}

function openAiTools() {
  return TOOL_DEFS.map((t) => ({
    type: "function",
    function: { name: t.name, description: t.description, parameters: t.parameters },
  }));
}

function anthropicTools() {
  return TOOL_DEFS.map((t, i) => ({
    name: t.name,
    description: t.description,
    input_schema: t.parameters,
    ...(i === TOOL_DEFS.length - 1 ? { cache_control: { type: "ephemeral" } } : {}),
  }));
}

function parseArgs(raw) {
  if (!raw) return {};
  if (typeof raw === "object") return raw;
  try { return JSON.parse(raw); } catch { return {}; }
}

async function chatOnce({ config, system, messages, data, step, questionId, message, signal }) {
  const provider = config.provider || "mock";
  if (provider === "mock") return mockChat({ data, step, questionId, message });

  if (provider === "openai-compatible") {
    if (!config.base_url) throw new Error("未配置 base_url");
    if (!config.api_key) throw new Error("未配置 API key");
    const res = await fetch(joinUrl(config.base_url, "/chat/completions"), {
      method: "POST",
      signal,
      headers: { "content-type": "application/json", authorization: `Bearer ${config.api_key}` },
      body: JSON.stringify({
        model: config.model || "gpt-4o-mini",
        messages: [{ role: "system", content: system }, ...messages],
        tools: openAiTools(),
        tool_choice: "auto",
        temperature: config.temperature ?? 0.4,
        max_tokens: config.max_tokens ?? 4096,
      }),
    });
    if (!res.ok) {
      const detail = await res.text().catch(() => "");
      throw new Error(`provider ${res.status}: ${detail.slice(0, 500)}`);
    }
    const json = await res.json();
    const msg = json.choices?.[0]?.message || {};
    const toolCalls = (msg.tool_calls || []).map((tc) => ({
      id: tc.id,
      name: tc.function?.name,
      args: parseArgs(tc.function?.arguments),
    }));
    return {
      content: msg.content || "",
      toolCalls,
      assistant: { role: "assistant", content: msg.content ?? null, ...(msg.tool_calls ? { tool_calls: msg.tool_calls } : {}) },
      provider,
    };
  }

  if (provider === "anthropic") {
    if (!config.api_key) throw new Error("未配置 API key");
    const base = config.base_url || "https://api.anthropic.com";
    const res = await fetch(joinUrl(base, "/v1/messages"), {
      method: "POST",
      signal,
      headers: {
        "content-type": "application/json",
        ...(config.auth_mode === "bearer"
          ? { authorization: `Bearer ${config.api_key}` }
          : { "x-api-key": config.api_key }),
        "anthropic-version": "2023-06-01",
      },
      body: JSON.stringify({
        model: config.model || "claude-sonnet-5-5",
        system: [{ type: "text", text: system, cache_control: { type: "ephemeral" } }],
        messages,
        tools: anthropicTools(),
        max_tokens: config.max_tokens ?? 4096,
        temperature: config.temperature ?? 0.4,
      }),
    });
    if (!res.ok) {
      const detail = await res.text().catch(() => "");
      throw new Error(`provider ${res.status}: ${detail.slice(0, 500)}`);
    }
    const json = await res.json();
    const blocks = json.content || [];
    const toolCalls = blocks
      .filter((b) => b.type === "tool_use")
      .map((b) => ({ id: b.id, name: b.name, args: b.input || {} }));
    const content = blocks.filter((b) => b.type === "text").map((b) => b.text).join("\n");
    return {
      content,
      toolCalls,
      assistant: { role: "assistant", content: blocks },
      provider,
    };
  }

  throw new Error(`未知 provider: ${provider}`);
}

function mockChat({ data, step, questionId, message }) {
  if (step > 0) {
    return {
      content: "（mock）已完成这轮操作。配置真实 provider 后，这里会由模型自主决定工具调用。",
      toolCalls: [],
      assistant: { role: "assistant", content: "done" },
      provider: "mock",
    };
  }
  const call = (name, args) => ({
    content: "",
    toolCalls: [{ id: "mock_" + name, name, args }],
    assistant: { role: "assistant", content: null },
    provider: "mock",
  });
  if (questionId) {
    const q = findNode(data, questionId);
    const body = [
      "## mock 回答",
      "",
      `这是针对 **${q?.title || questionId}** 的占位回答。`,
      "",
      "- Agent Loop 已跑通：问题节点、工具调用、answer 节点、SSE 更新都会生效。",
      "- 在设置里配置真实 provider 后，回答会由模型生成。",
      "",
      "> mock 不会调用外部 API，不消耗 token。",
    ].join("\n");
    return call("canvas_answer_question", { question_id: questionId, body_md: body });
  }
  const text = String(message || "");
  if (/整理|布局|排布|arrange|layout/i.test(text)) {
    const strategy = /径向|radial/i.test(text) ? "radial" : /自然|力导向|force/i.test(text) ? "force" : /单列|layered/i.test(text) ? "layered" : "compact";
    return call("canvas_arrange", { strategy });
  }
  if (/缩小|zoom out/i.test(text)) return call("canvas_set_view", { k: 0.6 });
  if (/放大|zoom|聚焦/i.test(text)) return call("canvas_set_view", { k: 1.35 });
  if (/阅读|打开面板|reader/i.test(text)) return call("canvas_open_reader", { id: data.main_path?.[1] || data.nodes?.[0]?.id });
  if (/高亮|highlight/i.test(text)) return call("canvas_highlight", { node_ids: (data.main_path || data.nodes.map((n) => n.id)).slice(0, 2) });
  if (/主题|theme/i.test(text)) return call("canvas_set_ui", { theme: "dark" });
  return {
    content: "（mock）已收到指令。试试「整理布局」「放大」「打开阅读面板」，或者配置真实 provider 让我自由操作。",
    toolCalls: [],
    assistant: { role: "assistant", content: "mock" },
    provider: "mock",
  };
}

function appendToolResults(provider, messages, toolCalls, outcomes) {
  if (provider === "anthropic") {
    messages.push({
      role: "user",
      content: toolCalls.map((tc, i) => ({
        type: "tool_result",
        tool_use_id: tc.id,
        content: clip(JSON.stringify(outcomes[i]), 12000),
      })),
    });
  } else {
    toolCalls.forEach((tc, i) => {
      messages.push({ role: "tool", tool_call_id: tc.id, content: clip(JSON.stringify(outcomes[i]), 12000) });
    });
  }
}

function trimMessages(messages, maxChars = 70000) {
  let total = messages.reduce((n, m) => n + JSON.stringify(m).length, 0);
  while (total > maxChars && messages.length > 3) {
    const idx = messages.findIndex((m) => m.role === "tool" || (m.role === "user" && Array.isArray(m.content)));
    if (idx < 1) break;
    const removed = messages.splice(idx, 1)[0];
    total -= JSON.stringify(removed).length;
  }
}

export async function runAgent({ data, message, questionId, execute, onStatus, maxSteps = 6, signal }) {
  const config = loadConfig();
  const system = systemPrompt();
  const user = buildUserPrompt({ data, message, questionId });
  const messages = [{ role: "user", content: user }];
  let answerNodeId = null;
  let lastContent = "";

  for (let step = 0; step < maxSteps; step++) {
    if (signal?.aborted) throw new Error("已停止");
    trimMessages(messages);
    onStatus?.({
      phase: "model",
      step,
      tokens_estimate: estimateTokens(system + user + JSON.stringify(messages)),
    });
    const res = await chatOnce({ config, system, messages, data, step, questionId, message, signal });
    if (signal?.aborted) throw new Error("已停止");
    lastContent = res.content || lastContent;
    if (res.toolCalls?.length) {
      messages.push(res.assistant);
      if (signal?.aborted) throw new Error("已停止");
      const outcomes = [];
      for (const tc of res.toolCalls) {
        onStatus?.({ phase: "tool", step, tool: tc.name, args: tc.args });
        let outcome;
        try {
          outcome = await execute(tc.name, tc.args, { signal });
        } catch (err) {
          outcome = { ok: false, error: err.message || String(err) };
        }
        outcomes.push(outcome);
        if (outcome.ok && tc.name === "canvas_answer_question" && outcome.result?.id) {
          answerNodeId = outcome.result.id;
        }
        onStatus?.({
          phase: "tool_result",
          step,
          tool: tc.name,
          ok: Boolean(outcome.ok),
          error: outcome.ok ? null : outcome.error,
        });
      }
      appendToolResults(res.provider, messages, res.toolCalls, outcomes);
      continue;
    }

    if (questionId && !answerNodeId) {
      const fallback = String(res.content || "").trim();
      if (fallback) {
        const outcome = await execute("canvas_answer_question", { question_id: questionId, body_md: fallback }, { signal });
        if (outcome.ok) answerNodeId = outcome.result.id;
      }
    }
    return { content: res.content || "", answerNodeId, steps: step + 1 };
  }

  if (questionId && !answerNodeId && lastContent.trim()) {
    const outcome = await execute("canvas_answer_question", { question_id: questionId, body_md: lastContent }, { signal });
    if (outcome.ok) answerNodeId = outcome.result.id;
  }
  return { content: lastContent, answerNodeId, steps: maxSteps, truncated: true };
}

// ---- Focused (non-agentic) helpers used by the merge / rewrite confirmation flows ----

async function singleCall({ system, user, json }) {
  const config = loadConfig();
  if (config.provider === "mock") {
    if (json) {
      return JSON.stringify({
        replacement_md: `（mock 改写）\n\n${user.slice(0, 600)}`,
        rationale: "mock provider：本地开发占位，不调用外部模型。",
      });
    }
    return "（mock）占位回答。";
  }
  const tools = [];
  const provider = config.provider;
  if (provider === "openai-compatible") {
    if (!config.base_url) throw new Error("未配置 base_url");
    if (!config.api_key) throw new Error("未配置 API key");
    const res = await fetch(joinUrl(config.base_url, "/chat/completions"), {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${config.api_key}` },
      body: JSON.stringify({
        model: config.model,
        messages: [{ role: "system", content: system }, { role: "user", content: user }],
        temperature: config.temperature ?? 0.4,
        max_tokens: config.max_tokens ?? 4096,
      }),
    });
    if (!res.ok) throw new Error(`provider ${res.status}: ${(await res.text()).slice(0, 500)}`);
    const j = await res.json();
    return j.choices?.[0]?.message?.content || "";
  }
  if (provider === "anthropic") {
    if (!config.api_key) throw new Error("未配置 API key");
    const res = await fetch(joinUrl(config.base_url || "https://api.anthropic.com", "/v1/messages"), {
      method: "POST",
      headers: {
        "content-type": "application/json",
        ...(config.auth_mode === "bearer"
          ? { authorization: `Bearer ${config.api_key}` }
          : { "x-api-key": config.api_key }),
        "anthropic-version": "2023-06-01",
      },
      body: JSON.stringify({
        model: config.model,
        system: [{ type: "text", text: system, cache_control: { type: "ephemeral" } }],
        messages: [{ role: "user", content: user }],
        max_tokens: config.max_tokens ?? 4096,
        temperature: config.temperature ?? 0.4,
      }),
    });
    if (!res.ok) throw new Error(`provider ${res.status}: ${(await res.text()).slice(0, 500)}`);
    const j = await res.json();
    return (j.content || []).filter((b) => b.type === "text").map((b) => b.text).join("\n");
  }
  throw new Error(`未知 provider: ${provider}`);
}

function parseJsonObject(text) {
  const start = text.indexOf("{");
  const end = text.lastIndexOf("}");
  if (start < 0 || end <= start) throw new Error("模型没有返回 JSON 对象");
  const raw = text.slice(start, end + 1);
  let obj;
  try { obj = JSON.parse(raw); }
  catch (err) { throw new Error(`无法解析模型返回的 JSON：${err.message}`); }
  if (typeof obj.replacement_md !== "string") throw new Error("JSON 缺少 replacement_md 字段");
  return obj;
}

export async function proposeMerge({ topic, source, anchor, question, answer }) {
  if (loadConfig().provider === "mock") {
    return {
      mode: "merge",
      before: source.body_md || "",
      after: (source.body_md || "") + "\n\n> （mock 合并）follow-up 的结论会由真实模型合并进这一段。",
      rationale: "mock provider：本地占位，未调用外部模型。",
      generated_at: nowIso(),
    };
  }
  const user = [
    `话题：${topic?.meta?.title || ""}`,
    `source node：${source.title}`,
    `source 正文：\n${clip(source.body_md || "", 24000)}`,
    anchor?.quote ? `需要增强的锚定段落：\n> ${anchor.quote}` : "",
    question ? `follow-up 问题：\n${question.body_md || question.title}` : "",
    `follow-up 回答：\n${clip(answer.body_md || "", 24000)}`,
    "请把 follow-up 的结论合并回 source 的锚定段落，增强原有表达；source 的其他内容保持原样。",
    '只返回 JSON：{"replacement_md": "更新后的完整 source 正文", "rationale": "一句话说明改了什么"}',
  ].filter(Boolean).join("\n\n");
  const raw = await singleCall({
    system: "你是一个学习画布的编辑 agent。把 follow-up 的结论合并回 source 的锚定段落，保持其他内容不变。只返回 JSON。",
    user,
    json: true,
  });
  const obj = parseJsonObject(raw);
  return { mode: "merge", before: source.body_md || "", after: obj.replacement_md, rationale: obj.rationale || "", generated_at: nowIso() };
}

export async function proposeRewrite({ topic, node, quote, instruction }) {
  if (loadConfig().provider === "mock") {
    return {
      mode: "rewrite",
      before: node.body_md || "",
      after: (node.body_md || "") + "\n\n（mock 改写：真实 provider 会重写这一段）",
      rationale: "mock provider：本地占位，未调用外部模型。",
      generated_at: nowIso(),
    };
  }
  const user = [
    `话题：${topic?.meta?.title || ""}`,
    `node：${node.title}`,
    `node 正文：\n${clip(node.body_md || "", 24000)}`,
    quote ? `选中文字：\n> ${quote}` : "",
    instruction ? `修改要求：\n${instruction}` : "请改写选中文字，使其更准确、清楚。",
    "请返回更新后的完整 node 正文；其他内容保持原样。",
    '只返回 JSON：{"replacement_md": "更新后的完整 node 正文", "rationale": "一句话说明改了什么"}',
  ].filter(Boolean).join("\n\n");
  const raw = await singleCall({
    system: "你是一个学习画布的编辑 agent。按用户要求改写 node，保持原意和上下文，只返回 JSON。",
    user,
    json: true,
  });
  const obj = parseJsonObject(raw);
  return { mode: "rewrite", before: node.body_md || "", after: obj.replacement_md, rationale: obj.rationale || "", generated_at: nowIso() };
}

export { compactState, executeTool };
