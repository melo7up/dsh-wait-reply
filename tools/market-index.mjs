import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

export const INDEX_REPO_SSH = 'git@github.com:melo7up/dsh-wait-reply.git'
export const INDEX_BRANCH = 'dsh-index'
export const INDEX_SOURCE_URL = 'git+https://github.com/melo7up/dsh-wait-reply.git?ref=dsh-index'

export const PLUGINS = [
  {
    name: 'dsh-wait-reply',
    repoUrl: 'https://github.com/melo7up/dsh-wait-reply',
    cloneUrl: 'https://github.com/melo7up/dsh-wait-reply.git',
    author: 'melo7up',
  },
  {
    name: 'dsh-token-usage-stats',
    repoUrl: 'https://github.com/melo7up/dsh-token-usage-stats',
    cloneUrl: 'https://github.com/melo7up/dsh-token-usage-stats.git',
    author: 'melo7up',
  },
]

const SEMVER_RE = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?$/
const COMMIT_RE = /^[0-9a-f]{40}$/
const DATA_ICON_RE = /^data:(?:image\/svg\+xml|image\/png|image\/jpeg|image\/webp);base64,([A-Za-z0-9+/]*={0,2})$/
const PACKAGE_NAME_RE = /^(?:@[a-z0-9][a-z0-9._~-]*\/)?[a-z0-9][a-z0-9._~-]*$/
const MAX_INLINE_ICON_BYTES = 32 * 1024
const MAX_PUBLISH_TIMESTAMP = 1e11

/**
 * Parse a strict SemVer version (without build metadata).
 * @param {string} version
 */
export function parseSemver(version) {
  if (typeof version !== 'string') return null
  const match = SEMVER_RE.exec(version)
  if (!match) return null
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
    pre: match[4] ? match[4].split('.') : [],
  }
}

function compareIdentifiers(a, b) {
  const aNum = /^\d+$/.test(a)
  const bNum = /^\d+$/.test(b)
  if (aNum && bNum) return Number(a) - Number(b)
  if (aNum) return -1
  if (bNum) return 1
  return a < b ? -1 : a > b ? 1 : 0
}

/**
 * Compare two SemVer strings in ascending order.
 * @param {string} a
 * @param {string} b
 */
export function compareSemver(a, b) {
  const pa = parseSemver(a)
  const pb = parseSemver(b)
  if (!pa || !pb) throw new Error(`Cannot compare invalid SemVer: "${a}" vs "${b}"`)
  if (pa.major !== pb.major) return pa.major - pb.major
  if (pa.minor !== pb.minor) return pa.minor - pb.minor
  if (pa.patch !== pb.patch) return pa.patch - pb.patch
  if (pa.pre.length === 0 && pb.pre.length === 0) return 0
  if (pa.pre.length === 0) return 1
  if (pb.pre.length === 0) return -1
  const len = Math.max(pa.pre.length, pb.pre.length)
  for (let i = 0; i < len; i++) {
    if (i >= pa.pre.length) return -1
    if (i >= pb.pre.length) return 1
    const diff = compareIdentifiers(pa.pre[i], pb.pre[i])
    if (diff !== 0) return diff
  }
  return 0
}

function git(repoDir, args, { capture = true, env } = {}) {
  return execFileSync('git', args, {
    cwd: repoDir,
    encoding: 'utf8',
    stdio: capture ? ['ignore', 'pipe', 'pipe'] : 'inherit',
    ...(env ? { env: { ...process.env, ...env } } : {}),
  })
}

function gitBuffer(repoDir, args) {
  return execFileSync('git', args, {
    cwd: repoDir,
    stdio: ['ignore', 'pipe', 'pipe'],
  })
}

function gitObjectExists(repoDir, revPath) {
  try {
    execFileSync('git', ['cat-file', '-e', revPath], {
      cwd: repoDir,
      stdio: 'ignore',
    })
    return true
  } catch {
    return false
  }
}

function readGitJson(repoDir, commit, filePath) {
  const normalized = filePath.replace(/^\.\//, '')
  if (!gitObjectExists(repoDir, `${commit}:${normalized}`)) return null
  try {
    return JSON.parse(git(repoDir, ['show', `${commit}:${normalized}`]))
  } catch {
    return null
  }
}

function resolveEntryPath(pkg) {
  if (typeof pkg.main === 'string' && pkg.main.trim()) {
    return pkg.main.trim().replace(/^\.\//, '')
  }
  const dot = pkg.exports?.['.']
  if (typeof dot === 'string' && dot.trim()) {
    return dot.trim().replace(/^\.\//, '')
  }
  if (dot && typeof dot === 'object' && typeof dot.default === 'string' && dot.default.trim()) {
    return dot.default.trim().replace(/^\.\//, '')
  }
  return null
}

function resolveCandidateCommits(repoDir) {
  const candidates = []
  for (const ref of ['HEAD', 'refs/heads/main']) {
    try {
      const sha = git(repoDir, ['rev-parse', '--verify', `${ref}^{commit}`]).trim().toLowerCase()
      if (COMMIT_RE.test(sha)) {
        candidates.push({ sha, priority: 2 })
        break
      }
    } catch {
      // try next ref
    }
  }
  let tagList = ''
  try {
    tagList = git(repoDir, ['tag', '-l', 'v*']).trim()
  } catch {
    tagList = ''
  }
  if (tagList) {
    for (const tag of tagList.split('\n').map((s) => s.trim()).filter(Boolean)) {
      try {
        const sha = git(repoDir, ['rev-list', '-n', '1', `refs/tags/${tag}`]).trim().toLowerCase()
        if (COMMIT_RE.test(sha)) {
          candidates.push({ sha, priority: 1, tag })
        }
      } catch {
        // skip unreadable tag
      }
    }
  }
  return candidates
}

function readLocalizedMeta(repoDir, commit, fallbackPkg) {
  const enLocale = readGitJson(repoDir, commit, 'locale/en.json')
  const zhLocale = readGitJson(repoDir, commit, 'locale/zh.json')
  const enTitle = typeof enLocale?.meta?.title === 'string' && enLocale.meta.title.trim() ? enLocale.meta.title.trim() : fallbackPkg.name
  const zhTitle = typeof zhLocale?.meta?.title === 'string' && zhLocale.meta.title.trim() ? zhLocale.meta.title.trim() : undefined
  const enDesc = typeof enLocale?.meta?.description === 'string' && enLocale.meta.description.trim()
    ? enLocale.meta.description.trim()
    : (typeof fallbackPkg.description === 'string' && fallbackPkg.description.trim() ? fallbackPkg.description.trim() : undefined)
  const zhDesc = typeof zhLocale?.meta?.description === 'string' && zhLocale.meta.description.trim()
    ? zhLocale.meta.description.trim()
    : undefined

  return {
    title: zhTitle ? { en: enTitle, zh: zhTitle } : { en: enTitle },
    ...(enDesc ? { description: zhDesc ? { en: enDesc, zh: zhDesc } : { en: enDesc } } : {}),
  }
}

function readInlineIcon(repoDir, commit) {
  if (!gitObjectExists(repoDir, `${commit}:icon.svg`)) return undefined
  const raw = gitBuffer(repoDir, ['show', `${commit}:icon.svg`])
  if (raw.length === 0 || raw.length > MAX_INLINE_ICON_BYTES) return undefined
  return `data:image/svg+xml;base64,${raw.toString('base64')}`
}

/**
 * Collect one plugin's format-1 market index entry from a local git repository or bare clone.
 * @param {string} repoDir
 * @param {{ name: string, repoUrl: string, author: string }} pluginSpec
 */
export function collectRepoPluginEntry(repoDir, pluginSpec) {
  const candidates = resolveCandidateCommits(repoDir)
  const byVersion = new Map()

  for (const candidate of candidates) {
    const pkg = readGitJson(repoDir, candidate.sha, 'package.json')
    if (!pkg || pkg.name !== pluginSpec.name) continue
    if (!parseSemver(pkg.version)) continue

    const patchPath = typeof pkg.dsh?.bundle?.patch === 'string' ? pkg.dsh.bundle.patch.trim().replace(/^\.\//, '') : ''
    if (!patchPath || !gitObjectExists(repoDir, `${candidate.sha}:${patchPath}`)) continue

    const entryPath = resolveEntryPath(pkg)
    if (!entryPath || !gitObjectExists(repoDir, `${candidate.sha}:${entryPath}`)) continue

    const tsText = git(repoDir, ['show', '-s', '--format=%ct', candidate.sha]).trim()
    const publishTimestamp = Number(tsText)
    if (!Number.isInteger(publishTimestamp) || publishTimestamp < 0 || publishTimestamp >= MAX_PUBLISH_TIMESTAMP) continue

    const existing = byVersion.get(pkg.version)
    const isExactTag = candidate.tag === `v${pkg.version}`
    const rank = candidate.priority + (isExactTag ? 2 : 0)
    if (existing && existing.rank >= rank) continue

    const dshRange = typeof pkg.engines?.dsh === 'string' && pkg.engines.dsh.trim() && !pkg.engines.dsh.startsWith('workspace:')
      ? pkg.engines.dsh.trim()
      : undefined

    byVersion.set(pkg.version, {
      rank,
      pkg,
      commit: candidate.sha,
      entry: {
        version: pkg.version,
        publishTimestamp,
        source: {
          type: 'git',
          url: pluginSpec.repoUrl,
          commit: candidate.sha,
        },
        ...(dshRange ? { engines: { dsh: dshRange } } : {}),
      },
    })
  }

  const ordered = [...byVersion.values()].sort((a, b) => compareSemver(b.entry.version, a.entry.version))
  if (ordered.length === 0) {
    throw new Error(`No valid DSH bundle commits found for ${pluginSpec.name} in ${repoDir}`)
  }

  const latest = ordered[0]
  const meta = readLocalizedMeta(repoDir, latest.commit, latest.pkg)
  const icon = readInlineIcon(repoDir, latest.commit)
  const keywords = Array.isArray(latest.pkg.keywords)
    ? latest.pkg.keywords.filter((item) => typeof item === 'string' && item.trim() !== '')
    : []

  return {
    name: pluginSpec.name,
    ...meta,
    ...(icon ? { icon } : {}),
    author: pluginSpec.author,
    homepage: `${pluginSpec.repoUrl}#readme`,
    repository: { url: pluginSpec.repoUrl },
    ...(keywords.length > 0 ? { metadata: { keywords } } : {}),
    versions: ordered.map((item) => item.entry),
  }
}

function assertLocalizedText(value, path) {
  if (typeof value === 'string') {
    if (!value.trim()) throw new Error(`${path} must be a non-empty string`)
    return
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(`${path} must be a string or LocalizedText object`)
  }
  if (typeof value.en !== 'string' || !value.en.trim()) {
    throw new Error(`${path} must contain a non-empty "en" string`)
  }
}

/**
 * Validate a format-1 DSH plugin market index against the host parser's rules.
 * @param {any} index
 */
export function validateMarketIndex(index) {
  if (!index || typeof index !== 'object' || Array.isArray(index)) {
    throw new Error('$ must be an object')
  }
  if (index.format !== 1) throw new Error('$.format must be 1')
  assertLocalizedText(index.title, '$.title')
  if (index.description !== undefined) assertLocalizedText(index.description, '$.description')
  if (!Array.isArray(index.plugins)) throw new Error('$.plugins must be an array')

  const seenNames = new Set()
  for (let i = 0; i < index.plugins.length; i++) {
    const p = index.plugins[i]
    const at = `$.plugins[${i}]`
    if (!p || typeof p !== 'object') throw new Error(`${at} must be an object`)
    if (typeof p.name !== 'string' || !PACKAGE_NAME_RE.test(p.name)) {
      throw new Error(`${at}.name must be a valid npm package name`)
    }
    if (seenNames.has(p.name)) throw new Error(`${at}.name duplicates ${p.name}`)
    seenNames.add(p.name)

    if (p.title !== undefined) assertLocalizedText(p.title, `${at}.title`)
    if (p.description !== undefined) assertLocalizedText(p.description, `${at}.description`)

    if (p.icon !== undefined) {
      if (typeof p.icon !== 'string') throw new Error(`${at}.icon must be a string`)
      if (p.icon.startsWith('data:')) {
        const match = DATA_ICON_RE.exec(p.icon)
        if (!match || !match[1]) throw new Error(`${at}.icon must be a valid base64 data image URL`)
        const payload = match[1]
        const bytes = payload.length / 4 * 3 - (payload.endsWith('==') ? 2 : payload.endsWith('=') ? 1 : 0)
        if (bytes > MAX_INLINE_ICON_BYTES) throw new Error(`${at}.icon exceeds 32 KiB`)
      } else {
        let parsed
        try {
          parsed = new URL(p.icon)
        } catch {
          throw new Error(`${at}.icon in a Git index must be an absolute HTTPS or inline data URL`)
        }
        if (parsed.protocol !== 'https:') throw new Error(`${at}.icon must use https:`)
      }
    }

    if (p.repository !== undefined) {
      const repoUrl = new URL(p.repository.url)
      if (repoUrl.protocol !== 'https:' && repoUrl.protocol !== 'http:') {
        throw new Error(`${at}.repository.url must use http(s):`)
      }
      if (repoUrl.search || repoUrl.hash || repoUrl.username || repoUrl.password) {
        throw new Error(`${at}.repository.url must not contain credentials, query, or fragment`)
      }
    }

    if (!Array.isArray(p.versions) || p.versions.length === 0) {
      throw new Error(`${at}.versions must be a non-empty array`)
    }
    const seenVersions = new Set()
    for (let j = 0; j < p.versions.length; j++) {
      const v = p.versions[j]
      const vat = `${at}.versions[${j}]`
      if (!parseSemver(v?.version)) throw new Error(`${vat}.version must be an exact SemVer version`)
      if (seenVersions.has(v.version)) throw new Error(`${vat}.version duplicates ${v.version}`)
      seenVersions.add(v.version)
      if (!Number.isInteger(v.publishTimestamp) || v.publishTimestamp < 0 || v.publishTimestamp >= MAX_PUBLISH_TIMESTAMP) {
        throw new Error(`${vat}.publishTimestamp must be Unix seconds`)
      }
      if (v.source?.type !== 'git') throw new Error(`${vat}.source.type must be "git"`)
      if (typeof v.source.commit !== 'string' || !COMMIT_RE.test(v.source.commit)) {
        throw new Error(`${vat}.source.commit must be a lowercase 40-hex-digit SHA`)
      }
      const srcUrl = new URL(v.source.url)
      if (srcUrl.protocol !== 'https:' || srcUrl.href !== v.source.url || srcUrl.search || srcUrl.hash) {
        throw new Error(`${vat}.source.url must be a canonical https URL`)
      }
    }
  }
  return index
}

/**
 * Build the combined format-1 market index across all tracked plugins.
 * @param {{ localRepos?: Record<string, string> }} [options]
 */
export function buildMarketIndex({ localRepos = {} } = {}) {
  const plugins = []
  for (const spec of PLUGINS) {
    const localPath = localRepos[spec.name]
    if (localPath) {
      plugins.push(collectRepoPluginEntry(localPath, spec))
      continue
    }
    const tempDir = mkdtempSync(join(tmpdir(), `dsh-index-${spec.name}-`))
    try {
      const bareDir = join(tempDir, 'repo.git')
      execFileSync('git', ['clone', '--bare', spec.cloneUrl, bareDir], {
        stdio: ['ignore', 'pipe', 'pipe'],
      })
      plugins.push(collectRepoPluginEntry(bareDir, spec))
    } finally {
      rmSync(tempDir, { recursive: true, force: true })
    }
  }

  const index = {
    format: 1,
    title: {
      en: 'melo7up DSH Plugins',
      zh: 'melo7up 的 DSH 插件',
    },
    description: {
      en: 'Self-maintained DeepSeek Harness plugins by melo7up.',
      zh: 'melo7up 自维护的 DeepSeek Harness 插件索引。',
    },
    plugins,
  }
  return validateMarketIndex(index)
}

function redactError(message) {
  return String(message).replace(/https:\/\/[^@\s/]+@/g, 'https://***@')
}

/**
 * Publish the validated index.json to an orphan branch without modifying the main branch.
 * @param {any} index
 * @param {{ remoteUrl?: string, branch?: string, authorName?: string, authorEmail?: string }} [options]
 */
export function publishMarketIndex(index, {
  remoteUrl = INDEX_REPO_SSH,
  branch = INDEX_BRANCH,
  authorName,
  authorEmail,
} = {}) {
  validateMarketIndex(index)
  const tempDir = mkdtempSync(join(tmpdir(), 'dsh-index-publish-'))
  try {
    let branchExists = false
    try {
      const out = execFileSync('git', ['ls-remote', '--heads', remoteUrl, `refs/heads/${branch}`], {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
      }).trim()
      branchExists = out.length > 0
    } catch (error) {
      throw new Error(`Failed to query index branch "${branch}": ${redactError(error instanceof Error ? error.message : error)}`)
    }

    const workDir = join(tempDir, 'work')
    if (branchExists) {
      try {
        execFileSync('git', ['clone', '--depth', '1', '--branch', branch, remoteUrl, workDir], {
          stdio: ['ignore', 'pipe', 'pipe'],
        })
      } catch (error) {
        throw new Error(`Failed to clone index branch "${branch}": ${redactError(error instanceof Error ? error.message : error)}`)
      }
    } else {
      execFileSync('git', ['init', workDir], { stdio: ['ignore', 'pipe', 'pipe'] })
      git(workDir, ['checkout', '-b', branch])
      git(workDir, ['remote', 'add', 'origin', remoteUrl])
    }

    writeFileSync(join(workDir, 'index.json'), `${JSON.stringify(index, null, 2)}\n`, 'utf8')

    if (!git(workDir, ['status', '--porcelain']).trim()) {
      return { updated: false, branch, indexUrl: INDEX_SOURCE_URL }
    }

    const env = {}
    if (authorName) {
      env.GIT_AUTHOR_NAME = authorName
      env.GIT_COMMITTER_NAME = authorName
    }
    if (authorEmail) {
      env.GIT_AUTHOR_EMAIL = authorEmail
      env.GIT_COMMITTER_EMAIL = authorEmail
    }

    let hasUser = false
    try {
      hasUser = Boolean(git(workDir, ['config', 'user.name']).trim() && git(workDir, ['config', 'user.email']).trim())
    } catch {
      hasUser = false
    }
    if (!hasUser && !authorName) {
      git(workDir, ['config', 'user.name', 'melo7up'])
    }
    if (!hasUser && !authorEmail) {
      git(workDir, ['config', 'user.email', '54271447+melo7up@users.noreply.github.com'])
    }

    git(workDir, ['add', 'index.json'])
    git(workDir, ['commit', '-m', 'chore: update DSH plugin market index'], { env })
    try {
      git(workDir, ['push', 'origin', `HEAD:refs/heads/${branch}`], { env })
    } catch (error) {
      throw new Error(`Failed to push index branch "${branch}": ${redactError(error instanceof Error ? error.message : error)}`)
    }
    return { updated: true, branch, indexUrl: INDEX_SOURCE_URL }
  } finally {
    rmSync(tempDir, { recursive: true, force: true })
  }
}

function parseCliArgs(argv) {
  let publish = false
  let dryRun = false
  let remoteUrl
  let branch
  let outPath
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === '--publish') publish = true
    else if (arg === '--dry-run') dryRun = true
    else if (arg === '--remote') remoteUrl = argv[++i]
    else if (arg === '--branch') branch = argv[++i]
    else if (arg === '--out') outPath = argv[++i]
    else throw new Error(`Unknown option: ${arg}`)
  }
  return { publish, dryRun, remoteUrl, branch, outPath }
}

function main() {
  const args = parseCliArgs(process.argv.slice(2))
  const localRepos = {}
  try {
    const pkg = JSON.parse(readFileSync(resolve(process.cwd(), 'package.json'), 'utf8'))
    if (PLUGINS.some((p) => p.name === pkg.name)) {
      localRepos[pkg.name] = process.cwd()
    }
  } catch {
    // run outside a plugin repo
  }

  const index = buildMarketIndex({ localRepos })
  if (args.outPath) {
    writeFileSync(resolve(args.outPath), `${JSON.stringify(index, null, 2)}\n`, 'utf8')
    console.log(`Wrote market index to ${resolve(args.outPath)}`)
  }
  if (args.dryRun || (!args.publish && !args.outPath)) {
    for (const plugin of index.plugins) {
      console.log(`${plugin.name}: ${plugin.versions.map((v) => `${v.version} (${v.source.commit.slice(0, 8)})`).join(', ')}`)
    }
    return
  }
  if (args.publish) {
    const result = publishMarketIndex(index, {
      ...(args.remoteUrl ? { remoteUrl: args.remoteUrl } : {}),
      ...(args.branch ? { branch: args.branch } : {}),
      ...(process.env.GIT_AUTHOR_NAME ? { authorName: process.env.GIT_AUTHOR_NAME } : {}),
      ...(process.env.GIT_AUTHOR_EMAIL ? { authorEmail: process.env.GIT_AUTHOR_EMAIL } : {}),
    })
    console.log(result.updated
      ? `Updated ${result.branch} index: ${result.indexUrl}`
      : `Index branch ${result.branch} is already up to date.`)
  }
}

const isMain = process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href
if (isMain) {
  try {
    main()
  } catch (error) {
    console.error(redactError(error instanceof Error ? error.message : String(error)))
    process.exitCode = 1
  }
}
