/**
 * Contract tests for the browser half.
 *
 * The client module is hand-written against `window.__ModuleLoader__`, so it is
 * loaded the way the page loads it — inside a fake `window`, with a `require`
 * that hands over the real React — and then checked for the two things that can
 * silently break a panel: the tab type it registers, and the props the body
 * assumes. Rendering goes through `react-dom/server`, which exercises the hook
 * order and the element tree without a DOM.
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import vm from 'node:vm'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const SOURCE = path.join(HERE, '..', 'client.js')

/** React comes from the profile's own install, the way the page's module table supplies it. */
function loadReact() {
  const candidates = [
    path.join(process.env.HOME ?? '', '.dsh', 'profiles', 'node_modules', 'react', 'index.js'),
    'react',
  ]
  for (const candidate of candidates) {
    try {
      const require = createRequire(import.meta.url)
      const react = require(candidate)
      const server = require(candidate === 'react' ? 'react-dom/server' : path.join(path.dirname(candidate), '..', 'react-dom', 'server.node.js'))
      return { react, server }
    } catch {
      // Try the next candidate.
    }
  }
  return undefined
}

const loaded = loadReact()

/**
 * Load the client module into a fake page and return what it registered.
 * @param {object} react - the React module.
 * @returns {object} the captured registrations and plugin body.
 */
function loadModule(react) {
  let factory
  const window = {
    __ModuleLoader__: {
      load: registration => { factory = registration.factory },
    },
    localStorage: { getItem: () => null, setItem: () => undefined },
    matchMedia: () => ({ matches: false }),
    setTimeout: () => 0,
    open: () => undefined,
  }
  const context = { window, TextEncoder, btoa, console, fetch: () => Promise.reject(new Error('offline')), EventSource: class {} }
  vm.createContext(context)
  vm.runInContext(fs.readFileSync(SOURCE, 'utf8'), context, { filename: 'client.js' })
  assert.equal(typeof factory, 'function')

  const plugin = factory(name => {
    if (name === 'react') return react
    throw new Error(`unexpected require: ${name}`)
  })

  const tabTypes = []
  const slots = []
  const dictionaries = []
  const ctx = {
    effect: fn => { fn() },
    locale: {
      register: (ns, copy) => { dictionaries.push({ ns, copy }) },
      bind: () => key => key,
    },
    sidebarRightTabs: { register: definition => { tabTypes.push(definition); return () => {} } },
    slots: {
      inject: (name, register) => { register() },
      register: (options, component) => { slots.push({ options, component }); return () => {} },
    },
    get: () => undefined,
    on: () => () => {},
  }
  plugin.apply(ctx)
  return { plugin, tabTypes, slots, dictionaries }
}

test('the client half declares the services it uses', () => {
  const { plugin } = loadModule(loaded?.react ?? {})
  // The array comes from the sandbox realm, so copy it before comparing.
  assert.deepEqual([...plugin.inject], ['slots', 'sidebarRightTabs', 'locale'])
})

test('it registers one canvas tab type with a guide entry', () => {
  const { tabTypes, dictionaries } = loadModule(loaded?.react ?? {})
  assert.equal(tabTypes.length, 1)
  const [definition] = tabTypes
  assert.equal(definition.kind, 'canvas')
  assert.equal(definition.id, 'agentic-canvas')
  assert.equal(definition.title(), 'type.label')
  assert.equal(definition.guide?.length, 1)
  assert.equal(definition.guide[0].title(), 'guide.title')

  assert.equal(dictionaries.length, 1)
  const [dictionary] = dictionaries
  assert.equal(dictionary.ns, 'dshCanvas')
  for (const key of Object.keys(dictionary.copy.zh)) {
    assert.ok(Object.hasOwn(dictionary.copy.en, key), `missing en copy for ${key}`)
  }
})

test('it registers the body under the type id, with copy bound', () => {
  const { slots } = loadModule(loaded?.react ?? {})
  assert.equal(slots.length, 1)
  assert.equal(slots[0].options.name, 'sidebar.right.pane.tab')
  assert.equal(slots[0].options.key, 'agentic-canvas')
  assert.equal(slots[0].options.locale, 'dshCanvas')
})

test('the body renders a toolbar and a loading state before any fetch resolves', { skip: loaded === undefined }, async () => {
  const { react, server } = loaded
  const { slots } = loadModule(react)
  const Body = slots[0].component
  const markup = server.renderToStaticMarkup(react.createElement(Body, {
    sessionId: 'session-test',
    t: key => key,
    inputActions: { setDraft: () => undefined },
    useInput: () => '',
  }))
  assert.match(markup, /data-agentic-canvas/)
  assert.match(markup, /action\.refresh/)
  assert.match(markup, /state\.loading/)
  assert.doesNotMatch(markup, /<iframe/)
})

test('the body tolerates a composition without the theme service', { skip: loaded === undefined }, async () => {
  const { react, server } = loaded
  const { slots } = loadModule(react)
  const Body = slots[0].component
  // No `useInput`, no `inputActions`, no `t`: the panel must not throw.
  const markup = server.renderToStaticMarkup(react.createElement(Body, { sessionId: 'session-test' }))
  assert.match(markup, /data-agentic-canvas/)
})
