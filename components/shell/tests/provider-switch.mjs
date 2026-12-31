// PRD 0054. Capability provider administration in the administrative Shell, and the switch a consumer sees through a
// workspace Gateway, against real Identity, Authorization, Registry and Audit (run-browser.sh with
// FP_TEST_ADMIN_SHELL=1 FP_TEST_PROVIDER_SWITCH=1). The providers are synthetic workloads.
import assert from 'node:assert/strict'
import {createHmac} from 'node:crypto'
import {access, readFile, rm, writeFile} from 'node:fs/promises'
import {chromium} from 'playwright-core'

const origin = 'https://localhost:8446'
const workspace = 'https://localhost:8452'
const capability = 'org.fuzzypeanut.provider.events'
const native = 'org.fuzzypeanut.provider'
const mirror = 'org.fuzzypeanut.mirror'
const consumer = 'org.fuzzypeanut.calendar'
const credentials = JSON.parse(await readFile('/fixture-ready/credentials.json', 'utf8'))
function totp() {
  const time = Buffer.alloc(8)
  time.writeBigUInt64BE(BigInt(Math.floor(Date.now() / 30_000)))
  const hmac = createHmac('sha1', Buffer.from(credentials.seed, 'hex')).update(time).digest()
  return String((hmac.readUInt32BE(hmac.at(-1) & 15) & 0x7fffffff) % 1_000_000).padStart(6, '0')
}
async function harness(command, answer) {
  await writeFile(`/fixture-ready/${command}`, '')
  for (let attempt = 0; attempt < 100; attempt++) {
    try { await access(`/fixture-ready/${answer}`); break }
    catch { await new Promise(resolve => setTimeout(resolve, 100)) }
  }
  const text = await readFile(`/fixture-ready/${answer}`, 'utf8')
  await rm(`/fixture-ready/${answer}`)
  return text
}
const consumerState = async () => JSON.parse(await harness('record-consumer', 'consumer.json'))

const browser = await chromium.launch({args:['--no-sandbox']})
try {
  const context = await browser.newContext({ignoreHTTPSErrors:true, viewport:{width:1280, height:900}})
  const page = await context.newPage()
  const errors = []
  page.on('pageerror', error => errors.push(error.message))
  await page.goto(origin)
  if (Date.now() % 30_000 > 27_000) await new Promise(resolve => setTimeout(resolve, 3100))
  await page.getByLabel('Sign-in name').fill(credentials.login)
  await page.getByLabel('Password', {exact:true}).fill(credentials.password)
  await page.getByLabel('Verification code').fill(totp())
  const signedIn = page.waitForResponse(response => response.url().endsWith('/api/v1/auth/local/login'))
  await page.getByRole('button', {name:'Sign in', exact:true}).click()
  assert.equal((await signedIn).status(), 200)

  const headers = {'X-FP-Organization':'org-household'}
  const read = path => context.request.get(workspace + path, {headers})
  const call = () => read(`/api/v1/capabilities/${capability}/v1/summary`)
  const optional = async () => {
    const reply = await read('/api/v1/registry/contributions')
    assert.equal(reply.status(), 200)
    return (await reply.json()).applications.find(application => application.pluginId === consumer).optionalCapabilities
  }
  const administer = (method, body, revision, organization = 'org-household') => page.evaluate(async request => {
    const response = await fetch('/api/v1/admin/capability-providers', {method:request.method, headers:{
      'X-FP-Organization':request.organization, ...(request.body ? {'If-Match':`"${request.revision}"`,
        'Idempotency-Key':crypto.randomUUID(), 'Content-Type':'application/json'} : {})},
      body:request.body && JSON.stringify(request.body)})
    return {status:response.status, body:await response.json().catch(() => null)}
  }, {method, body, revision, organization})

  // Before the change the owning package serves the capability, and the consumer addresses only the capability.
  const before = await consumerState()
  assert.equal((await (await call()).json()).provider, native)
  assert.deepEqual(await optional(), {[capability]:'1.0.0'})
  assert.equal((await read(`/api/v1/capabilities/${capability}/v2/summary`)).status(), 403)
  assert.equal((await context.request.get(`${origin}/api/v1/capabilities/${capability}/v1/summary`, {headers})).status(), 404)
  console.log('PASS a capability address reaches the owning provider, and neither another major version nor the administrative origin serves it')

  const nav = page.getByRole('navigation', {name:'Workspace'})
  await nav.getByRole('combobox', {name:'Organization'}).selectOption('org-household')
  await nav.getByRole('button', {name:'Capability providers', exact:true}).click()
  const section = page.getByRole('region', {name:capability})
  const providers = section.getByRole('table', {name:`Providers of ${capability}`})
  const row = name => providers.getByRole('row').filter({hasText:name})
  await row('Fixture events').getByText('(in use)').waitFor()
  await row('Fixture mirror').getByText('org.fuzzypeanut.mirror.recurrence').waitFor()
  await row('Fixture mirror').getByText('Not tested').waitFor()
  await section.getByRole('row').filter({hasText:consumer}).getByRole('cell', {name:'Available', exact:true}).waitFor()
  const use = section.getByRole('button', {name:'Use Fixture mirror'})
  assert.equal(await use.isDisabled(), true)
  const listed = (await administer('GET')).body
  const candidate = listed.capabilities.find(item => item.capability === capability).providers
    .find(provider => provider.pluginId === mirror).candidate
  const change = {operation:'select', capability, pluginId:mirror, candidate}
  const untested = await administer('PUT', change, listed.revision)
  assert.deepEqual([untested.status, untested.body], [409, {code:'TEST_REQUIRED'}])
  assert.equal((await administer('PUT', {...change, operation:'test', code:'WORKLOAD_UNAVAILABLE'}, listed.revision)).status, 400)
  console.log('PASS providers show their signed limits, and an untested provider cannot be selected in the Shell or at the API')

  await section.getByRole('button', {name:'Test connection to Fixture mirror'}).click()
  await page.getByRole('status').filter({hasText:'The connection test of Fixture mirror passed.'}).waitFor()
  await use.focus()
  await page.keyboard.press('Enter')
  const dialog = page.getByRole('dialog', {name:'Replace provider'})
  await dialog.getByText('org.fuzzypeanut.mirror.recurrence').waitFor()
  await dialog.getByRole('button', {name:'Confirm provider change'}).focus()
  await page.keyboard.press('Enter')
  await page.getByRole('status').filter({hasText:`Fixture mirror now provides ${capability}.`}).waitFor()
  await row('Fixture mirror').getByText('(in use)').waitFor()
  if (process.env.FP_TEST_SCREENSHOTS === '1') await page.screenshot({path:'/fixture-ready/capability-providers.png', fullPage:true})

  // The same consumer release and activation now reach the other package at the same address.
  assert.equal((await (await call()).json()).provider, mirror)
  assert.deepEqual(await optional(), {[capability]:'1.1.0'})
  assert.deepEqual(await consumerState(), before)
  console.log('PASS the approved switch reached another package at the same address with the consumer release and activation unchanged')

  // The Registry reports this only for a device protocol (provider_admin.py), so the reply is completed here.
  const unserved = section.getByRole('status').filter({hasText:'Connected devices, such as phones, cannot sync through this provider.'})
  assert.equal(await unserved.count(), 0)
  const providerList = origin + '/api/v1/admin/capability-providers'
  await page.route(providerList, async route => {
    const response = await route.fetch()
    const body = await response.json()
    body.capabilities.find(item => item.capability === capability).devicesUnserved = true
    await route.fulfill({response, json:body})
  })
  await nav.getByRole('button', {name:'Manage plugins', exact:true}).click()
  await nav.getByRole('button', {name:'Capability providers', exact:true}).click()
  await unserved.getByText('Devices cannot use a capability that another kind of plugin owns.').waitFor()
  // Manage plugins asks for the list as well, and leaving the page can let that answer come after this one.
  await page.unrouteAll({behavior:'wait'})
  console.log('PASS the page says when connected devices are not served by the selected provider')

  // Both upgrade dialogs say what an upgrade of the selected provider interrupts. Only the two lists are fixed answers
  // here; provider_admin.py checks that the Registry reports the capabilities.
  const release = {pluginId:mirror, name:'Fixture mirror', publisher:'org.fuzzypeanut', version:'9.0.0', reselection:[capability]}
  for (const [entry, path, title, listing] of [
    ['Manage plugins', '/api/v1/admin/plugins/upgrade', 'Review plugin release change', {generation:1, installations:[],
      packages:[{...release, candidate:'sha256:' + 'a'.repeat(64), activeVersion:'1.0.0', providers:[],
        architecture:'amd64', permissions:[], frontend:false}]}],
    ['Available plugins', '/api/v1/admin/plugins/available', 'Review plugin upgrade', {revision:1, sources:[], requests:[],
      plugins:[{...release, source:'fixture', trusted:true, architectures:['amd64'], installedVersion:'1.0.0',
        installedRevoked:false, operation:'upgrade'}]}],
  ]) {
    await page.route(origin + path, route => route.request().method() === 'GET' ? route.fulfill({json:listing})
      : route.fulfill({status:409, json:{code:'REVIEW_REQUIRED'}}))
    await nav.getByRole('button', {name:entry, exact:true}).click()
    await page.getByRole('button', {name:'Upgrade Fixture mirror 9.0.0', exact:true}).click()
    const review = page.getByRole('dialog', {name:title})
    const notice = review.getByRole('status').filter({hasText:'This plugin is the selected provider of'})
    await notice.waitFor()
    assert.equal((await notice.innerText()).replace(/\s+/g, ' ').trim(), `This plugin is the selected provider of ${capability}, in ` +
      'another release. With this release the capability is unavailable until you test the release and select it under ' +
      'Capability providers. If a plugin requires it, that plugin must be disabled first.')
    await page.keyboard.press('Escape')
    await review.waitFor({state:'hidden'})
    await page.unroute(origin + path)
  }
  // The page reads four lists of releases. A click belongs to the row it began on, whatever the lists do meanwhile:
  // the dialogs of all releases have the same title, so a wrong one is easy to confirm.
  const lists = {install:[], upgrade:[], rollback:[], enable:[{...release, name:'Fixture disabled', reselection:[], candidate:'sha256:' + 'c'.repeat(64),
    activeVersion:'1.0.0', providers:[], architecture:'amd64', permissions:[], frontend:false}]}
  const other = {...lists.enable[0], pluginId:native, name:'Fixture other', candidate:'sha256:' + 'd'.repeat(64)}
  let answer
  const withheld = new Promise(resolve => { answer = resolve })
  for (const operation of Object.keys(lists)) {
    await page.route(origin + '/api/v1/admin/plugins/' + operation, async route => {
      if (operation === 'upgrade') await withheld
      await route.fulfill({json:{generation:1, installations:[], packages:lists[operation]}})
    })
  }
  const answered = page.waitForResponse(origin + '/api/v1/admin/plugins/enable')
  await nav.getByRole('button', {name:'Manage plugins', exact:true}).click()
  await answered
  await page.waitForTimeout(500)
  const reenable = page.getByRole('button', {name:'Re-enable Fixture disabled 9.0.0', exact:true})
  assert.equal(await reenable.count(), 0, 'a release is offered while a list that can move it is missing')
  answer()
  await reenable.hover()
  await page.mouse.down()
  lists.upgrade.push(other)
  await page.getByRole('button', {name:'Upgrade Fixture other 9.0.0', exact:true}).waitFor()
  await page.mouse.up()
  await page.waitForTimeout(500)
  assert.equal(await page.getByRole('dialog').count(), 0, 'a click that began on one release opened the dialog of another')
  await reenable.click()
  await page.getByRole('dialog', {name:'Review plugin release change'}).getByText('Re-enable Fixture disabled 9.0.0?').waitFor()
  await page.keyboard.press('Escape')
  for (const operation of Object.keys(lists)) await page.unroute(origin + '/api/v1/admin/plugins/' + operation)
  console.log('PASS a release list that arrives late or changes under the pointer never opens the dialog of another release')
  await nav.getByRole('button', {name:'Capability providers', exact:true}).click()
  await row('Fixture mirror').getByText('(in use)').waitFor()
  console.log('PASS both upgrade dialogs name the capability that an upgrade of its selected provider makes unavailable')

  // PRD 0054 P-2: the provider declares settings v1. Only the administrative Shell reaches them, at both of its levels.
  const manage = (path, change, organization = 'org-household') => page.evaluate(async request => {
    const response = await fetch('/api/v1/admin/' + request.path, {method:request.change ? 'PUT' : 'GET',
      headers:{'X-FP-Organization':request.organization, 'Content-Type':'application/json'},
      body:request.change && JSON.stringify(request.change)})
    return {status:response.status, body:await response.json().catch(() => null)}
  }, {path, change, organization})
  const limit = mirror + '.limit', token = mirror + '.access-token'
  for (const level of ['server', 'organization']) {
    const list = await manage('application-settings/' + level)
    assert.equal(list.status, 200)
    // The other provider declares no settings, so it is not listed.
    assert.deepEqual(list.body.applications.map(application => application.id), [mirror], level)
  }
  await nav.getByRole('button', {name:'Server settings', exact:true}).click()
  await page.getByRole('region', {name:'Application settings', exact:true})
    .getByRole('button', {name:'Fixture mirror settings', exact:true}).click()
  const editor = page.getByRole('dialog', {name:'Fixture mirror settings', exact:true})
  await editor.getByLabel('Maximum').fill('40')
  await editor.getByRole('button', {name:'Save application setting', exact:true}).click()
  await editor.getByText('Application setting saved.', {exact:true}).waitFor()
  await editor.getByRole('button', {name:'Close', exact:true}).click()
  const stored = (await manage('application-settings/server/' + mirror)).body
  assert.deepEqual(stored.snapshot, {revision:2, values:{[limit]:{max:40}}})
  assert.deepEqual(stored.settings.map(setting => setting.id), [limit])
  const organizationSettings = 'application-settings/organization/' + mirror
  const write = {revision:0, requestId:crypto.randomUUID(), values:{[token]:'shown to administrators'}}
  assert.equal((await manage(organizationSettings, write)).status, 200)
  assert.equal((await manage(organizationSettings, {...write, requestId:crypto.randomUUID()})).status, 409)
  // A name like a secret's protects nothing: the value comes back as it was written.
  const second = (await manage(organizationSettings)).body
  assert.deepEqual(second.snapshot.values, {[token]:'shown to administrators'})
  assert.deepEqual(second.settings.map(setting => setting.id), [limit, token])
  assert.equal(second.settings.some(setting => setting.private), false)
  console.log('PASS an administrator changes the settings v1 of a provider at the server and organization levels')

  // The workspace lists no provider and gives its settings away to nobody, this administrator included.
  const settings = `/api/v1/plugins/${mirror}/settings`
  const inWorkspace = async request => {
    const reply = await request.get(workspace + '/api/v1/registry/contributions', {headers})
    assert.equal(reply.status(), 200)
    const text = await reply.text()
    assert.equal(text.includes(mirror) || text.includes(settings) || text.includes('configurationPath'), false)
    assert.equal(JSON.parse(text).applications.some(application => [mirror, native].includes(application.pluginId)), false)
    assert.equal((await request.get(`${workspace}/api/v1/registry/settings/${mirror}`, {headers})).status(), 403)
    assert.equal((await request.get(`${workspace}/api/v1/capabilities/${capability}/v1/settings/organization`, {headers})).status(), 403)
    assert.equal((await request.get(`${workspace}/api/v1/admin/application-settings/organization`, {headers})).status(), 404)
  }
  await inWorkspace(context.request)
  const member = await browser.newContext({ignoreHTTPSErrors:true})
  try {
    const {login, password, recovery} = credentials.ordinary
    assert.equal((await member.request.post(origin + '/api/v1/auth/local/recover',
      {headers:{Origin:origin}, data:{login, password, code:recovery}})).status(), 200)
    await inWorkspace(member.request)
    for (const level of ['server', 'organization']) {
      assert.equal((await member.request.get(`${workspace}${settings}/${level}`, {headers})).status(), 403)
      const listing = await member.request.get(`${origin}/api/v1/admin/application-settings/${level}`, {headers})
      assert.equal(listing.status() === 403 || (await listing.json()).applications.length === 0, true)
      assert.equal((await member.request.get(`${origin}/api/v1/admin/application-settings/${level}/${mirror}`, {headers})).status(), 403)
    }
  } finally { await member.close() }
  const personal = await context.newPage()
  await personal.goto(workspace)
  await personal.getByRole('navigation', {name:'Workspace'}).getByRole('combobox', {name:'Organization'}).selectOption('org-household')
  await personal.getByRole('button', {name:'Account', exact:true}).first().click()
  await personal.getByRole('heading', {name:'Account', exact:true}).first().waitFor()
  await personal.waitForTimeout(1000)
  assert.equal(await personal.getByText('Fixture mirror').count(), 0)
  await personal.close()
  await nav.getByRole('button', {name:'Capability providers', exact:true}).click()
  await row('Fixture mirror').getByText('An administrator changes its settings under Server settings or Organization settings.').waitFor()
  assert.equal(await row('Fixture events').getByText('An administrator changes its settings').count(), 0)
  console.log('PASS neither the workspace, Personal settings, the capability address nor an ordinary member reaches the settings of a provider')

  // A failed provider stays selected and the capability is unavailable: nothing falls back.
  await harness('stop-mirror', 'mirror-stopped')
  await section.getByRole('button', {name:'Test connection to Fixture mirror'}).click()
  await page.getByRole('status').filter({hasText:'The connection test of Fixture mirror failed.'}).waitFor()
  await row('Fixture mirror').getByText('It did not answer or could not prove its identity').waitFor()
  assert.equal((await call()).status(), 503)
  assert.deepEqual(await optional(), {})
  // The consumer itself goes on working: its own route answers as before.
  const ordinary = await read(`/api/v1/plugins/${consumer}/summary`)
  assert.deepEqual([ordinary.status(), (await ordinary.json()).status], [200, 'fixture-ready'])
  console.log('PASS a stopped provider fails its test and leaves only the capability unavailable, without a fallback')

  await section.getByRole('button', {name:'Use the default provider'}).click()
  await page.getByRole('dialog', {name:'Use the default provider'}).getByRole('button', {name:'Confirm provider change'}).click()
  await page.getByRole('status').filter({hasText:'uses its default provider again.'}).waitFor()
  assert.equal((await (await call()).json()).provider, native)
  assert.deepEqual(await consumerState(), before)
  const history = page.getByRole('table', {name:'Recent provider changes'})
  for (const [name, count] of [['Reset to default', 1], ['Selected', 1], ['Tested, failed', 1], ['Tested, passed', 1]]) {
    assert.equal(await history.getByRole('rowheader', {name, exact:true}).count(), count, name)
  }
  console.log('PASS the reset returned the owning provider and every change is in the history')

  await nav.getByRole('button', {name:'Audit', exact:true}).click()
  const records = page.getByRole('table', {name:'Organization security events'})
  for (const [action, target] of [['fp.registry.provider.testpassed', `${capability}:${mirror}`],
    ['fp.registry.provider.select', `${capability}:${mirror}`], ['fp.registry.provider.testfailed', `${capability}:${mirror}`], ['fp.registry.provider.reset', capability]]) {
    let found = false
    for (let attempt = 0; attempt < 20 && !found; attempt++) {
      await page.getByLabel('Action', {exact:true}).fill(action)
      await page.getByRole('button', {name:'Apply filters'}).click()
      await page.waitForTimeout(500)
      found = await records.getByRole('cell', {name:target, exact:true}).count() === 1
      if (!found) {
        await page.getByRole('button', {name:'Clear filters'}).click()
        await page.waitForTimeout(500)
      }
    }
    assert.ok(found, `Audit record ${action} ${target}`)
  }
  console.log('PASS each provider test, selection and reset is in the organization Audit ledger')

  // PRD 0103, AC-01: from the installation of an application that offers text assistance to the command in another one.
  // The harness's test adapter installs it. provider_admin.py checks what the selection follows and what ends it.
  const text = page.getByRole('region', {name:'Text assistance', exact:true})
  const calendar = await context.newPage()
  calendar.on('pageerror', error => errors.push(error.message))
  await calendar.addInitScript(() => sessionStorage.setItem('fixture.text', 'yes'))
  const rewrite = calendar.getByRole('button', {name:'Rewrite this text', exact:true})
  const openCalendar = async command => {
    await calendar.goto(`${workspace}/apps/org-household/${consumer}`)
    await calendar.getByText('text of a member', {exact:true}).waitFor()
    if (command) await rewrite.waitFor()
    else assert.equal(await rewrite.count(), 0)
  }
  await nav.getByRole('combobox', {name:'Organization'}).selectOption('org-household')
  await nav.getByRole('button', {name:'Capability providers', exact:true}).click()
  await section.waitFor()
  assert.equal(await text.count(), 0)
  await openCalendar(false)
  await harness('install-assistant', 'assistant-installed')
  await nav.getByRole('button', {name:'Available plugins', exact:true}).click()
  await page.getByRole('status').filter({hasText:'Text assistance is not available to members yet. Choose the application that provides it: Fixture assistant.'}).waitFor()
  await openCalendar(false)
  await nav.getByRole('button', {name:'Manage plugins', exact:true}).click()
  await page.getByRole('status').filter({hasText:'Text assistance is not available to members yet.'}).waitFor()
  if (process.env.FP_TEST_SCREENSHOTS === '1') await page.screenshot({path:'/fixture-ready/interface-installed.png', fullPage:true})
  await page.getByRole('button', {name:'Choose who provides text assistance', exact:true}).click()
  await text.getByText('Text assistance is not available to members, because no application is selected.').waitFor()
  const take = text.getByRole('button', {name:'Use Fixture assistant', exact:true})
  assert.equal(await take.isDisabled(), true)
  await text.getByRole('button', {name:'Test connection to Fixture assistant'}).click()
  await page.getByRole('status').filter({hasText:'The connection test of Fixture assistant passed.'}).waitFor()
  await take.focus()
  await page.keyboard.press('Enter')
  const choice = page.getByRole('dialog', {name:'Choose who provides text assistance'})
  await choice.getByText('later updates of it keep the selection').waitFor()
  if (process.env.FP_TEST_SCREENSHOTS === '1') await page.screenshot({path:'/fixture-ready/interface-choice.png', fullPage:true})
  await choice.getByRole('button', {name:'Confirm provider change'}).focus()
  await page.keyboard.press('Enter')
  await page.getByRole('status').filter({hasText:'Text assistance is now provided by Fixture assistant.'}).waitFor()
  await text.getByText('Text assistance is provided by Fixture assistant.').waitFor()
  if (process.env.FP_TEST_SCREENSHOTS === '1') await page.screenshot({path:'/fixture-ready/interface-selected.png', fullPage:true})
  await openCalendar(true)
  await rewrite.click()
  const assistant = calendar.getByRole('dialog', {name:'Assistant: Fixture assistant'})
  await assistant.getByText('text of a member', {exact:true}).waitFor()
  await assistant.getByRole('button', {name:'Replace', exact:true}).click()
  await calendar.getByText('TEXT OF A MEMBER', {exact:true}).waitFor()
  console.log('PASS after an installation the Shell leads to the choice, and only then another application has its command')

  // The settings of the application lead to the same place.
  await nav.getByRole('button', {name:'Organization settings', exact:true}).click()
  await page.getByRole('region', {name:/Application settings|Workspace application defaults/})
    .getByRole('button', {name:/^Fixture assistant (settings|defaults)$/}).click()
  const settingsDialog = page.getByRole('dialog', {name:/^Fixture assistant (settings|defaults)$/})
  await settingsDialog.getByRole('status').filter({hasText:'Text assistance is provided by Fixture assistant.'}).waitFor()
  if (process.env.FP_TEST_SCREENSHOTS === '1') await page.screenshot({path:'/fixture-ready/interface-settings.png', fullPage:true})
  await settingsDialog.getByRole('button', {name:'Change who provides text assistance', exact:true}).click()
  await text.getByRole('button', {name:'Turn off text assistance', exact:true}).click()
  const off = page.getByRole('dialog', {name:'Turn off text assistance'})
  await off.getByText('Text assistance will no longer be available to members.').waitFor()
  await off.getByRole('button', {name:'Confirm provider change'}).click()
  await page.getByRole('status').filter({hasText:'Text assistance is no longer available to members.'}).waitFor()
  await openCalendar(false)
  await calendar.close()
  console.log('PASS the settings of the application lead to the choice, and turning it off takes the command away')

  // org-work grants platform.providers.manage to no one.
  await nav.getByRole('combobox', {name:'Organization'}).selectOption('org-work')
  await nav.getByRole('button', {name:'Capability providers', exact:true}).click()
  await page.getByRole('alert').filter({hasText:'You do not have permission to manage capability providers.'}).waitFor()
  assert.equal((await administer('GET', undefined, 0, 'org-work')).status, 403)
  assert.equal((await administer('PUT', {operation:'reset', capability}, 0, 'org-work')).status, 403)
  console.log('PASS an administrator without platform.providers.manage is refused in the Shell and at the API')
  assert.deepEqual(errors, [])
} finally { await browser.close() }
