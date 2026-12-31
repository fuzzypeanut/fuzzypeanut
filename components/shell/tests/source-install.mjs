// PRD 0031 increment 6: one-click installation from a local directory source in the administrative Shell, against
// real Identity, Authorization, Registry (serving and fetcher) and Audit (run-browser.sh with FP_TEST_ADMIN_SHELL=1
// FP_TEST_SOURCE_INSTALL=1). The deployment controller is not part of this harness: the activation is written by the
// harness's test adapter (source_fixture.py). The installed page opening is qualified by the installer (IN-8).
import assert from 'node:assert/strict'
import {createHmac} from 'node:crypto'
import {readFile, unlink, writeFile} from 'node:fs/promises'
import {chromium} from 'playwright-core'

const origin = 'https://localhost:8446'
const credentials = JSON.parse(await readFile('/fixture-ready/credentials.json', 'utf8'))
function totp() {
  const time = Buffer.alloc(8)
  time.writeBigUInt64BE(BigInt(Math.floor(Date.now() / 30_000)))
  const hmac = createHmac('sha1', Buffer.from(credentials.seed, 'hex')).update(time).digest()
  return String((hmac.readUInt32BE(hmac.at(-1) & 15) & 0x7fffffff) % 1_000_000).padStart(6, '0')
}
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
async function harness(command) {
  await unlink(`/fixture-ready/${command}-complete`).catch(() => {})
  await writeFile(`/fixture-ready/${command}`, '')
  for (let attempt = 0; attempt < 120; attempt++) {
    try { await readFile(`/fixture-ready/${command}-complete`); return } catch { await sleep(250) }
  }
  throw new Error(`harness command ${command} did not complete`)
}
/** [source installations, fetch jobs, Notes candidates] as the harness reads them from the Registry database. */
async function unstaged() {
  await unlink('/fixture-ready/source-unstaged.json').catch(() => {})
  await writeFile('/fixture-ready/source-unstaged', '')
  for (let attempt = 0; attempt < 120; attempt++) {
    try { return JSON.parse(await readFile('/fixture-ready/source-unstaged.json', 'utf8')) } catch { await sleep(250) }
  }
  throw new Error('harness did not report staged state')
}

const browser = await chromium.launch({args:['--no-sandbox']})
try {
  const context = await browser.newContext({ignoreHTTPSErrors:true, viewport:{width:1280, height:900}})
  const page = await context.newPage()
  const errors = []
  page.on('pageerror', error => errors.push(error.message))
  await page.goto(origin)
  if (Date.now() % 30_000 > 27_000) await sleep(3100)
  await page.getByLabel('Sign-in name').fill(credentials.login)
  await page.getByLabel('Password', {exact:true}).fill(credentials.password)
  await page.getByLabel('Verification code').fill(totp())
  const signedIn = page.waitForResponse(response => response.url().endsWith('/api/v1/auth/local/login'))
  await page.getByRole('button', {name:'Sign in', exact:true}).click()
  assert.equal((await signedIn).status(), 200)
  const nav = page.getByRole('navigation', {name:'Workspace'})
  async function openAvailable() {
    await nav.getByRole('combobox', {name:'Organization'}).selectOption('org-household')
    await nav.getByRole('button', {name:'Available plugins', exact:true}).click()
  }
  await openAvailable()

  // Opening the view asks the fetcher to refresh; the list comes only from the verified index.
  const table = page.getByRole('table', {name:'Available plugins'})
  const notes = table.getByRole('row').filter({has:page.getByRole('rowheader', {name:/^Notes/})})
  await notes.getByRole('button', {name:'Install Notes 1.0.0'}).waitFor({timeout:60_000})
  await notes.getByText('org.example', {exact:true}).waitFor()
  console.log('PASS the Available view lists the verified index of the enabled source after refreshing on open')

  await table.getByRole('button', {name:'Install Search 1.0.0'}).click()
  const provider = page.getByRole('group', {name:'Capability provider'})
  await provider.getByText('org.example.search.events · 1.0.0').waitFor({timeout:30_000})
  await provider.getByText('Declared support org.example.search.read').waitFor()
  await provider.getByText('Unsupported features org.example.search.archive').waitFor()
  await provider.getByText('Available scopes installation, organization').waitFor()
  await provider.getByText('Deployment targets Compose, Helm').waitFor()
  await provider.getByText('Migration covers configuration only').waitFor()
  await provider.getByText('Provider contracts').click()
  await provider.getByText('Contract range >=1.0.0 <2.0.0').waitFor()
  await provider.getByText(/Configuration .*configuration\.schema\.json .*sha256:[a-f0-9]{64}/).waitFor()
  const signedReview = await provider.textContent()
  await page.keyboard.press('Escape')
  console.log('PASS signed provider review lists the contract, features, limitations, targets, scopes and migration')

  // Acceptance 2: refusals carry stable codes and nothing is recorded, fetched or staged.
  await table.getByRole('button', {name:'Install Forged notes 1.0.0'}).click()
  let dialog = page.getByRole('dialog', {name:'Review plugin installation'})
  await dialog.getByText('The package signature does not match a trusted publisher key.').waitFor({timeout:30_000})
  await page.keyboard.press('Escape')
  const api = await page.evaluate(async () => {
    const headers = {'X-FP-Organization':'org-household'}
    const listed = await (await fetch('/api/v1/admin/plugins/available', {headers})).json()
    const put = async (path, body) => {
      const response = await fetch(path, {method:'PUT', headers:{...headers, 'If-Match':`"${listed.revision}"`,
        'Idempotency-Key':crypto.randomUUID(), 'Content-Type':'application/json'}, body:JSON.stringify(body)})
      return [response.status, await response.json().catch(() => null)]
    }
    const selection = {source:'household', pluginId:'org.example.notes', version:'1.0.0', architecture:'amd64'}
    let review
    for (let attempt = 0; attempt < 60; attempt++) {
      review = await put('/api/v1/admin/plugins/available', {operation:'review', ...selection})
      if (review[0] !== 200 || review[1].state === 'ready') break
      await new Promise(resolve => setTimeout(resolve, 500))
    }
    const digest = review[1].manifestDigest
    return {
      review: [review[0], review[1].state, review[1].permissions?.map(item => item.id), review[1].frontend],
      grants: await put('/api/v1/admin/plugins/available', {operation:'install', ...selection, manifestDigest:digest,
        grants:[], frontend:true}),
      frontend: await put('/api/v1/admin/plugins/available', {operation:'install', ...selection, manifestDigest:digest,
        grants:['org.example.notes.read'], frontend:false}),
      unknown: await put('/api/v1/admin/plugins/available', {operation:'review', ...selection, version:'9.9.9'}),
      stale: await put('/api/v1/admin/plugins/available', {operation:'install', ...selection,
        manifestDigest:'sha256:' + '0'.repeat(64), grants:['org.example.notes.read'], frontend:true}),
      upgrade: await put('/api/v1/admin/plugins/available/upgrade', {operation:'install', ...selection}),
      undeclaredSecret: await put('/api/v1/admin/plugins/available', {operation:'install', ...selection,
        manifestDigest:digest, grants:['org.example.notes.read'], frontend:true, secrets:{token:'operator'}}),
    }
  })
  assert.deepEqual(api.review, [200, 'ready', ['org.example.notes.read'], true])
  assert.deepEqual(api.grants, [409, {code:'GRANT_REQUIRED'}])
  assert.deepEqual(api.frontend, [409, {code:'FRONTEND_UNAPPROVED'}])
  assert.deepEqual(api.unknown, [409, {code:'VERSION_UNKNOWN'}])
  assert.deepEqual(api.stale, [409, {code:'STALE_GENERATION'}])
  assert.equal(api.upgrade[0], 400)
  assert.deepEqual(api.undeclaredSecret, [409, {code:'INVALID_INPUTS'}])
  assert.deepEqual(await unstaged(), [0, 0, 0])
  console.log('PASS refusals return stable codes and record, fetch and stage nothing')

  // One confirmation, with "Allow members to open Notes".
  await notes.getByRole('button', {name:'Install Notes 1.0.0'}).click()
  dialog = page.getByRole('dialog', {name:'Review plugin installation'})
  await dialog.getByText('org.example.notes.read', {exact:true}).waitFor({timeout:30_000})
  assert.equal(await provider.count(), 0, 'provider declarations must not leak into another package review')
  const confirm = dialog.getByRole('button', {name:'Confirm installation'})
  assert.equal(await confirm.isDisabled(), true, 'the frontend needs consent')
  await dialog.getByLabel('Allow the signed frontend to run in the application Shell').check()
  await dialog.getByLabel('Allow members to open Notes').check()
  assert.equal(await dialog.getByLabel('Group').inputValue(), 'household-members')
  await confirm.click()
  await dialog.waitFor({state:'hidden'})
  console.log('PASS one confirmation recorded the installation request')

  // A reload while it progresses resumes from the Registry's state by request ID.
  await page.reload()
  await openAvailable()
  const progress = page.getByRole('table', {name:'Installation progress'})
  const installing = progress.getByRole('row').filter({hasText:'1.0.0'}).filter({hasText:'org.example.notes'})
  await installing.getByText('Waiting for deployment and readiness').waitFor({timeout:90_000})
  console.log('PASS after a reload, progress resumed and reached approval and intent without another confirmation')

  // TEST ADAPTER activation (the deployment controller's report).
  await harness('source-activate')
  await installing.getByText('Installed').waitFor({timeout:30_000})
  await notes.getByRole('cell', {name:'1.0.0'}).last().waitFor()
  // This harness has no deployment controller, so the installed page is not opened here. Acceptance 1 (IN-8) opens
  // a source-installed plugin's page on a real installation: tools/installer/tests/suite-browser.mjs, phase plugin.

  // The source revokes 1.0.0 and offers 1.1.0: the installed version is flagged and an upgrade is offered.
  await harness('source-second-index')
  await page.getByRole('button', {name:'Check sources for updates'}).click()
  await notes.getByText('Revoked by its source').waitFor({timeout:60_000})
  await notes.getByRole('button', {name:'Upgrade Notes 1.1.0'}).waitFor()
  console.log('PASS the revoked installed version is flagged and the newer version is offered')

  await notes.getByRole('button', {name:'Upgrade Notes 1.1.0'}).click()
  dialog = page.getByRole('dialog', {name:'Review plugin upgrade'})
  await dialog.getByText('Current release 1.0.0', {exact:false}).waitFor({timeout:30_000})
  await dialog.getByLabel('Allow the signed frontend to run in the application Shell').check()
  await dialog.getByRole('button', {name:'Confirm upgrade'}).click()
  await dialog.waitFor({state:'hidden'})
  const upgrading = progress.getByRole('row').filter({hasText:'1.1.0'})
  await upgrading.getByText('Waiting for deployment and readiness').waitFor({timeout:90_000})
  console.log('PASS the upgrade was confirmed once and continued to approval and intent for 1.1.0')
  await harness('source-prepare-provider')
  await nav.getByRole('button', {name:'Manage plugins', exact:true}).click()
  for (const [name, reason] of [['undeclared', 'This package does not declare its settings.'],
    ['withdrawn', 'This package uses a settings contract that is no longer supported.'],
    ['personal', 'This provider declares personal settings, which providers cannot have.']]) {
    await page.getByLabel('Signed plugin manifest').setInputFiles(`/fixture-ready/${name}-manifest.json`)
    await page.getByRole('button', {name:'Verify and admit package'}).click()
    await page.getByText(`${reason} Ask its publisher for a newer version.`, {exact:true}).waitFor()
  }
  console.log('PASS a refused upload names the missing settings declaration, the withdrawn settings contract or the personal setting of a provider')
  await page.getByLabel('Signed plugin manifest').setInputFiles('/fixture-ready/provider-manifest.json')
  await page.getByRole('button', {name:'Verify and admit package'}).click()
  await page.getByText('Admitted Search 1.0.0.', {exact:true}).waitFor()
  await page.getByRole('button', {name:'Install Search 1.0.0', exact:true}).click()
  await provider.getByText('Provider contracts').click()
  assert.equal(await provider.textContent(), signedReview)
  await page.keyboard.press('Escape')
  console.log('PASS the admitted Search release displays the same provider limitations and contracts as its source')

  // PRD 0102 PP-03: uninstallation sets the group's access aside; the reinstallation asks once and gives it back.
  await harness('source-activate')
  await page.reload()
  const access = async (organization, holder) => {
    await nav.getByRole('combobox', {name:'Organization'}).selectOption(organization)
    await nav.getByRole('button', {name:'Application access', exact:true}).click()
    if (holder) await page.getByRole('combobox', {name:'Group or member', exact:true}).selectOption(holder)
  }
  const permission = page.getByRole('table', {name:'Notes', exact:true}).getByRole('row').filter({hasText:'Open Notes'})
  await access('org-household', 'group:household-members')
  await permission.getByRole('cell', {name:'Yes', exact:true}).waitFor()
  await access('org-work')
  const member = await page.getByRole('combobox', {name:'Group or member', exact:true})
    .locator('option[value^="member:"]').first().getAttribute('value')
  await access('org-work', member)
  await page.getByText('No application is installed in this organization.', {exact:true}).waitFor()
  assert.equal(await page.getByRole('table', {name:'Notes', exact:true}).count(), 0)
  console.log('PASS each organization lists the permissions of its own plugins only')

  await nav.getByRole('combobox', {name:'Organization'}).selectOption('org-household')
  await nav.getByRole('button', {name:'Manage plugins', exact:true}).click()
  await page.getByRole('button', {name:'Disable Notes', exact:true}).click()
  await page.getByRole('dialog', {name:'Disable plugin'}).getByRole('button', {name:'Confirm plugin disablement'}).click()
  const uninstall = page.getByRole('button', {name:/^Uninstall (Notes|org\.example\.notes)$/})
  await uninstall.waitFor()
  await access('org-household', 'group:household-members')
  await page.getByRole('table', {name:'Notes (disabled)', exact:true}).getByRole('row').filter({hasText:'Open Notes'})
    .getByRole('cell', {name:'Yes', exact:true}).waitFor()
  console.log('PASS a disabled plugin keeps the access and is shown as disabled')
  await nav.getByRole('button', {name:'Manage plugins', exact:true}).click()
  await harness('source-clean')
  await harness('source-connection')
  await uninstall.click()
  await page.getByRole('dialog', {name:'Uninstall plugin and keep its data'}).getByRole('button', {name:'Confirm uninstall'}).click()
  await uninstall.waitFor({state:'detached', timeout:60_000})

  await openAvailable()
  const again = notes.getByRole('button', {name:'Install Notes 1.1.0'})
  await again.waitFor({timeout:60_000})
  await again.click()
  dialog = page.getByRole('dialog', {name:'Review plugin installation'})
  const earlier = dialog.getByRole('group', {name:'Earlier access to Notes'})
  await earlier.getByText('Open Notes: group household-members', {exact:true}).waitFor({timeout:30_000})
  await earlier.getByText('1 connection to other applications', {exact:true}).waitFor()
  await dialog.getByLabel('Allow the signed frontend to run in the application Shell').check()
  const reinstall = dialog.getByRole('button', {name:'Confirm installation'})
  assert.equal(await reinstall.isDisabled(), true, 'the question about earlier access needs an answer')
  await earlier.getByLabel('Give the same people this access again and allow the connections again', {exact:true}).check()
  await reinstall.click()
  await dialog.waitFor({state:'hidden'})
  await harness('source-connection')
  await progress.getByRole('row').filter({hasText:'1.1.0'}).getByText('Waiting for deployment and readiness').first()
    .waitFor({timeout:90_000})
  await harness('source-activate')
  await page.reload()
  await access('org-household', 'group:household-members')
  await permission.getByRole('cell', {name:'Yes', exact:true}).waitFor({timeout:30_000})
  console.log('PASS the access of an uninstalled plugin was set aside and returned after one confirmation')

  // It is uninstalled again, and the release that comes back calls its only permission differently.
  await nav.getByRole('button', {name:'Manage plugins', exact:true}).click()
  await page.getByRole('button', {name:'Disable Notes', exact:true}).click()
  await page.getByRole('dialog', {name:'Disable plugin'}).getByRole('button', {name:'Confirm plugin disablement'}).click()
  await uninstall.waitFor()
  await harness('source-clean')
  await uninstall.click()
  await page.getByRole('dialog', {name:'Uninstall plugin and keep its data'}).getByRole('button', {name:'Confirm uninstall'}).click()
  await uninstall.waitFor({state:'detached', timeout:60_000})
  await harness('source-third-index')
  await openAvailable()
  await page.getByRole('button', {name:'Check sources for updates'}).click()
  const renamed = notes.getByRole('button', {name:'Install Notes 1.2.0'})
  await renamed.waitFor({timeout:60_000})
  await renamed.click()
  dialog = page.getByRole('dialog', {name:'Review plugin installation'})
  await dialog.getByText(/group household-members \(becomes View Notes\)$/).waitFor({timeout:30_000})
  await dialog.getByLabel('Allow the signed frontend to run in the application Shell').check()
  const yes = dialog.getByLabel('Give the same people this access again')
  await yes.check()
  const successors = dialog.getByLabel('Give the new permissions to the people who have the earlier one')
  await successors.uncheck()
  assert.equal(await yes.isDisabled(), true, 'without the new permission there is nothing to give again')
  assert.equal(await dialog.getByRole('button', {name:'Confirm installation'}).isDisabled(), true)
  await successors.check()
  await yes.check()
  // The access changes between the two halves of the answer.
  const refuse = route => route.request().method() === 'PUT' && route.request().postDataJSON().kind === 'replaceActions'
    ? route.fulfill({status:409, json:{code:'POLICY_CONFLICT'}}) : route.fallback()
  await page.route('**/api/v1/admin/application-actions', refuse)
  await dialog.getByRole('button', {name:'Confirm installation'}).click()
  await dialog.waitFor({state:'hidden'})
  await page.getByText('The earlier access was given again, but the new permissions that replace it were not.', {exact:false}).waitFor()
  await page.unroute('**/api/v1/admin/application-actions', refuse)
  await progress.getByRole('row').filter({hasText:'1.2.0'}).getByText('Waiting for deployment and readiness').first()
    .waitFor({timeout:90_000})
  await harness('source-activate')
  await page.reload()
  await nav.getByRole('button', {name:'Manage plugins', exact:true}).click()
  const offer = page.getByRole('button', {name:'Give the new permissions of Notes', exact:true})
  await offer.click({timeout:30_000})
  dialog = page.getByRole('dialog', {name:'Earlier access'})
  await dialog.getByRole('button', {name:'Do not give them', exact:true}).click()
  await dialog.waitFor({state:'hidden'})
  await page.reload()
  await nav.getByRole('button', {name:'Manage plugins', exact:true}).click()
  const declined = page.getByText('Declined new permissions', {exact:true})
  await declined.waitFor({timeout:30_000})
  assert.equal(await offer.isVisible(), false, 'a declined replacement is not proposed again')
  await declined.click()
  await offer.click()
  await dialog.getByRole('button', {name:'Save', exact:true}).click()
  await dialog.waitFor({state:'hidden'})
  await declined.waitFor({state:'detached', timeout:30_000})
  console.log('PASS a replacement that was refused after the yes is named and offered again')
  await access('org-household', 'group:household-members')
  await page.getByRole('table', {name:'Notes', exact:true}).getByRole('row').filter({hasText:'View Notes'})
    .getByRole('cell', {name:'Yes', exact:true}).waitFor({timeout:30_000})
  console.log('PASS access that was set aside returned as the permission that replaces the earlier one')
  assert.deepEqual(errors, [])
} catch (error) {
  for (const page of browser.contexts().flatMap(context => context.pages())) {
    console.log(`FAILED on this page: ${(await page.locator('body').innerText().catch(() => '')).slice(0,1500)}`)
  }
  throw error
} finally { await browser.close() }
