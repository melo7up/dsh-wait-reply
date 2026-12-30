import assert from 'node:assert/strict'
import test from 'node:test'
import { checkGitHubUpdate, updateCheckRoute } from '../github-update.js'

const installed = '0.1.7'
const commit = '0123456789abcdef0123456789abcdef01234567'
const listingUrl = 'https://api.github.com/repos/melo7up/dsh-wait-reply/tags?per_page=100'
const manifestUrl = `https://raw.githubusercontent.com/melo7up/dsh-wait-reply/${commit}/package.json`
const manifest = {
  name: 'dsh-wait-reply',
  version: '0.1.10',
  engines: { dsh: '^0.4.0-rc.1' },
  dsh: { bundle: { patch: './cordis.patch.yml' } },
}

function tag(name, sha = commit) {
  return { name, commit: { sha } }
}

function github(...responses) {
  const calls = []
  return {
    calls,
    async request(url, options) {
      const response = responses[calls.length]
      calls.push({ url, options })
      assert.ok(response, `Unexpected request to ${url}`)
      if (response instanceof Error) throw response
      return response
    },
  }
}

function unexpectedCompatibilityCheck() {
  assert.fail('An unverified candidate must not be checked for compatibility')
}

test('selects the newest numeric stable tag and reads its manifest at the pinned commit', async () => {
  const remote = github(Response.json([
    tag('v12.0.0-rc.1', 'a'.repeat(40)),
    tag('11.0.0', 'b'.repeat(40)),
    tag('v0.1.8', 'c'.repeat(40)),
    { ...tag('v0.1.10'), zipball_url: 'https://example.invalid/unused' },
    tag('v0.1.9', 'd'.repeat(40)),
  ]), Response.json(manifest))
  const inspected = []
  const report = await checkGitHubUpdate(installed, async (candidate) => {
    inspected.push(candidate)
    return true
  }, remote.request)

  assert.deepEqual(report, { status: 'available', version: '0.1.10', commit })
  assert.deepEqual(inspected, [manifest])
  assert.deepEqual(remote.calls.map(({ url }) => url), [listingUrl, manifestUrl])
  for (const { options } of remote.calls) {
    assert.equal(options.method ?? 'GET', 'GET')
    assert.equal(options.redirect, 'error')
  }
})

test('reports current with only equal, older, or prerelease tags without reading a manifest', async () => {
  const remote = github(Response.json([tag('v0.1.7'), tag('v0.1.6'), tag('v0.2.0-rc.1')]))
  assert.deepEqual(await checkGitHubUpdate(installed, unexpectedCompatibilityCheck, remote.request), { status: 'current' })
  assert.deepEqual(remote.calls.map(({ url }) => url), [listingUrl])
})

test('reports an incompatible stable tag with its declared runtime range and no commit', async () => {
  const remote = github(Response.json([tag('v0.1.10')]), Response.json(manifest))
  assert.deepEqual(await checkGitHubUpdate(installed, async () => false, remote.request), {
    status: 'incompatible', version: '0.1.10', range: '^0.4.0-rc.1',
  })
})

test('rejects an invalid installed version without a GitHub request', async () => {
  const remote = github()
  await assert.rejects(checkGitHubUpdate('0.1.7-rc.1', unexpectedCompatibilityCheck, remote.request), /invalid installed stable version/i)
  assert.equal(remote.calls.length, 0)
})

test('rejects invalid tag commits before requesting a manifest', async () => {
  for (const sha of ['main', commit.slice(0, 12), null]) {
    const remote = github(Response.json([tag('v0.1.10', sha)]))
    await assert.rejects(checkGitHubUpdate(installed, unexpectedCompatibilityCheck, remote.request), /invalid tag commit/i)
    assert.deepEqual(remote.calls.map(({ url }) => url), [listingUrl])
  }
})

test('rejects manifests with the wrong package, version, or missing bundle metadata', async () => {
  for (const badManifest of [
    { ...manifest, name: 'another-package' },
    { ...manifest, version: '0.1.11' },
    { ...manifest, engines: {} },
    { ...manifest, dsh: { bundle: {} } },
  ]) {
    const remote = github(Response.json([tag('v0.1.10')]), Response.json(badManifest))
    await assert.rejects(checkGitHubUpdate(installed, unexpectedCompatibilityCheck, remote.request), /expected bundle/i)
    assert.deepEqual(remote.calls.map(({ url }) => url), [listingUrl, manifestUrl])
  }
})

test('fails closed on malformed or incomplete tag listings and on request errors', async () => {
  for (const [response, error] of [
    [Response.json({ tags: [] }), /invalid tag list/i],
    [new Response('{'), SyntaxError],
    [Response.json([tag('v0.1.10')], { headers: { link: `<${listingUrl}&page=2>; rel="next"` } }), /incomplete tag list/i],
    [new Response(null, { status: 429 }), /GitHub HTTP 429/],
    [new Error('Network unavailable'), /network unavailable/i],
  ]) {
    const remote = github(response)
    await assert.rejects(checkGitHubUpdate(installed, unexpectedCompatibilityCheck, remote.request), error)
    assert.deepEqual(remote.calls.map(({ url }) => url), [listingUrl])
  }
})

test('rejects a malformed manifest response', async () => {
  const remote = github(Response.json([tag('v0.1.10')]), new Response('{'))
  await assert.rejects(checkGitHubUpdate(installed, unexpectedCompatibilityCheck, remote.request), SyntaxError)
  assert.deepEqual(remote.calls.map(({ url }) => url), [listingUrl, manifestUrl])
})

async function routeResponse(route, req) {
  const response = {}
  await route.handler(req, {
    writeHead(status, headers) { Object.assign(response, { status, headers }) },
    end(body) { response.body = body },
  })
  return response
}

test('the authenticated exact GET route uses the server-installed version and does not cache', async () => {
  const compatible = () => true
  const checks = []
  const route = updateCheckRoute(installed, compatible, async (...args) => {
    checks.push(args)
    return { status: 'current' }
  })
  assert.equal(route.kind, 'exact')
  assert.equal(route.path, '/api/dsh-wait-reply/github-update')
  assert.equal(route.auth, 'required')

  const response = await routeResponse(route, { method: 'GET', url: `${route.path}?version=0.0.1&installed=0.0.1` })
  assert.deepEqual(checks, [[installed, compatible]])
  assert.equal(response.status, 200)
  assert.equal(response.headers['cache-control'], 'no-store')
  assert.match(response.headers['content-type'], /^application\/json\b/)
  assert.deepEqual(JSON.parse(response.body), { status: 'current', installed })
})

test('the route rejects non-GET requests without invoking the update check', async () => {
  const route = updateCheckRoute(installed, () => true, () => assert.fail('Unexpected update check'))
  for (const method of ['HEAD', 'POST', 'OPTIONS']) {
    assert.deepEqual(await routeResponse(route, { method }), {
      status: 405, headers: { allow: 'GET', 'cache-control': 'no-store' }, body: undefined,
    })
  }
})

test('the route returns an empty, non-cacheable 502 when the update check fails', async () => {
  const route = updateCheckRoute(installed, () => true, async () => { throw new Error('Upstream error') })
  assert.deepEqual(await routeResponse(route, { method: 'GET' }), {
    status: 502, headers: { 'cache-control': 'no-store' }, body: undefined,
  })
})
