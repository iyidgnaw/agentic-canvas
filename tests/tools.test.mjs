/**
 * Tests for the agent-facing tool surface.
 *
 * The tools are the point of the plugin: the session's agent drives the canvas
 * through them instead of hand-editing JSON, so each one has to actually land on
 * disk, keep the graph consistent, and return something worth reading.
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { apply } from '../index.js'

/** A canvas with a question, an answer and a note. */
function seed(workspace) {
  const dir = path.join(workspace, 'tmp', 'demo')
  fs.mkdirSync(path.join(dir, 'diagrams'), { recursive: true })
  fs.writeFileSync(path.join(dir, 'diagrams', 'a.svg'), '<svg xmlns="http://www.w3.org/2000/svg"/>', 'utf8')
  const data = {
    schema_version: 1,
    meta: { title: '工具测试画布', revision: 1 },
    nodes: [
      { id: 'q1', kind: 'question', round: 1, title: '为什么', body_md: '为什么？', parent: null, status: 'pending', x: 0, y: 0, w: 560, h: 220 },
      { id: 'a1', kind: 'answer', round: 1, title: '因为', body_md: '因为。', parent: 'q1', status: 'done', x: 700, y: 0, w: 560, h: 320 },
      { id: 'n1', kind: 'note', round: 1, title: '备注', body_md: '随手一记', parent: null, status: 'done', x: 0, y: 420, w: 560, h: 200 },
    ],
    edges: [{ from: 'q1', to: 'a1', label: '回答', kind: 'answer' }],
    main_path: ['q1', 'a1'],
    view: { x: 0, y: 0, k: 1, focus: null, selected: null, reader: null },
    ui: { theme: 'auto', reading_mode: false, show_merged: false },
  }
  const file = path.join(dir, 'topic.canvas.json')
  fs.writeFileSync(file, `${JSON.stringify(data, null, 2)}\n`, 'utf8')
  return { file, dir, data }
}

/**
 * Register the plugin and return its tools keyed by name.
 * @param {string} workspace - temp workspace root.
 * @returns {{tools: Map<string, object>, close: () => void}} the registry.
 */
function mountTools(workspace) {
  const tools = new Map()
  const ctx = {
    webServer: { register: () => () => {} },
    effect: fn => { const dispose = fn(); return typeof dispose === 'function' ? dispose : () => {} },
    get: () => undefined,
    inject: (deps, callback) => {
      if (!deps.includes('tools')) return
      callback({ effect: fn => fn(), tools: { register: tool => { tools.set(tool.name, tool); return () => {} } } })
    },
  }
  apply(ctx, { cwd: workspace })
  /**
   * Call one registered tool the way the harness does, and parse its JSON output.
   * @param {string} name - tool name.
   * @param {object} args - tool arguments.
   * @param {object} execCtx - execution context.
   * @returns {Promise<any>} the parsed result.
   */
  const call = async (name, args, execCtx) => {
    const tool = tools.get(name)
    assert.ok(tool !== undefined, `tool ${name} is not registered`)
    return JSON.parse(await tool.execute(args, execCtx))
  }
  return { tools, call, close: () => undefined }
}

/** Tool execution context for a session whose cwd is `workspace`. */
function exec(workspace) {
  return { agent: { session: { header: { cwd: workspace } } } }
}

/**
 * Read the canvas back from disk.
 * @param {string} file - canvas path.
 * @returns {object} the document.
 */
function disk(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'))
}

test('the plugin registers the whole canvas tool set', () => {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-canvas-tools-'))
  try {
    const { tools } = mountTools(workspace)
    const names = [...tools.keys()].sort()
    for (const expected of [
      'canvas_answer', 'canvas_arrange', 'canvas_attach_diagram', 'canvas_create', 'canvas_delete',
      'canvas_edge', 'canvas_focus', 'canvas_highlight', 'canvas_list', 'canvas_node', 'canvas_state',
      'canvas_update', 'canvas_ui',
    ]) {
      assert.ok(names.includes(expected), `missing tool ${expected}`)
    }
    for (const tool of tools.values()) {
      assert.equal(typeof tool.execute, 'function', `${tool.name} has no execute`)
      assert.equal(tool.parameters.type, 'object')
    }
  } finally {
    fs.rmSync(workspace, { recursive: true, force: true })
  }
})

test('list, state and node read the canvas the session is in', async () => {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-canvas-tools-'))
  const { file } = seed(workspace)
  const { call } = mountTools(workspace)
  try {
    const listed = await call('canvas_list', {}, exec(workspace))
    assert.equal(listed.cwd, workspace)
    assert.equal(listed.canvases.length, 1)
    assert.equal(listed.canvases[0].canvas, file)
    assert.equal(listed.canvases[0].title, '工具测试画布')

    const state = await call('canvas_state', {}, exec(workspace))
    assert.equal(state.nodes.length, 3)
    assert.equal(state.edges.length, 1)
    assert.equal(state.view.k, 1)

    const node = await call('canvas_node', { id: 'a1' }, exec(workspace))
    assert.equal(node.node.body_md, '因为。')
    assert.equal(node.children.length, 0)
  } finally {
    fs.rmSync(workspace, { recursive: true, force: true })
  }
})

test('a node body is truncated unless include_body asks for all of it', async () => {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-canvas-tools-'))
  const { file } = seed(workspace)
  const { call } = mountTools(workspace)
  try {
    const data = disk(file)
    data.nodes[1].body_md = 'x'.repeat(900)
    fs.writeFileSync(file, JSON.stringify(data), 'utf8')
    const clipped = await call('canvas_node', { id: 'a1' }, exec(workspace))
    assert.equal(clipped.node.body_truncated, true)
    assert.ok(clipped.node.body_md.length < 900)
    const full = await call('canvas_node', { id: 'a1', include_body: true }, exec(workspace))
    assert.equal(full.node.body_truncated, false)
    assert.equal(full.node.body_md.length, 900)
  } finally {
    fs.rmSync(workspace, { recursive: true, force: true })
  }
})

test('canvas_create writes a node and its followup edge', async () => {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-canvas-tools-'))
  const { file } = seed(workspace)
  const { call } = mountTools(workspace)
  try {
    const created = await call('canvas_create', {
      kind: 'question',
      body_md: '那 KV cache 呢？',
      parent: 'a1',
      anchor_quote: '因为。',
    }, exec(workspace))
    assert.equal(created.kind, 'question')
    const data = disk(file)
    const node = data.nodes.find(entry => entry.id === created.id)
    assert.equal(node.status, 'pending')
    assert.equal(node.parent, 'a1')
    assert.equal(node.anchor.quote, '因为。')
    assert.equal(data.edges.at(-1).kind, 'followup')
    assert.equal(data.edges.at(-1).from, 'a1')
    assert.ok(node.x > 700, 'placed beside its parent')
  } finally {
    fs.rmSync(workspace, { recursive: true, force: true })
  }
})

test('canvas_update bumps the revision; unknown nodes are refused', async () => {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-canvas-tools-'))
  const { file } = seed(workspace)
  const { call } = mountTools(workspace)
  try {
    const updated = await call('canvas_update', { id: 'a1', body_md: '因为，所以。' }, exec(workspace))
    assert.equal(updated.revision, 2)
    assert.equal(disk(file).nodes[1].body_md, '因为，所以。')
    await assert.rejects(() => call('canvas_update', { id: 'nope', body_md: 'x' }, exec(workspace)), /node 不存在/)
  } finally {
    fs.rmSync(workspace, { recursive: true, force: true })
  }
})

test('canvas_answer appends the answer, marks the question and links them', async () => {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-canvas-tools-'))
  const { file } = seed(workspace)
  const { call } = mountTools(workspace)
  try {
    const answered = await call('canvas_answer', {
      question_id: 'q1',
      body_md: '因为残差流是共享的。',
    }, exec(workspace))
    assert.equal(answered.status, 'answered')
    const data = disk(file)
    assert.equal(data.nodes.find(entry => entry.id === 'q1').status, 'answered')
    const answer = data.nodes.find(entry => entry.id === answered.id)
    assert.equal(answer.kind, 'answer')
    assert.equal(answer.parent, 'q1')
    assert.equal(answer.round, 1)
    const edge = data.edges.find(entry => entry.from === 'q1' && entry.to === answered.id)
    assert.equal(edge.kind, 'answer')
    await assert.rejects(
      () => call('canvas_answer', { question_id: 'a1', body_md: 'x' }, exec(workspace)),
      /不是 question 节点/,
    )
  } finally {
    fs.rmSync(workspace, { recursive: true, force: true })
  }
})

test('canvas_arrange defaults to a horizontal flow and keeps every node inside the margins', async () => {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-canvas-tools-'))
  const { file } = seed(workspace)
  const { call } = mountTools(workspace)
  try {
    const result = await call('canvas_arrange', {}, exec(workspace))
    assert.equal(result.nodes, 3)
    assert.equal(result.strategy, 'horizontal')
    const data = disk(file)
    assert.ok(data.nodes.every(node => node.x >= 80 && node.y >= 80))
    // Horizontal: a child sits to the right of its parent, on the same row.
    const [q1, a1] = ['q1', 'a1'].map(id => data.nodes.find(node => node.id === id))
    assert.ok(a1.x > q1.x, 'child is to the right')
    assert.equal(a1.y, q1.y, 'a chain stays on one row')
  } finally {
    fs.rmSync(workspace, { recursive: true, force: true })
  }
})

test('the layered strategy still runs downwards', async () => {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-canvas-tools-'))
  const { file } = seed(workspace)
  const { call } = mountTools(workspace)
  try {
    await call('canvas_arrange', { strategy: 'layered' }, exec(workspace))
    const data = disk(file)
    const [q1, a1] = ['q1', 'a1'].map(id => data.nodes.find(node => node.id === id))
    assert.ok(a1.y > q1.y, 'child is below its parent')
  } finally {
    fs.rmSync(workspace, { recursive: true, force: true })
  }
})

test('focus, ui and highlight touch presentation state only', async () => {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-canvas-tools-'))
  const { file } = seed(workspace)
  const { call } = mountTools(workspace)
  try {
    await call('canvas_focus', { id: 'a1', open_reader: true }, exec(workspace))
    let data = disk(file)
    assert.equal(data.view.focus, 'a1')
    assert.equal(data.view.reader, 'a1')
    assert.equal(data.nodes.length, 3)

    await call('canvas_ui', { reading_mode: true, theme: 'dark' }, exec(workspace))
    data = disk(file)
    assert.equal(data.ui.reading_mode, true)
    assert.equal(data.ui.theme, 'dark')

    const highlighted = await call('canvas_highlight', { ids: ['q1', 'ghost'], quote: '看这里' }, exec(workspace))
    assert.deepEqual(highlighted.highlighted, ['q1'])
  } finally {
    fs.rmSync(workspace, { recursive: true, force: true })
  }
})

test('delete and edge keep the graph consistent', async () => {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-canvas-tools-'))
  const { file } = seed(workspace)
  const { call } = mountTools(workspace)
  try {
    await call('canvas_edge', { from: 'a1', to: 'n1', label: '参考', kind: 'reference' }, exec(workspace))
    assert.equal(disk(file).edges.length, 2)
    await call('canvas_edge', { from: 'a1', to: 'n1', remove: true }, exec(workspace))
    assert.equal(disk(file).edges.length, 1)

    const removed = await call('canvas_delete', { id: 'a1' }, exec(workspace))
    assert.equal(removed.removed_edges, 1)
    const data = disk(file)
    assert.equal(data.nodes.length, 2)
    assert.equal(data.edges.length, 0)
    assert.deepEqual(data.main_path, ['q1'])
    await assert.rejects(() => call('canvas_delete', { id: 'a1' }, exec(workspace)), /node 不存在/)
  } finally {
    fs.rmSync(workspace, { recursive: true, force: true })
  }
})

test('a diagram can be hung on a node', async () => {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-canvas-tools-'))
  const { file } = seed(workspace)
  const { call } = mountTools(workspace)
  try {
    const attached = await call('canvas_attach_diagram', {
      id: 'a1',
      svg: 'diagrams/a.svg',
      caption: '一张图',
    }, exec(workspace))
    assert.equal(attached.diagrams, 1)
    const node = disk(file).nodes.find(entry => entry.id === 'a1')
    assert.deepEqual(node.diagrams[0], { svg: 'diagrams/a.svg', html: 'diagrams/a.html', caption: '一张图' })
  } finally {
    fs.rmSync(workspace, { recursive: true, force: true })
  }
})

test('a canvas is found by title, directory name or relative path', async () => {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-canvas-tools-'))
  seed(workspace)
  const { call } = mountTools(workspace)
  try {
    for (const ref of ['tmp/demo', 'tmp/demo/topic.canvas.json', 'demo', '工具测试画布']) {
      const result = await call('canvas_state', { canvas: ref }, exec(workspace))
      assert.equal(result.title, '工具测试画布', `failed for ${ref}`)
    }
    await assert.rejects(() => call('canvas_state', { canvas: 'nope' }, exec(workspace)), /找不到画布/)
  } finally {
    fs.rmSync(workspace, { recursive: true, force: true })
  }
})

test('a write through a tool reaches an open canvas channel', async () => {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-canvas-tools-'))
  const { file } = seed(workspace)
  const { call } = mountTools(workspace)
  try {
    const { channelOf } = await import('../lib/channels.js')
    const channel = channelOf(file)
    const frames = []
    channel.subscribe({ write: payload => { frames.push(payload) }, end: () => {}, headersSent: false })
    await call('canvas_create', { kind: 'note', body_md: '来自工具' }, exec(workspace))
    assert.ok(frames.some(frame => String(frame).includes('event: topic')), 'topic frame published')
    assert.ok(frames.some(frame => String(frame).includes('来自工具')), 'the new node is in the frame')
    channel.unsubscribe({ write: () => {}, end: () => {}, headersSent: false })
  } finally {
    fs.rmSync(workspace, { recursive: true, force: true })
  }
})
