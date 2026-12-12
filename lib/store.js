/**
 * Canvas documents on disk: the one place that reads, writes, fixes up and
 * lists `*.canvas.json`.
 *
 * Two callers share it — the HTTP surface the panel's renderer speaks, and the
 * agent tools — so both see the same atomic write, the same `history/` snapshot
 * convention the standalone tool uses, and the same geometry backfill.
 */

import fs from 'node:fs'
import path from 'node:path'

/** Node width the renderer lays out at when a node carries none. */
const NODE_W = 560
/** Minimum margin the arrange strategies leave around the graph. */
const PAD = 80
/** Directory names the canvas listing never descends into — `history` holds our own undo snapshots. */
const SKIP_DIRS = new Set(['node_modules', '.git', '.venv', 'dist', 'lib', '__pycache__', 'history'])

/** An error carrying the status code to answer with. */
export class HttpError extends Error {
  /**
   * @param {number} status - HTTP status.
   * @param {string} message - human-readable reason.
   */
  constructor(status, message) {
    super(message)
    this.status = status
  }
}

/**
 * Read one canvas document.
 * @param {string} file - absolute canvas path.
 * @returns {object} parsed canvas.
 */
export function readCanvas(file) {
  let raw
  try {
    raw = fs.readFileSync(file, 'utf8')
  } catch (err) {
    throw new HttpError(404, `画布读不到：${file}（${err.code ?? err.message}）`)
  }
  let data
  try {
    data = JSON.parse(raw)
  } catch (err) {
    throw new HttpError(500, `画布 JSON 解析失败：${err.message}`)
  }
  if (data === null || typeof data !== 'object' || !Array.isArray(data.nodes)) {
    throw new HttpError(500, '画布 JSON 缺少 nodes 数组')
  }
  return data
}

/**
 * Fill in the geometry the renderer positions nodes with, so an agent-written
 * node without coordinates still lands somewhere sane.
 * @param {object} data - canvas document, mutated in place.
 * @returns {object} the same document.
 */
export function ensureGeometry(data) {
  let cursor = 0
  for (const node of data.nodes) {
    if (!Number.isFinite(node.x)) node.x = 0
    if (!Number.isFinite(node.y)) node.y = cursor * 260
    if (!Number.isFinite(node.w)) node.w = NODE_W
    if (!Number.isFinite(node.h)) node.h = node.kind === 'question' ? 160 : 320
    cursor += 1
  }
  if (data.edges === undefined) data.edges = []
  if (data.view === undefined) data.view = { x: 0, y: 0, k: 1, focus: null, selected: null, reader: null }
  if (data.ui === undefined) data.ui = { theme: 'auto', reading_mode: false, show_merged: false }
  return data
}

/**
 * Snapshot the file into its `history/` directory, the same convention the
 * standalone store uses, so `undo` means the same thing in both.
 * @param {string} file - absolute canvas path.
 */
export function snapshot(file) {
  const dir = path.join(path.dirname(file), 'history')
  try {
    fs.mkdirSync(dir, { recursive: true })
    const stamp = new Date().toISOString().replace(/[:.]/g, '-')
    fs.copyFileSync(file, path.join(dir, `${stamp}-${path.basename(file)}`))
  } catch {
    // A missing snapshot must never fail the write itself.
  }
}

/**
 * Write a canvas document atomically.
 * @param {string} file - absolute canvas path.
 * @param {object} data - the document to persist.
 */
export function writeCanvasFile(file, data) {
  const tmp = `${file}.${process.pid}.tmp`
  fs.writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`, 'utf8')
  fs.renameSync(tmp, file)
}

/** One in-flight mutation per canvas file, so two writes never interleave. */
const writeQueues = new Map()

/**
 * Run a mutation against one canvas file serially.
 * @param {string} file - absolute canvas path.
 * @param {() => Promise<unknown>} job - the work.
 * @returns {Promise<unknown>} the work's result.
 */
export function serialized(file, job) {
  const previous = writeQueues.get(file) ?? Promise.resolve()
  const next = previous.then(job, job)
  writeQueues.set(file, next.catch(() => undefined))
  return next
}

/**
 * Read, mutate, persist and return one canvas document, serialized per file.
 * @param {string} file - absolute canvas path.
 * @param {(data: object) => void} mutate - in-place change; throw to abort the write.
 * @param {{snapshot?: boolean}} [options] - snapshot before writing.
 * @returns {Promise<object>} the persisted document.
 */
export function mutateCanvas(file, mutate, options = {}) {
  return serialized(file, async () => {
    const data = readCanvas(file)
    if (options.snapshot !== false) snapshot(file)
    mutate(data)
    writeCanvasFile(file, data)
    return data
  })
}

/**
 * Compute a camera for a known viewport.
 *
 * The renderer's own fit centres the graph and floors the zoom at 0.2, which
 * pushes the start of a wide chain off the left edge of a narrow panel. Given
 * the real viewport, anchor the graph's top-left corner instead: reading starts
 * where the reader expects, and panning continues to the right.
 * @param {object} data - canvas document (positions already set).
 * @param {{width?: number, height?: number}} [viewport] - the viewport to frame.
 * @returns {{x: number, y: number, k: number, focus: null, selected: null, reader: null}} the camera.
 */
export function fitCamera(data, viewport = {}) {
  const width = viewport.width ?? 1100
  const height = viewport.height ?? 640
  const nodes = data.nodes ?? []
  if (nodes.length === 0) return { x: 0, y: 0, k: 1, focus: null, selected: null, reader: null }
  let minX = Infinity
  let minY = Infinity
  let maxX = -Infinity
  let maxY = -Infinity
  for (const node of nodes) {
    minX = Math.min(minX, node.x ?? 0)
    minY = Math.min(minY, node.y ?? 0)
    maxX = Math.max(maxX, (node.x ?? 0) + (node.w ?? NODE_W))
    maxY = Math.max(maxY, (node.y ?? 0) + (node.h ?? estimateH(node)))
  }
  const spanX = Math.max(1, maxX - minX)
  const spanY = Math.max(1, maxY - minY)
  const k = Number(Math.min(1, Math.max(0.12, (width - 120) / spanX), Math.max(0.12, (height - 140) / spanY)).toFixed(3))
  return {
    x: Math.round(60 - minX * k),
    y: Math.round(60 - minY * k),
    k,
    focus: null,
    selected: null,
    reader: null,
  }
}

/* --------------------------------------------------------------------------
 * Listing and resolution
 * ------------------------------------------------------------------------ */

/**
 * Walk a directory looking for canvas documents, depth-limited.
 * @param {string} root - absolute directory.
 * @param {string[]} out - accumulator of absolute paths.
 * @param {number} depth - remaining depth.
 * @param {{left: number}} budget - remaining directory entries to visit.
 */
function walkCanvases(root, out, depth, budget) {
  if (depth < 0 || budget.left <= 0) return
  let entries
  try {
    entries = fs.readdirSync(root, { withFileTypes: true })
  } catch {
    return
  }
  for (const entry of entries) {
    if (budget.left <= 0) return
    budget.left -= 1
    if (entry.name.startsWith('.') && entry.name !== '.dsh') continue
    const full = path.join(root, entry.name)
    if (entry.isDirectory()) {
      if (SKIP_DIRS.has(entry.name)) continue
      walkCanvases(full, out, depth - 1, budget)
    } else if (entry.isFile() && entry.name.endsWith('.canvas.json')) {
      out.push(full)
    }
  }
}

/**
 * List the canvases under one workspace root, newest first.
 * @param {string} cwd - absolute workspace root.
 * @returns {Array<{path: string, rel: string, title: string, mtime: number}>} rows.
 */
export function listCanvases(cwd) {
  const found = []
  walkCanvases(cwd, found, 5, { left: 20000 })
  const rows = []
  for (const file of found) {
    let stat
    try {
      stat = fs.statSync(file)
    } catch {
      continue
    }
    let title = path.basename(path.dirname(file))
    let nodes = 0
    try {
      const data = JSON.parse(fs.readFileSync(file, 'utf8'))
      title = data.meta?.title ?? title
      nodes = Array.isArray(data.nodes) ? data.nodes.length : 0
    } catch {
      // A half-written canvas still lists; it just keeps its directory name.
    }
    rows.push({ path: file, rel: path.relative(cwd, file), title, nodes, mtime: stat.mtimeMs })
  }
  rows.sort((left, right) => right.mtime - left.mtime)
  return rows
}

/**
 * Resolve a canvas argument from a tool call: an absolute path, a path relative
 * to the session's cwd, or the bare directory/title of one canvas under that cwd.
 * @param {string} value - the argument.
 * @param {string|undefined} cwd - the session's working directory.
 * @returns {string} absolute canvas path.
 */
export function resolveCanvas(value, cwd) {
  const raw = typeof value === 'string' ? value.trim() : ''
  if (raw === '') {
    const rows = cwd === undefined ? [] : listCanvases(cwd)
    if (rows.length === 1) return rows[0].path
    throw new HttpError(400, '需要指明画布：传 canvas（绝对路径，或相对工作目录的路径）')
  }
  const candidates = [raw]
  if (cwd !== undefined) {
    candidates.push(path.resolve(cwd, raw))
    const rows = listCanvases(cwd)
    for (const row of rows) {
      if (row.rel === raw || row.title === raw || path.basename(path.dirname(row.path)) === raw) candidates.push(row.path)
    }
  }
  candidates.push(path.resolve(raw))
  for (const candidate of candidates) {
    const file = candidate.endsWith('.canvas.json') ? candidate : `${candidate.replace(/\/$/, '')}/topic.canvas.json`
    if (fs.existsSync(file) && fs.statSync(file).isFile()) return file
  }
  throw new HttpError(404, `找不到画布：${raw}`)
}

/* --------------------------------------------------------------------------
 * Layout: the deterministic arrange the standalone tool ships, so "整理" is a
 * local algorithm rather than a model call.
 * ------------------------------------------------------------------------ */

/**
 * Estimate a node's height when it carries none.
 * @param {object} node - one canvas node.
 * @returns {number} height in px.
 */
function estimateH(node) {
  if (node.h) return node.h
  if (node.kind === 'question') return 160
  if (node.kind === 'note') return 180
  return 340
}

/**
 * Which nodes start the graph.
 * @param {object} data - canvas document.
 * @param {object[]} nodes - its nodes.
 * @returns {string[]} root ids.
 */
function roots(data, nodes) {
  const ids = new Set(nodes.map(node => node.id))
  const hasParent = new Set(nodes.map(node => node.parent).filter(parent => parent && ids.has(parent)))
  const main = (data.main_path ?? []).filter(id => ids.has(id))
  if (main.length > 0) return [main[0]]
  const free = nodes.filter(node => !hasParent.has(node.id)).map(node => node.id)
  return free.length > 0 ? free : [nodes[0].id]
}

/**
 * Breadth-first layer index for every node, orphans pushed past the deepest layer.
 * @param {object} data - canvas document.
 * @param {object[]} nodes - its nodes.
 * @returns {Map<string, number>} id → layer.
 */
function bfsLayers(data, nodes) {
  const byId = new Map(nodes.map(node => [node.id, node]))
  const kids = new Map()
  for (const node of nodes) {
    if (!node.parent || !byId.has(node.parent)) continue
    if (!kids.has(node.parent)) kids.set(node.parent, [])
    kids.get(node.parent).push(node.id)
  }
  const layer = new Map()
  const queue = []
  for (const id of roots(data, nodes)) {
    layer.set(id, 0)
    queue.push(id)
  }
  while (queue.length > 0) {
    const id = queue.shift()
    const depth = layer.get(id)
    for (const child of kids.get(id) ?? []) {
      if (!layer.has(child)) {
        layer.set(child, depth + 1)
        queue.push(child)
      }
    }
  }
  const max = Math.max(0, ...layer.values())
  for (const node of nodes) if (!layer.has(node.id)) layer.set(node.id, max + 1)
  return layer
}

/**
 * Shift a laid-out graph so it starts inside the margins.
 * @param {object[]} nodes - nodes already placed.
 * @returns {object[]} the same nodes.
 */
function finish(nodes) {
  let minX = Infinity
  let minY = Infinity
  for (const node of nodes) {
    minX = Math.min(minX, node.x)
    minY = Math.min(minY, node.y)
  }
  const dx = PAD - minX
  const dy = PAD - minY
  for (const node of nodes) {
    node.x = Math.round(node.x + dx)
    node.y = Math.round(node.y + dy)
  }
  return nodes
}

/**
 * Lay a canvas out deterministically.
 *
 * Strategies:
 * - `horizontal` (default) — the reading direction most canvases want: each
 *   depth becomes a column, left to right, and a node's siblings stack under it.
 * - `layered` — the same layers, but depth runs downwards.
 * - `radial` — layers become rings.
 * - `grid` — uniform cells, no relation to the graph.
 * - `compact` — one column in document order.
 * @param {object} data - canvas document, mutated in place.
 * @param {'horizontal'|'flow'|'layered'|'radial'|'grid'|'compact'} [strategy] - layout style.
 * @returns {object} the document.
 */
export function arrange(data, strategy = 'horizontal') {
  const nodes = data.nodes ?? []
  if (nodes.length === 0) return data
  for (const node of nodes) {
    if (!node.w) node.w = NODE_W
    if (!node.h) node.h = estimateH(node)
  }
  const wantsLayers = strategy === 'radial' || strategy === 'layered' || strategy === 'force' || strategy === 'horizontal' || strategy === 'flow'
  const layer = wantsLayers ? bfsLayers(data, nodes) : undefined
  if (strategy === 'horizontal' || strategy === 'flow') {
    // Depth runs left to right, so the main chain reads as one row and the
    // follow-ups stack under the node they belong to.
    const byLayer = new Map()
    for (const node of nodes) {
      const depth = layer.get(node.id) ?? 0
      if (!byLayer.has(depth)) byLayer.set(depth, [])
      byLayer.get(depth).push(node)
    }
    let x = 0
    for (const [, group] of [...byLayer].sort((a, b) => a[0] - b[0])) {
      const columnWidth = Math.max(...group.map(node => node.w ?? NODE_W))
      let y = 0
      for (const node of group) {
        node.x = x
        node.y = y
        y += (node.h ?? estimateH(node)) + 72
      }
      x += columnWidth + 140
    }
    finish(nodes)
    return data
  }
  if (strategy === 'grid') {
    const cols = Math.ceil(Math.sqrt(nodes.length))
    nodes.forEach((node, index) => {
      node.x = (index % cols) * (NODE_W + 120)
      node.y = Math.floor(index / cols) * 640
    })
    finish(nodes)
    return data
  }
  if (strategy === 'radial' && layer !== undefined) {
    const byLayer = new Map()
    for (const node of nodes) {
      const depth = layer.get(node.id) ?? 0
      if (!byLayer.has(depth)) byLayer.set(depth, [])
      byLayer.get(depth).push(node)
    }
    const cx = 900
    const cy = 900
    for (const [depth, group] of [...byLayer].sort((a, b) => a[0] - b[0])) {
      if (depth === 0) {
        group.forEach((node) => { node.x = cx; node.y = cy })
        continue
      }
      const radius = depth * 760
      group.forEach((node, index) => {
        const angle = (index / Math.max(group.length, 1)) * Math.PI * 2 + depth * 0.5
        node.x = cx + Math.cos(angle) * radius
        node.y = cy + Math.sin(angle) * radius
      })
    }
    finish(nodes)
    return data
  }
  if (strategy === 'layered' && layer !== undefined) {
    const byLayer = new Map()
    for (const node of nodes) {
      const depth = layer.get(node.id) ?? 0
      if (!byLayer.has(depth)) byLayer.set(depth, [])
      byLayer.get(depth).push(node)
    }
    let y = 0
    for (const [, group] of [...byLayer].sort((a, b) => a[0] - b[0])) {
      let x = 0
      for (const node of group) {
        node.x = x
        node.y = y
        x += NODE_W + 100
      }
      y += Math.max(...group.map(node => node.h ?? 300)) + 64
    }
    finish(nodes)
    return data
  }
  if (strategy === 'force' && layer !== undefined) {
    const byLayer = new Map()
    for (const node of nodes) {
      const depth = layer.get(node.id) ?? 0
      if (!byLayer.has(depth)) byLayer.set(depth, [])
      byLayer.get(depth).push(node)
    }
    let y = 0
    for (const [, group] of [...byLayer].sort((a, b) => a[0] - b[0])) {
      let x = 0
      for (const node of group) {
        node.x = x
        node.y = y
        x += NODE_W + 90
      }
      y += Math.max(...group.map(node => node.h ?? 300)) + 72
    }
    finish(nodes)
    return data
  }
  // compact: one column, reading order
  let y = 0
  for (const node of nodes) {
    node.x = 0
    node.y = y
    y += (node.h ?? 300) + 48
  }
  finish(nodes)
  return data
}
