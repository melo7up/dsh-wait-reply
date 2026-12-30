import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import test from 'node:test'
import vm from 'node:vm'

const clientUrl = new URL('../client.js', import.meta.url)
const pkgUrl = new URL('../package.json', import.meta.url)

const flushMicrotasks = () => new Promise((resolve) => {
  queueMicrotask(() => queueMicrotask(resolve))
})

function createDomHarness() {
  const activeObservers = new Set()

  class FakeMutationObserver {
    constructor(callback) {
      this._callback = callback
      this._targets = []
      this._queue = []
      this._scheduled = false
    }

    observe(target, options = {}) {
      const record = { target, options }
      this._targets.push(record)
      target._observers.add({ observer: this, options })
      activeObservers.add(this)
    }

    disconnect() {
      for (const { target } of this._targets) {
        for (const entry of [...target._observers]) {
          if (entry.observer === this) target._observers.delete(entry)
        }
      }
      this._targets = []
      this._queue = []
      activeObservers.delete(this)
    }

    _enqueue(mutation) {
      this._queue.push(mutation)
      if (this._scheduled) return
      this._scheduled = true
      queueMicrotask(() => {
        this._scheduled = false
        if (this._queue.length === 0) return
        const batch = this._queue.splice(0)
        this._callback(batch, this)
      })
    }
  }

  class FakeElement {
    constructor(tagName = 'div', attrs = {}) {
      this.nodeType = 1
      this.tagName = tagName.toUpperCase()
      this._attrs = new Map()
      this._children = []
      this.parentElement = null
      this._observers = new Set()
      this._ownerRoot = null
      for (const [k, v] of Object.entries(attrs)) {
        this._attrs.set(k, String(v))
      }
      let heightValue = ''
      const self = this
      this.style = {
        get height() {
          return heightValue
        },
        set height(value) {
          const next = value == null ? '' : String(value)
          if (heightValue === next) return
          heightValue = next
          self._notifyAttribute('style')
        },
      }
    }

    get isConnected() {
      let cur = this
      while (cur) {
        if (cur === this._ownerRoot) return true
        cur = cur.parentElement
      }
      return false
    }

    get firstElementChild() {
      return this._children[0] ?? null
    }

    get nextElementSibling() {
      if (!this.parentElement) return null
      const siblings = this.parentElement._children
      const idx = siblings.indexOf(this)
      return idx >= 0 && idx + 1 < siblings.length ? siblings[idx + 1] : null
    }

    hasAttribute(name) {
      return this._attrs.has(name)
    }

    getAttribute(name) {
      return this._attrs.get(name) ?? null
    }

    setAttribute(name, value = '') {
      this._attrs.set(name, String(value))
      this._notifyAttribute(name)
    }

    removeAttribute(name) {
      if (!this._attrs.has(name)) return
      this._attrs.delete(name)
      this._notifyAttribute(name)
    }

    append(...nodes) {
      for (const node of nodes) {
        if (node.parentElement) node.remove()
        node.parentElement = this
        node._setOwnerRoot(this._ownerRoot)
        this._children.push(node)
        this._notifyChildList([node], [])
      }
    }

    remove() {
      const parent = this.parentElement
      if (!parent) return
      const idx = parent._children.indexOf(this)
      if (idx >= 0) parent._children.splice(idx, 1)
      this.parentElement = null
      this._setOwnerRoot(null)
      parent._notifyChildList([], [this])
    }

    _setOwnerRoot(root) {
      this._ownerRoot = root
      for (const child of this._children) child._setOwnerRoot(root)
    }

    matches(selector) {
      const match = /^\[([^=\]]+)\]$/.exec(selector)
      return match ? this.hasAttribute(match[1]) : false
    }

    closest(selector) {
      let cur = this
      while (cur) {
        if (cur.matches(selector)) return cur
        cur = cur.parentElement
      }
      return null
    }

    querySelectorAll(selector) {
      const result = []
      const visit = (node) => {
        for (const child of node._children) {
          if (child.matches(selector)) result.push(child)
          visit(child)
        }
      }
      visit(this)
      return result
    }

    _notifyAttribute(attributeName) {
      for (const { observer, options } of this._observers) {
        if (!options.attributes) continue
        if (options.attributeFilter && !options.attributeFilter.includes(attributeName)) continue
        observer._enqueue({ type: 'attributes', target: this, attributeName })
      }
    }

    _notifyChildList(addedNodes, removedNodes) {
      let cur = this
      while (cur) {
        for (const { observer, options } of cur._observers) {
          if (!options.childList) continue
          if (cur !== this && !options.subtree) continue
          observer._enqueue({ type: 'childList', target: this, addedNodes, removedNodes })
        }
        cur = cur.parentElement
      }
    }
  }

  const documentElement = new FakeElement('html')
  documentElement._ownerRoot = documentElement
  const document = { documentElement, body: null }

  function createChatTree({ following = true, folding = false, sharedScrollport = false } = {}) {
    const root = new FakeElement('div', sharedScrollport ? {} : { 'data-conversation-overscroll': 'none' })
    if (following) root.setAttribute('data-chat-following-tail', '')
    const scroller = new FakeElement('div')
    const column = new FakeElement('div', { 'data-chat-flow': '' })
    if (folding) column.setAttribute('data-input-fold', '')
    const spacer = new FakeElement('div', { 'data-chat-turn-spacer': '', 'aria-hidden': 'true' })
    scroller.append(column, spacer)
    root.append(scroller)
    const container = sharedScrollport
      ? new FakeElement('div', { 'data-conversation-scroll': '', 'data-conversation-overscroll': 'none' })
      : root
    if (sharedScrollport) container.append(root)
    return { container, root, scroller, column, spacer }
  }

  return {
    document,
    FakeElement,
    MutationObserver: FakeMutationObserver,
    activeObservers,
    createChatTree,
  }
}

async function loadClient(globals = {}) {
  const code = await readFile(clientUrl, 'utf8')
  const registrations = []
  const context = vm.createContext({
    window: {
      __ModuleLoader__: {
        load(registration) {
          registrations.push(registration)
        },
      },
    },
    ...globals,
  })
  vm.runInContext(code, context)
  return { registrations, context, code }
}

test('package.json and client.js satisfy DSH client module contract', async () => {
  const pkg = JSON.parse(await readFile(pkgUrl, 'utf8'))
  assert.equal(pkg.dsh?.client?.platform, 'web')
  assert.equal(pkg.exports?.['./client'], './client.js')
  assert.equal(pkg.files?.includes('client.js'), true)

  const { registrations } = await loadClient()
  assert.equal(registrations.length, 1)
  assert.equal(registrations[0].id, 'dsh-wait-reply')
  const exports = registrations[0].factory()
  assert.equal(exports.name, 'dsh-wait-reply')
  assert.equal(typeof exports.apply, 'function')
  assert.equal(exports.apply.prototype, undefined, 'apply must be an arrow function so Cordis retains cleanup')
  assert.equal(exports[Symbol.toStringTag], 'Module')
})

test('client.js concatenates cleanly in a classic combo script without leaking globals', async () => {
  const clientCode = await readFile(clientUrl, 'utf8')
  const otherPlugin = '(() => { const PLUGIN_ID = "other"; window.__OTHER_LOADED__ = PLUGIN_ID })()'
  const combo = `${clientCode};\n${otherPlugin};\n`
  const registrations = []
  const context = vm.createContext({
    window: {
      __ModuleLoader__: {
        load(registration) {
          registrations.push(registration)
        },
      },
    },
  })
  vm.runInContext(combo, context)
  assert.equal(registrations.length, 1)
  assert.equal(context.window.__OTHER_LOADED__, 'other')
  assert.equal(context.PLUGIN_ID, undefined)
})

async function loadUpdateAction({ pinned = true, allowed = true, report, outcome } = {}) {
  const installed = '0.1.7'
  const source = `github:melo7up/dsh-wait-reply#${'a'.repeat(40)}`
  const commit = 'b'.repeat(40)
  const calls = []
  const { registrations } = await loadClient({
    AbortController,
    fetch: async (path) => {
      assert.equal(path, '/api/dsh-wait-reply/github-update')
      return { ok: true, json: async () => report ?? { installed, status: 'available', version: '0.1.8', commit } }
    },
  })
  const dialog = { open: false, showModal() { this.open = true }, close() { this.open = false } }
  const state = []
  let hook = 0
  const React = {
    createElement: (type, props, ...children) => ({ type, props, children }), Fragment: Symbol('fragment'),
    useSyncExternalStore: (_subscribe, read) => read(),
    useRef() { const i = hook++; return state[i] ??= { current: i === 1 ? dialog : null } },
    useState(initial) {
      const i = hook++
      state[i] ??= initial
      return [state[i], next => { state[i] = next }]
    },
    useId: () => 'update-title', useEffect() {},
  }
  let slot
  let actualSource = pinned ? source : 'github:melo7up/dsh-wait-reply'
  const manager = {
    async listBundles(query) {
      calls.push(['list', ...query.names])
      return { ok: true, value: [{ name: 'dsh-wait-reply', installed: true, version: installed, source: actualSource, update: 'git' }] }
    },
    async updateBundle(name, version, { spec }) {
      calls.push(['update', name, version, spec])
      return outcome ?? { ok: true, value: { step: 'install', result: { application: 'applied' } } }
    },
  }
  registrations[0].factory(name => { assert.equal(name, 'react'); return React }).apply({
    inject(_services, callback) {
      callback({
        slots: { inject(name, register) { assert.equal(name, 'plugins.detail.actions'); register() }, register(options, component) {
          assert.equal(options.id, 'dsh-wait-reply/github-update')
          slot = component
        } },
        effect(callback) { callback() },
        locale: { register(ns, locale) { assert.equal(ns, 'dsh-wait-reply'); assert.deepEqual(Object.keys(locale.en), Object.keys(locale.zh)) } },
        get(name) { if (name === 'remote:pluginManager') return manager },
      })
    },
  })
  const props = { t: key => key, useRemoteAccess: () => allowed }
  const component = slot({ ...props, subject: { kind: 'bundle', pkg: { name: 'dsh-wait-reply', installed: true, version: installed } } })
  function* walk(element) {
    if (!element || typeof element !== 'object') return
    yield element
    for (const child of element.children) yield* walk(child)
  }
  const render = () => { hook = 0; return [...walk(component.type(component.props))] }
  const button = key => render().find(node => node.type === 'button' && node.children.includes(key))
  return { slot, render, button, calls, commit, changeSource: next => { actualSource = next }, dialog }
}

test('the detail update action only appears on its own installed bundle and installs only after confirmation', async () => {
  const { slot, button, calls, commit, dialog } = await loadUpdateAction()
  assert.equal(slot({ subject: { kind: 'row' } }), null)
  assert.equal(slot({ subject: { kind: 'bundle', pkg: { name: 'dsh-token-usage-stats', installed: true, version: '0.3.19' } } }), null)
  assert.equal(slot({ subject: { kind: 'bundle', pkg: { name: 'dsh-wait-reply', installed: false } } }), null)
  assert.equal(button('confirm'), undefined)
  await button('check').props.onClick()
  assert.equal(dialog.open, true)
  assert.deepEqual(calls, [['list', 'dsh-wait-reply']])
  const confirm = button('confirm').props.onClick
  await Promise.all([confirm(), confirm()])
  assert.deepEqual(calls.slice(1), [['list', 'dsh-wait-reply'], ['update', 'dsh-wait-reply', '0.1.8', `github:melo7up/dsh-wait-reply#${commit}`]])
})

test('denied, unpinned and stale installs cannot confirm; a source change at confirmation blocks mutation', async () => {
  for (const options of [{ allowed: false }, { pinned: false }, { report: { installed: '0.1.6', status: 'current' } }]) {
    const { button, calls } = await loadUpdateAction(options)
    await button('check').props.onClick()
    assert.equal(button('confirm'), undefined)
    assert.equal(calls.some(([call]) => call === 'update'), false)
  }
  const { button, calls, changeSource } = await loadUpdateAction()
  await button('check').props.onClick()
  changeSource(`github:melo7up/dsh-wait-reply#${'c'.repeat(40)}`)
  await button('confirm').props.onClick()
  assert.equal(calls.some(([call]) => call === 'update'), false)
  assert.ok(button('retry'))
})

test('the receipt reports restoration rather than update success', async () => {
  const { button, render } = await loadUpdateAction({
    outcome: { ok: true, value: { step: 'install', result: { application: 'failed' }, restore: { application: 'applied' } } },
  })
  await button('check').props.onClick()
  await button('confirm').props.onClick()
  assert.ok(render().some(node => node.props?.role === 'status' && node.children.includes('restored')))
  assert.equal(button('confirm'), undefined)
})

test('clears spacer height in keepAboveClosing mode when following tail', async () => {
  const dom = createDomHarness()
  const { root, spacer } = dom.createChatTree({ following: true, folding: false })
  dom.document.documentElement.append(root)

  const { registrations } = await loadClient({
    document: dom.document,
    MutationObserver: dom.MutationObserver,
  })
  const dispose = registrations[0].factory().apply()

  spacer.style.height = '320px'
  await flushMicrotasks()
  assert.equal(spacer.style.height, '')
  dispose()
})

test('preserves spacer height when reader is scrolled up (not following tail)', async () => {
  const dom = createDomHarness()
  const { root, spacer } = dom.createChatTree({ following: false, folding: false })
  dom.document.documentElement.append(root)

  const { registrations } = await loadClient({
    document: dom.document,
    MutationObserver: dom.MutationObserver,
  })
  const dispose = registrations[0].factory().apply()

  spacer.style.height = '320px'
  await flushMicrotasks()
  assert.equal(spacer.style.height, '320px')
  dispose()
})

for (const [layout, sharedScrollport] of [['legacy', false], ['0.4', true]]) {
  test(`${layout} preserves spacer during input fold and clears on finish without height rewrite`, async () => {
    const dom = createDomHarness()
    const { container, column, spacer } = dom.createChatTree({ folding: true, sharedScrollport })
    dom.document.documentElement.append(container)

    const { registrations } = await loadClient({
      document: dom.document,
      MutationObserver: dom.MutationObserver,
    })
    const dispose = registrations[0].factory().apply()

    spacer.style.height = '240px'
    await flushMicrotasks()
    assert.equal(spacer.style.height, '240px')

    // Simulate foldDriver.finish() removing data-input-fold without rewriting spacer.style.height.
    column.removeAttribute('data-input-fold')
    await flushMicrotasks()
    assert.equal(spacer.style.height, '')
    dispose()
  })
}

test('clears spacer when fold finishes scrolled up and React subsequently marks following tail', async () => {
  const dom = createDomHarness()
  const { root, column, spacer } = dom.createChatTree({ following: false, folding: true })
  dom.document.documentElement.append(root)

  const { registrations } = await loadClient({
    document: dom.document,
    MutationObserver: dom.MutationObserver,
  })
  const dispose = registrations[0].factory().apply()

  spacer.style.height = '240px'
  await flushMicrotasks()
  column.removeAttribute('data-input-fold')
  await flushMicrotasks()
  assert.equal(spacer.style.height, '240px')

  root.setAttribute('data-chat-following-tail', '')
  await flushMicrotasks()
  assert.equal(spacer.style.height, '')
  dispose()
})

test('0.4 clears completion spacers using the inner Chat root, not the shared scrollport', async () => {
  const dom = createDomHarness()
  const { container, spacer } = dom.createChatTree({ sharedScrollport: true })
  dom.document.documentElement.append(container)
  const { registrations } = await loadClient({ document: dom.document, MutationObserver: dom.MutationObserver })
  const dispose = registrations[0].factory().apply()

  spacer.style.height = '320px'
  await flushMicrotasks()
  assert.equal(spacer.style.height, '')
  dispose()
})

test('0.4 preserves a spacer during input fold and only clears it once Chat follows the tail again', async () => {
  const dom = createDomHarness()
  const { container, root, column, spacer } = dom.createChatTree({ sharedScrollport: true, folding: true })
  dom.document.documentElement.append(container)
  const { registrations } = await loadClient({ document: dom.document, MutationObserver: dom.MutationObserver })
  const dispose = registrations[0].factory().apply()

  spacer.style.height = '240px'
  await flushMicrotasks()
  assert.equal(spacer.style.height, '240px')

  root.removeAttribute('data-chat-following-tail')
  column.removeAttribute('data-input-fold')
  await flushMicrotasks()
  assert.equal(spacer.style.height, '240px')

  root.setAttribute('data-chat-following-tail', '')
  await flushMicrotasks()
  assert.equal(spacer.style.height, '')
  dispose()
})

test('clears pre-existing spacer immediately on hot-enable', async () => {
  const dom = createDomHarness()
  const { root, spacer } = dom.createChatTree({ following: true, folding: false })
  spacer.style.height = '280px'
  dom.document.documentElement.append(root)

  const { registrations } = await loadClient({
    document: dom.document,
    MutationObserver: dom.MutationObserver,
  })
  const dispose = registrations[0].factory().apply()
  assert.equal(spacer.style.height, '')
  dispose()
})

test('tracks dynamically mounted chat trees, ignores zero heights, and cleans up removed subtrees', async () => {
  const dom = createDomHarness()
  const { registrations } = await loadClient({
    document: dom.document,
    MutationObserver: dom.MutationObserver,
  })
  const dispose = registrations[0].factory().apply()
  assert.equal(dom.activeObservers.size, 1)

  const { root, spacer } = dom.createChatTree({ following: true, folding: false })
  dom.document.documentElement.append(root)
  await flushMicrotasks()
  assert.equal(dom.activeObservers.size, 2)

  spacer.style.height = '0px'
  await flushMicrotasks()
  assert.equal(spacer.style.height, '0px')

  spacer.style.height = '180px'
  await flushMicrotasks()
  assert.equal(spacer.style.height, '')

  root.remove()
  await flushMicrotasks()
  assert.equal(dom.activeObservers.size, 1)
  dispose()
  assert.equal(dom.activeObservers.size, 0)
})

test('hot-disable disconnects all observers and restores native spacer behavior', async () => {
  const dom = createDomHarness()
  const { root, spacer } = dom.createChatTree({ following: true, folding: false })
  dom.document.documentElement.append(root)

  const { registrations } = await loadClient({
    document: dom.document,
    MutationObserver: dom.MutationObserver,
  })
  const dispose = registrations[0].factory().apply()
  assert.equal(dom.activeObservers.size, 2)

  dispose()
  assert.equal(dom.activeObservers.size, 0)

  spacer.style.height = '300px'
  await flushMicrotasks()
  assert.equal(spacer.style.height, '300px')
})

test('apply exits cleanly outside browser DOM environments', async () => {
  const { registrations } = await loadClient()
  const cleanup = registrations[0].factory().apply()
  assert.equal(cleanup, undefined)
})
