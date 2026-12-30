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
