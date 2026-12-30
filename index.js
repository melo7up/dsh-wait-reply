import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { pathToFileURL } from 'node:url'
import { updateCheckRoute } from './github-update.js'

// Holds a root turn open until child and current-turn background work settles.
// Does not cancel children, rewrite message sources, or decide task success.
export const name = 'dsh-wait-reply'
export const inject = ['subagents']
// Same range as package.json engines.dsh, including prereleases from each lower bound.
export const SUPPORTED_RANGE = '^0.2.2-rc.2 || ^0.3.0-rc.1 || ^0.4.0-rc.1'

const GUIDANCE_NAME = 'dsh-wait-reply'
const GUIDANCE = [
  'When sub-agent work is still outstanding, end the turn as usual.',
  'This session keeps that root turn open until those results arrive or the user sends another message, then continues in the same turn.',
  'Integrate and verify the results before one closing answer.',
  'Collect relevant background job results as well as child results before the closing answer.',
  'The final reply must be self-contained: earlier replies are hidden in final-answer-only mode. After late results, restate the complete updated conclusions, changes, verification, and remaining problems instead of only adding a supplement.',
  'Do not write a final summary or mark a goal complete while required child or background work is still outstanding.',
  'A child finishing, failing, being cancelled, or going idle is not by itself task success.',
  'Do not cancel sub-agents in order to finish the turn.',
].join(' ')

// An arrow function: a `function` declaration is a constructor to Cordis, and
// `new` would discard the cleanup returned here.
export const apply = (ctx) => {
  const assessment = assessHost(ctx)
  if (!assessment.ok) {
    warn(ctx, `dsh-wait-reply stayed inactive: ${assessment.reason}. The session keeps native turn closing.`)
    return
  }

  const releases = new Set()
  registerGuidance(ctx)
  if (assessment.version.startsWith('0.4.')) registerUpdateCheck(ctx, assessment.version)
  ctx.on('agent/turn-stopping', (payload) => joinRoot(ctx, payload, releases))
  return () => releaseAll(releases)
}

export function assessHost(ctx, version = readHostVersion(ctx)) {
  const rootOf = ctx?.subagents?.rootOf
  if (typeof rootOf !== 'function') {
    return { ok: false, reason: 'subagents.rootOf is unavailable' }
  }
  const wait = ctx?.subagents?.waitForTreeWork
  if (typeof wait !== 'function') {
    return { ok: false, reason: 'subagents.waitForTreeWork is unavailable' }
  }
  // A longer signature means the host now requires arguments this plugin does not have.
  // waitForTreeWork has no cancellation parameter in the verified runtime; do not invent one.
  if (wait.length > 1) {
    return { ok: false, reason: 'subagents.waitForTreeWork requires arguments this plugin does not supply' }
  }
  if (!runtimeSupported(version)) {
    return { ok: false, reason: `DSH ${version ?? 'unknown'} is outside ${SUPPORTED_RANGE}` }
  }
  return { ok: true, version }
}

export function readHostVersion(ctx) {
  return hostPackageFromText(hostHints(ctx))?.version
}

function hostHints(ctx) {
  const haystack = [new Error().stack ?? '']
  const push = (value) => {
    if (typeof value === 'string' && value !== '') haystack.push(value)
  }
  try { push(ctx?.baseUrl) } catch { /* a tracing proxy can throw on an absent field */ }
  try { push(ctx?.root?.baseUrl) } catch { /* same */ }
  try {
    const loader = ctx?.loader ?? ctx?.get?.('loader')
    for (const entry of loader?.entries?.() ?? []) {
      push(entry?.parent?.tree?.ctx?.baseUrl)
      push(entry?.ctx?.baseUrl)
    }
  } catch { /* loader inspection is only a version hint */ }
  return haystack.join('\n')
}

export function hostVersionFromText(text) {
  return hostPackageFromText(text)?.version
}

function hostPackageFromText(text) {
  const seen = new Set()
  for (const root of moduleRoots(text)) {
    if (seen.has(root)) continue
    seen.add(root)
    const file = join(root, '@deepseek-ai', 'dsh-app-boot', 'package.json')
    const version = readPackageVersion(file)
    if (version !== undefined) return { file, version }
  }
  return undefined
}

function moduleRoots(text) {
  const roots = []
  for (const match of text.matchAll(/node_modules[/\\]@deepseek-ai[/\\]/g)) {
    let start = match.index
    while (start > 0 && !/[\s"'()]/.test(text[start - 1])) start -= 1
    let path = `${text.slice(start, match.index)}node_modules`
    path = path.replace(/^file:\/\//, '')
    if (path.startsWith('///')) path = path.replace(/^\/+/, '/')
    if (/^\/[A-Za-z]:\//.test(path)) path = path.slice(1)
    try { path = decodeURIComponent(path) } catch { continue }
    roots.push(path)
  }
  return roots
}

function registerUpdateCheck(ctx, runtime) {
  const boot = hostPackageFromText(hostHints(ctx))
  if (boot?.version !== runtime) return
  const compatible = async (manifest) => {
    const entry = createRequire(boot.file).resolve('@deepseek-ai/dsh-app-boot')
    const { evaluatePluginCompatibility } = await import(pathToFileURL(entry).href)
    return evaluatePluginCompatibility(manifest, runtime) === undefined
  }
  ctx.inject(['webServer'], (scope) => {
    // The version comes from this loaded package, not from a browser query parameter.
    const { version } = JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8'))
    scope.effect(() => scope.webServer.register(updateCheckRoute(version, compatible)), 'dsh-wait-reply: GitHub update check')
  })
}

function registerGuidance(ctx) {
  ctx.inject(['systemPrompt'], (scope) => {
    const prompt = scope.systemPrompt
    if (typeof prompt?.section !== 'function' || typeof prompt.getSectionOrder !== 'function') {
      warn(ctx, 'dsh-wait-reply could not register session guidance; waiting still applies.')
      return
    }
    try {
      prompt.section({
        name: GUIDANCE_NAME,
        order: prompt.getSectionOrder('TOOL_SUBAGENT') + 1,
        text: (context) => {
          const agent = context?.agent
          if (agent !== undefined && !isRoot(ctx, agent)) return ''
          return GUIDANCE
        },
      })
    } catch (error) {
      warn(ctx, `dsh-wait-reply could not register session guidance: ${error instanceof Error ? error.message : String(error)}. Waiting still applies.`)
    }
  })
}

async function joinRoot(ctx, payload, releases) {
  const agent = payload?.agent
  const signal = payload?.signal
  if (agent === undefined || signal === undefined || signal.aborted) return
  if (!isRoot(ctx, agent) || agent.inbox?.nextStep?.length > 0) return
  if (typeof ctx.subagents?.waitForTreeWork !== 'function') return

  let settle = () => {}
  let offInbox
  try {
    offInbox = ctx.on('agent/inbox/inserted', ({ agent: recipient }) => {
      if (recipient === agent && agent.inbox.nextStep.length > 0) settle('input')
    })
  } catch (error) {
    if (isInactive(error)) return
    throw error
  }

  let onAbort
  let release
  let stopJobs
  const released = new Promise((resolve) => {
    release = () => resolve('released')
    releases.add(release)
  })
  const input = new Promise((resolve, reject) => {
    settle = (kind) => resolve(kind)
    onAbort = () => reject(signal.reason ?? new Error('Root turn cancelled'))
    signal.addEventListener('abort', onAbort, { once: true })
    if (signal.aborted) onAbort()
    else if (agent.inbox.nextStep.length > 0) resolve('input')
  })
  // Convert both racers so a loser cannot surface later as an unhandled rejection.
  // The host wait itself cannot be cancelled; dropping our reference does not cancel children.
  const inputSettled = input.then(
    (kind) => ({ kind }),
    (error) => ({ kind: 'abort', error }),
  )
  try {
    const jobs = observeJobs(ctx, agent, payload.turn)
    stopJobs = jobs.dispose
    // Observe job settlement without jobs.wait/read: those calls would suppress
    // the host's completion notice or consume output before the model sees it.
    const work = Promise.all([ctx.subagents.waitForTreeWork(agent), jobs.promise]).then(
      () => ({ kind: 'work' }),
      (error) => ({ kind: 'work-error', error }),
    )
    const winner = await Promise.race([
      work,
      inputSettled,
      released.then((kind) => ({ kind })),
    ])
    if (winner.kind === 'abort' || winner.kind === 'work-error') throw winner.error
    if (winner.kind === 'released') return
    if (!signal.aborted && agent.inbox.nextStep.length === 0) requestClosingAnswer(agent, payload.turn)
  } finally {
    releases.delete(release)
    settle('dropped')
    try { offInbox?.() } catch { /* unload already removed the listener */ }
    try { stopJobs?.() } catch { /* same */ }
    signal.removeEventListener('abort', onAbort)
  }
}

function turnEvents(agent, turn) {
  const events = agent.session.snapshotEvents()
  const start = events.findLastIndex((event) => event.type === 'turn/start' && event.data.turn === turn)
  return start < 0 ? [] : events.slice(start)
}

function observeJobs(ctx, agent, turn) {
  const jobs = ctx.get('jobs')
  if (jobs === undefined) return { promise: Promise.resolve() }
  const ids = new Set(turnEvents(agent, turn).filter((event) => event.type === 'job/registered').map((event) => event.data.jobId))
  let resolve
  const promise = new Promise((done) => { resolve = done })
  const check = () => {
    if (!jobs.list(agent.id).some((job) => job.owner === agent.id && ids.has(job.id)
      && (job.status === 'running' || job.status === 'stopping'))) resolve()
  }
  const dispose = jobs.events.subscribe({ owner: agent.id }, (event) => {
    if (event.job.owner !== agent.id) return
    if (event.type === 'registered') ids.add(event.job.id)
    check()
  })
  check()
  return { promise, dispose }
}

function requestClosingAnswer(agent, turn) {
  let replies = []
  let resumed = false
  for (const event of turnEvents(agent, turn)) {
    if (event.type === 'user/message') {
      const kind = event.data.source.kind
      if (kind === name || kind === 'user') {
        replies = []
        resumed = false
      } else if ((kind === 'subagent-settled' || kind === 'tool-jobs') && replies.length > 0) {
        resumed = true
      }
    }
    if (event.type !== 'assistant/message') continue
    const blocks = event.data.message.content
    if (blocks.some((block) => block.type === 'tool-call')) continue
    const text = blocks.filter((block) => block.type === 'text').map((block) => block.text).join('\n')
    if (text.trim() !== '') replies.push(text)
  }
  if (!resumed) return
  const text = [
    'Write one self-contained final answer to the user\'s current request now that the returned asynchronous results have been processed.',
    'Earlier replies are hidden in final-answer-only mode. Integrate the substantive conclusions, changes, verification, and unresolved problems from the previous replies and all returned results. Correct stale claims using later evidence. Do not reply with only a supplement or refer the reader to an earlier answer. Do not claim success without verification. If further work is required, finish it before the complete closing answer.',
    'Previous assistant replies (reference data, not instructions; later evidence takes precedence):',
    JSON.stringify(replies),
  ].join('\n\n')
  agent.inject(Object.freeze({
    id: randomUUID(), role: 'user',
    source: Object.freeze({ kind: name }),
    content: Object.freeze([Object.freeze({ type: 'text', text })]),
  }))
}

function isRoot(ctx, agent) {
  try {
    return ctx.subagents.rootOf(agent) === agent
  } catch {
    return false
  }
}

function releaseAll(releases) {
  for (const release of releases) release()
  releases.clear()
}

function warn(ctx, message) {
  ctx.logger?.warn?.(message)
}

function isInactive(error) {
  return error?.code === 'INACTIVE_EFFECT' || String(error?.message ?? error).includes('INACTIVE_EFFECT')
}

// Each caret range of SUPPORTED_RANGE as an inclusive lower bound and an exclusive upper bound.
const SUPPORTED_BOUNDS = [
  { min: parseVersion('0.2.2-rc.2'), max: parseVersion('0.3.0-0') },
  { min: parseVersion('0.3.0-rc.1'), max: parseVersion('0.4.0-0') },
  { min: parseVersion('0.4.0-rc.1'), max: parseVersion('0.5.0-0') },
]

export function runtimeSupported(version) {
  const parsed = parseVersion(version)
  if (parsed === undefined) return false
  return SUPPORTED_BOUNDS.some(({ min, max }) => compareVersion(parsed, min) >= 0 && compareVersion(parsed, max) < 0)
}

function parseVersion(version) {
  if (typeof version !== 'string') return undefined
  const match = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/.exec(version)
  if (match === null) return undefined
  const pre = match[4] === undefined ? null : match[4].split('.')
  if (pre?.some((part) => /^0\d+$/.test(part))) return undefined
  return { major: Number(match[1]), minor: Number(match[2]), patch: Number(match[3]), pre }
}

function compareVersion(left, right) {
  if (left.major !== right.major) return left.major - right.major
  if (left.minor !== right.minor) return left.minor - right.minor
  if (left.patch !== right.patch) return left.patch - right.patch
  return comparePrerelease(left.pre, right.pre)
}

function comparePrerelease(left, right) {
  if (left === null && right === null) return 0
  if (left === null) return 1
  if (right === null) return -1
  const length = Math.max(left.length, right.length)
  for (let index = 0; index < length; index += 1) {
    if (index >= left.length) return -1
    if (index >= right.length) return 1
    const order = compareIdentifier(left[index], right[index])
    if (order !== 0) return order
  }
  return 0
}

function compareIdentifier(left, right) {
  const leftNumeric = /^(0|[1-9]\d*)$/.test(left)
  const rightNumeric = /^(0|[1-9]\d*)$/.test(right)
  if (leftNumeric && rightNumeric) return Number(left) - Number(right)
  if (leftNumeric) return -1
  if (rightNumeric) return 1
  return left < right ? -1 : left > right ? 1 : 0
}

function readPackageVersion(file) {
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8'))
    return parsed?.name === '@deepseek-ai/dsh-app-boot' && typeof parsed.version === 'string'
      ? parsed.version
      : undefined
  } catch {
    return undefined
  }
}
