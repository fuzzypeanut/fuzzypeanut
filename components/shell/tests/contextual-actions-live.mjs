// PRD 0042 contextual actions in the workspace Shell against real Identity, Authorization, Registry and Gateway
// (run-browser.sh with FP_TEST_CONTEXTUAL_ACTIONS=1). The host is the fixture Calendar module; the provider is the
// fixture "org.fuzzypeanut.provider" (TEST FIXTURES ONLY, module_fixture.py). Covers CA-1, CA-2, CA-3, CA-5, CA-6 (entitlement
// revocation and the stale click) and CA-8.
import assert from 'node:assert/strict'
import {readFile, writeFile, access} from 'node:fs/promises'
import {chromium} from 'playwright-core'

const origin = 'https://localhost:8446'
const state = '/fixture-ready/'
const org = 'org-household'
const host = 'org.fuzzypeanut.calendar'
const provider = 'org.fuzzypeanut.provider'
const point = host + '.event-actions'
const action = provider + '/open-fixture'
const label = 'Open in fixture provider'
const hostPath = `/apps/${org}/${host}`
const providerPath = `/apps/${org}/${provider}/`
const credentials = JSON.parse(await readFile(state + 'credentials.json', 'utf8'))
// Every value carries ca5-marker so run-browser.sh can scan the service logs for it.
const values = {email: 'ada.ca5-marker@example.test', displayName: 'Ada ca5-marker', telephone: '+1 555 0199',
  id: '7d8f1c1e-9f0e-4a43-9a0b-2b8f7b3e9c21'}
const pass = text => console.log('PASS ' + text)
const until = async (check, timeout = 30000) => {
  const deadline = Date.now() + timeout
  for (;;) {
    if (await check()) return
    if (Date.now() > deadline) throw new Error('Timed out waiting')
    await new Promise(resolve => setTimeout(resolve, 100))
  }
}

const browser = await chromium.launch({args: ['--no-sandbox']})
const errors = []
async function session({login, password, recovery}) {
  const context = await browser.newContext({ignoreHTTPSErrors: true, viewport: {width: 1280, height: 900}})
  const response = await context.request.post(origin + '/api/v1/auth/local/recover',
    {headers: {Origin: origin}, data: {login, password, code: recovery}})
  assert.equal(response.status(), 200, await response.text())
  return context
}
async function page(context) {
  const tab = await context.newPage()
  tab.setDefaultTimeout(30000)
  tab.on('pageerror', error => errors.push(error.message))
  return tab
}
const catalog = async context => {
  const response = await context.request.get(origin + '/api/v1/registry/contributions',
    {headers: {Origin: origin, 'X-FP-Organization': org}})
  assert.equal(response.status(), 200)
  return response.json()
}
// The host page with the test host's anchors and the given action values.
async function openHost(tab, supplied = values) {
  await tab.goto(origin)
  await tab.evaluate(supplied => {
    sessionStorage.setItem('fixture.actions', 'yes')
    sessionStorage.setItem('fixture.action-values', JSON.stringify(supplied))
  }, supplied)
  await tab.goto(origin + hostPath)
  await tab.getByRole('heading', {name: 'Calendar fixture'}).waitFor()
}
const menu = tab => tab.locator('.fixture-actions').getByText('Actions', {exact: true})
const item = tab => tab.locator('.fixture-actions button').filter({hasText: label})
const exposed = tab => tab.evaluate(() => location.href + JSON.stringify(history.state) + history.length)

try {
  const administrator = await session(credentials)
  const tab = await page(administrator)
  await tab.goto(origin)
  await writeFile(state + 'enable', '1')
  await until(async () => (await catalog(administrator)).applications.some(app => app.pluginId === host && app.entryDigest))

  // CA-3: an ordinary member who may open the host but not the provider, in a concurrent session. A
  // MutationObserver records any button the Shell ever draws in its host anchor for the whole test.
  const member = await session(credentials.ordinary)
  const memberTab = await page(member)
  await openHost(memberTab)
  await memberTab.evaluate(() => {
    window.fixtureSeen = 0
    const anchor = document.querySelector('.fixture-actions')
    new MutationObserver(() => { window.fixtureSeen += anchor.querySelectorAll('button, details').length })
      .observe(anchor, {childList: true, subtree: true})
  })

  // CA-1: before the provider is installed the host draws no menu and the catalog serves no action.
  await openHost(tab)
  await tab.evaluate(() => { window.fixtureMounted = true })
  const unmounts = () => tab.evaluate(() => sessionStorage.getItem('fixture.unmounts') ?? '0')
  const unmountsBefore = await unmounts()
  assert.deepEqual(await catalog(administrator).then(body => [body.actions, body.points]), [[], {}])
  assert.equal(await tab.locator('.fixture-actions *').count(), 0)
  assert.deepEqual(await tab.evaluate(() => window.fixtureProviders), [[]])
  pass('without the provider the host has no action menu and the catalog serves no action')

  // CA-2: the provider's activation shows the action in the open host within 5 s, without a reload.
  await writeFile(state + 'activate-provider', '1')
  await item(tab).waitFor({state: 'attached', timeout: 60000})
  const appeared = Date.now()
  await until(() => access(state + 'provider-activation-ms').then(() => true, () => false))
  const activated = Number(await readFile(state + 'provider-activation-ms', 'utf8'))
  console.log(`MEASURE action shown ${appeared - activated} ms after the Registry activated the provider`)
  assert.ok(appeared - activated <= 5000, `shown after ${appeared - activated} ms`)
  assert.equal(await tab.evaluate(() => window.fixtureMounted), true, 'the host tab reloaded')
  assert.equal(await unmounts(), unmountsBefore, 'the host module was remounted')
  assert.deepEqual(await tab.evaluate(() => window.fixtureProviders), [[], [provider]])
  assert.equal(await tab.evaluate(() => window.fixtureStopped), 1)
  pass('activating the provider showed its action in the open host within 5 s, with no reload or remount')

  // The served action and point constraints.
  const served = await catalog(administrator)
  assert.deepEqual(served.actions, [{id: action, host, point, pointVersion: '1.0.0', provider, label, order: 10,
    handler: 'open-fixture', context: ['email', 'displayName']}])
  assert.deepEqual(served.points, {[point]: {fields: {email: {maxLength: 254, format: 'email'}, displayName: {maxLength: 200}}}})
  const memberCatalog = await catalog(member)
  assert.ok(memberCatalog.applications.some(app => app.pluginId === host))
  assert.ok(!memberCatalog.applications.some(app => app.pluginId === provider))
  assert.deepEqual([memberCatalog.actions, memberCatalog.points], [[], {}])

  // The administrator sees the Shell-drawn menu; the refused anchors stay empty (CA-8).
  await menu(tab).click()
  assert.deepEqual(await tab.locator('.fixture-actions button').allTextContents(), [label])
  for (const anchor of await tab.locator('.fixture-refused').all()) {
    assert.equal(await anchor.locator('*').count(), 0, `the Shell drew into the ${await anchor.getAttribute('data-case')} anchor`)
  }
  assert.equal(await tab.locator('.fixture-refused').count(), 6)
  pass('the Shell drew the contributed action only in the host\'s own declared point; anchors naming a plugin, an '
    + 'action ID, a path, a URL, an undeclared point or a node outside the host stayed empty')

  // CA-5 and CA-8: the dispatch carries exactly the declared fields, ignores the host's destination options and
  // opens the provider's own root; no value reaches the address bar or history.
  await item(tab).click()
  await tab.waitForURL(url => url.pathname.replace(/\/$/, '') === providerPath.slice(0, -1))
  const received = await tab.locator('.fixture-received').textContent()
  assert.ok(received.startsWith('open-fixture '), received)
  assert.deepEqual(JSON.parse(received.slice('open-fixture '.length)), {email: values.email, displayName: values.displayName})
  assert.ok(!(await exposed(tab)).includes('ca5-marker'), 'an action value reached the address or history')
  await tab.reload()
  await tab.getByRole('heading', {name: 'Calendar fixture'}).waitFor()
  assert.equal(await tab.locator('.fixture-received').count(), 0, 'the action values survived a reload')
  pass('Open in fixture provider opened the provider root with only email and displayName (extra host fields dropped); '
    + 'the host\'s plugin, path, URL, organization and action options were ignored; values left no trace in the '
    + 'address, history or a reload')

  for (const [name, supplied] of [['an oversized name', {...values, displayName: 'x'.repeat(201)}],
    ['a malformed email', {...values, email: 'not an address ca5-marker'}]]) {
    await openHost(tab, supplied)
    await menu(tab).click()
    await item(tab).click()
    await tab.locator('.fixture-actions').getByText('This action cannot be used with this item.', {exact: true}).waitFor()
    assert.equal(new URL(tab.url()).pathname, hostPath)
    await tab.getByRole('heading', {name: 'Calendar fixture'}).waitFor()
    pass(`${name} refused the action with a message; the host stayed mounted and nothing navigated`)
  }

  // CA-3: the member never received the action; opening the provider directly is refused by the Gateway.
  const memberProvider = await member.request.get(`${origin}/api/v1/plugins/${provider}/summary`,
    {headers: {Origin: origin, 'X-FP-Organization': org}})
  assert.equal(memberProvider.status(), 403)
  const moduleUri = `${origin}/api/v1/ui/${org}/${provider}/${served.applications.find(app => app.pluginId === provider).entryDigest.slice(7)}`
  assert.equal((await administrator.request.get(moduleUri)).status(), 200)
  const module = await member.request.get(moduleUri)
  assert.ok(!module.ok(), `the member loaded the provider module: ${module.status()}`)

  // CA-6: a stale second tab, then revocation of the administrator's provider entitlement.
  await openHost(tab)
  await tab.evaluate(() => { window.fixtureMounted = true })
  await item(tab).waitFor({state: 'attached'})
  const staleTab = await page(administrator)
  let stale = JSON.stringify(served)
  await staleTab.route('**/api/v1/registry/contributions', route => stale
    ? route.fulfill({status: 200, contentType: 'application/json', body: stale, headers: {'cache-control': 'no-store'}})
    : route.continue())
  await openHost(staleTab)
  await writeFile(state + 'revoke-provider', '1')
  await until(() => access(state + 'provider-revocation-ms').then(() => true, () => false))
  await item(tab).waitFor({state: 'detached', timeout: 15000})
  const withdrawn = Date.now()
  const revoked = Number(await readFile(state + 'provider-revocation-ms', 'utf8'))
  console.log(`MEASURE action withdrawn ${withdrawn - revoked} ms after the entitlement revocation was committed`)
  assert.ok(withdrawn - revoked <= 5000, `withdrawn after ${withdrawn - revoked} ms`)
  assert.equal(await tab.evaluate(() => window.fixtureMounted), true, 'the host tab reloaded')
  await tab.getByRole('heading', {name: 'Calendar fixture'}).waitFor()
  assert.deepEqual((await catalog(administrator)).actions, [])
  assert.deepEqual(await tab.evaluate(() => window.fixtureProviders.at(-1)), [])
  assert.deepEqual(await memberTab.evaluate(() => window.fixtureProviders), [[]])
  pass('provider subscriptions follow activation and withdrawal, exclude unauthorized members and stop on unsubscribe')
  pass('revoking the provider entitlement withdrew the action from the open host within 5 s; the host stayed mounted')

  await menu(staleTab).click()
  await item(staleTab).waitFor()
  await staleTab.waitForResponse(response => response.url().endsWith('/api/v1/registry/contributions'))
  stale = undefined
  await item(staleTab).click()
  await staleTab.locator('.fixture-actions').getByText('This action is no longer available.', {exact: true}).waitFor()
  assert.equal(new URL(staleTab.url()).pathname, hostPath)
  pass('a click on a stale menu showed "This action is no longer available." and did not navigate')

  assert.equal(await memberTab.evaluate(() => window.fixtureSeen), 0)
  assert.equal(await memberTab.locator('.fixture-actions *').count(), 0)
  assert.deepEqual((await catalog(member)).actions, [])
  pass('the ungranted member never saw the action in the API or the DOM, and the Gateway refused its provider '
    + 'route and module')
  assert.deepEqual(errors, [])
} finally {
  await browser.close()
}
