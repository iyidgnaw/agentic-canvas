/**
 * Smoke tests for the host half: the routes are mounted on a throwaway HTTP
 * server, against a throwaway workspace, with the real renderer template.
 *
 * What this proves is exactly what the panel depends on: the canvas list, the
 * rendered page and its injected API base, the state the renderer boots from,
 * a question landing in the JSON, the `ask` event that carries it to the chat
 * box, static assets beside the canvas, and that a canvas directory cannot be
 * escaped.
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { apply } from '../index.js'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const TEMPLATE = process.env.DSH_CANVAS_TEMPLATE ?? path.join(HERE, '..', 'renderer', 'template.html')
const HAS_TEMPLATE = fs.existsSync(TEMPLATE)

/** A canvas document with two nodes and a diagram beside it. */
function seedCanvas(workspace) {
  const dir = path.join(workspace, 'tmp', 'demo')
  fs.mkdirSync(path.join(dir, 'diagrams'), { recursive: true })
  fs.writeFileSync(path.join(dir, 'diagrams', 'a.svg'), '<svg xmlns="http://www.w3.org/2000/svg"><rect width="4" height="4"/></svg>', 'utf8')
  const data = {
    schema_version: 1,
    meta: { title: '测试画布', revision: 1 },
    nodes: [
      { id: 'q1', kind: 'question', round: 1, title: '问题一', body_md: '为什么？', parent: null, status: 'answered', x: 0, y: 0, w: 560, h: 220 },
      { id: 'a1', kind: 'answer', round: 1, title: '回答一', body_md: '因为。', parent: 'q1', status: 'done', x: 700, y: 0, w: 560, h: 220 },
    ],
    edges: [{ from: 'q1', to: 'a1', label: '回答', kind: 'answer' }],
    main_path: ['q1', 'a1'],
    view: { x: 0, y: 0, k: 1, selected: null, reader: null },
    ui: { theme: 'auto', reading_mode: false, show_merged: false },
  }
  const file = path.join(dir, 'topic.canvas.json')
  fs.writeFileSync(file, `${JSON.stringify(data, null, 2)}\n`, 'utf8')
  return { dir, file }
}

/**
 * Mount the plugin on a throwaway HTTP server.
 * @param {string} workspace - the fake workspace root.
 * @returns {Promise<{origin: string, close: () => Promise<void>, routes: object[]}>} server info.
 */
async function mount(workspace) {
  /** @type {Array<{kind: string, path: string, handler: Function}>} */
  const routes = []
  /** @type {object[]} */
  const tools = []
  const ctx = {
    webServer: { register: route => { routes.push(route); return () => {} } },
    effect: fn => { const dispose = fn(); return typeof dispose === 'function' ? dispose : () => {} },
    get: () => undefined,
    inject: (deps, callback) => {
      if (!deps.includes('tools')) return
      callback({ effect: fn => fn(), tools: { register: tool => { tools.push(tool); return () => {} } } })
    },
  }
  apply(ctx, { templatePath: TEMPLATE, cwd: workspace })
  assert.equal(routes.length, 1)
  const server = http.createServer((req, res) => { void routes[0].handler(req, res) })
  // SSE keeps sockets open; close() destroys them so teardown does not wait.
  const sockets = new Set()
  server.on('connection', socket => {
    sockets.add(socket)
    socket.on('close', () => sockets.delete(socket))
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address()
  return {
    origin: `http://127.0.0.1:${port}`,
    routes,
    tools,
    close: () => new Promise(resolve => {
      server.close(resolve)
      for (const socket of sockets) socket.destroy()
    }),
  }
}

/** base64url, the encoding the page route uses. */
function token(value) {
  return Buffer.from(value, 'utf8').toString('base64url')
}

test('canvases are listed newest first with their titles', async () => {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-canvas-'))
  const { file } = seedCanvas(workspace)
  const server = await mount(workspace)
  try {
    const response = await fetch(`${server.origin}/plugin/agentic-canvas/api/canvases`)
    assert.equal(response.status, 200)
    const body = await response.json()
    assert.equal(body.root, workspace)
    assert.equal(body.canvases.length, 1)
    assert.equal(body.canvases[0].path, file)
    assert.equal(body.canvases[0].title, '测试画布')
  } finally {
    await server.close()
    fs.rmSync(workspace, { recursive: true, force: true })
  }
})

test('the page carries the canvas and points its API at this plugin', { skip: !HAS_TEMPLATE }, async () => {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-canvas-'))
  const { file } = seedCanvas(workspace)
  const stamp = token(file)
  const server = await mount(workspace)
  try {
    const response = await fetch(`${server.origin}/plugin/agentic-canvas/page/${stamp}/canvas.html?theme=dark`)
    assert.equal(response.status, 200)
    assert.match(response.headers.get('content-type') ?? '', /text\/html/)
    const html = await response.text()
    assert.match(html, new RegExp(`const API = isFile \\? "http://127\\.0\\.0\\.1:8787" : "/plugin/agentic-canvas/c/${stamp}";`))
    assert.ok(html.includes('测试画布'), 'canvas data injected')
    assert.ok(html.includes('"theme":"dark"'), 'theme forced by query')
    assert.ok(html.includes('id="__marker__"') === false)
    // The renderer itself must survive the rewrite.
    assert.ok(html.includes('function openDiagram'))
  } finally {
    await server.close()
    fs.rmSync(workspace, { recursive: true, force: true })
  }
})

test('the page frames the canvas for the pane size it was given', { skip: !HAS_TEMPLATE }, async () => {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-canvas-'))
  const { file } = seedCanvas(workspace)
  const stamp = token(file)
  const server = await mount(workspace)
  try {
    const response = await fetch(`${server.origin}/plugin/agentic-canvas/page/${stamp}/canvas.html?theme=light&w=600&h=500`)
    const html = await response.text()
    const raw = /<script id="canvas-data" type="application\/json">([\s\S]*?)<\/script>/.exec(html)
    assert.ok(raw !== null, 'canvas data injected')
    const data = JSON.parse(raw[1])
    // Two nodes 560 wide, 1400 apart: a 600px pane cannot show them at k=1, and
    // the camera anchors at the first node instead of centring the pair.
    assert.ok(data.view.k < 1 && data.view.k >= 0.12, `zoom ${data.view.k}`)
    assert.ok(Math.abs(data.view.x - (60 - 0 * data.view.k)) < 1, 'anchored at the graph origin')
    assert.equal(data.view.y, 60)

    const unbounded = await (await fetch(`${server.origin}/plugin/agentic-canvas/page/${stamp}/canvas.html`)).text()
    const raw2 = /<script id="canvas-data" type="application\/json">([\s\S]*?)<\/script>/.exec(unbounded)
    const data2 = JSON.parse(raw2[1])
    assert.equal(data2.view.k, 1, 'no viewport hint keeps the document as written')
  } finally {
    await server.close()
    fs.rmSync(workspace, { recursive: true, force: true })
  }
})

test('state, geometry backfill, and node edits round-trip through the file', async () => {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-canvas-'))
  const { file } = seedCanvas(workspace)
  const stamp = token(file)
  const server = await mount(workspace)
  try {
    // An agent-written node arrives without geometry; the API fills it in.
    const data = JSON.parse(fs.readFileSync(file, 'utf8'))
    data.nodes.push({ id: 'a2', kind: 'answer', round: 2, title: '无坐标', body_md: 'x', parent: 'q1', status: 'done' })
    fs.writeFileSync(file, JSON.stringify(data), 'utf8')

    const state = await (await fetch(`${server.origin}/plugin/agentic-canvas/c/${stamp}/api/state`)).json()
    assert.equal(state.nodes.length, 3)
    assert.equal(typeof state.nodes[2].x, 'number')

    const edit = await fetch(`${server.origin}/plugin/agentic-canvas/c/${stamp}/api/nodes/a1`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ body_md: '因为，所以。' }),
    })
    assert.equal(edit.status, 200)
    const onDisk = JSON.parse(fs.readFileSync(file, 'utf8'))
    assert.equal(onDisk.nodes[1].body_md, '因为，所以。')
    assert.equal(onDisk.nodes[1].revision, 2)

    const moved = await fetch(`${server.origin}/plugin/agentic-canvas/c/${stamp}/api/nodes/a1/position`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ x: 42, y: 84 }),
    })
    assert.equal(moved.status, 200)
    const movedDisk = JSON.parse(fs.readFileSync(file, 'utf8'))
    assert.deepEqual([movedDisk.nodes[1].x, movedDisk.nodes[1].y], [42, 84])
  } finally {
    await server.close()
    fs.rmSync(workspace, { recursive: true, force: true })
  }
})

test('a question is written as a pending node with a followup edge', async () => {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-canvas-'))
  const { file } = seedCanvas(workspace)
  const stamp = token(file)
  const server = await mount(workspace)
  try {
    const response = await fetch(`${server.origin}/plugin/agentic-canvas/c/${stamp}/api/questions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ parent_id: 'a1', body_md: '那 KV cache 呢？', anchor: { quote: '因为。' } }),
    })
    assert.equal(response.status, 200)
    const body = await response.json()
    assert.equal(body.node.kind, 'question')
    assert.equal(body.node.status, 'pending')
    assert.equal(body.node.parent, 'a1')
    assert.equal(body.node.anchor.quote, '因为。')

    const onDisk = JSON.parse(fs.readFileSync(file, 'utf8'))
    assert.equal(onDisk.nodes.length, 3)
    assert.equal(onDisk.edges.at(-1).kind, 'followup')
    assert.equal(onDisk.edges.at(-1).from, 'a1')

    const missing = await fetch(`${server.origin}/plugin/agentic-canvas/c/${stamp}/api/questions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ parent_id: 'nope', body_md: 'x' }),
    })
    assert.equal(missing.status, 404)
  } finally {
    await server.close()
    fs.rmSync(workspace, { recursive: true, force: true })
  }
})

test('asking broadcasts one SSE event carrying the question', async () => {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-canvas-'))
  const { file } = seedCanvas(workspace)
  const stamp = token(file)
  const server = await mount(workspace)
  try {
    const created = await (await fetch(`${server.origin}/plugin/agentic-canvas/c/${stamp}/api/questions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ parent_id: 'a1', body_md: 'SSE 里的问题' }),
    })).json()

    const controller = new AbortController()
    const stream = await fetch(`${server.origin}/plugin/agentic-canvas/c/${stamp}/api/events`, { signal: controller.signal })
    assert.equal(stream.status, 200)
    const reader = stream.body.getReader()
    const decoder = new TextDecoder()

    // The stream opens with a comment frame; the ask frame must follow quickly.
    const readFrame = async (needle, timeoutMs = 3000) => {
      let buffer = ''
      let timer
      const deadline = new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(`no "${needle}" frame within ${timeoutMs}ms; saw: ${buffer}`)), timeoutMs)
      })
      try {
        return await Promise.race([deadline, (async () => {
          for (;;) {
            const { value, done } = await reader.read()
            if (done) throw new Error(`stream ended before "${needle}"; saw: ${buffer}`)
            buffer += decoder.decode(value, { stream: true })
            const frame = buffer.split('\n\n').find(chunk => chunk.includes(needle))
            if (frame !== undefined) return frame
          }
        })()])
      } finally {
        clearTimeout(timer)
      }
    }

    const pending = fetch(`${server.origin}/plugin/agentic-canvas/c/${stamp}/api/ask`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ question_id: created.node.id }),
    })
    const ask = await readFrame('event: ask')
    assert.equal((await pending).status, 202)

    assert.match(String(ask), /event: ask/)
    assert.match(String(ask), /SSE 里的问题/)
    assert.match(String(ask), new RegExp(created.node.id))
    await reader.cancel().catch(() => undefined)
    controller.abort()

    const again = await fetch(`${server.origin}/plugin/agentic-canvas/c/${stamp}/api/ask`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ question_id: 'nope' }),
    })
    assert.equal(again.status, 404)
  } finally {
    await server.close()
    fs.rmSync(workspace, { recursive: true, force: true })
  }
})

test('a question asked from one pane reaches only that pane', async () => {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-canvas-'))
  const { file } = seedCanvas(workspace)
  const stamp = token(file)
  const server = await mount(workspace)
  try {
    const created = await (await fetch(`${server.origin}/plugin/agentic-canvas/c/${stamp}/api/questions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ parent_id: 'a1', body_md: '只在 A 面板出现' }),
    })).json()

    const controllerA = new AbortController()
    const controllerB = new AbortController()
    const paneA = await fetch(`${server.origin}/plugin/agentic-canvas/c/${stamp}/api/events?pane=pane-a`, { signal: controllerA.signal })
    const paneB = await fetch(`${server.origin}/plugin/agentic-canvas/c/${stamp}/api/events?pane=pane-b`, { signal: controllerB.signal })
    const readerA = paneA.body.getReader()
    const readerB = paneB.body.getReader()
    const decoder = new TextDecoder()
    let bufferB = ''
    readerB.read().then(({ value }) => { bufferB += decoder.decode(value, { stream: true }) })

    // A's page asks; A's subscriber must see it, B's must not.
    const asked = await fetch(`${server.origin}/plugin/agentic-canvas/c/${stamp}/p/pane-a/api/ask`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ question_id: created.node.id }),
    })
    assert.equal(asked.status, 202)

    let bufferA = ''
    const deadline = Date.now() + 3000
    while (Date.now() < deadline && !bufferA.includes('event: ask')) {
      const { value, done } = await readerA.read()
      if (done) break
      bufferA += decoder.decode(value, { stream: true })
    }
    await new Promise(resolve => setTimeout(resolve, 300))
    const extra = await Promise.race([
      readerB.read().then(({ value, done }) => (done ? '' : decoder.decode(value, { stream: true }))),
      new Promise(resolve => setTimeout(() => resolve(''), 300)),
    ])
    bufferB += extra

    assert.match(bufferA, /event: ask/, 'pane A receives the hand-off')
    assert.ok(!bufferB.includes('event: ask'), 'pane B stays quiet')
    assert.ok(!bufferB.includes('只在 A 面板出现'), 'pane B never sees the question')
    controllerA.abort()
    controllerB.abort()
  } finally {
    await server.close()
    fs.rmSync(workspace, { recursive: true, force: true })
  }
})

test('assets beside the canvas are served, anything outside is not', async () => {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-canvas-'))
  const { file } = seedCanvas(workspace)
  const stamp = token(file)
  const server = await mount(workspace)
  try {
    const svg = await fetch(`${server.origin}/plugin/agentic-canvas/page/${stamp}/diagrams/a.svg`)
    assert.equal(svg.status, 200)
    assert.match(svg.headers.get('content-type') ?? '', /image\/svg\+xml/)

    const escape = await fetch(`${server.origin}/plugin/agentic-canvas/page/${stamp}/../secret.txt`)
    assert.equal(escape.status, 404)

    fs.writeFileSync(path.join(workspace, 'secret.txt'), 'no', 'utf8')
    const stillOut = await fetch(`${server.origin}/plugin/agentic-canvas/page/${stamp}/../../secret.txt`)
    assert.equal(stillOut.status, 404)
  } finally {
    await server.close()
    fs.rmSync(workspace, { recursive: true, force: true })
  }
})

test('a template without the expected API line fails loudly', async () => {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-canvas-'))
  const { file } = seedCanvas(workspace)
  const stamp = token(file)
  const stub = path.join(workspace, 'template.html')
  fs.writeFileSync(stub, '<html><body><script>const x = 1;</script></body></html>', 'utf8')
  fs.mkdirSync(path.join(workspace, 'vendor'), { recursive: true })
  fs.writeFileSync(path.join(workspace, 'vendor', 'marked.min.js'), 'const marked = {};', 'utf8')

  const routes = []
  const ctx = {
    webServer: { register: route => { routes.push(route); return () => {} } },
    effect: fn => { fn() },
    get: () => undefined,
    inject: () => undefined,
  }
  apply(ctx, { templatePath: stub, cwd: workspace })
  const server = http.createServer((req, res) => { void routes[0].handler(req, res) })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address()
  try {
    const response = await fetch(`http://127.0.0.1:${port}/plugin/agentic-canvas/page/${stamp}/canvas.html`)
    assert.equal(response.status, 500)
    const body = await response.json()
    assert.match(body.error, /API 常量行/)
  } finally {
    await new Promise(resolve => server.close(resolve))
    fs.rmSync(workspace, { recursive: true, force: true })
  }
})

test('a non-canvas file is refused', async () => {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-canvas-'))
  seedCanvas(workspace)
  const server = await mount(workspace)
  try {
    const response = await fetch(`${server.origin}/plugin/agentic-canvas/c/${token('/etc/hosts')}/api/state`)
    assert.equal(response.status, 400)
  } finally {
    await server.close()
    fs.rmSync(workspace, { recursive: true, force: true })
  }
})
