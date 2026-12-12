/**
 * dsh-canvas — host half.
 *
 * Two exits onto the same canvas files:
 *
 * - **The panel's renderer** reads and writes them over `/plugin/agentic-canvas`,
 *   through the same API the standalone `serve` command mounts (`lib/api.js`).
 *   The page is `renderer/template.html` with the canvas injected and its API
 *   base rewritten; the renderer is shipped here, not forked per host.
 * - **The agent** drives them through the `canvas_*` tools (`lib/tools.js`), so
 *   the session's own loop is the only agent loop: answering, rewriting,
 *   merging, arranging and drawing all happen in the chat.
 *
 * The two exits meet at the file and at the live channel (`lib/channels.js`):
 * whoever writes last publishes `topic`, and every open panel redraws.
 */

import fs from 'node:fs'

import { closeAllChannels } from './lib/channels.js'
import { HttpError, handleApi, sendJson } from './lib/api.js'
import { DEFAULT_TEMPLATE, readAsset, renderPage } from './lib/page.js'
import { listCanvases } from './lib/store.js'
import { CANVAS_TOOLS } from './lib/tools.js'

export const name = 'dsh-agentic-canvas'

/** The Web server is the only hard dependency; `sessions` and `tools` are used when present. */
export const inject = ['webServer']

/** Route root for every endpoint this plugin owns. */
const PREFIX = '/plugin/agentic-canvas'

/**
 * Encode an absolute path for a URL segment.
 * @param {string} value - the path.
 * @returns {string} base64url text.
 */
function encodeToken(value) {
  return Buffer.from(value, 'utf8').toString('base64url')
}

/**
 * Decode a URL segment back to an absolute path.
 * @param {string} token - base64url text.
 * @returns {string} the decoded path.
 */
function decodeToken(token) {
  return Buffer.from(token, 'base64url').toString('utf8')
}

/**
 * Resolve a token to an existing canvas file.
 * @param {string} token - base64url path segment.
 * @returns {string} absolute path.
 */
function canvasFileOf(token) {
  const file = decodeToken(token)
  if (!file.endsWith('.canvas.json')) throw new HttpError(400, '路径不是 *.canvas.json')
  if (!fs.existsSync(file)) throw new HttpError(404, `画布不存在：${file}`)
  return file
}

/**
 * Resolve the filesystem root a session works in.
 * @param {import('node:http').IncomingMessage} req - the request, for `?session=`.
 * @param {Record<string, unknown>} config - plugin config.
 * @returns {string} absolute directory.
 */
function workspaceRootOf(req, config) {
  const url = new URL(req.url ?? '/', 'http://127.0.0.1')
  const sessionId = url.searchParams.get('session')
  const sessions = config.sessions
  if (sessionId !== null && sessions !== undefined) {
    const cwd = sessions.get(sessionId)?.header?.cwd
    if (typeof cwd === 'string' && cwd !== '') return cwd
  }
  if (typeof config.cwd === 'string' && config.cwd !== '') return config.cwd
  throw new HttpError(400, '没有可用的工作目录：请求里缺 session，插件也没配 cwd')
}

/**
 * Mount the plugin's routes and tools.
 * @param {import('@deepseek-ai/cordis').Context} ctx - host context.
 * @param {Record<string, unknown>} rawConfig - patch-provided config.
 */
export function apply(ctx, rawConfig = {}) {
  const config = {
    templatePath: typeof rawConfig.templatePath === 'string' && rawConfig.templatePath !== ''
      ? rawConfig.templatePath
      : DEFAULT_TEMPLATE,
    cwd: typeof rawConfig.cwd === 'string' ? rawConfig.cwd : undefined,
    get sessions() {
      return ctx.get('sessions')
    },
  }

  /**
   * The plugin's single entry point on the Web server.
   * @param {import('node:http').IncomingMessage} req - request.
   * @param {import('node:http').ServerResponse} res - response.
   */
  const handler = async (req, res) => {
    try {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1')
      const rest = url.pathname.slice(PREFIX.length)

      if (rest === '/api/canvases' || rest === '/api/canvases/') {
        sendJson(res, 200, { root: workspaceRootOf(req, config), canvases: listCanvases(workspaceRootOf(req, config)) })
        return
      }

      if (rest.startsWith('/page/')) {
        const after = rest.slice('/page/'.length)
        const slash = after.indexOf('/')
        if (slash < 0) throw new HttpError(404, '路径不完整')
        const token = after.slice(0, slash)
        let inner = decodeURIComponent(after.slice(slash + 1))
        let pane
        const paneMatch = /^p\/([^/]+)\/(.*)$/.exec(inner)
        if (paneMatch !== null) {
          pane = decodeURIComponent(paneMatch[1])
          inner = paneMatch[2]
        }
        const file = canvasFileOf(token)
        if (inner === 'canvas.html' || inner === '') {
          const theme = url.searchParams.get('theme') ?? undefined
          const width = Number(url.searchParams.get('w'))
          const height = Number(url.searchParams.get('h'))
          const html = renderPage(file, {
            templatePath: config.templatePath,
            apiBase: pane === undefined ? `${PREFIX}/c/${token}` : `${PREFIX}/c/${token}/p/${pane}`,
            theme,
            embed: true,
            viewport: Number.isFinite(width) && width > 0
              ? { width, height: Number.isFinite(height) && height > 0 ? height : undefined }
              : undefined,
          })
          res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
          res.end(html)
          return
        }
        const asset = readAsset(file, inner)
        if (asset === undefined) throw new HttpError(404, `资源不存在：${inner}`)
        res.writeHead(200, { 'content-type': asset.type, 'cache-control': 'no-store', 'content-length': asset.body.length })
        res.end(asset.body)
        return
      }

      if (rest.startsWith('/c/')) {
        const after = rest.slice('/c/'.length)
        const slash = after.indexOf('/')
        if (slash < 0) throw new HttpError(404, '路径不完整')
        const token = after.slice(0, slash)
        let tail = after.slice(slash)
        // The pane identity rides in the path so every call an embedded page
        // makes carries the panel it belongs to.
        let pane
        const paneMatch = /^\/p\/([^/]+)/.exec(tail)
        if (paneMatch !== null) {
          pane = decodeURIComponent(paneMatch[1])
          tail = tail.slice(paneMatch[0].length)
        }
        const file = canvasFileOf(token)
        if (tail.startsWith('/api/')) {
          const handled = await handleApi({ req, res, file, rest: tail.slice('/api'.length), pane, host: { handoff: true, tools: CANVAS_TOOLS } })
          if (handled) return
        }
        throw new HttpError(404, `未知的 API：${tail}`)
      }

      throw new HttpError(404, `未知的路径：${url.pathname}`)
    } catch (err) {
      const status = err instanceof HttpError ? err.status : 500
      if (res.headersSent) {
        try {
          res.end()
        } catch {
          // The socket is already gone.
        }
        return
      }
      sendJson(res, status, { error: err instanceof Error ? err.message : String(err) })
    }
  }

  ctx.effect(
    () => ctx.webServer.register({ kind: 'prefix', path: PREFIX, handler }),
    'agentic-canvas: routes',
  )

  ctx.effect(() => () => closeAllChannels(), 'agentic-canvas: channels')

  // The tool surface: the session's agent is the only loop that drives canvases.
  // The harness requires every tool to declare an output schema; these return one
  // JSON text, which stays inside the supported schema subset.
  ctx.inject(['tools'], (scope) => {
    for (const tool of CANVAS_TOOLS) {
      const registered = {
        ...tool,
        output: {
          schema: { type: 'string' },
          render: (_args, value) => [{ type: 'text', text: typeof value === 'string' ? value : JSON.stringify(value) }],
        },
        async execute(args, exec) {
          return JSON.stringify(await tool.execute(args, exec))
        },
      }
      scope.effect(() => scope.tools.register(registered), `agentic-canvas: tool ${tool.name}`)
    }
  })
}

// Re-exported for tests and for embedders that want the same rules.
export { encodeToken, canvasFileOf }
