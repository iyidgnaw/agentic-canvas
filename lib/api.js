/**
 * The canvas HTTP API — one implementation, two hosts.
 *
 * The DSH plugin mounts it under `/plugin/agentic-canvas/c/<token>/api` and hands
 * questions off to the session's chat; the standalone `serve` command mounts it
 * under `/api` with no chat to hand off to. Everything else (reads, edits,
 * questions, undo, SSE) is the same code, so the renderer never learns which
 * host it is talking to.
 */

import fs from 'node:fs'
import path from 'node:path'

import { channelOf, publish } from './channels.js'
import { HttpError, ensureGeometry, mutateCanvas, readCanvas } from './store.js'

/** Export the error type too, so hosts answer with the same statuses. */
export { HttpError }

/**
 * Answer with JSON.
 * @param {import('node:http').ServerResponse} res - the response.
 * @param {number} status - HTTP status.
 * @param {unknown} body - JSON payload.
 */
export function sendJson(res, status, body) {
  const text = JSON.stringify(body)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'content-length': Buffer.byteLength(text),
  })
  res.end(text)
}

/**
 * Answer with a body the browser may cache briefly.
 * @param {import('node:http').ServerResponse} res - the response.
 * @param {number} status - HTTP status.
 * @param {string|Buffer} body - payload.
 * @param {string} type - content type.
 */
export function sendRaw(res, status, body, type) {
  res.writeHead(status, {
    'content-type': type,
    'cache-control': 'no-store',
    'content-length': Buffer.byteLength(body),
  })
  res.end(body)
}

/**
 * Read and parse a JSON request body.
 * @param {import('node:http').IncomingMessage} req - the request.
 * @param {number} [limit] - byte cap.
 * @returns {Promise<any>} the parsed body.
 */
export function readBody(req, limit = 4 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let size = 0
    req.on('data', chunk => {
      size += chunk.length
      if (size > limit) {
        reject(new HttpError(413, '请求体过大'))
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8').trim()
      if (raw === '') return resolve({})
      try {
        resolve(JSON.parse(raw))
      } catch {
        reject(new HttpError(400, '请求体不是合法 JSON'))
      }
    })
    req.on('error', reject)
  })
}

/**
 * Build the chat message that hands one canvas request to a session's agent.
 * @param {string} kind - `rewrite`, `merge`, or anything else for a free message.
 * @param {string} file - absolute canvas path.
 * @param {object} body - the request body.
 * @returns {{text: string, title: string}|null} the hand-off, or null when it makes no sense.
 */
export function chatRequest(kind, file, body) {
  if (kind === 'rewrite') {
    const instruction = String(body.instruction ?? '').trim()
    if (instruction === '') return null
    return {
      title: '画布改写',
      text: [
        `画布改写 · ${file}`,
        `节点：${String(body.node_id ?? '(未指定)')}`,
        body.quote ? `选中原文：「${body.quote}」` : '',
        `要求：${instruction}`,
        '',
        '用 canvas_* 工具改这个节点（canvas_update，必要时 canvas_node 先读全文），改完在聊天里说一句改了什么。',
      ].filter(line => line !== '').join('\n'),
    }
  }
  if (kind === 'merge') {
    return {
      title: '画布合并',
      text: [
        `画布合并 · ${file}`,
        `把回答节点 ${String(body.answer_id ?? '(未指定)')} 的结论并进源节点 ${String(body.source_id ?? '(未指定)')}。`,
        '',
        '用 canvas_* 工具完成（canvas_node 读两个节点 → canvas_update 写回源节点正文 → 需要时 canvas_delete 删掉被并掉的节点），并保持 main_path / 边一致；改完在聊天里说明并了哪些点、哪些被丢掉了。',
      ].join('\n'),
    }
  }
  const message = String(body.message ?? '').trim()
  if (message === '') return null
  return { title: '画布指令', text: `画布 · ${file}\n\n${message}` }
}

/** What a canvas page may ask of its host, minus the read/write endpoints. */
const NO_CHAT = 'standalone 模式没有 agent：追问 / 改写 / 合并请在 DSH 面板里用，或者直接把要求写进画布节点'

/**
 * Answer one request under `/api`.
 * @param {object} input - the request, the response, and the host's capabilities.
 * @param {import('node:http').IncomingMessage} input.req - request.
 * @param {import('node:http').ServerResponse} input.res - response.
 * @param {string} input.file - absolute canvas path.
 * @param {string} input.rest - path after `/api`.
 * @param {{handoff?: boolean, tools?: object[]}} [input.host] - whether a chat can be asked, and the tool inventory to advertise.
 * @returns {Promise<boolean>} whether the route was handled.
 */
export async function handleApi({ req, res, file, rest, pane, host = {} }) {
  const method = (req.method ?? 'GET').toUpperCase()
  const channel = channelOf(file)
  const handoff = host.handoff === true

  /**
   * Mutate the document, persist it, and publish it on the channel.
   * @param {(data: object) => void} mutate - in-place change.
   * @param {{snapshot?: boolean}} [options] - write options.
   * @param {(data: object) => unknown} [reply] - response builder.
   */
  const commit = (mutate, options = {}, reply = () => ({ ok: true })) => mutateCanvas(file, mutate, options)
    .then((data) => {
      publish(file, data)
      return reply(data)
    })

  if (rest === '/topic' && method === 'GET') {
    sendJson(res, 200, readCanvas(file))
    return true
  }
  if (rest === '/state' && method === 'GET') {
    sendJson(res, 200, ensureGeometry(readCanvas(file)))
    return true
  }
  if (rest === '/tools' && method === 'GET') {
    sendJson(res, 200, (host.tools ?? []).map(tool => ({ name: tool.name, description: tool.description })))
    return true
  }
  if (rest === '/config' && method === 'GET') {
    sendJson(res, 200, { provider: handoff ? 'dsh-embed' : 'none', base_url: '', model: handoff ? 'dsh-chat' : '', has_key: handoff })
    return true
  }
  if (rest === '/config' && method === 'POST') {
    sendJson(res, 200, { ok: true })
    return true
  }
  if (rest === '/events' && method === 'GET') {
    const pane = new URL(req.url ?? '/', 'http://127.0.0.1').searchParams.get('pane') ?? undefined
    res.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-store',
      connection: 'keep-alive',
      'x-accel-buffering': 'no',
    })
    res.write(': connected\n\n')
    channel.subscribe(res, pane)
    const heartbeat = setInterval(() => {
      try {
        res.write(': ping\n\n')
      } catch {
        clearInterval(heartbeat)
      }
    }, 25_000)
    req.on('close', () => {
      clearInterval(heartbeat)
      channel.unsubscribe(res)
    })
    return true
  }
  if (rest === '/questions' && method === 'POST') {
    const body = await readBody(req)
    /** @type {object|undefined} */
    let made
    const created = await commit((data) => {
      const parent = data.nodes.find(node => node.id === body.parent_id)
      if (parent === undefined) throw new HttpError(404, 'parent node 不存在')
      const text = String(body.body_md ?? '').trim()
      if (text === '') throw new HttpError(400, '问题不能为空')
      const now = new Date().toISOString()
      const round = Math.max(0, ...data.nodes.map(node => Number(node.round) || 0)) + 1
      const node = {
        id: `q-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`,
        kind: 'question',
        round,
        title: String(body.title ?? `追问：${text.slice(0, 40)}`).trim(),
        body_md: text,
        parent: parent.id,
        anchor: { quote: String(body.anchor?.quote ?? ''), created: now },
        status: 'pending',
        revision: 1,
        created: now,
        updated: now,
        x: (parent.x ?? 0) + (parent.w ?? 560) + 120,
        y: parent.y ?? 0,
        w: 560,
        h: 220,
      }
      data.nodes.push(node)
      data.edges = data.edges ?? []
      data.edges.push({ from: parent.id, to: node.id, label: '追问', kind: 'followup' })
      made = node
    }, {}, () => ({ ok: true, node: made, topic: readCanvas(file) }))
    sendJson(res, 200, created)
    return true
  }
  if (rest === '/ask' && method === 'POST') {
    if (!handoff) throw new HttpError(409, NO_CHAT)
    const body = await readBody(req)
    const data = readCanvas(file)
    const question = data.nodes.find(node => node.id === body.question_id)
    if (question === undefined || question.kind !== 'question') throw new HttpError(404, 'question 不存在')
    if (question.status === 'answered') throw new HttpError(409, '这个问题已经回答过了')
    channel.expect(question.id)
    channel.emit('job_start', { job_id: 'dsh-chat' })
    channel.emit('ask', {
      kind: 'question',
      question_id: question.id,
      question: question.body_md ?? question.title ?? '',
      title: question.title ?? '',
      path: file,
    }, { pane })
    sendJson(res, 202, { ok: true, job_id: 'dsh-chat' })
    return true
  }
  if ((rest === '/agent' || rest === '/request-chat') && method === 'POST') {
    if (!handoff) throw new HttpError(409, NO_CHAT)
    const body = await readBody(req)
    const kind = rest === '/agent' ? 'message' : String(body.kind ?? 'message')
    const request = chatRequest(kind, file, body)
    if (request === null) throw new HttpError(400, '请求内容为空')
    channel.emit('job_start', { job_id: 'dsh-chat' })
    channel.emit('ask', { kind: 'chat', text: request.text, title: request.title, path: file }, { pane })
    // Nothing is pending on a question here, so release the busy state once the
    // message is with the session; the canvas then follows the chat.
    setTimeout(() => channel.emit('job_done', { job_id: 'dsh-chat', steps: 0 }), 400)
    sendJson(res, 200, { ok: true, message: `${request.title}已发进 DSH 聊天，答案会写回画布` })
    return true
  }
  if (rest === '/undo' && method === 'POST') {
    const dir = path.join(path.dirname(file), 'history')
    let entries = []
    try {
      entries = fs.readdirSync(dir).filter(name => name.endsWith('.canvas.json')).sort()
    } catch {
      throw new HttpError(404, '没有可撤销的快照')
    }
    const latest = entries.at(-1)
    if (latest === undefined) throw new HttpError(404, '没有可撤销的快照')
    const restored = JSON.parse(fs.readFileSync(path.join(dir, latest), 'utf8'))
    fs.writeFileSync(file, `${JSON.stringify(restored, null, 2)}\n`, 'utf8')
    channel.publishIfChanged(restored)
    sendJson(res, 200, { ok: true, topic: restored })
    return true
  }
  if (rest === '/ui' && method === 'PUT') {
    const body = await readBody(req)
    const result = await commit((data) => {
      data.ui = {
        theme: typeof body.theme === 'string' ? body.theme : (data.ui?.theme ?? 'auto'),
        reading_mode: body.reading_mode === undefined ? Boolean(data.ui?.reading_mode) : Boolean(body.reading_mode),
        show_merged: body.show_merged === undefined ? Boolean(data.ui?.show_merged) : Boolean(body.show_merged),
      }
    })
    sendJson(res, 200, result)
    return true
  }
  if (rest === '/view' && method === 'PUT') {
    const body = await readBody(req)
    const result = await commit((data) => {
      const view = data.view ?? {}
      data.view = {
        x: Number.isFinite(body.x) ? body.x : (view.x ?? 0),
        y: Number.isFinite(body.y) ? body.y : (view.y ?? 0),
        k: Number.isFinite(body.k) ? body.k : (view.k ?? 1),
        focus: body.focus ?? view.focus ?? null,
        selected: body.selected ?? view.selected ?? null,
        reader: body.reader ?? view.reader ?? null,
      }
    }, { snapshot: false })
    sendJson(res, 200, result)
    return true
  }
  if (rest.startsWith('/nodes/') && method === 'PUT') {
    const [encodedId, action = ''] = rest.slice('/nodes/'.length).split('/')
    const id = decodeURIComponent(encodedId)
    const body = await readBody(req)
    const result = await commit((data) => {
      const node = data.nodes.find(entry => entry.id === id)
      if (node === undefined) throw new HttpError(404, 'node 不存在')
      if (action === 'position') {
        if (Number.isFinite(body.x)) node.x = body.x
        if (Number.isFinite(body.y)) node.y = body.y
      } else if (action === 'size') {
        if (Number.isFinite(body.w)) node.w = body.w
        if (Number.isFinite(body.h)) node.h = body.h
      } else if (action === '') {
        if (typeof body.body_md === 'string') node.body_md = body.body_md
        if (typeof body.title === 'string') node.title = body.title
        if (body.style !== undefined && typeof body.style === 'object') node.style = body.style
        node.updated = new Date().toISOString()
        node.revision = (Number(node.revision) || 1) + 1
      } else {
        throw new HttpError(400, `未知的 node 操作：${action}`)
      }
    }, { snapshot: action === '' })
    sendJson(res, 200, result)
    return true
  }
  if ((rest === '/rewrite/propose' || rest === '/merge/propose' || rest === '/rewrite/apply' || rest === '/merge/apply') && method === 'POST') {
    throw new HttpError(400, handoff
      ? '面板内不替你叫模型：改写/合并会发进 DSH 聊天，由会话里的 agent 用 canvas_* 工具完成'
      : NO_CHAT)
  }
  if (rest.startsWith('/jobs/') && rest.endsWith('/cancel') && method === 'POST') {
    channel.emit('job_cancelled', { job_id: 'dsh-chat' })
    sendJson(res, 200, { ok: true })
    return true
  }
  return false
}
