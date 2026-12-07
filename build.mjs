#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { readJson, validateTopic } from "./store.mjs";
import { ensurePositions } from "./layout.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const TEMPLATE = path.join(HERE, "template.html");
const MARKED = path.join(HERE, "vendor", "marked.min.js");

export function buildHtml(data, { templatePath = TEMPLATE, markedPath = MARKED } = {}) {
  const errors = validateTopic(data);
  if (errors.length) {
    throw new Error("topic 校验失败：\n- " + errors.join("\n- "));
  }
  ensurePositions(data);
  const template = fs.readFileSync(templatePath, "utf8");
  const marked = fs.readFileSync(markedPath, "utf8");
  const json = JSON.stringify(data).replace(/</g, "\\u003c");
  const html = template
    .replace("/*__MARKED__*/", marked)
    .replace(/__CANVAS_DATA__/g, json);
  return html;
}

export function writeHtml(inputFile, outputFile, opts = {}) {
  const data = readJson(inputFile);
  const html = buildHtml(data, opts);
  fs.mkdirSync(path.dirname(path.resolve(outputFile)), { recursive: true });
  fs.writeFileSync(outputFile, html, "utf8");
  return {
    output: path.resolve(outputFile),
    nodes: data.nodes.length,
    edges: (data.edges || []).length,
    bytes: Buffer.byteLength(html),
  };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  const [input, output] = process.argv.slice(2);
  if (!input || !output) {
    console.error("用法: node tools/canvas/build.mjs <topic.canvas.json> <canvas.html>");
    process.exit(2);
  }
  try {
    const r = writeHtml(input, output);
    console.log(`✓ ${r.nodes} nodes, ${r.edges} edges → ${r.output} (${(r.bytes / 1024).toFixed(0)} KB)`);
  } catch (err) {
    console.error(`✗ ${err.message}`);
    process.exit(1);
  }
}
