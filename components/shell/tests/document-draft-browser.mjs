// PRD 0103: the built Shell with the real native module of Documents. What a member typed last and the service has not
// taken yet is offered again, also if storing it takes a moment, both after the page was loaded again for a withdrawal and after Documents only hung. The
// Gateway and the service are simulated; a hang here is a service without answers, not a page whose script stands still.
// FP_SHELL_DIST is the built Shell, FP_DOCUMENTS_MODULE the main.js that the Web.Dockerfile of Documents builds.
import assert from 'node:assert/strict'
import {readFile} from 'node:fs/promises'
import {chromium, firefox} from 'playwright-core'

const dist = process.env.FP_SHELL_DIST ?? '/dist', source = await readFile(process.env.FP_DOCUMENTS_MODULE ?? '/documents/main.js')
const policy = "default-src 'self'; media-src 'self' blob:; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'"
const documents = 'org.fuzzypeanut.documents', digest = 'd'.repeat(64), other = 'org.example.other'
const id = '00000000-0000-4000-8000-000000000001', created = '2026-01-01T00:00:00Z'
const listed = {pluginId: documents, label: 'Documents', entryDigest: 'sha256:' + digest}
const neighbour = {pluginId: other, label: 'Other', entryDigest: 'sha256:' + 'e'.repeat(64)}
const engine = process.env.FP_BROWSER === 'firefox' ? firefox : chromium
const browser = await engine.launch(engine === chromium ? {args: ['--no-sandbox']} : {})

async function open(paragraphs) {
  const context = await browser.newContext({viewport: {width: 1280, height: 800}, acceptDownloads: true})
  const page = await context.newPage()
  // A slow computer: from "window.slow" on, encrypting a draft takes that many milliseconds longer.
  await page.addInitScript(() => {
    const encrypt = crypto.subtle.encrypt.bind(crypto.subtle)
    crypto.subtle.encrypt = async (...values) => { await new Promise(resolve => setTimeout(resolve, window.slow ?? 0)); return encrypt(...values) }
  })
  const content = {type: 'doc', content: ['Saved text', ...Array.from({length: paragraphs}, (_, at) => at + ' ' + 'word '.repeat(80))]
    .map(text => ({type: 'paragraph', content: [{type: 'text', text}]}))}
  const server = {state: 'there', loads: 0, before: undefined, problems: [], questions: 0, refusedAt: 0, loadedAt: 0}
  page.on('pageerror', error => server.problems.push(error.message))
  page.on('dialog', dialog => { server.problems.push(dialog.type()); void dialog.accept() })
  await page.route('https://workspace.test/**', async route => {
    const url = new URL(route.request().url()), path = url.pathname
    const json = (value, status = 200) => route.fulfill({status, contentType: 'application/json', body: JSON.stringify(value)}).catch(() => {})
    if (path === '/api/v1/ui/household/' + documents + '/' + digest) return route.fulfill({contentType: 'text/javascript', body: source})
    if (path === '/api/v1/session') return json({actorId: 'member', expiresAt: '2099-01-01T00:00:00Z'})
    if (path === '/api/v1/auth/methods') return json({local: true, federated: false, administration: false})
    if (path === '/api/v1/session/organizations') return json({organizations: ['household']})
    if (path === '/api/v1/registry/contributions') {
      server.questions++
      const before = server.before
      server.before = undefined
      await before?.()
      if (before) server.refusedAt = performance.now()
      return json({applications: server.state === 'there' ? [listed, neighbour] : [neighbour],
        waiting: server.state === 'hangs' ? [{pluginId: documents, entryDigest: listed.entryDigest}] : []})
    }
    const prefix = '/api/v1/plugins/' + documents
    if (path.startsWith(prefix)) {
      if (server.state === 'hangs') return
      if (server.state === 'withdrawn') return json({code: 'FORBIDDEN'}, 403)
      const asked = path.slice(prefix.length)
      if (asked === '/settings/effective') return json({values: {}})
      if (asked === '/settings/personal') return json({revision: 0, values: {}})
      if (asked.startsWith('/draft-key/')) return json({key: 'A'.repeat(43)})
      // No edit is ever taken.
      if (route.request().method() !== 'GET') return json({code: 'UNAVAILABLE'}, 503)
      if (asked === '/documents' && url.searchParams.has('id') || asked.startsWith('/documents/')) return json({id, revision: 1, title: 'Existing',
        role: 'owner', collaborationVersion: 0, content, createdAt: created, updatedAt: created})
      if (asked.startsWith('/collaboration/')) return json({version: 0, steps: [], clientIds: [], role: 'owner', revision: 1, title: 'Existing', presence: []})
      return json({items: [], entries: [], nextCursor: null})
    }
    if (path.startsWith('/api/')) return json({code: 'NOT_FOUND'}, 404)
    const file = path.startsWith('/assets/') || /\.\w+$/.test(path) ? path : '/index.html'
    if (file === '/index.html') { server.loads++; server.loadedAt = performance.now() }
    const type = {js: 'text/javascript', css: 'text/css', html: 'text/html', svg: 'image/svg+xml'}[file.split('.').at(-1)] ?? 'application/octet-stream'
    return route.fulfill({contentType: type, headers: {'content-security-policy': policy}, body: await readFile(dist + file)})
  })
  await page.goto('https://workspace.test/apps/household/' + documents + '/document/' + id)
  const editor = page.locator('.fp-editor[contenteditable=true]')
  await editor.getByText('Saved text').waitFor()
  return {page, server, editor, close: () => context.close()}
}
const until = async (read, text) => {
  for (let count = 0; count < 300; count++) {
    if (await read()) return
    await new Promise(resolve => setTimeout(resolve, 50))
  }
  throw new Error('Timed out: ' + text)
}

try {
  // The Shell waits at most one second for an application that closes. In the last case the draft needs longer.
  for (const [state, paragraphs, slow] of [['withdrawn', 0, 300], ['hangs', 0, 300], ['withdrawn', 1000, 0], ['withdrawn', 0, 3000]]) {
    const {page, server, editor, close} = await open(paragraphs)
    await editor.locator('p').first().click()
    await page.keyboard.insertText('Early ')
    await page.waitForTimeout(500)
    // The Shell has asked, and the member types on until the answer comes.
    server.before = async () => {
      await page.evaluate(slow => { window.slow = slow }, slow)
      await page.keyboard.insertText('Latest ')
      server.state = state
    }
    await until(async () => await editor.count() === 0, 'Documents is closed')
    if (state === 'withdrawn') await until(() => server.loads === 2, 'the page is loaded again')
    const asked = server.questions
    await until(() => server.questions >= asked + 2, 'the Shell asks on')
    assert.equal(server.loads, state === 'withdrawn' ? 2 : 1)
    assert.equal(await page.locator('.fp-editor').count(), 0)
    server.state = 'there'
    await editor.getByText('Saved text').waitFor()
    assert.ok(!(await editor.locator('p').first().innerText()).includes('Early'), 'the service never had the edits')
    await page.getByRole('dialog', {name: 'Recover unsent edits?'}).waitFor()
    const [download] = await Promise.all([page.waitForEvent('download'), page.getByRole('button', {name: 'Download draft'}).click()])
    const draft = await readFile(await download.path(), 'utf8')
    assert.match(draft, /Early/)
    const wait = Math.round(server.loadedAt - server.refusedAt)
    if (slow > 1000) {
      assert.ok(wait >= 900 && wait < 2500, wait + ' ms')
      assert.doesNotMatch(draft, /Latest/, 'this case is meant to be slower than the Shell waits')
    } else assert.match(draft, /Latest/, 'the edit just before the answer is in the draft')
    if (state === 'withdrawn' && slow === 300) assert.ok(wait >= 200, 'the page was loaded again before the draft was stored: ' + wait + ' ms')
    assert.deepEqual(server.problems, [])
    console.log('PASS Documents ' + state + ', ' + (paragraphs + 1) + ' paragraphs, storing takes ' + slow + ' ms longer: the draft has '
      + (slow > 1000 ? 'the edits before the last one, because the Shell waits one second at most' : 'the last edit')
      + (state === 'withdrawn' ? '; loaded again after ' + wait + ' ms' : '; not loaded again'))
    await close()
  }
} finally { await browser.close() }
