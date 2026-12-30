;(() => {
  const PLUGIN_ID = 'dsh-wait-reply'
  const SPACER_ATTR = 'data-chat-turn-spacer'
  const SPACER_SELECTOR = `[${SPACER_ATTR}]`
  const FLOW_ATTR = 'data-chat-flow'
  const FOLLOWING_ATTR = 'data-chat-following-tail'
  const FOLDING_ATTR = 'data-input-fold'
  const REPO = 'melo7up/dsh-wait-reply'
  const DETAIL_SLOT = 'plugins.detail.actions'
  const SHA = /^[a-f\d]{40}$/i
  const OWN_PIN = /^(?:github:|(?:git\+)?https:\/\/github\.com\/|(?:git\+)?ssh:\/\/git@github\.com\/|git@github\.com:)melo7up\/dsh-wait-reply(?:\.git)?#[a-f\d]{40}$/i
  const strings = {
    zh: {
      check: '检查 GitHub 更新', checking: '正在检查 GitHub…', current: 'GitHub 没有更新的稳定版。',
      checkFailed: '没能完成 GitHub 检查。请稍后重试。', available: '发现 v{version}。',
      incompatible: 'v{version} 要求 DSH {range}，与当前版本不兼容。',
      unavailable: '当前连接不支持或没有权限安装 GitHub 更新。',
      pinRequired: '需要从本插件 GitHub 仓库的完整提交安装，才能在这里更新。',
      notice: '更新会短暂停用插件；安装失败时，DSH 会尝试恢复旧版。',
      close: '关闭', retry: '重试', confirm: '确认更新', applying: '正在更新到 v{version}…',
      updated: '已更新到 v{version}。', restart: '已安装 v{version}，重启 DSH 后生效。',
      restored: '更新失败，DSH 已恢复旧版。', restoreRestart: '更新失败，已重装旧版，重启 DSH 后生效。',
      restoreFailed: '更新失败，DSH 未能恢复旧版。请查看插件状态。',
      failed: '未能更新到 v{version}。请查看插件状态。',
      unknown: '未收到更新结果。请刷新插件列表确认状态。',
      sourceChanged: '当前版本或来源已改变，未执行更新。请重新检查。',
    },
    en: {
      check: 'Check GitHub updates', checking: 'Checking GitHub…', current: 'There is no newer stable version on GitHub.',
      checkFailed: 'Could not check GitHub. Try again later.', available: 'v{version} is available.',
      incompatible: 'v{version} requires DSH {range} and is not compatible with this version.',
      unavailable: 'This connection does not support or allow installing GitHub updates.',
      pinRequired: 'Install from a full commit of this plugin’s GitHub repository to update here.',
      notice: 'The plugin will briefly stop. DSH will try to restore the previous version if installation fails.',
      close: 'Close', retry: 'Retry', confirm: 'Confirm update', applying: 'Updating to v{version}…',
      updated: 'Updated to v{version}.', restart: 'Installed v{version}. Restart DSH to apply it.',
      restored: 'The update failed and DSH restored the previous version.', restoreRestart: 'The update failed. Restart DSH to apply the reinstalled version.',
      restoreFailed: 'The update failed and DSH could not restore the previous version. Check the plugin status.',
      failed: 'Could not update to v{version}. Check the plugin status.',
      unknown: 'No update result was received. Refresh the plugin list to verify the status.',
      sourceChanged: 'The installed version or source changed. Nothing was updated. Check again.',
    },
  }

  const updateStyles = `
    .dsh-wr-update-button { min-height:36px; padding:0 14px; border:1px solid var(--dsw-alias-border-l3); border-radius:var(--dsw-radius-md,8px); background:transparent; color:var(--dsw-alias-label-primary); font:inherit; cursor:pointer; }
    .dsh-wr-update-button:hover:not(:disabled) { background:var(--dsw-alias-interactive-bg-hover); }
    .dsh-wr-update-button:focus-visible { outline:var(--dsw-focus-ring-width,2px) solid var(--dsw-focus-ring-color,var(--dsw-alias-state-business-primary)); outline-offset:2px; }
    .dsh-wr-update-button:disabled { opacity:.55; cursor:not-allowed; }
    .dsh-wr-update-primary { background:var(--dsw-alias-button-primary-fill); color:var(--dsw-alias-label-primary-foreground); }
    .dsh-wr-update-primary:hover:not(:disabled) { background:var(--dsw-alias-button-primary-hover); }
    .dsh-wr-update-dialog { box-sizing:border-box; width:min(420px,calc(100% - 32px)); max-height:calc(100% - 32px); overflow:auto; overflow-wrap:anywhere; padding:20px; border:1px solid var(--dsw-alias-border-l3); border-radius:var(--dsw-radius-md,8px); background:var(--dsw-alias-bg-layer-2); color:var(--dsw-alias-label-primary); }
    .dsh-wr-update-dialog::backdrop { background:var(--dsw-alias-bg-mask-1); backdrop-filter:blur(3px); }
    .dsh-wr-update-dialog h3 { margin:0; }
    .dsh-wr-update-actions { display:flex; flex-wrap:wrap; gap:8px; justify-content:flex-end; margin-top:20px; }
  `

  async function pinnedSource(manager, installed) {
    const answer = await manager.listBundles({ names: [PLUGIN_ID] })
    if (!answer.ok) throw new Error('Cannot read the installed bundle')
    const bundle = answer.value.find(item => item.name === PLUGIN_ID)
    if (!bundle?.installed || bundle.version !== installed || bundle.update !== 'git') return
    if (typeof bundle.source === 'string' && OWN_PIN.test(bundle.source)) return bundle.source
  }

  async function installUpdate(manager, installed, { source, version, commit }) {
    try {
      if (!source || !SHA.test(commit) || await pinnedSource(manager, installed) !== source) return 'sourceChanged'
      const answer = await manager.updateBundle(PLUGIN_ID, version, { spec: `github:${REPO}#${commit}` })
      if (!answer.ok) return answer.error?.code === 'remote-access/denied' ? 'unavailable' : 'unknown'
      const { step, result, restore } = answer.value
      if (step === 'install' && result.application === 'applied') return 'updated'
      if (step === 'install' && result.application === 'restart-required') return 'restart'
      if (restore?.application === 'applied') return 'restored'
      if (restore?.application === 'restart-required') return 'restoreRestart'
      return restore ? 'restoreFailed' : 'failed'
    } catch {
      return 'unknown'
    }
  }

  // HMR may unmount this plugin while DSH installs its replacement. Keep only
  // this window's receipt so the remounted detail page still reports the result.
  function receiptStore() {
    const key = Symbol.for('melo7up.dsh-wait-reply.update-receipt')
    if (!window[key]) {
      let value = null
      const listeners = new Set()
      window[key] = {
        read: () => value,
        write(next) { value = next; for (const listener of listeners) listener() },
        subscribe(listener) { listeners.add(listener); return () => listeners.delete(listener) },
      }
    }
    return window[key]
  }

  function registerUpdateAction(ctx, React) {
    const h = React.createElement
    const slot = ctx.slots
    ctx.effect(() => ctx.locale.register(PLUGIN_ID, strings), 'dsh-wait-reply: update locale')
    slot.inject(DETAIL_SLOT, () => slot.register({ name: DETAIL_SLOT, id: `${PLUGIN_ID}/github-update`, locale: PLUGIN_ID }, props => {
      const { subject } = props
      if (subject?.kind !== 'bundle' || subject.pkg.name !== PLUGIN_ID || !subject.pkg.installed || !subject.pkg.version) return null
      return h(UpdateAction, { ...props, installed: subject.pkg.version, key: subject.pkg.version })
    }))

    function UpdateAction({ installed, t, useRemoteAccess = () => false }) {
      const mayRead = useRemoteAccess('pluginManager/listBundles')
      const mayUpdate = useRemoteAccess('pluginManager/updateBundle')
      const manager = ctx.get('remote:pluginManager')
      const canUpdate = mayRead && mayUpdate && typeof manager?.listBundles === 'function' && typeof manager?.updateBundle === 'function'
      const store = receiptStore()
      const receipt = React.useSyncExternalStore(store.subscribe, store.read)
      const [check, setCheck] = React.useState({ status: 'checking' })
      const dialog = React.useRef(null)
      const request = React.useRef(null)
      const title = React.useId()
      React.useEffect(() => () => request.current?.abort(), [])

      async function startCheck() {
        if (store.read()?.status === 'applying') return
        store.write(null)
        request.current?.abort()
        const controller = new AbortController()
        request.current = controller
        if (!dialog.current.open) dialog.current.showModal()
        setCheck({ status: 'checking' })
        try {
          const response = await fetch('/api/dsh-wait-reply/github-update', { cache: 'no-store', signal: controller.signal })
          if (!response.ok) throw new Error('GitHub check failed')
          const report = await response.json()
          if (report?.installed !== installed || !['current', 'available', 'incompatible'].includes(report.status)) throw new Error('Invalid or stale GitHub response')
          if (report.status === 'available' && (typeof report.commit !== 'string' || !SHA.test(report.commit) || !/^\d+\.\d+\.\d+$/.test(report.version))) throw new Error('Invalid GitHub candidate')
          const source = report.status === 'available' && canUpdate ? await pinnedSource(manager, installed) : undefined
          if (!controller.signal.aborted) setCheck({ ...report, source })
        } catch {
          if (!controller.signal.aborted) setCheck({ status: 'checkFailed' })
        }
      }

      async function confirm() {
        if (store.read() !== null || !canUpdate || check.status !== 'available' || !check.source) return
        const { version } = check
        store.write({ status: 'applying', version })
        const status = await installUpdate(manager, installed, check)
        store.write({ status, version })
      }

      const applying = receipt?.status === 'applying'
      const message = receipt ? t(receipt.status, { version: receipt.version }) : ''
      const button = (key, props = {}) => h('button', { type: 'button', className: 'dsh-wr-update-button', ...props }, t(key))
      return h(React.Fragment, null,
        h('style', null, updateStyles),
        h('button', { type: 'button', className: 'dsh-wr-update-button', onClick: startCheck, disabled: applying, 'aria-haspopup': 'dialog' }, applying ? message : t('check')),
        h('span', { role: 'status' }, receipt && !applying ? message : ''),
        h('dialog', { ref: dialog, 'aria-labelledby': title, className: 'dsh-wr-update-dialog', onClose: () => request.current?.abort() },
          h('h3', { id: title }, t('check')),
          h('p', null, `${REPO} · v${installed}`),
          h('div', { role: 'status' }, receipt ? message
            : check.status === 'available' ? h(React.Fragment, null,
              h('p', null, t('available', check)), h('p', null, h('code', null, check.commit)),
              h('p', null, t(!canUpdate ? 'unavailable' : check.source ? 'notice' : 'pinRequired')))
              : t(check.status, check)),
          h('div', { className: 'dsh-wr-update-actions' },
            button('close', { onClick: () => dialog.current.close(), autoFocus: true }),
            ((!receipt && check.status === 'checkFailed') || receipt?.status === 'sourceChanged') && button('retry', { onClick: startCheck }),
            !receipt && canUpdate && check.status === 'available' && check.source && button('confirm', {
              onClick: confirm, className: 'dsh-wr-update-button dsh-wr-update-primary',
            }))))
    }
  }

  function findColumn(spacer) {
    const list = spacer?.parentElement
    if (!list) return null
    for (let child = list.firstElementChild; child !== null; child = child.nextElementSibling) {
      if (child !== spacer && child.hasAttribute(FLOW_ATTR)) return child
    }
    return null
  }

  function findRoot(spacer) {
    // Chat root > list > spacer. DSH 0.4 moved overscroll to a shared outer scrollport.
    return spacer?.parentElement?.parentElement ?? null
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
      factory: (require) => {
        const exports = { name: PLUGIN_ID, apply: (ctx) => {
          if (typeof require === 'function') {
            ctx?.inject?.(['slots', 'locale'], (scope) => registerUpdateAction(scope, require('react')))
          }
          return apply()
        } }
        Object.defineProperty(exports, Symbol.toStringTag, { value: 'Module' })
        return exports
      },
    })
  }
})()
