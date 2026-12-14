;(() => {
  const PLUGIN_ID = 'dsh-wait-reply'
  const SPACER_ATTR = 'data-chat-turn-spacer'
  const SPACER_SELECTOR = `[${SPACER_ATTR}]`
  const FLOW_ATTR = 'data-chat-flow'
  const FOLLOWING_ATTR = 'data-chat-following-tail'
  const FOLDING_ATTR = 'data-input-fold'
  const ROOT_SELECTOR = '[data-conversation-overscroll]'

  function findColumn(spacer) {
    const list = spacer?.parentElement
    if (!list) return null
    for (let child = list.firstElementChild; child !== null; child = child.nextElementSibling) {
      if (child !== spacer && child.hasAttribute(FLOW_ATTR)) return child
    }
    return null
  }

  function findRoot(spacer) {
    const list = spacer?.parentElement
    if (!list) return null
    if (typeof spacer.closest === 'function') {
      return spacer.closest(ROOT_SELECTOR) ?? list.parentElement
    }
    return list.parentElement
  }

  function clearIfEligible(spacer) {
    if (!spacer || !spacer.isConnected || !spacer.style) return
    const raw = spacer.style.height
    if (raw === '' || !(Number.parseFloat(raw) > 0)) return
    const root = findRoot(spacer)
    if (root === null || !root.hasAttribute(FOLLOWING_ATTR)) return
    const column = findColumn(spacer)
    if (column !== null && column.hasAttribute(FOLDING_ATTR)) return
    spacer.style.height = ''
  }

  const apply = () => {
    if (typeof document === 'undefined' || typeof MutationObserver === 'undefined') return
    const container = document.documentElement ?? document.body
    if (!container) return

    const tracked = new Map()

    const untrack = (spacer) => {
      const observer = tracked.get(spacer)
      if (!observer) return
      observer.disconnect()
      tracked.delete(spacer)
    }

    const track = (spacer) => {
      if (!spacer || tracked.has(spacer)) return
      const observer = new MutationObserver(() => {
        if (!spacer.isConnected) {
          untrack(spacer)
          return
        }
        clearIfEligible(spacer)
      })
      observer.observe(spacer, { attributes: true, attributeFilter: ['style'] })
      const column = findColumn(spacer)
      if (column !== null) {
        observer.observe(column, { attributes: true, attributeFilter: [FOLDING_ATTR] })
      }
      const root = findRoot(spacer)
      if (root !== null) {
        observer.observe(root, { attributes: true, attributeFilter: [FOLLOWING_ATTR] })
      }
      tracked.set(spacer, observer)
      clearIfEligible(spacer)
    }

    const scanNode = (node) => {
      if (!node || node.nodeType !== 1) return
      if (node.hasAttribute?.(SPACER_ATTR)) {
        track(node)
        return
      }
      if (typeof node.querySelectorAll !== 'function') return
      for (const spacer of node.querySelectorAll(SPACER_SELECTOR)) {
        track(spacer)
      }
    }

    const pruneDisconnected = () => {
      for (const spacer of [...tracked.keys()]) {
        if (!spacer.isConnected) untrack(spacer)
      }
    }

    scanNode(container)

    const treeObserver = new MutationObserver((mutations) => {
      let removed = false
      for (const mutation of mutations) {
        if (mutation.removedNodes && mutation.removedNodes.length > 0) removed = true
        if (!mutation.addedNodes) continue
        for (const node of mutation.addedNodes) scanNode(node)
      }
      if (removed) pruneDisconnected()
    })
    treeObserver.observe(container, { childList: true, subtree: true })

    return () => {
      treeObserver.disconnect()
      for (const observer of tracked.values()) observer.disconnect()
      tracked.clear()
    }
  }

  if (typeof window !== 'undefined' && window.__ModuleLoader__ && typeof window.__ModuleLoader__.load === 'function') {
    window.__ModuleLoader__.load({
      id: PLUGIN_ID,
      factory: () => {
        const exports = { name: PLUGIN_ID, apply }
        Object.defineProperty(exports, Symbol.toStringTag, { value: 'Module' })
        return exports
      },
    })
  }
})()
