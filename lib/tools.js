/**
 * The canvas, as tools the DSH agent can call.
 *
 * The session's agent is the only loop: it drives the canvas through these
 * calls instead of hand-editing JSON, and every mutation lands on the same file
 * the panel renders.
 *
 * Every mutating tool persists the document and publishes it on the canvas'
 * live channel, so the open panel redraws immediately — the same path a manual
 * file edit takes.
 */

import { channelOf, publish } from './channels.js'
import {
  HttpError,
  arrange,
  fitCamera,
  ensureGeometry,
  listCanvases,
  mutateCanvas,
  readCanvas,
  resolveCanvas,
} from './store.js'

/**
 * Read the working directory of the agent that called a tool.
 * @param {object} exec - tool execution context.
 * @returns {string|undefined} absolute cwd, when the session has one.
 */
function cwdOf(exec) {
  const cwd = exec?.agent?.session?.header?.cwd
  return typeof cwd === 'string' && cwd !== '' ? cwd : undefined
}

/**
 * Resolve the `canvas` argument of one call.
 * @param {object} args - tool arguments.
 * @param {object} exec - tool execution context.
 * @returns {string} absolute canvas path.
 */
function canvasOf(args, exec) {
  return resolveCanvas(args?.canvas, cwdOf(exec))
}

/**
 * Compact node summary, without the body.
 * @param {object} node - one canvas node.
 * @param {boolean} [preview] - include the first 80 characters of the body.
 * @returns {object} the summary row.
 */
function summary(node, preview = false) {
  const row = {
    id: node.id,
    kind: node.kind,
    round: node.round ?? null,
    title: node.title ?? '',
    status: node.status ?? null,
    parent: node.parent ?? null,
    x: node.x,
    y: node.y,
    w: node.w,
    h: node.h,
  }
  if (preview) row.preview = String(node.body_md ?? '').replace(/\s+/g, ' ').slice(0, 80)
  return row
}

/**
 * Append a node and connect it to its parent.
 * @param {object} data - canvas document, mutated in place.
 * @param {object} input - node fields.
 * @returns {object} the created node.
 */
function addNode(data, input) {
  const now = new Date().toISOString()
  const round = Number(input.round) || Math.max(0, ...data.nodes.map(node => Number(node.round) || 0)) + 1
  const node = {
    id: input.id ?? `${input.kind === 'answer' ? 'a' : input.kind === 'note' ? 'n' : 'q'}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
    kind: input.kind,
    round,
    title: String(input.title ?? '').trim() || String(input.body_md ?? '').slice(0, 40),
    body_md: String(input.body_md ?? ''),
    parent: input.parent ?? null,
    status: input.status ?? (input.kind === 'question' ? 'pending' : 'done'),
    revision: 1,
    created: now,
    updated: now,
    w: Number(input.w) || 560,
    h: Number(input.h) || (input.kind === 'question' ? 220 : 320),
    x: Number.isFinite(input.x) ? input.x : 0,
    y: Number.isFinite(input.y) ? input.y : data.nodes.length * 260,
  }
  if (input.anchor_quote !== undefined) {
    node.anchor = { quote: String(input.anchor_quote), created: now }
  }
  if (input.style !== undefined && typeof input.style === 'object') node.style = input.style
  // A node without coordinates lands beside its parent, which is what the eye
  // expects for a follow-up; roots stack down the left column instead.
  if (input.parent !== null && input.parent !== undefined) {
    const parent = data.nodes.find(entry => entry.id === input.parent)
    if (parent !== undefined) {
      if (!Number.isFinite(input.x)) node.x = (Number(parent.x) || 0) + (Number(parent.w) || 560) + 120
      if (!Number.isFinite(input.y)) node.y = Number(parent.y) || 0
    }
  }
  data.nodes.push(node)
  data.edges = data.edges ?? []
  if (node.parent !== null) {
    data.edges.push({ from: node.parent, to: node.id, label: node.kind === 'answer' ? '回答' : '追问', kind: node.kind === 'answer' ? 'answer' : 'followup' })
  }
  return node
}

/**
 * Apply one document mutation and publish it on the canvas' channel.
 * @param {string} file - absolute canvas path.
 * @param {(data: object) => unknown} mutate - in-place change returning a result.
 * @param {{snapshot?: boolean}} [options] - write options.
 * @returns {Promise<unknown>} the mutation's result.
 */
async function commit(file, mutate, options = {}) {
  let result
  const data = await mutateCanvas(file, (document) => { result = mutate(document) }, options)
  publish(file, data)
  return result
}

const CANVAS_PARAM = {
  type: 'string',
  description: '画布路径：绝对路径，或相对工作目录的路径，或画布标题/所在目录名。目录下只有一张画布时可省略。',
}

/** Every canvas tool, in the order they are worth offering. */
export const CANVAS_TOOLS = [
  {
    name: 'canvas_list',
    description: '列出当前工作目录下的讨论画布（*.canvas.json），含标题、相对路径、节点数。不确定传哪个画布时先调它。',
    parameters: {
      type: 'object',
      properties: {},
      additionalProperties: false,
    },
    async execute(_args, exec) {
      const cwd = cwdOf(exec)
      if (cwd === undefined) throw new Error('canvas_list: 这个会话没有工作目录')
      const rows = []
      for (const row of listCanvases(cwd)) rows.push({ canvas: row.path, rel: row.rel, title: row.title, nodes: row.nodes })
      return { cwd, canvases: rows }
    },
  },
  {
    name: 'canvas_state',
    description: '读取画布的紧凑状态：节点（id/kind/round/title/status/parent/位置尺寸）、边、相机 view、ui。不含正文，省 token。',
    parameters: {
      type: 'object',
      properties: {
        canvas: CANVAS_PARAM,
        include_preview: { type: 'boolean', description: '附带每个节点正文前 80 字' },
      },
      additionalProperties: false,
    },
    async execute(args, exec) {
      const file = canvasOf(args, exec)
      const data = ensureGeometry(readCanvas(file))
      return {
        canvas: file,
        title: data.meta?.title ?? null,
        nodes: data.nodes.map(node => summary(node, Boolean(args?.include_preview))),
        edges: data.edges ?? [],
        main_path: data.main_path ?? [],
        view: data.view,
        ui: data.ui,
      }
    },
  },
  {
    name: 'canvas_node',
    description: '读一个节点的完整信息；默认正文截到 600 字，需要全文传 include_body=true。',
    parameters: {
      type: 'object',
      properties: {
        canvas: CANVAS_PARAM,
        id: { type: 'string', description: '节点 id' },
        include_body: { type: 'boolean', description: '返回完整正文' },
      },
      required: ['id'],
      additionalProperties: false,
    },
    async execute(args, exec) {
      const file = canvasOf(args, exec)
      const data = readCanvas(file)
      const node = data.nodes.find(entry => entry.id === args.id)
      if (node === undefined) throw new HttpError(404, `node 不存在：${args.id}`)
      const body = String(node.body_md ?? '')
      const trimmed = args.include_body === true ? body : (body.length > 600 ? `${body.slice(0, 600)}…` : body)
      const children = data.nodes.filter(entry => entry.parent === node.id).map(entry => entry.id)
      return { canvas: file, node: { ...node, body_md: trimmed, body_truncated: trimmed !== body }, children }
    },
  },
  {
    name: 'canvas_create',
    description: '在画布上创建一个节点（question / answer / note）；带 parent 时自动连边。返回新节点 id。',
    parameters: {
      type: 'object',
      properties: {
        canvas: CANVAS_PARAM,
        kind: { type: 'string', enum: ['question', 'answer', 'note'] },
        title: { type: 'string' },
        body_md: { type: 'string', description: '节点正文，markdown' },
        parent: { type: 'string', description: '父节点 id（追问/回答挂在哪个节点下）' },
        anchor_quote: { type: 'string', description: '在父节点里高亮的原文片段' },
        x: { type: 'number' },
        y: { type: 'number' },
      },
      required: ['kind', 'body_md'],
      additionalProperties: false,
    },
    async execute(args, exec) {
      const file = canvasOf(args, exec)
      const node = await commit(file, (data) => addNode(data, {
        kind: args.kind,
        title: args.title,
        body_md: args.body_md,
        parent: args.parent,
        anchor_quote: args.anchor_quote,
        x: args.x,
        y: args.y,
      }))
      return { canvas: file, id: node.id, kind: node.kind, round: node.round }
    },
  },
  {
    name: 'canvas_update',
    description: '改写一个节点的标题 / 正文 / 样式。用于把答案写回、把结论并入原节点、修正措辞。',
    parameters: {
      type: 'object',
      properties: {
        canvas: CANVAS_PARAM,
        id: { type: 'string' },
        title: { type: 'string' },
        body_md: { type: 'string' },
        style: { type: 'object', description: '可视化样式：{ tone, opacity, collapsed }' },
      },
      required: ['id'],
      additionalProperties: false,
    },
    async execute(args, exec) {
      const file = canvasOf(args, exec)
      const result = await commit(file, (data) => {
        const node = data.nodes.find(entry => entry.id === args.id)
        if (node === undefined) throw new HttpError(404, `node 不存在：${args.id}`)
        if (typeof args.title === 'string') node.title = args.title
        if (typeof args.body_md === 'string') node.body_md = args.body_md
        if (args.style !== undefined && typeof args.style === 'object') node.style = { ...(node.style ?? {}), ...args.style }
        node.updated = new Date().toISOString()
        node.revision = (Number(node.revision) || 1) + 1
        return { id: node.id, revision: node.revision }
      })
      return { canvas: file, ...result }
    },
  },
  {
    name: 'canvas_delete',
    description: '删掉一个节点，连带删掉与它相连的边。',
    parameters: {
      type: 'object',
      properties: {
        canvas: CANVAS_PARAM,
        id: { type: 'string' },
      },
      required: ['id'],
      additionalProperties: false,
    },
    async execute(args, exec) {
      const file = canvasOf(args, exec)
      const result = await commit(file, (data) => {
        const before = data.nodes.length
        data.nodes = data.nodes.filter(node => node.id !== args.id)
        if (data.nodes.length === before) throw new HttpError(404, `node 不存在：${args.id}`)
        const edgesBefore = (data.edges ?? []).length
        data.edges = (data.edges ?? []).filter(edge => edge.from !== args.id && edge.to !== args.id)
        data.main_path = (data.main_path ?? []).filter(id => id !== args.id)
        for (const node of data.nodes) if (node.parent === args.id) node.parent = null
        return { id: args.id, removed_edges: edgesBefore - data.edges.length }
      })
      return { canvas: file, ...result }
    },
  },
  {
    name: 'canvas_edge',
    description: '连一条边（或传 remove=true 删一条）between from 与 to。',
    parameters: {
      type: 'object',
      properties: {
        canvas: CANVAS_PARAM,
        from: { type: 'string' },
        to: { type: 'string' },
        label: { type: 'string' },
        kind: { type: 'string', enum: ['answer', 'followup', 'reference'] },
        remove: { type: 'boolean', description: 'true 时删除这条边' },
      },
      required: ['from', 'to'],
      additionalProperties: false,
    },
    async execute(args, exec) {
      const file = canvasOf(args, exec)
      const result = await commit(file, (data) => {
        data.edges = data.edges ?? []
        const index = data.edges.findIndex(edge => edge.from === args.from && edge.to === args.to)
        if (args.remove === true) {
          if (index < 0) throw new HttpError(404, '这条边不存在')
          data.edges.splice(index, 1)
          return { removed: true, from: args.from, to: args.to }
        }
        const edge = { from: args.from, to: args.to, label: args.label ?? '', kind: args.kind ?? 'reference' }
        if (index >= 0) data.edges[index] = edge
        else data.edges.push(edge)
        return { removed: false, from: edge.from, to: edge.to }
      })
      return { canvas: file, ...result }
    },
  },
  {
    name: 'canvas_answer',
    description: '回答画布上的一个问题：追加 answer 节点并把 question 标成 answered。这是「在画布上回答问题」的标准动作。',
    parameters: {
      type: 'object',
      properties: {
        canvas: CANVAS_PARAM,
        question_id: { type: 'string', description: '被回答的 question 节点 id' },
        body_md: { type: 'string', description: '答案正文，markdown' },
        title: { type: 'string' },
      },
      required: ['question_id', 'body_md'],
      additionalProperties: false,
    },
    async execute(args, exec) {
      const file = canvasOf(args, exec)
      const result = await commit(file, (data) => {
        const question = data.nodes.find(node => node.id === args.question_id)
        if (question === undefined) throw new HttpError(404, `question 不存在：${args.question_id}`)
        if (question.kind !== 'question') throw new HttpError(400, `${args.question_id} 不是 question 节点`)
        question.status = 'answered'
        question.updated = new Date().toISOString()
        const answer = addNode(data, {
          kind: 'answer',
          title: args.title ?? `回答：${String(question.title ?? '').slice(0, 40)}`,
          body_md: args.body_md,
          parent: question.id,
          round: Number(question.round) || undefined,
          x: (Number(question.x) || 0) + (Number(question.w) || 560) + 120,
          y: Number(question.y) || 0,
        })
        return { question_id: question.id, status: question.status, id: answer.id }
      })
      return { canvas: file, ...result }
    },
  },
  {
    name: 'canvas_arrange',
    description: '重新排布画布布局（确定性算法，不调用模型）。strategy: horizontal（默认，父子链从左往右、兄弟节点在该列内上下排）/ layered（同样分层但往下）/ radial / grid / compact。',
    parameters: {
      type: 'object',
      properties: {
        canvas: CANVAS_PARAM,
        strategy: { type: 'string', enum: ['horizontal', 'layered', 'radial', 'grid', 'compact', 'force'] },
      },
      additionalProperties: false,
    },
    async execute(args, exec) {
      const file = canvasOf(args, exec)
      const result = await commit(file, (data) => {
        const strategy = args.strategy ?? 'horizontal'
        arrange(data, strategy)
        // Frame the result, or the panel keeps its old camera and the graph
        // appears to vanish off-screen.
        data.view = { ...(data.view ?? {}), ...fitCamera(data) }
        return { strategy, nodes: data.nodes.length }
      })
      return { canvas: file, ...result }
    },
  },
  {
    name: 'canvas_focus',
    description: '把画布的视线移到某个节点（可选同时打开阅读器）。用于让用户看到你正在说哪一块。',
    parameters: {
      type: 'object',
      properties: {
        canvas: CANVAS_PARAM,
        id: { type: 'string' },
        open_reader: { type: 'boolean' },
      },
      additionalProperties: false,
    },
    async execute(args, exec) {
      const file = canvasOf(args, exec)
      const result = await commit(file, (data) => {
        if (args.id !== undefined && !data.nodes.some(node => node.id === args.id)) {
          throw new HttpError(404, `node 不存在：${args.id}`)
        }
        data.view = { ...(data.view ?? {}), focus: args.id ?? null, reader: args.open_reader === true ? (args.id ?? null) : null }
        return { view: data.view }
      }, { snapshot: false })
      return { canvas: file, ...result }
    },
  },
  {
    name: 'canvas_highlight',
    description: '在画布上高亮若干节点（几秒后自动消失），可附一句说明。用于强调正在讲的节点。',
    parameters: {
      type: 'object',
      properties: {
        canvas: CANVAS_PARAM,
        ids: { type: 'array', items: { type: 'string' }, description: '要高亮的节点 id' },
        quote: { type: 'string', description: '附带一句提示文案' },
      },
      additionalProperties: false,
    },
    async execute(args, exec) {
      const file = canvasOf(args, exec)
      const data = readCanvas(file)
      const ids = Array.isArray(args?.ids) ? args.ids.filter(id => data.nodes.some(node => node.id === id)) : []
      channelOf(file).emit('highlight', { node_ids: ids, quote: args?.quote ?? '' })
      return { canvas: file, highlighted: ids }
    },
  },
  {
    name: 'canvas_ui',
    description: '改画布的显示状态：主题（auto/light/dark）、阅读模式（只高亮主链）、是否显示已合并节点。',
    parameters: {
      type: 'object',
      properties: {
        canvas: CANVAS_PARAM,
        theme: { type: 'string', enum: ['auto', 'light', 'dark'] },
        reading_mode: { type: 'boolean' },
        show_merged: { type: 'boolean' },
      },
      additionalProperties: false,
    },
    async execute(args, exec) {
      const file = canvasOf(args, exec)
      const result = await commit(file, (data) => {
        const ui = data.ui ?? { theme: 'auto', reading_mode: false, show_merged: false }
        data.ui = {
          theme: args.theme ?? ui.theme ?? 'auto',
          reading_mode: args.reading_mode === undefined ? Boolean(ui.reading_mode) : Boolean(args.reading_mode),
          show_merged: args.show_merged === undefined ? Boolean(ui.show_merged) : Boolean(args.show_merged),
        }
        return { ui: data.ui }
      }, { snapshot: false })
      return { canvas: file, ...result }
    },
  },
  {
    name: 'canvas_attach_diagram',
    description: '把已经生成好的 Archify 图挂到某个节点上（节点里会出一张缩略图 + 可点开的交互版）。路径相对画布目录。',
    parameters: {
      type: 'object',
      properties: {
        canvas: CANVAS_PARAM,
        id: { type: 'string', description: '挂到哪个节点' },
        svg: { type: 'string', description: '缩略图路径，相对画布目录，如 diagrams/x.svg' },
        html: { type: 'string', description: '交互版路径，如 diagrams/x.html' },
        caption: { type: 'string' },
      },
      required: ['id', 'svg'],
      additionalProperties: false,
    },
    async execute(args, exec) {
      const file = canvasOf(args, exec)
      const result = await commit(file, (data) => {
        const node = data.nodes.find(entry => entry.id === args.id)
        if (node === undefined) throw new HttpError(404, `node 不存在：${args.id}`)
        node.diagrams = Array.isArray(node.diagrams) ? node.diagrams : []
        node.diagrams.push({ svg: args.svg, html: args.html ?? String(args.svg).replace(/\.svg$/, '.html'), caption: args.caption ?? '' })
        node.updated = new Date().toISOString()
        return { id: node.id, diagrams: node.diagrams.length }
      })
      return { canvas: file, ...result }
    },
  },
]
