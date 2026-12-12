#!/usr/bin/env node
/**
 * Agentic Canvas CLI.
 *
 *   agentic-canvas serve <canvas.json> [--port 8787] [--host 127.0.0.1]
 *   agentic-canvas build <canvas.json> [out.html]
 *
 * `serve` runs the standalone host (view / edit / record pending questions —
 * no model). `build` writes one self-contained read-only page. Both use the
 * renderer shipped in `renderer/`, so what you see here is what the DSH panel
 * draws.
 */

import fs from 'node:fs'
import path from 'node:path'

import { DEFAULT_TEMPLATE, renderPage } from '../lib/page.js'
import { serve } from '../lib/serve.js'
import { readCanvas } from '../lib/store.js'

const USAGE = `用法:
  agentic-canvas serve <canvas.json> [--port 8787] [--host 127.0.0.1]
  agentic-canvas build <canvas.json> [out.html]

画布文件约定：一个话题一个 <topic>.canvas.json，历史快照写在旁边的 history/。

页面里的追问、改写、合并由 agent 回答；agent 在 DSH 里（右侧边栏的 Canvas tab），
standalone 只负责看、编辑、记录 pending 节点。`

/**
 * Parse `name value` flags.
 * @param {string[]} argv - arguments after the subcommand.
 * @returns {{positional: string[], flags: Record<string, string>}} parsed arguments.
 */
function parse(argv) {
  const positional = []
  const flags = {}
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    if (arg.startsWith('--')) {
      const key = arg.slice(2)
      const next = argv[index + 1]
      if (next !== undefined && !next.startsWith('--')) {
        flags[key] = next
        index += 1
      } else {
        flags[key] = 'true'
      }
    } else {
      positional.push(arg)
    }
  }
  return { positional, flags }
}

/**
 * Run one CLI invocation.
 * @param {string[]} argv - process arguments after the binary name.
 * @returns {Promise<number>} exit code.
 */
export async function main(argv) {
  const [command, ...rest] = argv
  const { positional, flags } = parse(rest)
  const file = positional[0]

  if (command === undefined || command === '--help' || command === '-h') {
    console.log(USAGE)
    return command === undefined ? 2 : 0
  }

  if (file === undefined) {
    console.error(USAGE)
    return 2
  }

  if (command === 'serve') {
    const { url } = await serve({
      file: path.resolve(file),
      port: Number(flags.port ?? 8787),
      host: flags.host ?? '127.0.0.1',
      templatePath: DEFAULT_TEMPLATE,
    })
    const canvas = readCanvas(path.resolve(file))
    console.log(`agentic-canvas · ${canvas.meta?.title ?? path.basename(file)}`)
    console.log(`  ${canvas.nodes.length} 个节点 · ${url}`)
    console.log('  Ctrl-C 退出')
    return new Promise(() => {})
  }

  if (command === 'build') {
    const source = path.resolve(file)
    const output = path.resolve(positional[1] ?? path.join(path.dirname(source), 'canvas.html'))
    const html = renderPage(source, { templatePath: DEFAULT_TEMPLATE, apiBase: '' })
    fs.writeFileSync(output, html, 'utf8')
    const canvas = readCanvas(source)
    console.log(`✓ ${canvas.nodes.length} 个节点 → ${output}（${(Buffer.byteLength(html) / 1024).toFixed(0)} KB）`)
    return 0
  }

  console.error(`未知命令：${command}\n\n${USAGE}`)
  return 2
}

if (process.argv[1] !== undefined && import.meta.url === `file://${path.resolve(process.argv[1])}`) {
  main(process.argv.slice(2)).then(code => { if (code !== 0) process.exitCode = code })
}
