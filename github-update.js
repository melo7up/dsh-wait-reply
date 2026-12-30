export const UPDATE_PATH = '/api/dsh-wait-reply/github-update'
const REPO = 'melo7up/dsh-wait-reply'
const PACKAGE = 'dsh-wait-reply'
const STABLE = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/
const SHA = /^[a-f\d]{40}$/i

function parts(version) {
  if (typeof version !== 'string' || !STABLE.test(version)) return
  const result = version.split('.').map(Number)
  return result.every(Number.isSafeInteger) ? result : undefined
}

function newer(a, b) {
  const different = a.findIndex((part, i) => part !== b[i])
  return different !== -1 && a[different] > b[different]
}

// Query only the project's published stable tags. Validate the package at the
// full commit, not at a branch or at the mutable tag that pointed to it.
export async function checkGitHubUpdate(installed, compatible, request = fetch) {
  const base = parts(installed)
  if (!base) throw new Error('Invalid installed stable version')
  const signal = AbortSignal.timeout(10_000)
  async function get(url) {
    const response = await request(url, { signal, redirect: 'error', headers: { accept: 'application/json' } })
    if (!response.ok) throw new Error(`GitHub HTTP ${response.status}`)
    return response
  }
  const listing = await get(`https://api.github.com/repos/${REPO}/tags?per_page=100`)
  if (/;\s*rel="next"/.test(listing.headers.get('link') ?? '')) throw new Error('Incomplete tag list')
  const tags = await listing.json()
  if (!Array.isArray(tags)) throw new Error('Invalid tag list')
  let target
  let highest = base
  for (const tag of tags) {
    if (typeof tag?.name !== 'string' || !tag.name.startsWith('v')) continue
    const version = tag.name.slice(1)
    const candidate = parts(version)
    if (!candidate || !newer(candidate, highest)) continue
    highest = candidate
    target = { version, commit: tag.commit?.sha }
  }
  if (!target) return { status: 'current' }
  if (typeof target.commit !== 'string' || !SHA.test(target.commit)) throw new Error('Invalid tag commit')
  const manifest = await (await get(`https://raw.githubusercontent.com/${REPO}/${target.commit}/package.json`)).json()
  const range = manifest?.engines?.dsh
  if (manifest?.name !== PACKAGE || manifest.version !== target.version ||
      typeof range !== 'string' || !range.trim() || typeof manifest.dsh?.bundle?.patch !== 'string' || !manifest.dsh.bundle.patch.trim()) {
    throw new Error('Tag does not point to the expected bundle')
  }
  return await compatible(manifest) ? { status: 'available', ...target } : { status: 'incompatible', version: target.version, range }
}

export function updateCheckRoute(version, compatible, check = checkGitHubUpdate) {
  return {
    kind: 'exact', path: UPDATE_PATH, auth: 'required',
    async handler(req, res) {
      if (req.method !== 'GET') {
        res.writeHead(405, { allow: 'GET', 'cache-control': 'no-store' })
        res.end()
        return
      }
      try {
        const report = await check(version, compatible)
        res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
        res.end(JSON.stringify({ ...report, installed: version }))
      } catch {
        res.writeHead(502, { 'cache-control': 'no-store' })
        res.end()
      }
    },
  }
}
