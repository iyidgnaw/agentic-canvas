/**
 * Agentic Canvas — browser half.
 *
 * Registers one right-Sidebar tab type, `canvas`, whose body is the standalone
 * canvas renderer in a same-origin frame. The frame owns the picture; this file
 * owns the seams:
 *
 * - Picking which canvas to draw (the session workspace's `*.canvas.json`,
 *   newest first), and remembering the pick per session.
 * - Following the DSH theme, because the renderer takes its palette from a query
 *   parameter rather than from CSS variables.
 * - Carrying a question out of the canvas and into the chat box. The host half
 *   turns `POST /api/ask` into an `ask` event on the canvas' SSE stream; that
 *   event arrives here, and this file writes the draft into the composer of the
 *   session the tab is in. Nothing is sent on the user's behalf.
 *
 * Hand-written against `window.__ModuleLoader__`, so the plugin needs no build.
 */

window.__ModuleLoader__.load({
  // The factory id must be the package name: the boot manifest keys modules by it.
  id: 'dsh-agentic-canvas',
  factory(require) {
    const React = require('react')
    const { useCallback, useEffect, useRef, useState } = React
    const h = React.createElement

    /** Route root shared with the host half. */
    const PREFIX = '/plugin/agentic-canvas'
    /** This implementation's identity in the tab system, and its body's slot key. */
    const CANVAS_ID = 'agentic-canvas'
    /** The tab type's kind, which is what `openTab` names. */
    const CANVAS_KIND = 'canvas'
    /** Copy namespace. */
    const NS = 'dshCanvas'

    /** Chinese copy. */
    const zh = {
      'type.label': 'Canvas',
      'guide.title': 'Canvas',
      'guide.description': '讨论画布：一问一答的节点图',
      'pick.label': '画布',
      'action.refresh': '刷新',
      'action.open': '浏览器打开',
      'state.loading': '读取中…',
      'empty.title': '这个工作目录里没有画布',
      'empty.hint': '在 tmp/<topic>/ 下放一个 *.canvas.json，或者让 agent 建一个。',
      'error.title': '画布没加载出来',
      'error.retry': '重试',
    }

    /** English copy. */
    const en = {
      'type.label': 'Canvas',
      'guide.title': 'Canvas',
      'guide.description': 'Discussion canvases: one node per question and answer',
      'pick.label': 'Canvas',
      'action.refresh': 'Reload',
      'action.open': 'Open in browser',
      'state.loading': 'Loading…',
      'empty.title': 'No canvas in this workspace',
      'empty.hint': 'Drop a *.canvas.json under tmp/<topic>/, or ask an agent to create one.',
      'error.title': 'Canvas did not load',
      'error.retry': 'Retry',
    }

    /**
     * Encode an absolute path as one URL segment.
     * @param {string} value - the path.
     * @returns {string} base64url text.
     */
    function encodeToken(value) {
      const bytes = new TextEncoder().encode(value)
      let binary = ''
      for (const byte of bytes) binary += String.fromCharCode(byte)
      return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
    }

    /**
     * A pane identity for one mounted panel: the page it hosts uses it in every
     * API call, so a hand-off comes back to *this* panel and not to every other
     * session that happens to have the same canvas open.
     * @returns {string} a short unique id.
     */
    function newPaneId() {
      try {
        return `pane-${crypto.randomUUID().slice(0, 8)}`
      } catch {
        return `pane-${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`
      }
    }

    /**
     * The embedded renderer's page address for one canvas.
     * @param {string} file - absolute canvas path.
     * @param {'light'|'dark'} theme - the DSH color scheme to draw in.
     * @param {{width: number, height: number}} viewport - the pane's size, so the
     *   host can frame the graph for it instead of centring a wider graph.
     * @returns {string} same-origin URL.
     */
    function pageUrl(file, theme, viewport, pane) {
      const width = Math.max(120, Math.round(viewport.width))
      const height = Math.max(120, Math.round(viewport.height))
      return `${PREFIX}/page/${encodeToken(file)}/p/${pane}/canvas.html?theme=${theme}&w=${width}&h=${height}`
    }

    /**
     * The renderer's API base for one canvas.
     * @param {string} file - absolute canvas path.
     * @returns {string} same-origin URL prefix.
     */
    function apiBase(file, pane) {
      return `${PREFIX}/c/${encodeToken(file)}/p/${pane}`
    }

    /** Remembered pick, so reopening the tab lands on the same canvas. */
    function pickStorageKey(sessionId) {
      return `agentic-canvas:pick:${sessionId}`
    }

    /**
     * Read the persisted pick for a session.
     * @param {string} sessionId - the session id.
     * @returns {string|undefined} an absolute canvas path.
     */
    function readPick(sessionId) {
      try {
        const value = window.localStorage.getItem(pickStorageKey(sessionId))
        return value === null ? undefined : value
      } catch {
        return undefined
      }
    }

    /**
     * Persist the pick for a session.
     * @param {string} sessionId - the session id.
     * @param {string} file - an absolute canvas path.
     */
    function writePick(sessionId, file) {
      try {
        window.localStorage.setItem(pickStorageKey(sessionId), file)
      } catch {
        // Private-mode storage failures are not worth surfacing.
      }
    }

    /**
     * The active DSH color scheme, read from the theme service when it is there.
     * @param {object|undefined} themeService - `ctx.get('theme')`.
     * @returns {'light'|'dark'} the scheme to draw with.
     */
    function currentScheme(themeService) {
      try {
        const snapshot = themeService?.getTheme?.()
        if (snapshot?.colorScheme === 'dark' || snapshot?.colorScheme === 'light') return snapshot.colorScheme
      } catch {
        // Fall through to the media query.
      }
      return window.matchMedia?.('(prefers-color-scheme: dark)').matches ? 'dark' : 'light'
    }

    /**
     * Build the chat draft that hands a canvas question to the session's agent.
     * @param {{path: string, rel?: string, question_id: string, question: string}} ask - the event.
     * @returns {string} draft text.
     */
    /**
     * Build the chat message that hands a canvas question to the session's agent.
     *
     * Short on purpose: the question is already a node with its anchor, and the
     * agent has canvas tools to read it — the message only has to say which node
     * and how to answer.
     * @param {{path: string, rel?: string, question_id: string, question: string}} ask - the event.
     * @returns {string} draft text.
     */
    function questionDraft(ask) {
      const where = ask.rel ?? ask.path
      return [
        `回答画布节点 ${ask.question_id}（${where}），用 canvas_answer 写回：`,
        '',
        ask.question,
      ].join('\n')
    }

    /**
     * The canvas tab's body: a canvas picker, the renderer frame, and the bridge
     * that turns canvas questions into chat drafts.
     * @param {object} props - slot props (standard session props plus locale).
     * @returns {object} React node.
     */
    function CanvasBody(props) {
      const { t, sessionId, inputActions, useInput } = props
      const tr = typeof t === 'function' ? t : key => key
      const readDraft = typeof useInput === 'function' ? useInput : () => undefined

      const draft = readDraft(state => (state === undefined ? '' : state.draft))
      const draftRef = useRef('')
      draftRef.current = typeof draft === 'string' ? draft : ''

      const [listing, setListing] = useState({ phase: 'loading', root: '', canvases: [], error: null })
      const [selected, setSelected] = useState(null)
      const [reloadSeq, setReloadSeq] = useState(0)
      const [pane] = useState(newPaneId)
      const [scheme, setScheme] = useState(() => currentScheme(props.theme))
      const [viewport, setViewport] = useState({ width: 560, height: 520 })
      const frameHost = useRef(null)
      const schemeRef = useRef(scheme)
      schemeRef.current = scheme
      const [notice, setNotice] = useState(null)

      /**
       * Load the workspace's canvas list and settle the pick.
       * @returns {Promise<void>} resolves when the list is applied.
       */
      const load = useCallback(async () => {
        setListing(current => ({ ...current, phase: 'loading', error: null }))
        try {
          const response = await fetch(`${PREFIX}/api/canvases?session=${encodeURIComponent(sessionId ?? '')}`)
          const body = await response.json()
          if (!response.ok) throw new Error(body?.error ?? `HTTP ${response.status}`)
          const canvases = Array.isArray(body.canvases) ? body.canvases : []
          setListing({ phase: 'ready', root: body.root ?? '', canvases, error: null })
          setSelected(current => {
            const remembered = current ?? readPick(sessionId)
            if (remembered !== undefined && canvases.some(row => row.path === remembered)) return remembered
            return canvases[0]?.path ?? null
          })
        } catch (error) {
          setListing({ phase: 'error', root: '', canvases: [], error: error instanceof Error ? error.message : String(error) })
        }
      }, [sessionId])

      useEffect(() => {
        void load()
      }, [load])

      useEffect(() => {
        if (selected === null || sessionId === undefined) return
        writePick(sessionId, selected)
      }, [selected, sessionId])

      /**
       * Hand one `ask` event to the session.
       *
       * Two behaviours by design: a canvas *question* lands in the input box and
       * waits for Enter (the user keeps control of when the agent starts), while
       * a canvas *command* — rewrite, merge, the agent bar — is sent straight
       * away, because the user already asked for it by clicking. A non-empty
       * draft always wins over auto-sending: it is never silently sent.
       */
      const routeAsk = useCallback(ask => {
        // Belt and braces: the host already scopes hand-offs to one pane.
        if (typeof ask.pane === 'string' && ask.pane !== pane) return
        const announce = message => {
          setNotice(message)
          window.setTimeout(() => setNotice(null), 4000)
        }
        if (typeof inputActions?.setDraft !== 'function') return
        const base = draftRef.current.trimEnd()

        if (ask.kind === 'chat' && typeof ask.text === 'string') {
          const text = base === '' ? ask.text : `${base}\n\n${ask.text}`
          inputActions.setDraft(text)
          if (base !== '' || typeof inputActions.submit !== 'function') {
            announce(`输入框里有内容，已填入未发送：${ask.title ?? '画布请求'}`)
            return
          }
          inputActions.submit()
          announce(`已发进 DSH 聊天：${ask.title ?? '画布请求'}`)
          return
        }

        const text = questionDraft(ask)
        inputActions.setDraft(base === '' ? text : `${base}\n\n${text}`)
        announce(`已填入输入框：${ask.question_id ?? '问题'}（回车发送）`)
      }, [inputActions, pane])

      useEffect(() => {
        if (selected === null) return undefined
        const relative = listing.canvases.find(row => row.path === selected)?.rel
        const source = new EventSource(`${apiBase(selected, pane)}/api/events?pane=${pane}`)
        const onAsk = event => {
          try {
            const ask = JSON.parse(event.data)
            routeAsk({ ...ask, rel: relative })
          } catch {
            // A malformed frame is not worth a visible error.
          }
        }
        source.addEventListener('ask', onAsk)
        return () => {
          source.removeEventListener('ask', onAsk)
          source.close()
        }
      }, [selected, listing.canvases, routeAsk, pane])

      // The renderer fits its camera when it loads and never refits on resize,
      // so a pane that just went fullscreen (or was dragged wider) needs a fresh
      // load to frame the graph again. Only a *significant* size change reloads:
      // feeding every resize back into the iframe URL would loop forever.
      useEffect(() => {
        const host = frameHost.current
        if (host === null || typeof ResizeObserver === 'undefined') return undefined
        let last = { width: 0, height: 0 }
        const observer = new ResizeObserver(entries => {
          const rect = entries[0]?.contentRect
          if (rect === undefined) return
          const width = rect.width
          const height = rect.height
          if (width === 0 || height === 0) return
          if (last.width === 0) {
            last = { width, height }
            setViewport({ width, height })
            return
          }
          const widthJump = Math.abs(width - last.width) / last.width
          const heightJump = Math.abs(height - last.height) / last.height
          if (widthJump < 0.12 && heightJump < 0.12) return
          last = { width, height }
          setViewport({ width, height })
        })
        observer.observe(host)
        return () => observer.disconnect()
      }, [selected])

      useEffect(() => {
        if (typeof props.onTheme !== 'function') return undefined
        return props.onTheme(next => {
          const nextScheme = next?.colorScheme
          if (nextScheme !== 'dark' && nextScheme !== 'light') return
          if (schemeRef.current === nextScheme) return
          schemeRef.current = nextScheme
          setScheme(nextScheme)
          setReloadSeq(seq => seq + 1)
        })
      }, [props.onTheme])

      const root = listing.root
      const rows = listing.canvases
      const row = rows.find(entry => entry.path === selected)

      const toolbar = h('div', {
        style: {
          display: 'flex',
          alignItems: 'center',
          gap: '6px',
          padding: '6px 8px',
          borderBottom: '1px solid var(--dsh-color-border, rgba(128,128,128,.24))',
          font: 'inherit',
          flex: 'none',
        },
      },
        h('select', {
          value: selected ?? '',
          disabled: rows.length === 0,
          onChange: event => { setSelected(event.target.value) },
          title: tr('pick.label'),
          style: {
            flex: '1 1 auto',
            minWidth: '0',
            font: 'inherit',
            fontSize: '12px',
            color: 'inherit',
            background: 'transparent',
            border: '1px solid var(--dsh-color-border, rgba(128,128,128,.3))',
            borderRadius: '6px',
            padding: '3px 6px',
          },
        }, rows.length === 0
          ? h('option', { value: '' }, tr('state.loading'))
          : rows.map(entry => h('option', { key: entry.path, value: entry.path, title: entry.rel }, entry.title))),
        h('button', {
          type: 'button',
          title: tr('action.refresh'),
          onClick: () => { void load(); setReloadSeq(seq => seq + 1) },
          style: buttonStyle,
        }, tr('action.refresh')),
        h('button', {
          type: 'button',
          title: tr('action.open'),
          disabled: selected === null,
          onClick: () => {
            if (selected !== null) window.open(pageUrl(selected, scheme), '_blank', 'noopener')
          },
          style: buttonStyle,
        }, '↗'),
      )

      let body
      if (listing.phase === 'error') {
        body = h('div', { style: panelBodyStyle },
          h('div', { style: { fontWeight: 600, marginBottom: '4px' } }, tr('error.title')),
          h('div', { style: softStyle }, listing.error),
          h('button', { type: 'button', onClick: () => { void load() }, style: { ...buttonStyle, marginTop: '8px' } }, tr('error.retry')),
        )
      } else if (listing.phase === 'ready' && rows.length === 0) {
        body = h('div', { style: panelBodyStyle },
          h('div', { style: { fontWeight: 600, marginBottom: '4px' } }, tr('empty.title')),
          h('div', { style: softStyle }, tr('empty.hint')),
        )
      } else if (selected === null) {
        body = h('div', { style: panelBodyStyle }, h('div', { style: softStyle }, tr('state.loading')))
      } else {
        body = h('iframe', {
          key: `${selected}#${reloadSeq}`,
          src: pageUrl(selected, scheme, viewport, pane),
          title: row?.title ?? 'Canvas',
          style: { flex: '1 1 auto', width: '100%', border: '0', background: 'transparent' },
        })
      }

      return h('div', {
        style: { display: 'flex', flexDirection: 'column', height: '100%', minHeight: '0', font: 'inherit' },
        'data-agentic-canvas': '',
      },
        toolbar,
        h('div', { ref: frameHost, style: { display: 'flex', flex: '1 1 auto', minHeight: '0' } }, body),
        notice === null ? null : h('div', {
          style: {
            flex: 'none',
            padding: '5px 8px',
            fontSize: '11.5px',
            color: 'var(--dsh-color-text-muted, #8a8a8a)',
            borderTop: '1px solid var(--dsh-color-border, rgba(128,128,128,.24))',
          },
        }, notice),
        // The container path is plumbing; it stays in the picker's tooltip.
      )
    }

    /** Small toolbar button. */
    const buttonStyle = {
      flex: 'none',
      font: 'inherit',
      fontSize: '11.5px',
      color: 'inherit',
      background: 'transparent',
      border: '1px solid var(--dsh-color-border, rgba(128,128,128,.3))',
      borderRadius: '6px',
      padding: '3px 7px',
      cursor: 'pointer',
      lineHeight: 1.4,
    }

    /** Centred notice body. */
    const panelBodyStyle = {
      flex: '1 1 auto',
      display: 'flex',
      flexDirection: 'column',
      justifyContent: 'center',
      padding: '16px 18px',
      fontSize: '12.5px',
    }

    /** Muted second line. */
    const softStyle = {
      color: 'var(--dsh-color-text-muted, #8a8a8a)',
      lineHeight: 1.55,
    }

    /**
     * The canvas type's registry definition: a page reached through the guide
     * and the tab-strip's add control, opened by kind.
     * @param {object} ctx - client root context.
     * @returns {object} the definition.
     */
    function definition(ctx) {
      const t = ctx.locale.bind(NS)
      return {
        id: CANVAS_ID,
        kind: CANVAS_KIND,
        priority: 'extension',
        title: () => t('type.label'),
        guide: [{
          id: 'canvas',
          order: 30,
          title: () => t('guide.title'),
          description: () => t('guide.description'),
        }],
      }
    }

    /** Required browser services: the keyed seats, the tab registry, and copy. */
    const inject = ['slots', 'sidebarRightTabs', 'locale']

    /**
     * Browser plugin body: dictionaries, the tab type, and its body.
     * @param {object} ctx - client root context.
     */
    function apply(ctx) {
      ctx.effect(() => ctx.locale.register(NS, { zh, en }), 'agentic-canvas: dictionaries')
      ctx.effect(() => ctx.sidebarRightTabs.register(definition(ctx)), 'agentic-canvas: tab type')

      // The theme service is optional: a composition without it still draws the
      // frame, just in the OS color scheme. The service publishes through the
      // `theme/change` event, so the body subscribes through this fan-out.
      const theme = ctx.get('theme')
      const themeListeners = new Set()
      ctx.effect(() => {
        const off = ctx.on('theme/change', snapshot => {
          for (const listener of [...themeListeners]) listener(snapshot)
        })
        return () => {
          if (typeof off === 'function') off()
          themeListeners.clear()
        }
      }, 'agentic-canvas: theme fan-out')
      const onTheme = listener => {
        themeListeners.add(listener)
        return () => { themeListeners.delete(listener) }
      }
      const Body = props => h(CanvasBody, { ...props, theme, onTheme })

      ctx.effect(() => ctx.slots.inject('sidebar.right.pane.tab', () => ctx.slots.register({
        name: 'sidebar.right.pane.tab',
        key: CANVAS_ID,
        locale: NS,
      }, Body)), 'agentic-canvas: tab body')
    }

    // Built client bundles mark their exports object as a module namespace; a
    // hand-written one has to do the same or the loader will not materialize it.
    const plugin = { inject, apply }
    Object.defineProperty(plugin, Symbol.toStringTag, { value: 'Module' })
    return plugin
  },
})
