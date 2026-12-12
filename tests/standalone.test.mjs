/**
 * The standalone host: one canvas on a plain port, no agent.
 *
 * These tests pin the contract the CLI promises — the same page the panel
 * draws, the same API for reading and editing, and a clear refusal for the one
 * thing that needs a model.
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { main } from '../bin/canvas.mjs'
import { serve } from '../lib/serve.js'
import { DEFAULT_TEMPLATE } from '../lib/page.js'

/** A tiny canvas with one answer and one diagram beside it. */
function seed(workspace) {
  const dir = path.join(workspace, 'topic')
  fs.mkdirSync(path.join(dir, 'diagrams'), { recursive: true })
  fs.writeFileSync(path.join(dir, 'diagrams', 'a.svg'), '<svg xmlns="http://www.w3.org/2000/svg"/>', 'utf8')
  const data = {
    schema_version: 1,
    meta: { title: 'standalone 样例', revision: 1 },
    nodes: [
      { id: 'q1', kind: 'question', round: 1, title: '问题', body_md: '为什么？', parent: null, status: 'pending', x: 80, y: 80, w: 560, h: 220 },
      { id: 'a1', kind: 'answer', round: 1, title: '回答', body_md: '因为。', parent: 'q1', status: 'done', x: 780, y: 80, w: 560, h: 320 },
    ],
    edges: [{ from: 'q1', to: 'a1', label: '回答', kind: 'answer' }],
    main_path: ['q1', 'a1'],
    view: { x: 12, y: 34, k: 0.8, focus: null, selected: null, reader: null },
    ui: { theme: 'auto', reading_mode: false, show_merged: false },
  }
  const file = path.join(dir, 'topic.canvas.json')
  fs.writeFileSync(file, `${JSON.stringify(data, null, 2)}\n`, 'utf8')
  return { file, dir }
}

test('the packaged renderer is the one the CLI and the panel draw', () => {
  assert.ok(fs.existsSync(DEFAULT_TEMPLATE), 'renderer/template.html is shipped')
  const template = fs.readFileSync(DEFAULT_TEMPLATE, 'utf8')
  assert.ok(template.includes('const API = isFile ? "http://127.0.0.1:8787" : "";'), 'API line present')
  assert.ok(template.includes('__CANVAS_DATA__'), 'data placeholder present')
  assert.ok(fs.existsSync(path.join(path.dirname(DEFAULT_TEMPLATE), 'vendor', 'marked.min.js')), 'marked is vendored')
  // An embedding host frames the graph for its own width; the renderer's late
  // auto-fit must not undo it.
  assert.ok(template.includes('Only auto-fit a document'), 'auto-fit respects an explicit camera')
})

test('serve renders the canvas, keeps its saved view, and refuses the agent paths', async () => {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-canvas-serve-'))
  const { file } = seed(workspace)
  const { server, url } = await serve({ file, port: 0, templatePath: DEFAULT_TEMPLATE })
  try {
    const page = await fetch(url)
    assert.equal(page.status, 200)
    const html = await page.text()
    assert.ok(html.includes('standalone 样例'), 'canvas injected')
    assert.ok(html.includes('const API = isFile ? "http://127.0.0.1:8787" : "";'), 'same-origin API base')
    assert.ok(html.includes('"k":0.8'), 'the saved camera is kept in standalone mode')
    assert.ok(!html.includes('画布改写会发进 DSH'), 'no embed bridge injected')

    const state = await (await fetch(`${url}api/state`)).json()
    assert.equal(state.nodes.length, 2)

    const question = await fetch(`${url}api/questions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ parent_id: 'a1', body_md: '那上下文呢？' }),
    })
    assert.equal(question.status, 200)
    const created = await question.json()
    assert.equal(created.node.status, 'pending')

    const ask = await fetch(`${url}api/ask`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ question_id: created.node.id }),
    })
    assert.equal(ask.status, 409)
    assert.match((await ask.json()).error, /standalone 模式没有 agent/)

    const svg = await fetch(`${url}diagrams/a.svg`)
    assert.equal(svg.status, 200)
    assert.match(svg.headers.get('content-type') ?? '', /image\/svg\+xml/)

    const missing = await fetch(`${url}diagrams/nope.svg`)
    assert.equal(missing.status, 404)

    assert.equal(fs.existsSync(path.join(path.dirname(file), 'history')), true, 'writes snapshot into history/')
  } finally {
    await new Promise(resolve => server.close(resolve))
    fs.rmSync(workspace, { recursive: true, force: true })
  }
})

test('build writes one self-contained read-only page', async () => {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-canvas-build-'))
  const { file, dir } = seed(workspace)
  const output = path.join(dir, 'canvas.html')
  try {
    const code = await main(['build', file, output])
    assert.equal(code, 0)
    const html = fs.readFileSync(output, 'utf8')
    assert.ok(html.includes('standalone 样例'))
    assert.ok(html.includes('"k":0.8'), 'a static build keeps the saved camera')
    assert.ok(html.length > 50_000, 'marked is inlined, so the page is self-contained')
  } finally {
    fs.rmSync(workspace, { recursive: true, force: true })
  }
})

test('usage is printed, and an unknown command exits 2', async () => {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-canvas-cli-'))
  const { file } = seed(workspace)
  try {
    assert.equal(await main([]), 2)
    assert.equal(await main(['--help']), 0)
    assert.equal(await main(['nope', file]), 2)
  } finally {
    fs.rmSync(workspace, { recursive: true, force: true })
  }
})
