// PRD 0100 in a real browser: the page "Connections between applications" in the Administrative Shell, and a module that
// calls another application through context.services. The Shell is the built one. Its Gateway is a stand-in, so this
// shows the pages and not the services. run-connections.sh starts it.
import assert from 'node:assert/strict'
import {readFile} from 'node:fs/promises'
import {createServer} from 'node:http'
import {createRequire} from 'node:module'
import {extname, join, normalize} from 'node:path'
import * as playwright from 'playwright-core'

const axe = await readFile(createRequire(import.meta.url).resolve('axe-core/axe.min.js'), 'utf8')
const mail = 'org.example.mail', desk = 'org.example.desk', second = 'org.other.desk', account = '33333333-3333-4333-8333-333333333333'
const digest = 'a'.repeat(64), receiver = `/api/v1/plugins/${desk}/receiver`, home = 'http://localhost:8080'
const id = number => `${number}0000000-0000-4000-8000-000000000000`
const connection = (number, fields = {}, names = {}) => ({consumerName: 'Mail', providerName: 'Service desk', destinationLabel: 'Support', ...names,
  grant: {grantId: id(number), revision: 1, consumer: mail, provider: desk, interface: 'fp.mail.receiver', major: 1, destinationId: 'queue-1',
    directions: ['call'], state: 'requested', reason: 'NOT_CONFIRMED', createdAt: '2026-12-30T09:00:00Z', createdBy: account,
    expiresAt: '2027-01-06T09:00:00Z', ...fields}})
const world = {
  administration: true, forbidden: false, lost: 0, conflict: false, changes: [], calls: [], unknown: [],
  connections: [connection(1, {directions: ['call', 'return']}), connection(2, {provider: second, createdBy: id(9)}, {destinationLabel: undefined, requesterName: 'Ada Example'}),
    connection(3, {state: 'valid', reason: undefined, expiresAt: undefined, confirmedAt: '2026-12-29T09:00:00Z', lastSuccessAt: '2026-12-30T08:00:00Z'}),
    connection(4, {createdBy: id(8), createdAt: '2026-12-28T08:00:00Z', state: 'paused', reason: 'SET_ASIDE', expiresAt: undefined, confirmedAt: '2026-12-28T09:00:00Z', lastFailureAt: '2026-12-30T08:00:00Z',
      lastFailureCode: 'PROVIDER_UNAVAILABLE'})]
}
const application = `export async function mount(root, context) {
  const view = document.createElement('section')
  view.innerHTML = '<h2>Mail</h2><p role="status" id="answer">Asking</p>'
  root.append(view)
  const {services} = context
  const code = async work => { try { await work; return 'none' } catch (error) { return error.code ?? error.name } }
  const ask = async () => {
    const [found] = await services.providers('fp.mail.receiver', 1)
    const answer = await services.request(found.pluginId, 'fp.mail.receiver', 1, '/destinations', {headers: {'X-FP-Organization': 'other'}})
    return [found.name, (await answer.json()).items[0].label, await code(services.request('org.example.none', 'fp.mail.receiver', 1, '/destinations')),
      await code(services.request(found.pluginId, 'fp.mail.receiver', 1, '/deliveries', {method: 'POST'}))].join(' | ')
  }
  ask().catch(error => 'failed | ' + error).then(text => { view.querySelector('#answer').textContent = text })
  return {unmount() { view.remove() }}
}`

/** The Gateway's answer: a value, or a status. */
function api(method, path, query, body, organization) {
  if (path === '/api/v1/session') return {actorId: account, expiresAt: '2027-12-30T00:00:00Z', displayName: 'Ada'}
  if (path === '/api/v1/auth/methods') return {local: true, federated: false, providers: [], administration: world.administration, pluginAdministration: true}
  if (path === '/api/v1/session/organizations') return {organizations: ['one'], multipleOrganizations: true, organizationLabels: {one: 'First'}}
  if (path === '/api/v1/admin/audit/access') return 403
  if (path === '/api/v1/admin/connections') return world.forbidden ? 403 : {connections: world.connections}
  const change = /^\/api\/v1\/admin\/connections\/([0-9a-f-]+)(\/confirm)?$/.exec(path)
  if (change) {
    const [, grant, confirm] = change
    world.changes.push([method, grant, confirm ? body.revision : Number(query.get('revision'))])
    if (world.conflict) return 409
    const item = world.connections.find(other => other.grant.grantId === grant)
    if (confirm) Object.assign(item.grant, {state: 'valid', reason: undefined, revision: 2, confirmedAt: '2026-12-30T10:00:00Z'})
    else world.connections = world.connections.filter(other => other !== item)
    return world.lost-- > 0 ? 503 : {grantId: grant, state: confirm ? 'valid' : 'withdrawn'}
  }
  if (path === '/api/v1/registry/contributions') return {applications: [{pluginId: mail, label: 'Mail', entryDigest: 'sha256:' + digest}], actions: [], points: {}}
  if (path === '/api/v1/services/providers') return {providers: [{pluginId: desk, name: 'Service desk', version: '1.0.0', path: receiver,
    operations: [{method: 'GET', path: '/destinations'}]}]}
  if (path.startsWith(receiver)) {
    world.calls.push([method, path, organization])
    return {items: [{destinationId: 'queue-1', label: 'Support', availability: 'available'}]}
  }
  world.unknown.push(`${method} ${path}`)
  return 404
}

const types = {'.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.png': 'image/png'}
const server = createServer(async (request, response) => {
  const url = new URL(request.url, home)
  const chunks = []
  for await (const chunk of request) chunks.push(chunk)
  if (url.pathname === `/api/v1/ui/one/${mail}/${digest}`) return response.writeHead(200, {'Content-Type': 'text/javascript'}).end(application)
  if (url.pathname.startsWith('/api/')) {
    const answer = api(request.method, url.pathname, url.searchParams, chunks.length ? JSON.parse(Buffer.concat(chunks)) : undefined,
      request.headers['x-fp-organization'])
    const status = typeof answer === 'number' ? answer : 200
    return response.writeHead(status, {'Content-Type': 'application/json', 'Cache-Control': 'no-store'})
      .end(JSON.stringify(status === 200 ? answer : {code: status === 409 ? 'REVISION_CONFLICT' : 'REFUSED'}))
  }
  const name = extname(url.pathname) && !url.pathname.startsWith('/apps/') ? normalize(url.pathname) : '/index.html'
  try { response.writeHead(200, {'Content-Type': types[extname(name)] ?? 'application/octet-stream'}).end(await readFile(join('/dist', name))) }
  catch { response.writeHead(404).end() }
})
await new Promise(resolve => server.listen(8080, '127.0.0.1', resolve))

const engine = process.env.FP_BROWSER ?? 'chromium'
const browser = await playwright[engine].launch({args: engine === 'chromium' ? ['--no-sandbox'] : []})
const errors = []
async function open(options = {}) {
  const context = await browser.newContext({viewport: {width: 1280, height: 900}, ...options})
  context.setDefaultTimeout(10_000)
  const page = await context.newPage()
  page.on('pageerror', error => errors.push(error.message))
  return page
}
async function accessible(page, where) {
  await page.evaluate(axe)
  const {violations} = await page.evaluate(() => globalThis.axe.run(document, {runOnly: ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa']}))
  assert.deepEqual(violations.map(item => [item.id, item.nodes.map(node => node.target.join(' '))]), [], where)
}
async function administration(page) {
  await page.goto(home)
  const item = page.getByRole('button', {name: 'Connections between applications'})
  await page.getByRole('heading').first().waitFor()
  if (!await item.isVisible()) await page.getByRole('button', {name: /navigation|menu/i}).first().click()
  await item.click()
  await page.getByRole('heading', {name: 'Connections between applications'}).waitFor()
}
const picture = async (page, name) => { if (process.env.FP_TEST_SCREENSHOTS) await page.screenshot({path: `${process.env.FP_TEST_SCREENSHOTS}/${name}.png`, fullPage: true}) }

try {
  const page = await open()
  await administration(page)
  const requests = page.getByRole('region', {name: 'Requests'}), confirmed = page.getByRole('region', {name: 'Connections', exact: true})
  // Two providers have the same name. The ID is there for both.
  await requests.getByText(desk, {exact: true}).waitFor()
  await requests.getByText(second, {exact: true}).waitFor()
  await requests.getByText('Name not available to you').waitFor()
  await requests.getByText('Service desk may also ask Mail for data and send data to it.').waitFor()
  await requests.getByText('by you').waitFor()
  await requests.getByText('by Ada Example').waitFor()
  await requests.getByText(id(9), {exact: true}).waitFor()
  await confirmed.getByText('by another account').waitFor()
  await requests.getByRole('heading', {name: 'Mail to Service desk, Support'}).waitFor()
  await page.getByText('may reach which other one in the organization First.').waitFor()
  await confirmed.getByText('Paused: one of the two applications was uninstalled or installed again.').waitFor()
  const names = await page.locator('main button[aria-label]').evaluateAll(list => list.map(button => button.getAttribute('aria-label')))
  assert.equal(new Set(names).size, 6, 'every button has its own name')
  await accessible(page, 'list')
  await picture(page, 'list')
  for (const [name, mode] of [['dark', {colorScheme: 'dark'}], ['narrow', {viewport: {width: 320, height: 800}}]]) {
    const other = await open(mode)
    await administration(other)
    await other.getByRole('region', {name: 'Requests'}).getByText(second, {exact: true}).waitFor()
    await accessible(other, name)
    await picture(other, name)
    assert.ok(await other.evaluate(() => document.documentElement.scrollWidth <= innerWidth), name + ': the page itself does not scroll sideways')
    const heights = await other.locator('main li button').evaluateAll(list => list.map(button => button.getBoundingClientRect().height))
    assert.ok(heights.every(height => height < 60), name + ': no button breaks into several lines')
    await other.context().close()
  }
  console.log('PASS the page tells applications with one name apart and says what each connection allows; axe finds no fault, also dark and at 320 pixels')

  // With the keyboard, and with an answer that is lost once
  world.lost = 1
  const started = (where, name) => where.evaluate((dialog, text) => document.activeElement?.textContent === text && dialog.scrollTop === 0, name)
  const arrived = async where => {
    await page.waitForFunction(() => document.activeElement?.id === 'connections-heading')
    console.log('  focus is on the heading after ' + where)
  }
  await requests.getByRole('button', {name: /^Review the connection from Mail .*\(org\.example\.desk\)/}).focus()
  await page.keyboard.press('Enter')
  const review = page.getByRole('dialog', {name: 'Confirm connection'})
  await review.getByText('also when nobody is signed in').waitFor()
  await review.getByText('This applies to the organization First.').waitFor()
  assert.ok(await started(review, 'Confirm connection'), 'the dialog starts at its title, so that a second Enter confirms nothing')
  await page.keyboard.press('Enter')
  await accessible(page, 'dialog')
  await picture(page, 'confirm')
  assert.equal(world.changes.length, 0, 'nothing happens before the confirmation')
  await review.getByRole('button', {name: 'Confirm connection'}).focus()
  await page.keyboard.press('Enter')
  await page.getByText(`Mail (${mail}) is connected to Service desk (${desk}).`).waitFor()
  assert.deepEqual(world.changes, [['POST', id(1), 1], ['POST', id(1), 1]], 'a lost answer repeats the same change')
  await arrived('a confirmation')

  const withdraw = confirmed.getByRole('listitem').filter({hasText: 'Paused'}).getByRole('button', {name: /^Withdraw the connection from Mail /})
  await withdraw.click()
  const ending = page.getByRole('dialog', {name: 'Withdraw connection'})
  await ending.getByText('Mail can then no longer reach Service desk for this place.').waitFor()
  await picture(page, 'withdraw')
  await page.keyboard.press('Escape')
  await ending.waitFor({state: 'hidden'})
  assert.equal(world.changes.length, 2, 'leaving the dialog changes nothing')
  // No answer at all: the button keeps the focus, and leaving shows what is true now.
  world.lost = 100
  await withdraw.click()
  await ending.getByRole('button', {name: 'Withdraw connection'}).focus()
  await page.keyboard.press('Enter')
  await ending.getByText('Try again to check the same change.').waitFor()
  assert.equal(await page.evaluate(() => document.activeElement?.textContent?.trim()), 'Try again')
  world.lost = 0
  await page.keyboard.press('Escape')
  await page.getByText('It is not known whether the change was made. The list shows the current state.').waitFor()
  await withdraw.waitFor({state: 'detached'})
  await arrived('an unconfirmed change')

  const reject = async () => {
    await requests.getByRole('button', {name: 'Reject request for the connection from Mail to Service desk, place queue-1'}).click()
    await page.getByRole('dialog', {name: 'Reject request'}).getByRole('button', {name: 'Reject request'}).click()
  }
  world.conflict = true
  await reject()
  await page.getByText('This connection changed meanwhile.').waitFor()
  await arrived('a conflict')
  world.conflict = false
  await reject()
  await page.getByText(`The request to connect Mail (${mail}) to Service desk (${second}) is rejected.`).waitFor()
  await arrived('a rejection')
  await requests.getByText('No application is waiting for a connection.').waitFor()
  world.forbidden = true
  await administration(page)
  await page.getByText('You do not have permission to manage connections between applications.').waitFor()
  console.log('PASS confirm with the keyboard, repeat after a lost answer, leave, leave without an answer, a conflict, reject, and a missing permission')

  world.administration = false
  const member = await open()
  await member.goto(`${home}/apps/one/${mail}/`)
  await member.locator('#answer').filter({hasText: '|'}).waitFor()
  assert.equal(await member.locator('#answer').textContent(), 'Service desk | Support | PROVIDER_UNAVAILABLE | OPERATION_UNKNOWN')
  assert.deepEqual(world.calls, [['GET', receiver + '/destinations', 'one']], 'one request, in the organization of the page')
  console.log('PASS a module reaches a provider only through the operations that it offers, and in its own organization')
  assert.deepEqual(errors, [])
} catch (failure) {
  console.error('Paths without a stand-in:', world.unknown.join(', ') || 'none')
  throw failure
} finally {
  await browser.close()
  server.close()
}
