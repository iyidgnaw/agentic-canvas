/**
 * One live channel per canvas file: SSE fan-out, a filesystem watcher and the
 * hand-off bookkeeping that turns "the agent answered" into a `job_done` frame.
 *
 * Writers call {@link publish} after they persist a document, so a change made
 * through the HTTP API, through a tool call, or by the agent editing the JSON
 * with a file tool all reach the open panel the same way.
 */

import fs from 'node:fs'
import path from 'node:path'

import { readCanvas } from './store.js'

/** canvas path → channel */
const channels = new Map()

/** One canvas' live channel. */
class CanvasChannel {
  /**
   * @param {string} file - absolute canvas path.
   */
  constructor(file) {
    this.file = file
    this.clients = new Set()
    this.pending = new Set()
    this.serialized = ''
    this.timer = null
    this.watcher = null
    try {
      this.serialized = JSON.stringify(readCanvas(file))
    } catch {
      this.serialized = ''
    }
  }

  /**
   * Attach one SSE response and start watching on the first subscriber.
   * @param {import('node:http').ServerResponse} res - the subscribed response.
   * @param {string} [pane] - the pane identity this subscriber belongs to.
   */
  subscribe(res, pane) {
    if (typeof pane === 'string' && pane !== '') res.pane = pane
    this.clients.add(res)
    if (this.watcher === null) this.startWatching()
  }

  /**
   * Detach one SSE response; the watcher stops with the last subscriber.
   * @param {import('node:http').ServerResponse} res - the leaving response.
   */
  unsubscribe(res) {
    this.clients.delete(res)
    if (this.clients.size === 0) this.stopWatching()
  }

  /** Begin watching the canvas' directory (the file itself is replaced on write). */
  startWatching() {
    try {
      this.watcher = fs.watch(path.dirname(this.file), { persistent: false }, (_event, name) => {
        if (name !== null && String(name) !== path.basename(this.file)) return
        this.schedule()
      })
    } catch {
      this.watcher = null
    }
  }

  /** Stop watching and drop any debounced pass. */
  stopWatching() {
    if (this.watcher !== null) {
      try {
        this.watcher.close()
      } catch {
        // Closing an already-broken watcher is not worth reporting.
      }
      this.watcher = null
    }
    if (this.timer !== null) {
      clearTimeout(this.timer)
      this.timer = null
    }
  }

  /** Debounce a burst of filesystem events into one broadcast. */
  schedule() {
    if (this.timer !== null) clearTimeout(this.timer)
    this.timer = setTimeout(() => {
      this.timer = null
      this.publishIfChanged()
    }, 120)
  }

  /**
   * Broadcast the document when it really changed on disk.
   * @param {object} [data] - already-parsed document, when the caller has it.
   * @returns {object|null} the document that was broadcast.
   */
  publishIfChanged(data) {
    let current = data
    if (current === undefined) {
      try {
        current = readCanvas(this.file)
      } catch {
        return null
      }
    }
    const serialized = JSON.stringify(current)
    if (serialized === this.serialized) return null
    this.serialized = serialized
    this.emit('topic', current)
    this.settleJobs(current)
    return current
  }

  /**
   * Mark one question as waiting on the chat, so its answer ends the busy state.
   * @param {string} questionId - the question a chat hand-off is about.
   */
  expect(questionId) {
    this.pending.add(questionId)
  }

  /**
   * Emit `job_done` once every question the chat was asked to answer has left
   * the pending state, which is how the renderer leaves its busy state.
   * @param {object} data - the current canvas document.
   */
  settleJobs(data) {
    if (this.pending.size === 0) return
    const byId = new Map(data.nodes.map(node => [node.id, node]))
    let answered = null
    for (const id of [...this.pending]) {
      const node = byId.get(id)
      if (node !== undefined && node.status === 'pending') continue
      this.pending.delete(id)
      answered = node ?? answered
    }
    if (this.pending.size === 0 && answered !== null) {
      this.emit('job_done', { job_id: 'dsh-chat', steps: 1, topic: data, node: answered })
    }
  }

  /**
   * Write one SSE frame to subscribers.
   *
   * `pane` narrows the frame to one pane: a question asked from one panel must
   * not appear in another session's chat, so hand-off frames name their pane.
   * Frames without `pane` stay broadcast (rendering state for every viewer).
   * @param {string} event - event name the renderer listens for.
   * @param {unknown} data - JSON payload.
   * @param {{pane?: string}} [options] - narrow delivery to one pane.
   */
  emit(event, data, options = {}) {
    const target = options.pane
    const payload = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`
    for (const res of [...this.clients]) {
      if (target !== undefined && res.pane !== target) continue
      try {
        res.write(payload)
      } catch {
        this.clients.delete(res)
      }
    }
  }

  /** Tear the channel down: watcher, subscribers, registry entry. */
  close() {
    this.stopWatching()
    for (const res of [...this.clients]) {
      try {
        res.end()
      } catch {
        // A dead socket needs no goodbye.
      }
    }
    this.clients.clear()
  }
}

/**
 * The channel for one canvas file.
 * @param {string} file - absolute canvas path.
 * @returns {CanvasChannel} the channel, created on first use.
 */
export function channelOf(file) {
  let channel = channels.get(file)
  if (channel === undefined) {
    channel = new CanvasChannel(file)
    channels.set(file, channel)
  }
  return channel
}

/**
 * Publish a document a writer just persisted.
 * @param {string} file - absolute canvas path.
 * @param {object} data - the persisted document.
 */
export function publish(file, data) {
  channelOf(file).publishIfChanged(data)
}

/** Close every channel; used when the plugin unloads. */
export function closeAllChannels() {
  for (const channel of channels.values()) channel.close()
  channels.clear()
}
