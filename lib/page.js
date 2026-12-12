/**
 * The renderer page: the one place that turns a canvas document into HTML.
 *
 * The renderer is `renderer/template.html`, shipped in this package. Two hosts
 * serve it — the DSH plugin route and the standalone `serve` command — and both
 * inject the same document and rewrite the same one line (the API base), so a
 * canvas looks identical in the sidebar and in a plain browser.
 */

import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { HttpError, ensureGeometry, fitCamera, readCanvas } from './store.js'

/** This package's root, so the bundled renderer is found wherever it is installed. */
export const PACKAGE_ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)))

/** The renderer shipped with the plugin. */
export const DEFAULT_TEMPLATE = path.join(PACKAGE_ROOT, 'renderer', 'template.html')

/** The renderer line rewritten to carry the API base; a mismatch means the template moved on. */
export const API_LINE = 'const API = isFile ? "http://127.0.0.1:8787" : "";'

/** Content types handed out from a canvas directory. */
const ASSET_TYPES = new Map([
  ['.svg', 'image/svg+xml; charset=utf-8'],
  ['.html', 'text/html; charset=utf-8'],
  ['.json', 'application/json; charset=utf-8'],
  ['.png', 'image/png'],
  ['.jpg', 'image/jpeg'],
  ['.jpeg', 'image/jpeg'],
  ['.webp', 'image/webp'],
  ['.gif', 'image/gif'],
  ['.css', 'text/css; charset=utf-8'],
  ['.js', 'text/javascript; charset=utf-8'],
  ['.md', 'text/markdown; charset=utf-8'],
  ['.txt', 'text/plain; charset=utf-8'],
])

/** Template cache: the parsed file mtime keeps an edit on disk visible. */
let cache = { path: '', mtime: 0, html: '', marked: '' }

/**
 * Read the renderer template and its vendored markdown parser.
 * @param {string} templatePath - absolute path to `template.html`.
 * @returns {{html: string, marked: string}} the raw sources.
 */
export function readRenderer(templatePath = DEFAULT_TEMPLATE) {
  const stat = fs.statSync(templatePath)
  if (cache.mtime === stat.mtimeMs && cache.path === templatePath) return cache
  const markedPath = path.join(path.dirname(templatePath), 'vendor', 'marked.min.js')
  cache = {
    path: templatePath,
    mtime: stat.mtimeMs,
    html: fs.readFileSync(templatePath, 'utf8'),
    marked: fs.readFileSync(markedPath, 'utf8'),
  }
  return cache
}

/**
 * Page-level adjustments for the embedded case.
 *
 * - The standalone tool's provider settings have no meaning in a panel.
 * - A narrow panel needs the renderer's own header to wrap instead of squeezing
 *   every button to one character per line.
 * - The two proposal endpoints are rerouted: a rewrite or a merge asked for in
 *   the canvas becomes a message in the session, because the only model here is
 *   the session's agent.
 * - Camera writes are dropped: the panel starts fitted to its own width and does
 *   not overwrite the view a standalone window saved.
 *
 * Applied only when the page is embedded (`embed: true`).
 */
const EMBED_TWEAKS = `<style>
  /* Standalone-only controls: the provider dialog, the merged-node toggle, the
     standalone agent log, and the theme switch (the pane follows DSH's theme). */
  #btn-settings, #btn-agent-log, #btn-merged, #btn-theme { display: none !important; }
  /* The chat is the input surface in DSH; a second instruction box inside the
     canvas would be a third place to type the same request. */
  #agent-bar { display: none !important; }
  html, body { height: 100%; }
  /* The pane's picker already names the canvas, and the pane is narrow: search
     and the four canvas actions share one row instead of stacking three. */
  .topbar { flex-wrap: nowrap !important; gap: 8px; padding: 6px 8px; }
  .topbar .brand { display: none !important; }
  .topbar .search { flex: 1 1 auto; max-width: none; order: 2; }
  .topbar .top-actions { flex: none; order: 3; flex-wrap: nowrap; }
  .top-actions button { white-space: nowrap; font-size: 11.5px; padding: 3px 7px; }
  @media (max-width: 560px) {
    .top-actions button { padding: 3px 5px; font-size: 11px; }
  }
</style>
<script>
(() => {
  // The pane frames the graph for its own width; a topic frame from the file
  // would carry the standalone window camera and yank the view away. Keep the
  // camera local here while still accepting focus, reader and selection.
  window.__CANVAS_EMBED__ = true
  const OriginalEventSource = window.EventSource
  if (typeof OriginalEventSource === 'function') {
    window.EventSource = function PatchedEventSource(url, options) {
      const source = new OriginalEventSource(url, options)
      return {
        addEventListener(type, handler, ...rest) {
          if (type !== 'topic') return source.addEventListener(type, handler, ...rest)
          return source.addEventListener('topic', (event) => {
            let data = event.data
            try {
              const parsed = JSON.parse(data)
              // Drop the camera entirely: the pane owns its own framing, and a
              // partial view object would reset it to the document origin.
              if (parsed !== null && typeof parsed === 'object') delete parsed.view
              data = JSON.stringify(parsed)
            } catch (ignored) {
              // An unparseable frame passes through untouched.
            }
            handler.call(source, { type: 'topic', data, origin: event.origin, lastEventId: event.lastEventId })
          }, ...rest)
        },
        removeEventListener(type, handler, ...rest) {
          return source.removeEventListener(type, handler, ...rest)
        },
        close() {
          return source.close()
        },
        get readyState() {
          return source.readyState
        },
        get withCredentials() {
          return source.withCredentials
        },
        onerror: null,
        onmessage: null,
        onopen: null,
        CONNECTING: 0,
        OPEN: 1,
        CLOSED: 2,
        url: source.url,
      }
    }
    window.EventSource.prototype = OriginalEventSource.prototype
    Object.assign(window.EventSource, { CONNECTING: 0, OPEN: 1, CLOSED: 2 })
  }
  const original = window.fetch.bind(window)
  window.fetch = async (input, init) => {
    const url = typeof input === 'string' ? input : (input && input.url) || ''
    if (/\\/api\\/view$/.test(url) && String((init && init.method) || 'GET').toUpperCase() === 'PUT') {
      return new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } })
    }
    const hit = /\\/api\\/(rewrite|merge)\\/propose$/.exec(url)
    if (hit === null) return original(input, init)
    let payload = {}
    try { payload = JSON.parse((init && init.body) || '{}') } catch {}
    try {
      const response = await original(url.replace(/\\/api\\/(rewrite|merge)\\/propose$/, '/api/request-chat'), {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ kind: hit[1], ...payload }),
      })
      const body = await response.json().catch(() => ({}))
      for (const node of document.querySelectorAll('#composer.open')) node.classList.remove('open')
      return new Response(JSON.stringify({ error: body.message || '已发进 DSH 聊天' }), {
        status: 400,
        headers: { 'content-type': 'application/json' },
      })
    } catch (error) {
      return new Response(JSON.stringify({ error: String((error && error.message) || error) }), {
        status: 500,
        headers: { 'content-type': 'application/json' },
      })
    }
  }
})()
</script>`

/**
 * Build the HTML one canvas renders as.
 * @param {string} file - absolute canvas path.
 * @param {{templatePath?: string, apiBase?: string, theme?: string, embed?: boolean, viewport?: {width?: number, height?: number}}} [options] - render inputs.
 * @returns {string} the HTML document.
 */
export function renderPage(file, options = {}) {
  const templatePath = options.templatePath ?? DEFAULT_TEMPLATE
  const source = readRenderer(templatePath)
  const data = ensureGeometry(readCanvas(file))
  if (options.theme === 'dark' || options.theme === 'light') {
    data.ui = { ...data.ui, theme: options.theme }
  }
  if (options.embed === true) {
    // Carried in the document (not a host global) so it is fresh on every render.
    data.meta = { ...(data.meta ?? {}), embed: true }
  }
  if (options.viewport !== undefined) {
    // A panel knows its own width, so frame the graph for it here instead of
    // letting the renderer centre a graph that is wider than the pane.
    data.view = {
      ...fitCamera(data, options.viewport),
      focus: data.view?.focus ?? null,
      selected: data.view?.selected ?? null,
      reader: data.view?.reader ?? null,
    }
  }
  if (!source.html.includes(API_LINE)) {
    throw new HttpError(
      500,
      `画布模板里找不到预期的 API 常量行（${API_LINE}），模板可能改过，请同步 renderer/template.html`,
    )
  }
  const json = JSON.stringify(data).replace(/</g, '\\u003c')
  const html = source.html
    .replace('/*__MARKED__*/', () => source.marked)
    .replace(/__CANVAS_DATA__/g, () => json)
    .replace(API_LINE, () => `const API = isFile ? "http://127.0.0.1:8787" : ${JSON.stringify(options.apiBase ?? '')};`)
  return options.embed === true ? html.replace('</body>', `${EMBED_TWEAKS}\n</body>`) : html
}

/**
 * Read one static asset that sits beside a canvas document.
 * @param {string} file - absolute canvas path.
 * @param {string} relative - path under the canvas' directory.
 * @returns {{body: Buffer, type: string}|undefined} the asset, when it exists and is servable.
 */
export function readAsset(file, relative) {
  const root = path.dirname(file)
  const target = path.resolve(root, relative)
  if (!target.startsWith(`${root}${path.sep}`)) return undefined
  let stat
  try {
    stat = fs.statSync(target)
  } catch {
    return undefined
  }
  if (!stat.isFile()) return undefined
  const type = ASSET_TYPES.get(path.extname(target).toLowerCase())
  if (type === undefined) return undefined
  return { body: fs.readFileSync(target), type }
}
