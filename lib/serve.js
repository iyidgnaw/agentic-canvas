/**
 * The standalone host: one canvas, one port, no agent.
 *
 * This is the same API the DSH plugin serves (`lib/api.js`) and the same page
 * renderer (`lib/page.js`), minus the chat hand-off: questions can be recorded
 * as pending nodes, but nobody answers them here. Answering, rewriting and
 * merging live in the DSH panel, where a session's agent can act on the file.
 */

import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'

import { HttpError, handleApi, sendJson } from './api.js'
import { readAsset, renderPage } from './page.js'
import { CANVAS_TOOLS } from './tools.js'

/**
 * Answer one standalone request.
 * @param {import('node:http').IncomingMessage} req - request.
 * @param {import('node:http').ServerResponse} res - response.
 * @param {string} file - absolute canvas path.
 * @param {string} templatePath - absolute renderer path.
 * @returns {Promise<void>} resolves when the response is owned.
 */
async function route(req, res, file, templatePath) {
  try {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1')
    const pathname = decodeURIComponent(url.pathname)

    if (pathname === '/' || pathname === '/index.html') {
      const html = renderPage(file, { templatePath, apiBase: '' })
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
      res.end(html)
      return
    }

    if (pathname.startsWith('/api/')) {
      const handled = await handleApi({
        req,
        res,
        file,
        rest: pathname.slice('/api'.length),
        host: { handoff: false, tools: CANVAS_TOOLS },
      })
      if (handled) return
      throw new HttpError(404, `未知的 API：${pathname}`)
    }

    const asset = readAsset(file, pathname.replace(/^\/+/, ''))
    if (asset === undefined) throw new HttpError(404, `资源不存在：${pathname}`)
    res.writeHead(200, { 'content-type': asset.type, 'cache-control': 'no-store', 'content-length': asset.body.length })
    res.end(asset.body)
  } catch (err) {
    const status = err instanceof HttpError ? err.status : 500
    if (!res.headersSent) sendJson(res, status, { error: err instanceof Error ? err.message : String(err) })
    else res.end()
  }
}

/**
 * Serve one canvas on a loopback port.
 * @param {{file: string, port?: number, host?: string, templatePath: string}} options - server inputs.
 * @returns {Promise<{server: import('node:http').Server, port: number, url: string}>} the running server.
 */
export function serve({ file, port = 8787, host = '127.0.0.1', templatePath }) {
  if (!fs.existsSync(file)) throw new HttpError(404, `画布不存在：${file}`)
  const target = path.resolve(file)
  const server = http.createServer((req, res) => { void route(req, res, target, templatePath) })
  return new Promise((resolve) => {
    server.listen(port, host, () => {
      const actual = server.address().port
      resolve({ server, port: actual, url: `http://${host}:${actual}/` })
    })
  })
}
