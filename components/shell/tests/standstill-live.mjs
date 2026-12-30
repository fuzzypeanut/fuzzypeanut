// The built Shell in a real browser with a simulated platform: an application keeps the page busy while the Shell waits
// for a confirmation. The page must not be loaded again for that, and a withdrawal must still act.
import assert from 'node:assert/strict'
import {createServer} from 'node:http'
import {readFile} from 'node:fs/promises'
import * as playwright from 'playwright-core'

const plugin = 'org.fuzzypeanut.fixture'
const digest = 'sha256:' + 'a'.repeat(64)
const catalogPath = '/api/v1/registry/contributions'
const membershipPath = '/api/v1/session/organizations'
const application = `export function mount(host) {
  host.innerHTML = '<h1>Private notes</h1><label>Note <input id="note"></label>'
  return {unmount() {}}
}`
// The policy of the Gateway (SHELL_CSP).
const policy = "default-src 'self'; media-src 'self' blob:; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'"
const types = {js: 'text/javascript', css: 'text/css', html: 'text/html', png: 'image/png', svg: 'image/svg+xml', woff2: 'font/woff2'}
let platform
const http = createServer(async (request, response) => {
  const path = new URL(request.url, 'http://localhost').pathname
  const send = (body, type = 'application/json', status = 200) => response.writeHead(status, {'content-type': type, 'cache-control': 'no-store',
    'content-security-policy': policy}).end(type === 'application/json' ? JSON.stringify(body) : body)
  if (path === catalogPath || path === membershipPath) {
    platform.asked[path] = (platform.asked[path] ?? 0) + 1
    if (platform.silent === path) return
    // Long enough for the page to be busy when the answer arrives.
    await new Promise(resolve => setTimeout(resolve, 100))
    return send(path === catalogPath ? {applications: platform.applications}
      : {organizations: ['household'], multipleOrganizations: true})
  }
  if (path === '/api/v1/auth/methods') return send({local: true, federated: false, administration: false})
  if (path === '/api/v1/session') return send({actorId: 'actor-1', displayName: 'Member'})
  if (path === `/api/v1/ui/household/${plugin}/${digest.slice(7)}`) return send(application, 'text/javascript')
  if (path.startsWith('/api/')) return send({code: 'NOT_FOUND'}, undefined, 404)
  if (path.startsWith('/assets/')) {
    try { return send(await readFile('/site' + path), types[path.split('.').at(-1)] ?? 'application/octet-stream') }
    catch { return send({}, undefined, 404) }
  }
  platform.loads++
  send(await readFile('/site/index.html'), 'text/html')
})
await new Promise(resolve => http.listen(8080, '127.0.0.1', resolve))

const engine = process.env.FP_TEST_ENGINE ?? 'chromium'
const browser = await playwright[engine].launch()

async function open() {
  platform = {applications: [{pluginId: plugin, label: 'Fixture', entryDigest: digest}], asked: {}, loads: 0}
  const page = await (await browser.newContext()).newPage()
  page.setDefaultTimeout(20_000)
  // Busy from the moment at which the next question to a path has gone out. When the application left the page is kept
  // through the next page load.
  await page.addInitScript(() => {
    let present = false
    new MutationObserver(() => {
      const now = !!document.getElementById('note')
      if (present && !now) sessionStorage.setItem('gone', String(Date.now()))
      present = now
    }).observe(document, {childList: true, subtree: true})
    const ask = window.fetch.bind(window)
    window.fetch = (input, init) => {
      const answer = ask(input, init)
      const busy = window.busy
      if (busy && new URL(input.url ?? input, location.href).pathname === busy.path) {
        window.busy = undefined
        setTimeout(() => {
          const end = performance.now() + busy.ms
          while (performance.now() < end) { /* the application works */ }
          sessionStorage.setItem('free', String(Date.now()))
        }, 20)
      }
      return answer
    }
  })
  await page.goto('http://localhost:8080/')
  await page.getByRole('link', {name: 'Fixture'}).click()
  await page.getByRole('heading', {name: 'Private notes'}).waitFor()
  await page.locator('#note').fill('typed text')
  return page
}
async function busy(page, path, ms) {
  // Right after an answer, so that no question goes out before the caller has changed the platform.
  const before = platform.asked[path]
  while (platform.asked[path] === before) await new Promise(resolve => setTimeout(resolve, 10))
  await page.waitForTimeout(300)
  await page.evaluate(next => { window.busy = next }, {path, ms})
}
/** When the page was free again ('free') or the application had left it ('gone'). */
async function time(page, name) {
  for (const end = Date.now() + 12_000; Date.now() < end; await new Promise(resolve => setTimeout(resolve, 50))) {
    // The page may be loading.
    const value = await page.evaluate(key => sessionStorage.getItem(key), name).catch(() => null)
    if (value) return Number(value)
  }
  assert.fail(`no time for ${name}`)
}

try {
  for (const path of [catalogPath, membershipPath]) for (const ms of [2000, 4000]) {
    const page = await open()
    await busy(page, path, ms)
    await time(page, 'free')
    await page.waitForTimeout(4000)
    assert.equal(platform.loads, 1, `the page was loaded again after ${ms} ms, ${path}`)
    assert.equal(await page.locator('#note').inputValue(), 'typed text')
    await page.context().close()
  }
  console.log('PASS an application that keeps the page busy for two or four seconds stays open with what was typed')
  for (const path of [catalogPath, membershipPath]) {
    const page = await open()
    await busy(page, path, 3000)
    platform.silent = path
    const took = await time(page, 'gone') - await time(page, 'free')
    assert.ok(took > 1500 && took < 3400, `${took} ms after the page was free, ${path}`)
    await page.context().close()
  }
  console.log('PASS without an answer the application is gone one question after the page was free again')
  {
    const page = await open()
    await busy(page, catalogPath, 3000)
    // The answer that arrives while the page is busy still has the application. Only the next one does not.
    const before = platform.asked[catalogPath]
    while (platform.asked[catalogPath] === before) await new Promise(resolve => setTimeout(resolve, 10))
    await new Promise(resolve => setTimeout(resolve, 500))
    platform.applications = []
    const took = await time(page, 'gone') - await time(page, 'free')
    assert.ok(took < 1700, `${took} ms`)
    await page.context().close()
    console.log('PASS an application that was withdrawn while the page was busy is gone')
  }
  for (const path of [catalogPath, membershipPath]) {
    const page = await open()
    const before = platform.asked[path]
    platform.silent = path
    const since = Date.now()
    const took = await time(page, 'gone') - since
    // At most two seconds until the next question, and its limit.
    assert.ok(took > 1500 && took < 5300, `${took} ms, ${path}`)
    assert.ok(platform.asked[path] - before <= 2, 'no further question')
    await page.context().close()
  }
  console.log('PASS a server that does not answer a page that runs is treated as before')
} finally {
  await browser.close()
  http.closeAllConnections()
  http.close()
}
