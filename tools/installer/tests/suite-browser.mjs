// Complete-suite installation check through the real Shells with synthetic accounts.
// Phases: enroll | signin | settings | apps | accessibility | members | actions | actions_withdraw | carddav | webdav | webdav_revoke | external | subscriptions | seed | open_document | verify | recover
//   | plugin | reinstall_retained | reinstall_purge | reinstall_fresh
//   replaced APP  disable and re-enable an application upgraded by the installer, after signin
//   enroll  native enrollment of the first administrator with the installer's one-time invitation
//   signin  password and authenticator sign-in to the workspace Shell
//   accessibility  the machine-checkable accessibility gates of PRD 0061 (accessibility.mjs); needs the members phase
//   settings  fresh-install server appearance through the administrative and workspace origins
//   apps    every application mounts in the workspace and answers its live API through the Gateway
//   members an account the administrator creates and adds to `members` in the Administrative Shell opens every
//           application and appears in each sharing directory (Mail's when FP_TEST_MAIL_PASSWORD names a mailbox on
//           the approved mail server); removal from `members` revokes both. Then the administrator resets that
//           account's authenticator and it re-enrolls as the same account, and an organization invitation enrolls a
//           third account that joins the organization (PRD 0008). With that mailbox, the administrator's Mail also
//           suggests recipients from the real Contacts lookup and keeps, inserts, edits and removes a template (PRD 0045)
//   actions PRD 0042: Contacts shows Create meeting (Calendar) and Compose email (Mail) on an open contact, and each
//           opens its provider's composer pre-filled, saving and sending nothing until the member does. A second member,
//           denied Calendar by the role no-calendar (set up here in the Administrative Shell, /state/ungranted.json),
//           watches its own contact concurrently and never receives or draws Create meeting (CA-3)
//   actions_withdraw  disabling Calendar and Mail in the Administrative Shell withdraws each action from an open
//           Contacts tab within 5 s, without a reload; a stale menu click navigates nowhere. Available plugins then
//           offers no second installation, and re-enabling both in Manage plugins brings each action back to the
//           same tab (its time goes to /state/reenable.json) and the applications back with their data (issue #115),
//           each finding the `members` group in its sharing directory under its new workload identity (issue #125).
//           The member denied Calendar watches throughout and never receives or draws Create meeting (CA-3)
//   carddav a connected device issued in Contacts for two address books synchronizes over CardDAV through the Gateway:
//           discovery, PROPFIND, PUT, GET, REPORT, PROPPATCH, COPY, MOVE, LOCK and DELETE; revocation ends its access
//   webdav  a connected device issued in Files answers WebDAV through the Gateway; its credential goes to /state/webdav.json
//   webdav_revoke  the tree rclone synchronized is in the Files API with revisions and trash; revocation ends access
//   external  after suite.sh files-external-storage, an external folder on the approved destination stores and reads
//           back a file (PRD 0048)
//   subscriptions on|off  Calendar reads a subscription from the server approved with suite.sh outside-access and refuses
//           another; with off it refuses both
//   seed    synthetic records in all seven applications, recorded for later phases
//   open_document  types in the seeded document, creates /state/document-open, waits for /state/document-back, reloads
//           the page, types again and finds all of it saved
//   verify  the seeded records are still present (after restart, reboot or restore)
//   recover after suite.sh recover-administrator: the old session and factors are refused, the administrator
//           re-enrolls with the recovery invitation in a browser holding nothing, and the same account remains
//   plugin  PRD 0031 acceptance 1 (IN-8): with no shell command, the administrator adds the "fixture" local source
//           (tools/installer/tests/fixture-source.sh) and trusts its publisher in the Administrative Shell, installs
//           its plugin, which needs a database and an administrator secret, with one confirmation, and its page opens
//           in the workspace Shell showing the provisioned database role, the migration and the secret it received
//   reinstall_retained  issue #124: Ledger is disabled and uninstalled with its data retained in Manage plugins,
//           installed again from Available plugins and serves with the same database and data, then uninstalled again
//   reinstall_purge  the administrator confirms the purge of Ledger's retained data (the data owner then deletes it
//           and the caller delivers the signed receipt)
//   uninstall APP, purge APP  for organization-removal.sh: the administrator uninstalls an application of FP_ORGANIZATION
//           with its data retained, and later confirms the permanent deletion of that data
//   inheritance  PRD 0066 S-13: saves a server theme and a server page setup for Documents, and records what the
//           preview for a new organization lists (/state/inheritance.json)
//   second_organization  after second-organization.sh created it with the operator command: it uses exactly what the
//           preview listed, and nothing stored or effective changed in the first organization
//   reinstall_fresh  after the purge, Ledger is installed again from Available plugins and serves a fresh database
import assert from 'node:assert/strict'
import {createHash, createHmac, randomBytes, randomUUID} from 'node:crypto'
import {readFile, writeFile} from 'node:fs/promises'
import {chromium} from 'playwright-core'

const origin = process.env.FP_APP_ORIGIN
const admin = process.env.FP_ADMIN_ORIGIN
const organization = process.env.FP_ORGANIZATION
assert.ok(origin && admin && organization, 'Supply both Shell origins and the organization')
const phase = process.argv[2]
const pass = text => console.log('PASS ' + text)
const officeLibraries = [
  ['Documents', 'org.fuzzypeanut.documents', '/library', 'search'],
  ['Spreadsheets', 'org.fuzzypeanut.spreadsheets', '/workbooks', 'search'],
  ['Presentations', 'org.fuzzypeanut.presentations', '/decks', 'q'],
]
const apps = [
  ['Contacts', 'org.fuzzypeanut.contacts', '/contacts'],
  ['Calendar', 'org.fuzzypeanut.calendar', '/calendars'],
  ['Mail', 'org.fuzzypeanut.mail', '/accounts'],
  ...officeLibraries,
  ['Files', 'org.fuzzypeanut.files', '/recent'],
]

// The Administrative Shell shows one message for every refused release change. This records what the change was based on
// and how the Registry answered, so that a failure names the refusal code and the plugin's state. Generations, plugin IDs,
// states and codes only.
function watchReleaseChanges(page, plugin) {
  const start = Date.now()
  const events = []
  const pending = new Set()
  const about = list => ({generation: list.generation, listed: !!list.packages?.some(item => item.pluginId === plugin),
    releases: list.installations?.filter(item => item.pluginId === plugin).map(item => [item.operation, item.state])})
  const read = async (response, at) => {
    const request = response.request()
    const path = new URL(response.url()).pathname
    const operation = path === '/api/v1/admin/plugins' && request.method() === 'PUT' ? 'disable'
      : path.match(/^\/api\/v1\/admin\/plugins\/(install|upgrade|rollback|enable)$/)?.[1]
    if (!operation) return
    const event = {fromMs: Math.round(request.timing().startTime) - start, toMs: at, method: request.method(), operation,
      status: response.status()}
    if (event.method === 'PUT') event.sentGeneration = await request.headerValue('if-match')
    const body = await response.json().catch(() => ({}))
    if (body.code) event.code = body.code
    if (event.method === 'GET' && response.ok()) Object.assign(event, about(body))
    events.push(event)
  }
  page.on('response', response => {
    const task = read(response, Date.now() - start).catch(() => {}).finally(() => pending.delete(task))
    pending.add(task)
  })
  return async () => {
    await Promise.race([Promise.all(pending), new Promise(resolve => setTimeout(resolve, 5000))])
    const get = async path => {
      const response = await page.request.get(admin + '/api/v1/admin/plugins' + path,
        {headers: {'X-FP-Organization': organization}, timeout: 10000})
      return response.ok() ? response.json() : {status: response.status()}
    }
    const now = await Promise.all([get('/enable'), get('')]).then(([enable, catalog]) => enable.status || catalog.status
      ? {status: [enable.status ?? 200, catalog.status ?? 200]}
      : {...about(enable), approved: catalog.plugins.some(item => item.pluginId === plugin)}, () => 'unavailable')
    return JSON.stringify({plugin, now, events: events.sort((a, b) => a.toMs - b.toMs).slice(-24)})
  }
}

// What a page did, for a failure that a call log alone does not explain: its loads, its refused and failed API requests,
// and at the end its open dialogs and a picture. Paths without queries, states and visible names only.
function watchPage(page) {
  const start = Date.now()
  const events = []
  const note = text => events.push(`${Date.now() - start} ms ${text}`)
  const path = url => { try { return new URL(url).pathname } catch { return 'an address without a path' } }
  const loaded = frame => { if (frame === page.mainFrame()) note('page loaded ' + path(frame.url())) }
  const failed = request => note(`failed ${request.method()} ${path(request.url())} ${request.failure()?.errorText ?? ''}`)
  const answered = response => {
    if (response.status() >= 400) note(`${response.status()} ${response.request().method()} ${path(response.url())}`)
  }
  page.on('framenavigated', loaded)
  page.on('requestfailed', failed)
  page.on('response', answered)
  return {
    stop() {
      page.off('framenavigated', loaded)
      page.off('requestfailed', failed)
      page.off('response', answered)
    },
    async explain(label) {
      const texts = locator => locator.evaluateAll(all => all.map(item => (item.innerText ?? '').replace(/\s+/g, ' ').trim().slice(0, 600)))
        .catch(failure => [String(failure).slice(0, 200)])
      const dialogs = await texts(page.locator('dialog[open]'))
      const messages = await texts(page.locator('#content .fp-status'))
      await page.screenshot({path: `/evidence/${label}-failure.png`}).catch(() => {})
      return `${label}: page ${path(page.url())}\nopen dialogs: ${JSON.stringify(dialogs)}\nmessages: ${JSON.stringify(messages)}\n`
        + events.slice(-40).join('\n')
    },
  }
}

// Open an application in the workspace Shell and return the first response its page receives that `accepts` (a
// plugin API response through the Gateway). Any other outcome fails within 60 s with the page's API responses, failed
// requests and console. The browser runs off the host network (browser.sh), so a workload's link appearing on the
// host no longer aborts its requests with ERR_NETWORK_CHANGED, and nothing here retries the load.
async function mountApplication(page, url, plugin, accepts, label) {
  const log = []
  let settle
  const outcome = new Promise(resolve => { settle = resolve })
  const answered = response => {
    if (!response.url().includes('/api/v1/')) return
    log.push(`${response.status()} ${response.url()}`)
    if (accepts(response)) settle(response)
  }
  const failed = request => log.push(`failed ${request.url()} ${request.failure()?.errorText ?? ''}`)
  const record = message => log.push(`${message.type()}: ${message.text()}`)
  page.on('response', answered)
  page.on('requestfailed', failed)
  page.on('console', record)
  let timer
  try {
    await page.goto(url)
    const result = await Promise.race([outcome,
      new Promise(resolve => { timer = setTimeout(() => resolve('timeout'), 60000) })])
    if (result !== 'timeout') return result
    await page.screenshot({path: `/evidence/${label}-failure.png`}).catch(() => {})
    throw new Error(`${plugin} answered no accepted API response at ${url} within 60 s. `
      + `Page: ${await page.locator('body').innerText().catch(failure => String(failure))}\n${log.join('\n')}`)
  } finally {
    clearTimeout(timer)
    page.off('response', answered)
    page.off('requestfailed', failed)
    page.off('console', record)
  }
}

function totp(input) {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'
  const bits = input.toUpperCase().replace(/[^A-Z2-7]/g, '').split('').map(c => alphabet.indexOf(c).toString(2).padStart(5, '0')).join('')
  const secret = Buffer.from((bits.match(/.{8}/g) || []).map(value => parseInt(value, 2)))
  const time = Buffer.alloc(8)
  time.writeBigUInt64BE(BigInt(Math.floor(Date.now() / 30_000)))
  const hash = createHmac('sha1', secret).update(time).digest()
  return String((hash.readUInt32BE(hash[19] & 15) & 0x7fffffff) % 1_000_000).padStart(6, '0')
}
// Each authenticator code is accepted once across both Shells; wait for the next interval.
// A connection that was kept for that long can end just as the next request leaves. A browser then repeats a GET by
// itself. Playwright's own requests need maxRetries, and only a GET can be repeated safely.
async function freshCode(key) {
  await new Promise(resolve => setTimeout(resolve, 30_000 - Date.now() % 30_000 + 500))
  return totp(key)
}

const browser = await chromium.launch({args: ['--no-sandbox']})
const failures = []
try {
  const session = '/state/session.json'
  const fresh = phase === 'enroll' || phase === 'signin'
  const context = await browser.newContext({ignoreHTTPSErrors: true, viewport: {width: 1440, height: 900},
    reducedMotion: 'reduce', storageState: fresh ? undefined : session})
  const tab = await context.newPage()
  tab.setDefaultTimeout(30000)
  tab.on('pageerror', error => failures.push(error.message))
  const call = async (client, method, plugin, path, data, expected = [200], extra = {}) => {
    const headers = {'X-FP-Organization': organization, Origin: origin}
    if (method !== 'GET') headers['Idempotency-Key'] = randomUUID()
    Object.assign(headers, extra)
    const response = await client.request.fetch(`${origin}/api/v1/plugins/${plugin}${path}`, {method, data, headers,
      maxRetries: method === 'GET' ? 1 : 0})
    assert.ok(expected.includes(response.status()), `${method} ${plugin}${path}: ${response.status()} ${await response.text()}`)
    return response.status() === 204 || response.status() >= 400 ? null : response.json()
  }
  const api = (...args) => call(context, ...args)
  // Mount every application in the workspace Shell of this page's session and read its live API.
  const openApps = async (client, page, label) => {
    for (const [name, plugin, path] of apps) {
      await call(client, 'GET', plugin, path)
      const messages = []
      const record = message => messages.push(`${message.type()}: ${message.text()}`)
      const failed = request => messages.push(`request failed: ${request.url()} ${request.failure()?.errorText}`)
      page.on('console', record)
      page.on('requestfailed', failed)
      try {
        const ready = page.waitForResponse(response => response.url().includes(`/api/v1/plugins/${plugin}/`) && response.ok(), {timeout: 60000})
        await page.goto(`${origin}/apps/${encodeURIComponent(organization)}/${plugin}`)
        await ready
        await page.locator('#content').waitFor()
      } catch (error) {
        await page.screenshot({path: `/evidence/${label}-${plugin}-failure.png`})
        console.error(`${name} did not mount for the ${label}:\n${messages.join('\n')}`)
        throw error
      } finally {
        page.off('console', record)
        page.off('requestfailed', failed)
      }
      await page.screenshot({path: `/evidence/${label}-${plugin}.png`})
      pass(`${name} mounted in the workspace for the ${label} and its live API answered through the Gateway`)
    }
  }

  // One shareable resource per sharing application that needs no external service: create it as the administrator, find a recipient by name
  // through the application's recipient search, grant that account access and confirm it as the recipient.
  const sharing = [
    {name: 'Contacts', plugin: 'org.fuzzypeanut.contacts',
      create: async () => (await call(context, 'POST', 'org.fuzzypeanut.contacts', '/books',
        {name: 'Shared with members', access: 'private'}, [201])).id,
      search: (id, query) => call(context, 'POST', 'org.fuzzypeanut.contacts', '/books/shares/search', {bookId: id, query}),
      grant: (id, account) => call(context, 'POST', 'org.fuzzypeanut.contacts', '/books/shares',
        {revision: 0, grant: {bookId: id, granteeId: account, role: 'view'}}, [200], {'If-Match': '"0"'}),
      seen: async (client, id) => (await call(client, 'GET', 'org.fuzzypeanut.contacts', '/books')).items.some(item => item.id === id),
    },
    {name: 'Calendar', plugin: 'org.fuzzypeanut.calendar',
      create: async () => {
        const id = randomUUID()
        await call(context, 'POST', 'org.fuzzypeanut.calendar', '/calendars', {id, name: 'Shared with members', color: '#23716c'},
          [200, 201], {'Idempotency-Key': id})
        return id
      },
      search: (id, query) => call(context, 'POST', 'org.fuzzypeanut.calendar', '/shares/recipients', {calendarId: id, query}),
      grant: (id, account) => call(context, 'POST', 'org.fuzzypeanut.calendar', '/shares',
        {revision: 0, grant: {calendarId: id, granteeId: account, access: 'full'}}, [200], {'If-Match': '"0"'}),
      seen: async (client, id) => (await call(client, 'GET', 'org.fuzzypeanut.calendar', '/calendars')).some(item => item.id === id),
    },
    {name: 'Files', plugin: 'org.fuzzypeanut.files',
      create: async () => (await call(context, 'POST', 'org.fuzzypeanut.files', '/folders',
        {parent: 'root', name: 'Shared with members ' + randomUUID().slice(0, 8)}, [200, 201])).id,
      search: (id, query) => call(context, 'POST', 'org.fuzzypeanut.files', `/shares/recipients?id=${id}`, {query}),
      grant: (id, account) => call(context, 'POST', 'org.fuzzypeanut.files', `/shares?id=${id}`, {granteeId: account, role: 'viewer'}),
      seen: async (client, id) => (await call(client, 'GET', 'org.fuzzypeanut.files', '/shared')).items.some(item => item.id === id),
    },
    ...[['Documents', 'org.fuzzypeanut.documents', id => `/sharing/${id}/recipients`,
         (id, grant) => ['PUT', `/sharing/${id}`, grant], '/library?view=shared'],
        ['Spreadsheets', 'org.fuzzypeanut.spreadsheets', id => `/workbooks/${id}/recipients`,
         (id, grant) => ['PUT', `/workbooks?id=${id}&operation=sharing`, grant], '/workbooks?view=shared'],
        ['Presentations', 'org.fuzzypeanut.presentations', id => `/decks/${id}/recipients`,
         (id, grant) => ['POST', '/decks', {operation: 'share', id, requestId: randomUUID(), grant}], '/decks?view=shared'],
    ].map(([name, plugin, recipients, share, shared]) => ({name, plugin,
      create: async () => (await call(context, 'POST', plugin, '/resources', {title: 'Shared with members'}, [200, 201])).reference.id,
      search: (id, query) => call(context, 'POST', plugin, recipients(id), {query}),
      grant: (id, account) => {
        const [method, path, body] = share(id, {recipient: account, role: 'viewer'})
        return call(context, method, plugin, path, body)
      },
      seen: async (client, id) => (await call(client, 'GET', plugin, shared)).items.some(item => item.id === id),
    })),
    // Mail shares a connected mailbox: qualify.sh runs a disposable mail server and approves it with mail-servers.
    ...(process.env.FP_TEST_MAIL_PASSWORD ? [{name: 'Mail', plugin: 'org.fuzzypeanut.mail',
      create: async () => {
        const settings = {displayName: 'Household mailbox', email: 'alice@example.test', provider: 'household',
          username: 'alice@example.test', password: process.env.FP_TEST_MAIL_PASSWORD}
        // The mail server may still be starting: retry the connection test briefly.
        for (let attempt = 1; ; attempt++) {
          const response = await context.request.post(`${origin}/api/v1/plugins/org.fuzzypeanut.mail/accounts`, {data: settings,
            headers: {'X-FP-Organization': organization, Origin: origin, 'Idempotency-Key': randomUUID()}})
          if (response.status() === 201) return (await response.json()).id
          assert.ok(attempt < 20 && response.status() === 422, `Mail account connection: ${response.status()} ${await response.text()}`)
          await new Promise(resolve => setTimeout(resolve, 3000))
        }
      },
      search: (id, query) => call(context, 'POST', 'org.fuzzypeanut.mail', `/accounts/access/recipients?account=${id}`, {query}),
      grant: (id, account) => call(context, 'POST', 'org.fuzzypeanut.mail', `/accounts/grants?account=${id}`,
        {granteeId: account, access: 'read'}),
      seen: async (client, id) => (await call(client, 'GET', 'org.fuzzypeanut.mail', '/accounts')).items.some(item => item.id === id),
    }] : []),
  ]

  async function signIn(page, login, password, key) {
    await page.getByLabel('Sign-in name').fill(login)
    await page.getByLabel('Password', {exact: true}).fill(password)
    await page.getByLabel('Verification code').fill(await freshCode(key))
    const pending = page.waitForResponse(response => response.url().endsWith('/api/v1/auth/local/login'))
    await page.getByRole('button', {name: 'Sign in', exact: true}).click()
    assert.equal((await pending).status(), 200)
  }

  // The shared enrollment interaction (Enrollment.svelte) in the Administrative Shell, for every kind of invitation.
  async function openInvitation(page, token) {
    await page.goto(admin)
    await page.getByRole('button', {name: 'Use an enrollment invitation'}).click()
    await page.getByLabel('Invitation code', {exact: true}).fill(token)
    const opened = page.waitForResponse(response => response.url().endsWith('/api/v1/auth/local/enrollment/setup'))
    await page.getByRole('button', {name: 'Open invitation'}).click()
    return opened
  }
  async function enroll(page, token, login, password) {
    const setup = await openInvitation(page, token)
    assert.equal(setup.status(), 200, `the invitation did not open: ${setup.status()}`)
    const material = await setup.json()
    await page.getByText('Enter the setup key manually', {exact: true}).click()
    const key = await page.getByLabel('Authenticator setup key').inputValue()
    await page.getByLabel('Choose a sign-in name').fill(login)
    await page.getByLabel('Choose a password').fill(password)
    if (Date.now() % 30000 > 27000) await new Promise(resolve => setTimeout(resolve, 3500))
    await page.getByLabel('Authenticator verification code').fill(totp(key))
    await page.getByRole('checkbox', {name: 'I saved the recovery codes'}).check()
    const finished = page.waitForResponse(response => response.url().endsWith('/api/v1/auth/local/enrollment/finish'))
    await page.getByRole('button', {name: 'Finish enrollment'}).click()
    assert.equal((await finished).status(), 200, 'enrollment did not finish')
    await page.getByText('Enrollment complete.', {exact: false}).waitFor()
    // Setup material is never shown again: the completion screen holds no key and no recovery code.
    const shown = await page.locator('body').innerText()
    assert.ok(!shown.includes(key) && !material.recoveryCodes.some(code => shown.includes(code)), 'setup material is still shown')
    return {key, material}
  }
  // Events Identity and fp_auth delivered to the organization's Audit ledger for one target account.
  async function auditEvents(client, target, expected) {
    let events = []
    for (let attempt = 0; attempt < 30; attempt++) {
      events = []
      for (let after = 0; ;) {
        const page = await client.request.get(`${admin}/api/v1/admin/audit?after=${after}`,
          {maxRetries: 1, headers: {Origin: admin, 'X-FP-Organization': organization}})
        assert.equal(page.status(), 200, await page.text())
        const body = await page.json()
        events.push(...body.items.filter(item => item.target === target))
        if (body.nextSequence == null) break
        after = body.nextSequence
      }
      if (expected.every(action => events.some(event => event.action === action))) break
      await new Promise(resolve => setTimeout(resolve, 2000))
    }
    for (const action of expected) assert.ok(events.some(event => event.action === action), `Audit has no ${action}`)
    assert.ok(events.every(event => Object.keys(event).every(key =>
      ['id', 'organizationId', 'actorId', 'action', 'outcome', 'target', 'occurredAt', 'requestId'].includes(key))),
      'an Audit event carries more than metadata')
    return events
  }

  // Chromium's virtual authenticator performs real WebAuthn registration and assertion for one page.
  async function virtualAuthenticator(page) {
    const cdp = await page.context().newCDPSession(page)
    await cdp.send('WebAuthn.enable')
    await cdp.send('WebAuthn.addVirtualAuthenticator', {options: {protocol: 'ctap2', transport: 'internal',
      hasResidentKey: true, hasUserVerification: true, isUserVerified: true, automaticPresenceSimulation: true}})
  }
  async function enrollPasskey(page, login, password, key) {
    await page.getByRole('button', {name: 'Account', exact: true}).first().click()
    await page.getByRole('button', {name: 'Enroll a passkey'}).click()
    await page.getByLabel('Sign-in name', {exact: true}).fill(login)
    await page.getByLabel('Password', {exact: true}).fill(password)
    await page.getByLabel('Verification code').fill(await freshCode(key))
    await page.getByRole('button', {name: 'Verify and enroll'}).click()
    await page.getByText('Passkey enrolled.', {exact: true}).waitFor()
  }
  async function passkeySignIn(page) {
    await page.goto(origin)
    const finished = page.waitForResponse(response => response.url().endsWith('/api/v1/auth/local/passkeys/finish'))
    await page.getByRole('button', {name: 'Sign in with a passkey'}).click()
    return finished
  }

  async function members() {
    const administrator = JSON.parse(await readFile('/state/account.json', 'utf8'))
    const newContext = () => browser.newContext({ignoreHTTPSErrors: true, viewport: {width: 1440, height: 900}, reducedMotion: 'reduce'})
    const shellContext = await newContext()
    const memberContext = await newContext()
    try {
      const shell = await shellContext.newPage()
      shell.setDefaultTimeout(30000)
      shell.on('pageerror', error => failures.push(error.message))
      await shell.goto(admin)
      await signIn(shell, administrator.login, administrator.password, administrator.key)
      const nav = shell.getByRole('navigation', {name: 'Workspace'})

      await nav.getByRole('button', {name: 'Manage accounts'}).click()
      const displayName = 'Second Household Member ' + randomUUID().slice(0, 8)
      await shell.getByRole('textbox', {name: 'Account display name'}).fill(displayName)
      const creation = shell.waitForResponse(response => response.url().endsWith('/api/v1/admin/accounts')
        && response.request().method() === 'POST')
      await shell.getByRole('button', {name: 'Create account', exact: true}).click()
      const created = await creation
      assert.equal(created.status(), 200, await created.text())
      const {accountId} = await created.json()
      await shell.getByText(`Created account ${accountId}. Sign-in requires enrollment.`).waitFor()
      await shell.getByRole('button', {name: 'Look up account'}).click()
      await shell.getByRole('button', {name: 'Issue enrollment invitation'}).click()
      const invitation = shell.getByRole('textbox', {name: 'Enrollment invitation code'})
      await invitation.waitFor()
      const token = await invitation.inputValue()
      pass('the administrator created a second account and issued its enrollment invitation in the Administrative Shell')

      const member = await memberContext.newPage()
      member.setDefaultTimeout(30000)
      member.on('pageerror', error => failures.push(error.message))
      const login = 'suite-member'
      const password = 'Suite member ' + randomUUID()
      // An unknown invitation is refused without revealing anything.
      const unknown = await openInvitation(member, randomBytes(32).toString('base64url'))
      assert.equal(unknown.status(), 401)
      await member.getByText('The invitation could not be opened. Check the code and its expiration.').waitFor()
      // Enrollment is offered by the Administrative Shell; the member then signs in to the workspace Shell.
      const {key, material} = await enroll(member, token, login, password)
      // The consumed invitation and a replayed setup are refused.
      const consumed = await openInvitation(member, token)
      assert.equal(consumed.status(), 409)
      await member.getByText('This invitation has already been used.', {exact: false}).waitFor()
      const replay = await member.request.post(admin + '/api/v1/auth/local/enrollment/finish', {headers: {Origin: admin},
        data: {token, login: 'suite-member-replay', password: 'Replayed setup ' + randomUUID(),
          setupToken: material.setupToken, code: totp(key)}})
      assert.equal(replay.status(), 409, 'a replayed enrollment setup was accepted')
      pass('unknown and consumed invitations and a replayed setup are refused in the shared enrollment interaction')
      await member.goto(origin)
      await signIn(member, login, password, key)
      pass('the second account enrolled with its invitation and signed in to the workspace Shell')
      await virtualAuthenticator(member)
      await enrollPasskey(member, login, password, key)
      pass('the member enrolled a passkey in the Account screen')

      // Self-service authenticator replacement in the Account screen (issue #19): verify with password and a current
      // code, confirm a code from the new seed, then only the new authenticator signs in.
      await member.getByRole('button', {name: 'Account', exact: true}).first().click()
      await member.getByRole('button', {name: 'Replace authenticator', exact: true}).click()
      const dialog = member.getByRole('dialog')
      await dialog.getByLabel('Local sign-in name').fill(login)
      await dialog.getByLabel('Current password').fill(password)
      await dialog.getByLabel('Authenticator code or recovery code').fill(await freshCode(key))
      const started = member.waitForResponse(response => response.url().endsWith('/api/v1/auth/local/authenticator/replace'))
      await dialog.getByRole('button', {name: 'Verify and set up new authenticator'}).click()
      assert.equal((await started).status(), 200, 'starting the replacement was refused')
      await dialog.getByText('Enter the setup key manually', {exact: true}).click()
      const replacement = await dialog.getByLabel('Authenticator setup key').inputValue()
      assert.notEqual(replacement, key)
      if (Date.now() % 30000 > 27000) await new Promise(resolve => setTimeout(resolve, 3500))
      await dialog.getByLabel('New authenticator code').fill(totp(replacement))
      const confirmed = member.waitForResponse(response => response.url().endsWith('/api/v1/auth/local/authenticator/replace/confirm'))
      await dialog.getByRole('button', {name: 'Verify and replace authenticator'}).click()
      const confirmation = await confirmed
      assert.equal(confirmation.status(), 200, `confirming the replacement answered ${confirmation.status()} ${await confirmation.text()}`)
      await dialog.getByRole('list', {name: 'New recovery codes'}).waitFor()
      const probe = await browser.newContext({ignoreHTTPSErrors: true})
      try {
        const attempt = async seed => (await probe.request.post(origin + '/api/v1/auth/local/login', {headers: {Origin: origin},
          data: {login, password, code: await freshCode(seed)}})).status()
        assert.equal(await attempt(key), 401, 'the replaced authenticator still signs in')
        assert.equal(await attempt(replacement), 200, 'the new authenticator does not sign in')
      } finally {
        await probe.close()
      }
      assert.equal((await memberContext.request.get(origin + '/api/v1/session', {maxRetries: 1, headers: {Origin: origin}})).status(), 200,
        'replacing the authenticator signed out the session that performed it')
      pass('the member replaced their authenticator in the Account screen; the old one is refused and the new one signs in')
      assert.equal((await memberContext.request.post(origin + '/api/v1/auth/local/logout', {headers: {Origin: origin}})).status(), 200)
      const continued = await passkeySignIn(member)
      assert.equal(continued.status(), 200, 'the passkey stopped working after the authenticator replacement')
      assert.equal((await continued.json()).actorId, accountId)
      pass('the passkey enrolled before the replacement still signs the member in afterwards')

      await nav.getByRole('button', {name: 'Membership', exact: true}).click()
      await shell.getByLabel('Account ID to add').fill(accountId)
      await shell.getByRole('button', {name: 'Add membership', exact: true}).click()
      await shell.getByText('Membership added.', {exact: true}).waitFor()
      for (const [, plugin, path] of apps) await call(memberContext, 'GET', plugin, path, undefined, [403])
      const resources = []
      for (const app of sharing) {
        const id = await app.create()
        resources.push(id)
        assert.ok(!(await app.search(id, displayName)).items.some(item => item.id === accountId),
          `${app.name} listed an account outside members`)
      }
      pass('an organization member outside `members` can open no application and is absent from every sharing directory')

      const setMembership = async assigned => {
        await nav.getByRole('button', {name: 'Groups', exact: true}).click()
        await shell.getByRole('combobox', {name: 'Group', exact: true}).selectOption('members')
        await shell.getByLabel('Organization member account ID').fill(accountId)
        await shell.getByLabel('Membership change').selectOption({label: assigned ? 'Add to group' : 'Remove from group'})
        await shell.getByRole('button', {name: 'Update membership'}).click()
        await shell.getByText(assigned ? 'Added the account to the group.' : 'Removed the account from the group.').waitFor()
      }
      await setMembership(true)
      pass('the administrator added the account to `members` in the Administrative Shell')
      await openApps(memberContext, member, 'member')
      // PRD 0102: the installer gives a package's optional permissions to the first administrator only.
      const calendar = 'org.fuzzypeanut.calendar', files = 'org.fuzzypeanut.files'
      const room = {name: 'Meeting room ' + randomUUID().slice(0, 8), kind: 'room', open: true, maxMinutes: 120, advanceDays: 30,
        maxOccurrences: 1}
      await call(memberContext, 'POST', calendar, '/admin/resources', {operation: 'create', resource: room}, [403])
      await call(memberContext, 'GET', calendar, '/admin/resources', undefined, [403])
      await call(memberContext, 'GET', files, '/admin/quotas', undefined, [403])
      await call(context, 'GET', files, '/admin/quotas')
      await call(context, 'POST', calendar, '/admin/resources', {operation: 'create', resource: room})
      assert.ok((await call(memberContext, 'GET', calendar, '/resources')).some(item => item.name === room.name),
        'the member does not see the published room')
      pass('the first administrator manages rooms and storage; a member sees the room and is refused both administrative routes')
      for (const [index, app] of sharing.entries()) {
        const id = resources[index]
        const found = (await app.search(id, displayName)).items.filter(item => item.id === accountId)
        assert.equal(found.length, 1, `${app.name} recipient search did not find the member`)
        assert.equal(found[0].displayName, displayName)
        await app.grant(id, accountId)
        assert.ok(await app.seen(memberContext, id), `${app.name} did not show the shared resource to the member`)
        pass(`${app.name} found the member by name in its sharing directory, and the member sees the resource the administrator shared`)
      }

      await setMembership(false)
      for (const [, plugin, path] of apps) await call(memberContext, 'GET', plugin, path, undefined, [403])
      for (const [index, app] of sharing.entries()) {
        assert.ok(!(await app.search(resources[index], displayName)).items.some(item => item.id === accountId),
          `${app.name} still lists the removed member`)
      }
      pass('removing the account from `members` revoked application access and sharing-directory visibility on the next request')

      // PRD 0008: the administrator resets the member's authenticator in Manage accounts.
      await nav.getByRole('button', {name: 'Manage accounts'}).click()
      await shell.getByRole('textbox', {name: 'Account ID'}).fill(accountId)
      await shell.getByRole('button', {name: 'Look up account'}).click()
      await shell.getByRole('button', {name: 'Reset authenticator'}).click()
      const resetDialog = shell.getByRole('dialog')
      await resetDialog.getByLabel('Administrator sign-in name').fill(administrator.login)
      await resetDialog.getByLabel('Administrator password').fill('Not the administrator password')
      await resetDialog.getByLabel('Administrator authenticator code').fill(totp(administrator.key))
      const refused = shell.waitForResponse(response => response.url().endsWith('/api/v1/admin/accounts/authenticator-reset'))
      await resetDialog.getByRole('button', {name: 'Confirm authenticator reset'}).click()
      assert.equal((await refused).status(), 401, 'a reset with a wrong administrator password was not refused')
      await resetDialog.getByText('Your credentials could not be verified.', {exact: false}).waitFor()
      await resetDialog.getByLabel('Administrator password').fill(administrator.password)
      await resetDialog.getByLabel('Administrator authenticator code').fill(await freshCode(administrator.key))
      const resetting = shell.waitForResponse(response => response.url().endsWith('/api/v1/admin/accounts/authenticator-reset'))
      await resetDialog.getByRole('button', {name: 'Confirm authenticator reset'}).click()
      const resetAnswer = await resetting
      assert.equal(resetAnswer.status(), 200, await resetAnswer.text())
      assert.deepEqual(Object.keys(await resetAnswer.json()), ['expiresAt'], 'the reset answer carries more than the expiry')
      await shell.getByText('Authenticator reset.', {exact: false}).waitFor()
      const resetToken = await shell.getByRole('textbox', {name: 'Enrollment invitation code'}).inputValue()
      assert.equal((await memberContext.request.get(origin + '/api/v1/session', {maxRetries: 1, headers: {Origin: origin}})).status(), 401,
        'the member session from before the reset still works')
      const oldFactors = await shellContext.request.post(origin + '/api/v1/auth/local/login', {headers: {Origin: origin},
        data: {login, password, code: await freshCode(replacement)}})
      assert.equal(oldFactors.status(), 401, 'the old password and authenticator still sign in after the reset')
      assert.equal((await passkeySignIn(member)).status(), 401, 'the old passkey still signs in after the reset')
      await member.getByText('Passkey sign-in could not be completed.', {exact: true}).waitFor()
      pass('the administrator reset the member\'s authenticator after fresh verification (a wrong password was refused); '
        + 'the member\'s session and old factors are refused and the answer carries only the invitation expiry')

      const resetContext = await newContext()
      try {
        const page = await resetContext.newPage()
        page.setDefaultTimeout(30000)
        page.on('pageerror', error => failures.push(error.message))
        const newPassword = 'Suite member reset ' + randomUUID()
        const {key: newKey} = await enroll(page, resetToken, login, newPassword)
        await page.goto(origin)
        await signIn(page, login, newPassword, newKey)
        const current = await resetContext.request.get(origin + '/api/v1/session', {headers: {Origin: origin}})
        assert.equal((await current.json()).actorId, accountId, 'the reset account re-enrolled as a different account')
        await virtualAuthenticator(page)
        await enrollPasskey(page, login, newPassword, newKey)
        const memberships = await resetContext.request.get(origin + '/api/v1/session/organizations', {maxRetries: 1, headers: {Origin: origin}})
        assert.ok((await memberships.json()).organizations.includes(organization), 'the reset account lost its membership')
      } finally {
        await resetContext.close()
      }
      const actor = (await readFile('/state/actor', 'utf8')).trim()
      // The member's own earlier events, such as sessions.revoke-others from the replacement, keep the member as actor.
      const byAdministrator = ['fp.identity.account.reset.request', 'fp.identity.account.reset.contain',
        'fp.identity.account.sessions.revoke', 'fp.identity.account.devices.revoke', 'fp.auth.credential.retire']
      const resetEvents = await auditEvents(shellContext, accountId,
        byAdministrator.concat('fp.identity.account.reset.complete'))
      for (const event of resetEvents.filter(event => byAdministrator.includes(event.action))) {
        assert.equal(event.actorId, actor, `${event.action} is not attributed to the administrator`)
      }
      pass('the member re-enrolled with the reset invitation in the shared interaction as the same account, enrolled '
        + 'a new passkey, kept its organization membership, and Audit attributes the reset to the administrator; '
        + 'the old passkey is refused')

      // PRD 0008: an organization invitation enrolls a new account that joins this organization.
      await nav.getByRole('button', {name: 'Membership', exact: true}).click()
      await shell.getByLabel('New member display name').fill('Invited Household Member ' + randomUUID().slice(0, 8))
      const inviting = shell.waitForResponse(response => response.url().endsWith('/api/v1/admin/accounts/invitations'))
      await shell.getByRole('button', {name: 'Invite new member', exact: true}).click()
      const inviteAnswer = await inviting
      assert.equal(inviteAnswer.status(), 200, await inviteAnswer.text())
      assert.deepEqual(Object.keys(await inviteAnswer.json()), ['expiresAt'])
      const invitedText = await shell.getByText(/^Invited account [0-9a-f-]{36}\.$/).innerText()
      const invitedId = invitedText.match(/[0-9a-f-]{36}/)[0]
      const invitationToken = await shell.getByRole('textbox', {name: 'Organization invitation code'}).inputValue()
      const invitedContext = await newContext()
      try {
        const page = await invitedContext.newPage()
        page.setDefaultTimeout(30000)
        page.on('pageerror', error => failures.push(error.message))
        const invitedPassword = 'Suite invited ' + randomUUID()
        const {key: invitedKey} = await enroll(page, invitationToken, 'suite-invited', invitedPassword)
        const signedIn = await invitedContext.request.post(origin + '/api/v1/auth/local/login', {headers: {Origin: origin},
          data: {login: 'suite-invited', password: invitedPassword, code: await freshCode(invitedKey)}})
        assert.equal(signedIn.status(), 200, await signedIn.text())
        assert.equal((await signedIn.json()).actorId, invitedId)
        let joined = false
        for (let attempt = 0; attempt < 30 && !joined; attempt++) {
          const memberships = await invitedContext.request.get(origin + '/api/v1/session/organizations', {headers: {Origin: origin}})
          joined = memberships.ok() && (await memberships.json()).organizations.includes(organization)
          if (!joined) await new Promise(resolve => setTimeout(resolve, 2000))
        }
        assert.ok(joined, 'the organization invitation did not make the account a member')
        // A plain member: no group, so no application opens.
        for (const [, plugin, path] of apps) await call(invitedContext, 'GET', plugin, path, undefined, [403])
      } finally {
        await invitedContext.close()
      }
      const byInviter = ['fp.identity.account.invitation.issue', 'fp.identity.organization.membership.admitted']
      const invitationEvents = await auditEvents(shellContext, invitedId, byInviter)
      // The account's own enrollment events keep the account as actor.
      for (const event of invitationEvents.filter(event => byInviter.includes(event.action))) assert.equal(event.actorId, actor, `${event.action} is not attributed to the inviter`)
      pass('an organization invitation from Membership enrolled a new account in the shared interaction, which joined '
        + 'the organization as a plain member; Audit attributes the invitation and the admission to the administrator')
    } finally {
      await shellContext.close()
      await memberContext.close()
    }
  }

  // PRD 0045 (Mail increment 3), in the administrator's Mail with the mailbox members() connected:
  // M3-02 templates kept in Mail settings and inserted in Compose; M3-05 recipient suggestions from the real Contacts
  // lookup capability (Contacts is installed before Mail, so Mail binds it), with manual entry still working.
  async function mailProductivity() {
    const mail = 'org.fuzzypeanut.mail'
    const suffix = randomUUID().slice(0, 8)
    const contactName = `Quillon Suggested ${suffix}`
    await api('POST', 'org.fuzzypeanut.contacts', '/contacts', {name: contactName, email: `quillon-${suffix}@example.test`, telephone: ''}, [201])
    await tab.goto(`${origin}/apps/${encodeURIComponent(organization)}/${mail}`)
    const newMessage = tab.getByRole('button', {name: 'New message'})
    await newMessage.waitFor({timeout: 60000})
    const discard = async compose => {
      await compose.getByRole('button', {name: 'Discard draft'}).click()
      await compose.getByRole('button', {name: 'Discard', exact: true}).click()
      await compose.waitFor({state: 'detached'})
    }
    const saveSettings = async () => {
      const saved = tab.waitForResponse(response => response.url().includes(`/api/v1/plugins/${mail}/preferences`)
        && response.request().method() === 'PUT')
      await tab.getByRole('button', {name: 'Save settings'}).click()
      assert.equal((await saved).status(), 200)
      await tab.getByText('Settings saved.').first().waitFor()
    }
    const stored = async () => (await api('GET', mail, '/preferences')).value.templates

    // M3-05: type part of the contact's name, choose the suggestion by keyboard, then type an address by hand.
    let compose = tab.getByRole('dialog', {name: 'New message'})
    const suggestions = tab.waitForResponse(response => response.url().includes('/api/v1/plugins/org.fuzzypeanut.contacts/suggestions?'))
    await newMessage.click()
    await compose.getByLabel('To', {exact: true}).fill('Quillon')
    assert.equal((await suggestions).status(), 200, 'the Contacts lookup did not answer Mail')
    await compose.getByRole('option', {name: new RegExp(contactName)}).waitFor()
    await tab.keyboard.press('Enter')
    await compose.locator('.mail-chip', {hasText: contactName}).waitFor()
    await compose.getByLabel('To', {exact: true}).fill('typed-by-hand@example.test')
    await tab.keyboard.press('Enter')
    await compose.locator('.mail-chip', {hasText: 'typed-by-hand@example.test'}).waitFor()
    await tab.screenshot({path: '/evidence/mail-contacts-suggestions.png'})
    await discard(compose)
    pass('Mail offered a contact from the real Contacts lookup capability as a recipient suggestion, chosen by keyboard, '
      + 'and a typed address still works')

    // M3-02: create a template in Mail settings, insert it in Compose, edit it, then remove it.
    const templateName = `Weekly update ${suffix}`
    await tab.getByRole('button', {name: 'Mail settings'}).click()
    await tab.getByRole('button', {name: 'Add template'}).click()
    let form = tab.locator('.mail-template-form')
    await form.getByLabel('Template name').fill(templateName)
    await form.getByLabel('Subject (optional)').fill(`Household update ${suffix}`)
    await form.getByLabel('Text').fill('Hello household,\nthe bins go out on Tuesday.')
    await form.getByRole('button', {name: 'Keep template'}).click()
    await saveSettings()
    assert.deepEqual((await stored()).map(t => t.name), [templateName])
    await tab.locator('.mail-template-list li', {hasText: templateName}).waitFor()
    await tab.locator('.mail-sheet').getByRole('button', {name: 'Close', exact: true}).last().click()
    await newMessage.click()
    compose = tab.getByRole('dialog', {name: 'New message'})
    await compose.locator('.mail-template-pick select').selectOption({label: templateName})
    await compose.getByRole('textbox', {name: 'Message body'}).getByText('the bins go out on Tuesday.').waitFor()
    assert.equal(await compose.getByPlaceholder('Subject').inputValue(), `Household update ${suffix}`)
    await discard(compose)

    await tab.getByRole('button', {name: 'Mail settings'}).click()
    await tab.locator('.mail-template-list li', {hasText: templateName}).getByRole('button', {name: 'Edit'}).click()
    form = tab.locator('.mail-template-form')
    assert.equal(await form.getByLabel('Text').inputValue(), 'Hello household,\nthe bins go out on Tuesday.')
    await form.getByLabel('Text').fill('Hello household,\nthe bins go out on Wednesday.')
    await form.getByRole('button', {name: 'Keep template'}).click()
    await saveSettings()
    const edited = await stored()
    assert.equal(edited.length, 1)
    assert.ok(edited[0].html.includes('Wednesday') && !edited[0].html.includes('Tuesday'), edited[0].html)
    await tab.locator('.mail-sheet').getByRole('button', {name: 'Close', exact: true}).last().click()
    await newMessage.click()
    compose = tab.getByRole('dialog', {name: 'New message'})
    await compose.locator('.mail-template-pick select').selectOption({label: templateName})
    await compose.getByRole('textbox', {name: 'Message body'}).getByText('the bins go out on Wednesday.').waitFor()
    await discard(compose)

    await tab.getByRole('button', {name: 'Mail settings'}).click()
    await tab.locator('.mail-template-list li', {hasText: templateName}).getByRole('button', {name: 'Remove', exact: true}).click()
    await saveSettings()
    assert.deepEqual(await stored(), [])
    await tab.locator('.mail-sheet').getByRole('button', {name: 'Close', exact: true}).last().click()
    await newMessage.click()
    compose = tab.getByRole('dialog', {name: 'New message'})
    await compose.getByRole('textbox', {name: 'Message body'}).waitFor()
    assert.equal(await compose.locator('.mail-template-pick').count(), 0, 'a removed template is still offered')
    await discard(compose)
    pass('a Mail template created in settings was inserted in Compose with its subject, edited and inserted again, '
      + 'and removed; the server kept each change')
  }

  // PRD 0005: a connected device issued in Contacts synchronizes over CardDAV through the Gateway. Raw requests, not a
  // client library, so that every forwarded method and header (Depth, If-Match, If-None-Match, If, Destination,
  // Overwrite, Accept) is sent exactly; human-run client interoperability is a separate release gate.
  async function carddav() {
    const account = JSON.parse(await readFile('/state/account.json', 'utf8'))
    const contacts = 'org.fuzzypeanut.contacts'
    const bookName = 'Device sync ' + randomUUID().slice(0, 8)
    const second = (await api('POST', contacts, '/books', {name: bookName, access: 'private'}, [201])).id
    await tab.goto(`${origin}/apps/${encodeURIComponent(organization)}/${contacts}`)
    await tab.getByRole('heading', {name: 'Contacts', exact: true}).waitFor()
    const management = tab.getByText('Manage Contacts', {exact: true})
    if (!await management.evaluate(summary => summary.parentElement.open)) await management.click()
    await tab.getByRole('button', {name: 'Connected devices'}).click()
    const dialog = tab.getByRole('dialog', {name: 'Connected devices'})
    await dialog.getByLabel('Device or app name').fill('Suite qualification device')
    await dialog.getByLabel('Personal address book').check()
    await dialog.getByLabel(bookName).check()
    await dialog.getByLabel('Sign-in name').fill(account.login)
    await dialog.getByLabel('Password', {exact: true}).fill(account.password)
    await dialog.getByLabel('Verification code').fill(await freshCode(account.key))
    const issuing = tab.waitForResponse(response => response.url() === origin + '/api/v1/auth/local/devices')
    await dialog.getByRole('button', {name: 'Generate application password'}).click()
    const issued = await issuing
    assert.equal(issued.status(), 201, `device issuance: ${issued.status()} ${await issued.text()}`)
    await dialog.getByText('Save this application password now. It is shown once.').waitFor()
    const username = await dialog.locator('dd code').nth(0).textContent()
    const secret = await dialog.locator('dd code').nth(1).textContent()
    await dialog.getByRole('button', {name: 'Done'}).click()
    assert.equal(await dialog.locator('dd code').count(), 0, 'the application password is shown again')
    // Done returns the dialog to its device list; close it so the revocation step below opens it afresh.
    await tab.keyboard.press('Escape')
    await dialog.waitFor({state: 'hidden'})
    pass('Contacts issued a connected-device application password for two selected address books after fresh password and authenticator verification, shown once')

    const device = await browser.newContext({ignoreHTTPSErrors: true})
    try {
      const authorization = 'Basic ' + Buffer.from(`${username}:${secret}`).toString('base64')
      const home = origin + '/dav/carddav/'
      const dav = (method, path, {headers = {}, data, auth = true} = {}) => device.request.fetch(home + path, {method, data,
        maxRedirects: 0, headers: {...(auth ? {Authorization: authorization} : {}), ...headers}})
      const xml = {'Content-Type': 'application/xml; charset=utf-8'}
      const responses = text => Object.fromEntries([...text.matchAll(/<(?:\w+:)?response\b[\s\S]*?<\/(?:\w+:)?response>/g)]
        .map(([block]) => [block.match(/<(?:\w+:)?href>([^<]*)</)[1], block]))
      const expect = async (response, status, what) => {
        assert.equal(response.status(), status, `${what}: ${response.status()} ${await response.text()}`)
        return response
      }

      const discovery = await device.request.fetch(origin + '/.well-known/carddav', {method: 'PROPFIND', maxRedirects: 0})
      assert.equal(discovery.status(), 308)
      assert.equal(discovery.headers().location, '/dav/carddav/')
      const anonymous = await expect(await dav('PROPFIND', 'books/', {auth: false, headers: {Depth: '1'}}), 401, 'anonymous PROPFIND')
      assert.match(anonymous.headers()['www-authenticate'] ?? '', /^Basic /)
      const options = await expect(await dav('OPTIONS', 'books/personal/'), 204, 'OPTIONS')
      assert.match(options.headers().dav ?? '', /addressbook/)
      const listing = await expect(await dav('PROPFIND', 'books/', {headers: {...xml, Depth: '1'},
        data: '<propfind xmlns="DAV:"><prop><resourcetype/><displayname/></prop></propfind>'}), 207, 'PROPFIND Depth 1')
      const books = Object.keys(responses(await listing.text()))
      // The administrator also owns the book shared in the members phase; the device sees only the two it was issued for.
      assert.deepEqual(books.filter(href => href !== '/dav/carddav/books/').sort(),
        ['personal', second].map(book => `/dav/carddav/books/${book}/`).sort())
      await expect(await dav('PROPFIND', 'books/', {headers: {Depth: 'infinity'}}), 403, 'PROPFIND Depth infinity')
      pass('CardDAV discovery redirected, an anonymous request was challenged for Basic credentials, and the device found exactly its selected books with PROPFIND through the Gateway')

      const uid = 'suite-' + randomUUID()
      const name = 'Suite Device ' + uid.slice(6, 14)
      const card = `BEGIN:VCARD\r\nVERSION:3.0\r\nUID:${uid}\r\nFN:${name}\r\nEMAIL:device@example.invalid\r\nEND:VCARD\r\n`
      const vcard = {'Content-Type': 'text/vcard; charset=utf-8'}
      const created = await expect(await dav('PUT', `books/personal/${uid}.vcf`, {headers: {...vcard, 'If-None-Match': '*'}, data: card}),
        201, 'PUT')
      await expect(await dav('PUT', `books/personal/${uid}.vcf`, {headers: {...vcard, 'If-None-Match': '*'}, data: card}),
        412, 'PUT If-None-Match on an existing card')
      const fetched = await expect(await dav('GET', `books/personal/${uid}.vcf`, {headers: {Accept: 'text/vcard'}}), 200, 'GET')
      assert.ok((await fetched.text()).includes(`UID:${uid}\r\n`))
      const etag = fetched.headers().etag ?? created.headers().etag
      assert.ok(etag, 'the card has no ETag')
      await expect(await dav('PUT', `books/personal/${uid}.vcf`, {headers: {...vcard, 'If-Match': '"stale"'},
        data: card.replace(name, name + ' Stale')}), 412, 'PUT with a stale If-Match')
      const edited = card.replace(`FN:${name}`, `FN:${name} Edited`)
      await expect(await dav('PUT', `books/personal/${uid}.vcf`, {headers: {...vcard, 'If-Match': etag}, data: edited}), 204, 'PUT If-Match')
      const listed = await api('GET', contacts, `/contacts?q=${encodeURIComponent(name + ' Edited')}`)
      assert.equal(listed.items.length, 1, 'the card written over CardDAV is not in the Contacts API')
      const query = await expect(await dav('REPORT', 'books/personal/', {headers: {...xml, Depth: '1'}, data:
        '<C:addressbook-query xmlns="DAV:" xmlns:C="urn:ietf:params:xml:ns:carddav"><prop><getetag/></prop>'
        + `<C:filter><C:prop-filter name="UID"><C:text-match match-type="equals">${uid}</C:text-match></C:prop-filter></C:filter>`
        + '</C:addressbook-query>'}), 207, 'REPORT addressbook-query')
      assert.deepEqual(Object.keys(responses(await query.text())), [`/dav/carddav/books/personal/${uid}.vcf`])
      const multiget = await expect(await dav('REPORT', 'books/personal/', {headers: xml, data:
        '<C:addressbook-multiget xmlns="DAV:" xmlns:C="urn:ietf:params:xml:ns:carddav"><prop><getetag/><C:address-data/></prop>'
        + `<href>/dav/carddav/books/personal/${uid}.vcf</href><href>/dav/carddav/books/personal/missing.vcf</href>`
        + '</C:addressbook-multiget>'}), 207, 'REPORT addressbook-multiget')
      const got = responses(await multiget.text())
      assert.ok(got[`/dav/carddav/books/personal/${uid}.vcf`]?.includes(`${name} Edited`), 'multiget did not return the edited card')
      assert.match(got['/dav/carddav/books/personal/missing.vcf'] ?? '', /404/)
      const patched = await expect(await dav('PROPPATCH', 'books/personal/', {headers: xml, data:
        '<propertyupdate xmlns="DAV:"><set><prop><displayname>Renamed</displayname></prop></set></propertyupdate>'}), 207, 'PROPPATCH')
      assert.match(await patched.text(), /403/)
      pass('over CardDAV the device created a card, read it back, saw it in the Contacts API, edited it with If-Match, found it with addressbook-query and addressbook-multiget, and conditional PUT and PROPPATCH were refused as specified')

      // COPY and MOVE: the Gateway rewrites a Destination on this origin and refuses a foreign one.
      const copyTarget = `books/${second}/${uid}.vcf`
      await expect(await dav('COPY', `books/personal/${uid}.vcf`, {headers: {Destination: home + copyTarget}}), 201, 'COPY')
      assert.ok((await (await expect(await dav('GET', copyTarget), 200, 'GET copy')).text()).includes(`UID:${uid}\r\n`))
      await expect(await dav('COPY', `books/personal/${uid}.vcf`, {headers: {Destination: home + copyTarget, Overwrite: 'F'}}),
        412, 'COPY with Overwrite F')
      await expect(await dav('COPY', `books/personal/${uid}.vcf`,
        {headers: {Destination: `https://elsewhere.invalid/dav/carddav/${copyTarget}`}}), 502, 'COPY to a foreign Destination')
      const moved = `books/${second}/${uid}-moved.vcf`
      await expect(await dav('MOVE', copyTarget, {headers: {Destination: '/dav/carddav/' + moved, If: '(["stale"])'}}),
        412, 'MOVE with a false If')
      await expect(await dav('MOVE', copyTarget, {headers: {Destination: '/dav/carddav/' + moved, If: '(Not <DAV:no-lock>)'}}),
        201, 'MOVE')
      await expect(await dav('GET', copyTarget), 404, 'GET after MOVE')
      await expect(await dav('GET', moved), 200, 'GET moved card')
      await expect(await dav('LOCK', moved), 405, 'LOCK')
      for (const path of [`books/personal/${uid}.vcf`, moved]) {
        await expect(await dav('DELETE', path), 204, 'DELETE')
        await expect(await dav('GET', path), 404, 'GET after DELETE')
      }
      pass('the Gateway forwarded COPY and MOVE with Destination, Overwrite and If between the selected books, refused a foreign Destination, and forwarded LOCK and DELETE')

      // Revocation in Contacts ends the device's access on its next request.
      await tab.getByRole('button', {name: 'Connected devices'}).click()
      await dialog.getByRole('button', {name: 'Revoke', exact: true}).click()
      await dialog.getByRole('button', {name: 'Revoke device', exact: true}).click()
      await dialog.getByRole('heading', {name: 'Connect a device'}).waitFor()
      await expect(await dav('PROPFIND', 'books/', {headers: {Depth: '1'}}), 401, 'PROPFIND after revocation')
      await tab.keyboard.press('Escape')
      pass('revoking the device in Contacts refused its next CardDAV request')
    } finally {
      await device.close()
    }
  }

  // PRD 0048: a connected device issued in Files reaches My files over WebDAV through the Gateway. The webdav phase
  // issues it and checks the protocol edges with raw requests; qualify.sh and helm.sh then synchronize a tree with
  // rclone, a standard WebDAV client, and webdav_revoke checks the result in the Files API and revokes the device.
  const files = 'org.fuzzypeanut.files'
  const devicesDialog = async () => {
    await tab.goto(`${origin}/apps/${encodeURIComponent(organization)}/${files}`)
    await tab.getByRole('button', {name: 'Connected devices'}).click()
    return tab.getByRole('dialog', {name: 'Connected devices'})
  }
  const webdavRequest = async (credential, method, path, headers = {}) => {
    const device = await browser.newContext({ignoreHTTPSErrors: true})
    try {
      const response = await device.request.fetch(origin + '/dav/webdav/' + path, {method, maxRedirects: 0,
        headers: {...(credential ? {Authorization: 'Basic ' + Buffer.from(`${credential.username}:${credential.password}`)
          .toString('base64')} : {}), ...headers}})
      return {status: response.status(), headers: response.headers(), text: await response.text()}
    } finally {
      await device.close()
    }
  }

  async function webdav() {
    const account = JSON.parse(await readFile('/state/account.json', 'utf8'))
    const dialog = await devicesDialog()
    await dialog.getByLabel('Device or app name').fill('Suite WebDAV device')
    await dialog.getByLabel('Sign-in name').fill(account.login)
    await dialog.getByLabel('Password', {exact: true}).fill(account.password)
    await dialog.getByLabel('Verification code').fill(await freshCode(account.key))
    const issuing = tab.waitForResponse(response => response.url() === origin + '/api/v1/auth/local/devices')
    await dialog.getByRole('button', {name: 'Generate application password'}).click()
    const issued = await issuing
    assert.equal(issued.status(), 201, `device issuance: ${issued.status()} ${await issued.text()}`)
    await dialog.getByText('Save this application password now. It is shown once.').waitFor()
    const credential = {username: await dialog.locator('dd code').nth(0).textContent(),
      password: await dialog.locator('dd code').nth(1).textContent(), folder: 'Suite WebDAV ' + randomUUID().slice(0, 8)}
    await dialog.getByRole('button', {name: 'Done'}).click()
    assert.equal(await dialog.locator('dd code').count(), 0, 'the application password is shown again')
    await writeFile('/state/webdav.json', JSON.stringify(credential), {mode: 0o600})
    pass('Files issued a WebDAV application password for My files after fresh password and authenticator verification, shown once')

    const anonymous = await webdavRequest(undefined, 'PROPFIND', '', {Depth: '0'})
    assert.equal(anonymous.status, 401, `anonymous PROPFIND: ${anonymous.status}`)
    assert.match(anonymous.headers['www-authenticate'] ?? '', /^Basic /)
    const options = await webdavRequest(credential, 'OPTIONS', '')
    assert.ok([200, 204].includes(options.status), `OPTIONS: ${options.status} ${options.text}`)
    assert.match(options.headers.dav ?? '', /\b1\b/)
    const root = await webdavRequest(credential, 'PROPFIND', '', {Depth: '0'})
    assert.equal(root.status, 207, `PROPFIND Depth 0: ${root.status} ${root.text}`)
    assert.match(root.text, /<(?:\w+:)?href>\/dav\/webdav\/<\/(?:\w+:)?href>/)
    assert.equal((await webdavRequest(credential, 'PROPFIND', '', {Depth: 'infinity'})).status, 403, 'PROPFIND Depth infinity')
    assert.equal((await webdavRequest(credential, 'PROPFIND', '..%2Fnodes', {Depth: '0'})).status, 400, 'an encoded separator')
    pass('WebDAV challenged an anonymous request for Basic credentials, advertised DAV class 1 and answered PROPFIND for My files through the Gateway, refusing infinite depth and an encoded path separator')
  }

  async function webdavRevoke() {
    const credential = JSON.parse(await readFile('/state/webdav.json', 'utf8'))
    // The tree rclone left behind (qualify.sh and helm.sh): edited.txt was overwritten once and removed.txt deleted.
    const top = await api('GET', files, '/nodes?parent=root&limit=500')
    const folder = top.items.find(node => node.name === credential.folder)
    assert.ok(folder, 'the folder rclone synchronized is not in My files')
    const listed = (await api('GET', files, `/nodes?parent=${folder.id}&limit=500`)).items
    const children = listed.map(node => node.name).sort()
    assert.deepEqual(children, ['Café notes', 'added.txt', 'edited.txt', 'empty.bin', 'large.bin'].sort(), `the synchronized folder holds ${JSON.stringify(children)}`)
    const edited = listed.find(node => node.name === 'edited.txt')
    assert.equal((await api('GET', files, `/revisions?id=${edited.id}`)).items.length, 2, 'the overwritten file has no second revision')
    const trash = await api('GET', files, '/trash?limit=500')
    assert.ok(trash.items.some(node => node.name === 'removed.txt'), 'the file rclone deleted is not in the trash')
    pass('in the Files API the rclone-synchronized tree is complete, the file overwritten over WebDAV kept its earlier revision and the deleted file is in the trash')

    const dialog = await devicesDialog()
    await dialog.getByRole('button', {name: 'Revoke', exact: true}).click()
    await dialog.getByRole('button', {name: 'Revoke device', exact: true}).click()
    await dialog.getByRole('heading', {name: 'Connect a device'}).waitFor()
    assert.equal((await webdavRequest(credential, 'PROPFIND', '', {Depth: '0'})).status, 401, 'PROPFIND after revocation')
    await tab.keyboard.press('Escape')
    pass('revoking the device in Files refused its next WebDAV request')
  }

  if (phase === 'recover') {
    const previous = JSON.parse(await readFile('/state/account.json', 'utf8'))
    // AR-4: the sessions held at both Shell origins before recovery (signin proved them live) are refused, and the
    // administrative one can no longer reach an administrative API.
    for (const shell of [origin, admin]) {
      assert.ok((await context.cookies(shell)).length > 0, `no session from before recovery is held for ${shell}`)
      // Recovery restarts Identity, so the Shell can answer 503 until it is ready again. Wait out 503 only
      // (bounded); any other answer, including a working session (200), is judged immediately.
      let before
      for (const deadline = Date.now() + 60_000; ; await new Promise(resolve => setTimeout(resolve, 1000))) {
        before = await context.request.get(shell + '/api/v1/session', {headers: {Origin: shell}})
        if (before.status() !== 503 || Date.now() > deadline) break
      }
      assert.equal(before.status(), 401, `the ${shell} session from before recovery still works`)
    }
    const audit = await context.request.get(`${admin}/api/v1/admin/audit?after=0`,
      {headers: {Origin: admin, 'X-FP-Organization': organization}})
    assert.equal(audit.status(), 401, 'the old administrative session still reads Audit')
    const refused = await context.request.post(origin + '/api/v1/auth/local/login', {headers: {Origin: origin},
      data: {login: previous.login, password: previous.password, code: await freshCode(previous.key)}})
    assert.equal(refused.status(), 401, 'the old password and authenticator still sign in')
    pass('after recover-administrator the old sessions at both Shells, the old password and the old authenticator are refused')
  }
  // PRD 0042: Contacts shows the actions Calendar and Mail contribute to its contact view, and each opens its
  // provider's composer. With withdrawal, Calendar and Mail are disabled in the Administrative Shell while a contact is
  // open in a workspace tab: each action disappears while Contacts stays mounted, with no reload. Both are then
  // re-enabled while that tab stays open, and each action comes back to it (CA-2, issue #115).
  async function contextualActions(withdrawal) {
    const administrator = JSON.parse(await readFile('/state/account.json', 'utf8'))
    const contacts = 'org.fuzzypeanut.contacts'
    const calendar = 'org.fuzzypeanut.calendar'
    const mail = 'org.fuzzypeanut.mail'
    const point = contacts + '.contact-actions'
    const meeting = calendar + '/create-meeting'
    const compose = mail + '/compose-email'
    const suffix = randomUUID().slice(0, 8)
    // The withdrawal runs after recover-administrator, so it reuses the seeded contact instead of writing a new one.
    const person = withdrawal
      ? {name: JSON.parse(await readFile('/state/seed.json', 'utf8')).name, email: 'persistence@example.invalid'}
      : {name: 'Ada Contextual ' + suffix, email: `ada-${suffix}@example.test`}
    if (!withdrawal) await api('POST', contacts, '/contacts', {...person, telephone: '+1 555 0142'}, [201])
    const served = async () => {
      const response = await context.request.get(origin + '/api/v1/registry/contributions',
        {maxRetries: 1, headers: {Origin: origin, 'X-FP-Organization': organization}})
      assert.equal(response.status(), 200, await response.text())
      return response.json()
    }
    const files = 'org.fuzzypeanut.files'
    const editorPoint = files + '.office-editors'
    const editors = ['documents', 'presentations', 'spreadsheets'].map(name => `org.fuzzypeanut.${name}/open-editor`)
    // Both hosts share this catalog. Withdrawing Calendar or Mail must leave the Files actions unchanged.
    const contactIds = body => {
      const actions = body.actions ?? []
      const office = actions.filter(action => action.host === files && action.point === editorPoint)
      assert.deepEqual(office.map(action => action.id).sort(), editors)
      const contact = actions.filter(action => action.host === contacts && action.point === point)
      assert.equal(contact.length + office.length, actions.length)
      assert.deepEqual(Object.keys(body.points).sort(), contact.length ? [point, editorPoint] : [editorPoint])
      return contact.map(action => action.id).sort()
    }
    const servedIds = async () => contactIds(await served())
    const workspace = `/apps/${encodeURIComponent(organization)}/`

    // The Administrative Shell, which disables and reinstalls the providers, and reads Audit.
    const shellContext = await browser.newContext({ignoreHTTPSErrors: true, viewport: {width: 1440, height: 900}, reducedMotion: 'reduce'})
    try {
      const shell = await shellContext.newPage()
      shell.setDefaultTimeout(30000)
      shell.on('pageerror', error => failures.push(error.message))
      await shell.goto(admin)
      await signIn(shell, administrator.login, administrator.password, administrator.key)
      const nav = shell.getByRole('navigation', {name: 'Workspace'})
      const organizations = nav.getByRole('combobox', {name: 'Organization'})
      if (await organizations.count()) await organizations.selectOption(organization)
      await nav.getByRole('button', {name: 'Manage plugins', exact: true}).click()

      if (withdrawal) {
        // Inspect the real confirmation, then cancel. Calendar requires Contacts. Mail only uses it optionally.
        await shell.getByRole('button', {name: 'Disable Contacts', exact: true}).click()
        const dialog = shell.getByRole('dialog', {name: 'Disable plugin'})
        const affected = dialog.getByRole('list', {name: 'Affected plugins'})
        await affected.getByText(calendar, {exact: true}).waitFor()
        assert.equal(await affected.getByText(mail, {exact: true}).count(), 0)
        await dialog.getByRole('button', {name: 'Close', exact: true}).click()
        await dialog.waitFor({state: 'hidden'})
        pass('disabling Contacts warns about Calendar and omits optional Mail before confirmation')
        await shell.getByRole('button', {name: 'Disable Files', exact: true}).click()
        await affected.waitFor()
        assert.deepEqual((await affected.locator('code').allTextContents()).sort(),
          officeLibraries.map(([, id]) => id).sort())
        await dialog.getByRole('button', {name: 'Close', exact: true}).click()
        await dialog.waitFor({state: 'hidden'})
        pass('disabling Files names exactly the three required editors before confirmation')
      }

      // The measured tab: Contacts with the contact open. A marker on window proves the page never reloads.
      // A workload the phase just started or removed can abort the contact list load (see mountApplication).
      const openContact = async page => {
        await mountApplication(page, origin + workspace + contacts, contacts, response => response.ok()
          && response.url().includes(`/api/v1/plugins/${contacts}/`) && new URL(response.url()).searchParams.has('sort'),
          'actions-contacts')
        await page.getByRole('button', {name: person.name, exact: true}).click()
        await page.getByRole('heading', {name: person.name, exact: true}).waitFor()
      }
      await openContact(tab)
      await tab.evaluate(() => { window.fp0042 = 'mounted' })
      // Diagnostics for a reload or an action that does not come back: page loads and the catalog and membership
      // refreshes that failed in this tab.
      const tabEvents = []
      const at = () => new Date().toISOString()
      tab.on('load', () => tabEvents.push(`${at()} load ${tab.url()}`))
      tab.on('requestfailed', request => {
        const path = new URL(request.url()).pathname
        if (path !== '/api/v1/registry/contributions' && path !== '/api/v1/session/organizations') return
        const reason = request.failure()?.errorText
        tabEvents.push(`${at()} ${path} ${reason}`)
      })
      tab.on('response', response => {
        const path = new URL(response.url()).pathname
        if ((path === '/api/v1/registry/contributions' || path === '/api/v1/session/organizations') && response.status() !== 200)
          tabEvents.push(`${at()} ${path} HTTP ${response.status()}`)
      })
      const anchor = tab.locator('.contact-actions')
      const menu = page => page.locator('.contact-actions').getByText('Actions', {exact: true})
      const item = (page, label) => page.locator('.contact-actions button').filter({hasText: new RegExp(`^${label}$`)})
      const labels = () => anchor.locator('button').allTextContents()
      const stillMounted = async () => {
        assert.equal(await tab.evaluate(() => window.fp0042), 'mounted',
          `the Contacts tab reloaded. Tab events: ${JSON.stringify(tabEvents.slice(-40))}`)
        await tab.getByRole('heading', {name: person.name, exact: true}).waitFor()
        assert.ok(tab.url().includes(workspace + contacts), tab.url())
      }

      // CA-3: a second member who may open Contacts and Mail but not Calendar. The actions phase creates the account in
      // the Administrative Shell: it joins `members`, which opens every application, and holds the role
      // `no-calendar`, which denies Calendar's route permission. Both phases then sign it in and keep its own contact
      // open in a concurrent session, which records every Create meeting the Gateway serves it or the Shell draws.
      const denied = 'org.fuzzypeanut.calendar.personal'
      async function setUpUngranted() {
        await nav.getByRole('button', {name: 'Manage accounts'}).click()
        await shell.getByRole('textbox', {name: 'Account display name'}).fill('Ungranted Household Member ' + suffix)
        const creation = shell.waitForResponse(response => response.url().endsWith('/api/v1/admin/accounts')
          && response.request().method() === 'POST')
        await shell.getByRole('button', {name: 'Create account', exact: true}).click()
        const created = await creation
        assert.equal(created.status(), 200, await created.text())
        const {accountId} = await created.json()
        await shell.getByText(`Created account ${accountId}. Sign-in requires enrollment.`).waitFor()
        await shell.getByRole('button', {name: 'Look up account'}).click()
        await shell.getByRole('button', {name: 'Issue enrollment invitation'}).click()
        const invitation = shell.getByRole('textbox', {name: 'Enrollment invitation code'})
        await invitation.waitFor()
        const token = await invitation.inputValue()
        const enrollContext = await browser.newContext({ignoreHTTPSErrors: true, viewport: {width: 1440, height: 900}, reducedMotion: 'reduce'})
        const account = {accountId, login: 'suite-ungranted', password: 'Suite ungranted ' + randomUUID()}
        try {
          const page = await enrollContext.newPage()
          page.setDefaultTimeout(30000)
          account.key = (await enroll(page, token, account.login, account.password)).key
        } finally {
          await enrollContext.close()
        }
        await nav.getByRole('button', {name: 'Membership', exact: true}).click()
        await shell.getByLabel('Account ID to add').fill(accountId)
        await shell.getByRole('button', {name: 'Add membership', exact: true}).click()
        await shell.getByText('Membership added.', {exact: true}).waitFor()
        // The role, defined before anyone holds it: deny Calendar's route permission.
        await nav.getByRole('button', {name: 'Groups', exact: true}).click()
        await shell.getByLabel('Group name').fill('no-calendar')
        await shell.getByRole('button', {name: 'Create group', exact: true}).click()
        await shell.getByText('Created group no-calendar.', {exact: true}).waitFor()
        const changeAccess = async (fill, confirmation) => {
          await nav.getByRole('button', {name: 'Application access', exact: true}).click()
          await fill()
          await shell.getByRole('button', {name: 'Review access change', exact: true}).click()
          await shell.getByRole('dialog', {name: 'Confirm application access change'})
            .getByRole('button', {name: 'Confirm access change', exact: true}).click()
          await shell.getByText(confirmation, {exact: true}).waitFor()
        }
        await changeAccess(async () => {
          await shell.getByLabel('Access type').selectOption('rule')
          await shell.getByRole('combobox', {name: 'Application role', exact: true}).selectOption('no-calendar')
          await shell.getByLabel('Permission', {exact: true}).fill(denied)
          await shell.getByLabel('Effect', {exact: true}).selectOption('deny')
        }, 'Role rule updated.')
        // `members` opens every application; then the role takes Calendar away.
        await nav.getByRole('button', {name: 'Groups', exact: true}).click()
        await shell.getByRole('combobox', {name: 'Group', exact: true}).selectOption('members')
        await shell.getByLabel('Organization member account ID').fill(accountId)
        await shell.getByLabel('Membership change').selectOption({label: 'Add to group'})
        await shell.getByRole('button', {name: 'Update membership'}).click()
        await shell.getByText('Added the account to the group.').waitFor()
        await changeAccess(async () => {
          await shell.getByLabel('Access type').selectOption('role')
          await shell.getByLabel('Member account ID', {exact: true}).fill(accountId)
          await shell.getByRole('combobox', {name: 'Application role', exact: true}).selectOption('no-calendar')
        }, 'Role assignment updated.')
        await writeFile('/state/ungranted.json', JSON.stringify(account), {mode: 0o600})
        pass('the administrator gave a second member `members` and the role no-calendar, which denies '
          + `${denied}, in the Administrative Shell`)
        return account
      }
      // The ungranted member's session, with its own contact open (address books are personal). Every contributions
      // answer and every drawn menu item is recorded on this side, so a reload of its tab loses nothing.
      async function watchUngranted(account) {
        const watched = await browser.newContext({ignoreHTTPSErrors: true, viewport: {width: 1440, height: 900}, reducedMotion: 'reduce'})
        const record = {served: [], drawn: 0, answers: 0}
        await watched.exposeBinding('fp0042Drawn', () => { record.drawn++ })
        await watched.addInitScript(() => {
          const check = () => {
            for (const button of document.querySelectorAll('.contact-actions button'))
              if (button.textContent.trim() === 'Create meeting') window.fp0042Drawn()
          }
          new MutationObserver(check).observe(document, {subtree: true, childList: true, characterData: true})
        })
        const page = await watched.newPage()
        page.setDefaultTimeout(30000)
        page.on('pageerror', error => failures.push(error.message))
        page.on('response', async response => {
          if (new URL(response.url()).pathname !== '/api/v1/registry/contributions' || response.status() !== 200) return
          const body = await response.json().catch(() => null)
          if (!body) return
          record.answers++
          for (const action of body.actions ?? []) if (action.provider === calendar) record.served.push(action.id)
        })
        await page.goto(origin)
        await signIn(page, account.login, account.password, account.key)
        const contact = {name: 'Ungranted Contact ' + suffix, email: `ungranted-${suffix}@example.test`}
        await call(watched, 'POST', contacts, '/contacts', {...contact, telephone: ''}, [201])
        await mountApplication(page, origin + workspace + contacts, contacts, response => response.ok()
          && response.url().includes(`/api/v1/plugins/${contacts}/`) && new URL(response.url()).searchParams.has('sort'),
          'actions-ungranted')
        await page.getByRole('button', {name: contact.name, exact: true}).click()
        await page.getByRole('heading', {name: contact.name, exact: true}).waitFor()
        // What the member may hold: Compose email (Mail), never Create meeting.
        const check = async expected => {
          const response = await watched.request.get(origin + '/api/v1/registry/contributions',
            {maxRetries: 1, headers: {Origin: origin, 'X-FP-Organization': organization}})
          assert.equal(response.status(), 200, await response.text())
          assert.deepEqual(contactIds(await response.json()), expected)
          const drawn = page.locator('.contact-actions button').filter({hasText: /^Compose email$/})
          if (expected.length) {
            await drawn.waitFor({state: 'attached'})
            if (!await drawn.isVisible()) await page.locator('.contact-actions').getByText('Actions', {exact: true}).click()
            await drawn.waitFor()
            assert.deepEqual(await page.locator('.contact-actions button').allTextContents(), ['Compose email'])
          }
          // A dispatch needs the provider: its routes and its module are refused to this member.
          await call(watched, 'GET', calendar, '/calendars', undefined, [403])
          const digest = (await served()).applications.find(application => application.pluginId === calendar)?.entryDigest
          if (digest) {
            const module = `${origin}/api/v1/ui/${encodeURIComponent(organization)}/${calendar}/${digest.slice(7)}`
            assert.equal((await context.request.get(module)).status(), 200, 'the administrator cannot load the Calendar module')
            const refused = await watched.request.get(module)
            assert.ok(!refused.ok(), `the ungranted member loaded the Calendar module: ${refused.status()}`)
          }
        }
        const close = async () => {
          assert.ok(record.answers > 0, 'the ungranted member received no catalog refresh')
          assert.deepEqual(record.served, [], 'the Gateway served Calendar\'s action to the ungranted member')
          assert.equal(record.drawn, 0, 'the Shell drew Create meeting for the ungranted member')
          await watched.close()
          return record.answers
        }
        return {check, close}
      }

      const initial = await served()
      assert.deepEqual(contactIds(initial), [meeting, compose])
      assert.deepEqual(initial.actions.find(action => action.id === meeting),
        {id: meeting, host: contacts, point, pointVersion: '1.0.0', provider: calendar, label: 'Create meeting',
          order: 100, handler: 'create-meeting', context: ['email', 'displayName']})
      assert.deepEqual(initial.points[point].fields.email, {maxLength: 254, format: 'email'})
      await menu(tab).click()
      assert.deepEqual(await labels(), ['Create meeting', 'Compose email'])
      await tab.screenshot({path: '/evidence/actions-contact-menu.png'})
      pass('Contacts shows Create meeting and Compose email, contributed by Calendar and Mail, on the contact view; '
        + 'the catalog carries the contact-actions point constraints')

      if (!withdrawal) {
        // CA-3: the ungranted member watches from here to the end of the phase.
        const ungranted = await watchUngranted(await setUpUngranted())
        await ungranted.check([compose])
        // CA-4: Create meeting opens the Calendar composer, pre-filled, in a second tab; nothing exists until Save.
        const dispatchTab = await context.newPage()
        dispatchTab.setDefaultTimeout(30000)
        dispatchTab.on('pageerror', error => failures.push(error.message))
        await openContact(dispatchTab)
        const date = offset => new Date(Date.now() + offset * 86400000).toISOString().slice(0, 10)
        const range = new URLSearchParams({start: date(-2) + 'T00:00:00Z', end: date(3) + 'T00:00:00Z',
          startDate: date(-2), endDate: date(3)})
        const meetings = async () => (await api('GET', calendar, '/events?' + range)).filter(event =>
          event.details.title === 'Meeting with ' + person.name)
        assert.deepEqual(await meetings(), [])
        await menu(dispatchTab).click()
        await item(dispatchTab, 'Create meeting').click()
        await dispatchTab.waitForURL(url => url.pathname.replace(/\/$/, '') === workspace + calendar)
        const editor = dispatchTab.getByRole('dialog', {name: 'New event'})
        await editor.waitFor()
        assert.equal(await editor.getByLabel('Title').inputValue(), 'Meeting with ' + person.name)
        await editor.getByRole('button', {name: 'Remove ' + person.email, exact: true}).waitFor()
        const exposed = await dispatchTab.evaluate(() => location.href + JSON.stringify(history.state))
        assert.ok(!exposed.includes(person.email) && !exposed.includes(suffix), 'an action value reached the address or history')
        assert.deepEqual(await meetings(), [], 'an event exists before the member saved')
        await dispatchTab.screenshot({path: '/evidence/actions-create-meeting.png'})
        await editor.getByRole('button', {name: 'Save', exact: true}).click()
        await editor.waitFor({state: 'hidden'})
        const [saved] = await meetings()
        assert.ok(saved, 'the saved meeting is not in Calendar')
        assert.deepEqual(saved.details.attendees.map(attendee => attendee.email), [person.email])
        await auditEvents(shellContext, saved.id, ['org.fuzzypeanut.calendar.event.create'])
        pass('Create meeting opened the Calendar composer with the contact as attendee and the name in the title; no event '
          + 'existed until Save, Calendar audited the saved event, and no value reached the address bar or history')
        // A reload drops the one-shot values: Calendar opens without the composer.
        await dispatchTab.reload()
        await dispatchTab.getByRole('button', {name: 'Today', exact: true}).first().waitFor()
        assert.equal(await dispatchTab.getByRole('dialog', {name: 'New event'}).count(), 0)
  
        // CA-7: Compose email opens the Mail composer with To filled and sends nothing.
        await openContact(dispatchTab)
        await menu(dispatchTab).click()
        await item(dispatchTab, 'Compose email').click()
        await dispatchTab.waitForURL(url => url.pathname.replace(/\/$/, '') === workspace + mail)
        const mailboxes = (await api('GET', mail, '/accounts')).items.filter(account => account.access !== 'read')
        if (mailboxes.length) {
          const composer = dispatchTab.getByRole('dialog', {name: 'New message'})
          await composer.getByRole('button', {name: 'Remove ' + person.name, exact: true}).waitFor()
          await dispatchTab.screenshot({path: '/evidence/actions-compose-email.png'})
          const submissions = (await api('GET', mail, '/submissions')).items
          assert.ok(!JSON.stringify(submissions).includes(person.email), 'Mail submitted a message to the contact')
          pass('Compose email opened the Mail composer with the contact in To and sent nothing')
        } else {
          // Without a connected mailbox Mail cannot write: it asks to connect one.
          await dispatchTab.getByRole('heading', {name: 'Connect a mailbox', exact: true}).waitFor()
          console.log('NOT RUN Compose email with To filled: this installation has no mailbox (no mail server in this run); '
            + 'the dispatch reached Mail, which asked to connect a mailbox')
        }
        const exposedMail = await dispatchTab.evaluate(() => location.href + JSON.stringify(history.state))
        assert.ok(!exposedMail.includes(person.email), 'an action value reached the address or history')
        await dispatchTab.close()
        await ungranted.check([compose])
        const answers = await ungranted.close()
        pass(`a concurrent member denied ${denied} never received Create meeting in ${answers} catalog answers or saw it `
          + 'drawn, while Compose email was offered to it; the Gateway refused it Calendar\'s route and module')
      } else {
        // A second workspace tab keeps showing the catalog from before each withdrawal, to force a click on a stale menu.
        const staleTab = await context.newPage()
        staleTab.setDefaultTimeout(30000)
        staleTab.on('pageerror', error => failures.push(error.message))
        let stale
        await staleTab.route('**/api/v1/registry/contributions', async route => {
          if (!stale) return route.continue()
          await route.fulfill({status: 200, contentType: 'application/json', body: stale, headers: {'cache-control': 'no-store'}})
        })
        await openContact(staleTab)
        // CA-3: the ungranted member watches across the withdrawal and the re-enablement of Calendar.
        const ungranted = await watchUngranted(JSON.parse(await readFile('/state/ungranted.json', 'utf8')))
        await ungranted.check([compose])
        // Issue #115: data written before the disablement, to find again after the re-enablement.
        const kept = randomUUID()
        await api('POST', calendar, '/calendars', {id: kept, name: 'Kept while disabled', color: '#23716c'}, [200, 201],
          {'Idempotency-Key': kept})
        const mailAccounts = async () => (await api('GET', mail, '/accounts')).items.map(account => account.id).sort()
        const accountsBefore = await mailAccounts()

        const withdraw = async (name, label, remaining) => {
          stale = JSON.stringify(await served())
          await shell.getByRole('button', {name: 'Disable ' + name, exact: true}).click()
          const sent = shell.waitForRequest(request => request.method() === 'PUT' && new URL(request.url()).pathname === '/api/v1/admin/plugins')
          const started = Date.now()
          await shell.getByRole('dialog', {name: 'Disable plugin'}).getByRole('button', {name: 'Confirm plugin disablement'}).click()
          await sent
          await item(tab, label).waitFor({state: 'detached', timeout: 15000})
          const elapsed = Date.now() - started
          await shell.getByText(`Disabled ${name}.`, {exact: true}).waitFor()
          console.log(`MEASURE ${label} withdrawn from the open Contacts tab ${elapsed} ms after the disablement was confirmed`)
          assert.ok(elapsed <= 5000, `${label} was withdrawn after ${elapsed} ms`)
          await stillMounted()
          assert.deepEqual(await servedIds(), remaining)
          // The stale tab still shows the action; its click finds it gone, shows the message and stays in Contacts.
          await menu(staleTab).click()
          const staleItem = item(staleTab, label)
          await staleItem.waitFor()
          // Click straight after a stale refresh, so the next one (2 s later) cannot withdraw the item first.
          await staleTab.waitForResponse(response => response.url().endsWith('/api/v1/registry/contributions'))
          stale = undefined
          await staleItem.click()
          await staleTab.getByText('This action is no longer available.', {exact: true}).waitFor()
          assert.ok(staleTab.url().includes(workspace + contacts), 'a stale action navigated: ' + staleTab.url())
          await staleTab.getByRole('heading', {name: person.name, exact: true}).waitFor()
          await openContact(staleTab)
          pass(`disabling ${name} withdrew ${label} from the open Contacts tab within 5 s with no reload; Contacts stayed `
            + 'mounted, and a click on a stale menu showed "This action is no longer available." without navigating')
        }
        await withdraw('Calendar', 'Create meeting', [compose])
        await withdraw('Mail', 'Compose email', [])
  
        // CA-1: with neither Contacts provider, only the Files actions remain.
        await menu(tab).waitFor({state: 'detached'})
        assert.equal(await anchor.locator('*').count(), 0, 'the Shell drew something without an action')
        assert.deepEqual(await servedIds(), [])
        await tab.getByRole('button', {name: 'Edit contact', exact: true}).click()
        await tab.getByRole('button', {name: 'Cancel', exact: true}).click()
        await stillMounted()
        await tab.screenshot({path: '/evidence/actions-none.png'})
        pass('without Calendar and Mail the contact view has no action menu, all three Files actions remain and Contacts '
          + 'stayed mounted and usable')

        // Issue #115: Available plugins offers no second installation of a disabled application, and names the way back.
        await nav.getByRole('button', {name: 'Available plugins', exact: true}).click()
        const offered = shell.getByRole('table', {name: 'Available plugins'}).getByRole('row').filter({hasText: calendar})
        await offered.getByText('Disabled. Re-enable it under Manage plugins; it keeps its data.', {exact: true})
          .waitFor({timeout: 60000})
        assert.equal(await offered.getByRole('button').count(), 0, 'Available plugins offers to install the disabled Calendar')
        pass('Available plugins lists the disabled Calendar as disabled, with no Install button and the way to re-enable it')

        // CA-2 and issue #115: Calendar, then Mail, is re-enabled in Manage plugins while the contact stays open. Each
        // action comes back to the open tab with no reload. The caller times it against the Registry activation and
        // checks that the Contacts workload stayed as it was.
        const releaseChanges = new Map([calendar, mail].map(plugin => [plugin, watchReleaseChanges(shell, plugin)]))
        await nav.getByRole('button', {name: 'Manage plugins', exact: true}).click()
        const appeared = {}
        const reenable = async (name, plugin, label, remaining) => {
          await shell.getByRole('button', {name: new RegExp(`^Re-enable ${name} `)}).click()
          const dialog = shell.getByRole('dialog', {name: 'Review plugin release change'})
          await dialog.getByText('The plugin keeps its data, and the network access and secrets approved for its earlier release.',
            {exact: true}).waitFor()
          await dialog.getByLabel('Allow the signed frontend to run in the application Shell').check()
          await dialog.getByRole('button', {name: 'Confirm re-enablement', exact: true}).click()
          await dialog.waitFor({state: 'hidden'})
          if (await shell.getByText('The release change was rejected. Review the available packages.').count())
            assert.fail(`the Registry rejected re-enabling ${name}: ${await releaseChanges.get(plugin)()}`)
          // Any reload of the Contacts tab fails the phase.
          const shown = item(tab, label).waitFor({state: 'attached', timeout: 600000}).then(() => 'shown')
          const reloaded = tab.waitForEvent('load', {timeout: 600000}).then(() => 'reloaded', () => new Promise(() => {}))
          const outcome = await Promise.race([shown, reloaded]).catch(error => error)
          if (outcome === 'reloaded') throw new Error(`The Shell reloaded the Contacts tab while ${name} was re-enabled. `
            + `Tab events: ${JSON.stringify(tabEvents.slice(-40))}`)
          try {
            if (outcome !== 'shown') throw outcome
          } catch (error) {
            const activity = await shell.getByRole('table', {name: 'Release activity'}).textContent().catch(() => '')
            const catalog = await served().then(body => JSON.stringify({applications: body.applications
              .map(application => [application.pluginId, !!application.entryDigest]), actions: body.actions.map(action => action.id)}))
              .catch(failure => String(failure))
            const marker = await tab.evaluate(() => window.fp0042).catch(failure => String(failure))
            await tab.screenshot({path: '/evidence/actions-reenable-failure.png'}).catch(() => {})
            throw new Error(`${label} did not come back after re-enabling ${name}. Release activity: ${activity}. `
              + `Served catalog: ${catalog}. Contact actions drawn: ${JSON.stringify(await labels())}. `
              + `Tab: ${tab.url()}, marker ${marker}. Tab events: ${JSON.stringify(tabEvents.slice(-40))}`, {cause: error})
          }
          appeared[plugin] = Date.now()
          await stillMounted()
          assert.deepEqual(await servedIds(), remaining)
          pass(`re-enabling ${name} in Manage plugins brought ${label} back to the open Contacts tab with no reload`)
        }
        await reenable('Calendar', calendar, 'Create meeting', [meeting])
        await reenable('Mail', mail, 'Compose email', [meeting, compose].sort())
        await menu(tab).click()
        assert.deepEqual(await labels(), ['Create meeting', 'Compose email'])
        await tab.screenshot({path: '/evidence/actions-reenabled.png'})
        await writeFile('/state/reenable.json', JSON.stringify(appeared), {mode: 0o600})

        // The re-enabled applications serve again, in the API and the workspace, with the data they had.
        assert.ok((await api('GET', calendar, '/calendars')).some(item => item.id === kept),
          'the calendar written before the disablement is gone')
        assert.deepEqual(await mailAccounts(), accountsBefore, 'Mail accounts changed across the disablement')
        for (const plugin of [calendar, mail]) {
          await mountApplication(staleTab, origin + workspace + plugin, plugin,
            response => response.url().includes(`/api/v1/plugins/${plugin}/`) && response.ok(), `actions-reenabled-${plugin}`)
          await staleTab.locator('#content').waitFor()
        }
        pass('re-enabled Calendar and Mail serve again in the API and the workspace; the calendar and the Mail accounts '
          + 'from before the disablement are intact')
        // Issue #125: each re-enabled application runs under a new workload identity, and its sharing directory still
        // answers: a recipient search finds the `members` group with no installer step after the re-enablement.
        const directory = [['Calendar', calendar, `/shares/recipients`, {calendarId: kept}]]
        const owned = (await api('GET', mail, '/accounts')).items.find(account => account.access === 'owner')
        if (owned) directory.push(['Mail', mail, `/accounts/access/recipients?account=${owned.id}`, {}])
        else console.log('NOT RUN Mail sharing-directory search after the re-enablement: this installation has no mailbox')
        for (const [name, plugin, path, body] of directory) {
          const found = await api('POST', plugin, path, {...body, query: 'Members'})
          assert.ok(found.items.some(item => item.kind === 'group' && item.id === 'members'),
            `the re-enabled ${name} sharing directory did not find the members group: ${JSON.stringify(found)}`)
          pass(`the re-enabled ${name} found the members group in its sharing directory under its new workload identity`)
        }
        await ungranted.check([compose])
        const answers = await ungranted.close()
        pass(`while Calendar and Mail were disabled and re-enabled, a concurrent member denied ${denied} never received `
          + `Create meeting in ${answers} catalog answers or saw it drawn; afterwards Compose email came back to it, and the `
          + 'Gateway still refused it Calendar\'s route and module')
        await staleTab.close()
      }
    } finally {
      await shellContext.close()
    }
  }
  async function plugin() {
    const administrator = JSON.parse(await readFile('/state/account.json', 'utf8'))
    const fixture = JSON.parse(await readFile('/state/fixture.json', 'utf8'))
    const shellContext = await browser.newContext({ignoreHTTPSErrors: true, viewport: {width: 1440, height: 900}, reducedMotion: 'reduce'})
    try {
      const shell = await shellContext.newPage()
      shell.setDefaultTimeout(30000)
      shell.on('pageerror', error => failures.push(error.message))
      await shell.goto(admin)
      await signIn(shell, administrator.login, administrator.password, administrator.key)
      const nav = shell.getByRole('navigation', {name: 'Workspace'})
      const organizations = nav.getByRole('combobox', {name: 'Organization'})
      if (await organizations.count()) await organizations.selectOption(organization)

      await nav.getByRole('button', {name: 'Sources', exact: true}).click()
      const sources = shell.getByRole('table', {name: 'Configured sources'})
      // The installer configured only its own local source (decision Q7).
      await sources.getByRole('row').filter({hasText: 'file:///sources/local/'}).waitFor()
      assert.equal(await sources.getByRole('row').filter({hasText: /https:/}).count(), 0, 'no remote source is configured')
      await shell.getByLabel('Source name').fill('fixture')
      await shell.getByLabel('Source address').fill('file:///sources/fixture/')
      await shell.getByLabel('Index key fingerprint (SHA-256)').fill(fixture.indexFingerprint)
      await shell.keyboard.press('Enter')
      const sourceDialog = shell.getByRole('dialog', {name: 'Add source'})
      await sourceDialog.getByText(fixture.indexFingerprint, {exact: true}).waitFor()
      await sourceDialog.getByRole('button', {name: 'Confirm source change'}).click()
      await shell.getByRole('status').filter({hasText: 'Added source fixture.'}).waitFor()
      pass('the Administrative Shell added the fixture local directory source, trusted by its index key fingerprint')

      await nav.getByRole('button', {name: 'Publishers', exact: true}).click()
      await shell.getByLabel('Key ID').fill('net.example.ledger-release')
      await shell.getByLabel('Publisher', {exact: true}).fill('net.example')
      await shell.getByLabel('Namespace').fill('net.example')
      await shell.getByLabel('Public key (Ed25519, base64url)').fill(fixture.publisherKey)
      await shell.getByLabel('Key fingerprint (SHA-256)').fill(fixture.publisherFingerprint)
      await shell.getByRole('button', {name: 'Review publisher'}).click()
      const trustDialog = shell.getByRole('dialog', {name: 'Trust publisher'})
      await trustDialog.getByText(fixture.publisherFingerprint, {exact: true}).waitFor()
      await trustDialog.getByRole('checkbox').check()
      await trustDialog.getByRole('button', {name: 'Trust publisher'}).click()
      await shell.getByRole('status').filter({hasText: 'Trusted net.example for net.example.'}).waitFor()
      pass('the Administrative Shell trusted the fixture publisher key for net.example by its fingerprint')

      await nav.getByRole('button', {name: 'Available plugins', exact: true}).click()
      const available = shell.getByRole('table', {name: 'Available plugins'})
      const ledger = available.getByRole('row').filter({has: shell.getByRole('rowheader', {name: /^Ledger/})})
      const install = ledger.getByRole('button', {name: 'Install Ledger 1.0.0'})
      await install.waitFor({timeout: 180_000})
      await install.click()
      const dialog = shell.getByRole('dialog', {name: 'Review plugin installation'})
      await dialog.getByText('net.example.ledger.use', {exact: true}).waitFor({timeout: 120_000})
      const secret = randomBytes(24).toString('base64url')
      await dialog.getByLabel('admin-token').fill(secret)
      await dialog.getByLabel('Allow the signed frontend to run in the application Shell').check()
      await dialog.getByLabel('Allow members to open Ledger').check()
      await dialog.getByLabel('Group').selectOption('members')
      await dialog.getByRole('button', {name: 'Confirm installation'}).click()
      await dialog.waitFor({state: 'hidden'})
      const progress = shell.getByRole('table', {name: 'Installation progress'})
      const row = progress.getByRole('row').filter({hasText: 'net.example.ledger'})
      try {
        await row.getByText('Installed').waitFor({timeout: 600_000})
      } finally {
        await shell.screenshot({path: '/evidence/plugin-install.png'})
      }
      pass('one confirmation installed Ledger: fetched, verified, provisioned, enrolled and activated by the platform')

      const digest = createHash('sha256').update(secret).digest('hex')
      const ready = await mountApplication(tab, `${origin}/apps/${encodeURIComponent(organization)}/net.example.ledger`,
        'net.example.ledger', response => response.url().endsWith('/api/v1/plugins/net.example.ledger/status'), 'plugin-page')
      assert.equal(ready.status(), 200)
      const shown = tab.getByText(/^Ledger database role fp_a[0-9a-f]{16}_r, migration migrated; administrator secret SHA-256 [0-9a-f]{64}$/)
      try {
        await shown.waitFor()
      } finally {
        await tab.screenshot({path: '/evidence/plugin-page.png'})
      }
      assert.ok((await shown.textContent()).endsWith(digest), 'the page shows the secret the administrator entered')
      const report = await api('GET', 'net.example.ledger', '/status')
      assert.match(report.database.role, /^fp_a[0-9a-f]{16}_r$/)
      assert.equal(report.database.migration, 'migrated')
      assert.equal(report.adminTokenSha256, digest)
      pass('the Ledger page opened in the workspace Shell; its workload reached its provisioned database as the runtime role after the migration ran, and holds the administrator secret entered at installation')
    } finally {
      await shellContext.close()
    }
  }

  // Disable, then uninstall with the data retained, in Manage plugins of the organization that SHELL shows.
  async function uninstallPlugin(shell, nav, plugin, name) {
    await nav.getByRole('button', {name: 'Manage plugins', exact: true}).click()
    await shell.getByRole('button', {name: 'Disable ' + name, exact: true}).click()
    await shell.getByRole('dialog', {name: 'Disable plugin'}).getByRole('button', {name: 'Confirm plugin disablement'}).click()
    await shell.getByText('Disabled ' + name + '.', {exact: true}).waitFor()
    await shell.getByRole('button', {name: `Uninstall ${plugin}`, exact: true}).click()
    const uninstallDialog = shell.getByRole('dialog', {name: 'Uninstall plugin and keep its data'})
    const uncertain = uninstallDialog.getByText('Uninstall could not be confirmed. Retry to check the same request.', {exact: true})
    const rejected = shell.getByText('Uninstall was rejected. Review the current plugin status.', {exact: true})
    async function confirmUninstall() {
      const [request] = await Promise.all([
        shell.waitForRequest(r => r.method() === 'PUT' && r.url() === `${admin}/api/v1/admin/plugins/uninstall`),
        uninstallDialog.getByRole('button', {name: 'Confirm uninstall', exact: true}).click()
      ])
      const headers = request.headers()
      assert.equal(headers['x-fp-organization'], organization)
      assert.deepEqual(request.postDataJSON(), {pluginId: plugin})
      assert.ok(headers['idempotency-key'] && headers['if-match'])
      return {key: headers['idempotency-key'], generation: headers['if-match']}
    }
    const original = await confirmUninstall()
    let retried = false
    // Until the controller has removed the workload, the Registry reports the uninstall's cleanup as pending. A
    // view that did not load is opened again.
    const row = shell.getByRole('table', {name: 'Disabled and uninstalled plugins'}).getByRole('row').filter({hasText: plugin})
    const deadline = Date.now() + 600_000
    while (!await row.getByText('Uninstalled, data retained', {exact: true}).count()) {
      if (Date.now() >= deadline) {
        throw new Error(`${name} did not finish uninstalling within the cleanup deadline.`)
      }
      await new Promise(resolve => setTimeout(resolve, 3000))
      assert.equal(await rejected.isVisible(), false, 'uninstall rejected')
      if (await uncertain.isVisible()) {
        // Only the still-open dialog holds the command whose acknowledgement was lost.
        assert.equal(retried, false, 'uninstall still unconfirmed after replay')
        retried = true
        assert.deepEqual(await confirmUninstall(), original, 'uninstall retry changed the key or generation')
        console.log('NOTE Replayed the original uninstall request after an unconfirmed response.')
        continue
      }
      const check = row.getByRole('button', {name: `Check uninstall for ${plugin}`, exact: true})
      if (await check.count()) await check.click()
      else if (!await row.count()) {
        await nav.getByRole('button', {name: 'Available plugins', exact: true}).click()
        await nav.getByRole('button', {name: 'Manage plugins', exact: true}).click()
      }
    }
    assert.equal(await shell.getByText('Uninstall was rejected. Review the current plugin status.').count(), 0)
  }
  async function confirmPurge(shell, nav, plugin) {
    await nav.getByRole('button', {name: 'Manage plugins', exact: true}).click()
    const retained = shell.getByRole('region', {name: 'Retained plugin data'})
    await retained.getByRole('button', {name: 'Refresh retained data status'}).click()
    await shell.getByRole('table', {name: 'Retained plugin data eligible for purge'}).getByRole('row').filter({hasText: plugin})
      .getByRole('button', {name: 'Review purge'}).click()
    const dialog = shell.getByRole('dialog', {name: 'Purge retained plugin data'})
    await dialog.getByRole('checkbox').check()
    await dialog.getByRole('button', {name: 'Confirm permanent deletion'}).click()
    await shell.getByRole('table', {name: 'Retained data purge requests'}).getByRole('row').filter({hasText: plugin})
      .getByText('Confirmed, awaiting signed data owner receipt', {exact: true}).waitFor()
  }

  // Issue #124: Ledger, uninstalled with its data retained and then with its data purged, installs again from
  // Available plugins. Each step is a phase: the data owner's part of the purge runs between them, outside the Shells.
  async function reinstall(step) {
    const administrator = JSON.parse(await readFile('/state/account.json', 'utf8'))
    const ledger = 'net.example.ledger'
    const shellContext = await browser.newContext({ignoreHTTPSErrors: true, viewport: {width: 1440, height: 900}, reducedMotion: 'reduce'})
    const {lifecycleState, watchLifecycle} = await import('./lifecycle.mjs')
    const history = watchLifecycle(shellContext, admin)
    try {
      const shell = await shellContext.newPage()
      shell.setDefaultTimeout(30000)
      shell.on('pageerror', error => failures.push(error.message))
      await shell.goto(admin)
      await signIn(shell, administrator.login, administrator.password, administrator.key)
      const nav = shell.getByRole('navigation', {name: 'Workspace'})
      const organizations = nav.getByRole('combobox', {name: 'Organization'})
      if (await organizations.count()) await organizations.selectOption(organization)

      // Ledger's page in the workspace Shell and its status: the database it reached and the secret it holds.
      const serves = async (digest, label) => {
        const ready = await mountApplication(tab, `${origin}/apps/${encodeURIComponent(organization)}/${ledger}`, ledger,
          response => response.url().endsWith(`/api/v1/plugins/${ledger}/status`), `reinstall-${label}`)
        assert.equal(ready.status(), 200)
        await tab.getByText(/^Ledger database role fp_a[0-9a-f]{16}_r, migration migrated; administrator secret SHA-256 [0-9a-f]{64}$/).waitFor()
        await tab.screenshot({path: `/evidence/reinstall-${label}.png`})
        const report = await api('GET', ledger, '/status')
        assert.equal(report.database.migration, 'migrated')
        assert.match(report.database.installation, /^[0-9a-f-]{36}$/)
        if (digest) assert.equal(report.adminTokenSha256, digest, 'Ledger holds the secret entered at its reinstallation')
        return report.database
      }
      const uninstall = () => uninstallPlugin(shell, nav, ledger, 'Ledger')
      // Install Ledger from Available plugins, as the administrator did the first time; returns its secret's digest.
      const install = async label => {
        await nav.getByRole('button', {name: 'Available plugins', exact: true}).click()
        const offered = shell.getByRole('table', {name: 'Available plugins'}).getByRole('row')
          .filter({has: shell.getByRole('rowheader', {name: /^Ledger/})})
        const button = offered.getByRole('button', {name: 'Install Ledger 1.0.0'})
        await button.waitFor({timeout: 180_000})
        await button.click()
        const dialog = shell.getByRole('dialog', {name: 'Review plugin installation'})
        await dialog.getByText('net.example.ledger.use', {exact: true}).waitFor({timeout: 120_000})
        const secret = randomBytes(24).toString('base64url')
        await dialog.getByLabel('admin-token').fill(secret)
        await dialog.getByLabel('Allow the signed frontend to run in the application Shell').check()
        await dialog.getByRole('button', {name: 'Confirm installation'}).click()
        try {
          await dialog.waitFor({state: 'hidden'})
          // The newest request comes first; the earlier installations' requests show as withdrawn.
          await shell.getByRole('table', {name: 'Installation progress'}).getByRole('row').filter({hasText: ledger}).first()
            .getByText('Installed').waitFor({timeout: 600_000})
        } finally {
          await shell.screenshot({path: `/evidence/reinstall-${label}-install.png`})
        }
        return createHash('sha256').update(secret).digest('hex')
      }

      if (step === 'retained') {
        const before = await serves(null, 'before')
        await uninstall()
        pass('Ledger was disabled and uninstalled with its data retained in the Administrative Shell')
        const after = await serves(await install('retained'), 'retained')
        assert.deepEqual(after, before, 'the reinstalled Ledger reached a different database')
        pass('after the retained uninstall, Available plugins installed Ledger again; it serves in the workspace with the '
          + 'database and data it had (the same installation ID), and holds the secret entered at the reinstallation')
        await uninstall()
        await writeFile('/state/reinstall.json', JSON.stringify(before), {mode: 0o600})
        pass('Ledger was uninstalled again with its data retained, ready for the purge')
      } else if (step === 'purge') {
        await confirmPurge(shell, nav, ledger)
        pass('the administrator confirmed the purge of Ledger\'s retained data in the Administrative Shell')
      } else if (step === 'fresh') {
        const before = JSON.parse(await readFile('/state/reinstall.json', 'utf8'))
        const after = await serves(await install('fresh'), 'fresh')
        assert.notEqual(after.installation, before.installation, 'the reinstalled Ledger found the purged data')
        assert.equal(after.role, before.role)
        pass('after the purge completed, Available plugins installed Ledger again as a fresh installation: it serves in '
          + 'the workspace on a newly provisioned database with a new installation ID')
      }
    } catch (error) {
      const state = await lifecycleState(shellContext.pages()[0])
      console.error('Plugin lifecycle', JSON.stringify({state, requests: history()}))
      throw error
    } finally {
      await shellContext.close()
    }
  }

  if (phase === 'enroll' || phase === 'recover') {
    const login = 'suite-administrator'
    const password = 'Suite qualification ' + randomUUID()
    if (phase === 'recover') await tab.context().clearCookies()
    await tab.goto(admin)
    await tab.getByRole('button', {name: 'Use an enrollment invitation'}).click()
    await tab.getByLabel('Invitation code', {exact: true}).fill((await readFile('/state/enrollment-invitation', 'utf8')).trim())
    await tab.getByRole('button', {name: 'Open invitation'}).click()
    await tab.getByText('Enter the setup key manually', {exact: true}).click()
    const key = await tab.getByLabel('Authenticator setup key').inputValue()
    await tab.getByLabel('Choose a sign-in name').fill(login)
    await tab.getByLabel('Choose a password').fill(password)
    if (Date.now() % 30000 > 27000) await new Promise(resolve => setTimeout(resolve, 3500))
    await tab.getByLabel('Authenticator verification code').fill(totp(key))
    await tab.getByRole('checkbox', {name: 'I saved the recovery codes'}).check()
    await tab.getByRole('button', {name: 'Finish enrollment'}).click()
    await tab.getByText('Enrollment complete.', {exact: false}).waitFor()
    await writeFile('/state/account.json', JSON.stringify({login, password, key}), {mode: 0o600})
    pass(phase === 'recover'
      ? 'the administrator re-enrolled with the recovery invitation, a new password and a new authenticator'
      : 'the first administrator enrolled in the Administrative Shell with the installer invitation, a password and an authenticator')
  }
  if (fresh || phase === 'recover') {
    const account = JSON.parse(await readFile('/state/account.json', 'utf8'))
    const signedIn = await context.request.post(origin + '/api/v1/auth/local/login', {headers: {Origin: origin},
      data: {login: account.login, password: account.password, code: await freshCode(account.key)}})
    assert.equal(signedIn.status(), 200, await signedIn.text())
    const {actorId} = await signedIn.json()
    if (phase === 'enroll') await writeFile('/state/actor', actorId, {mode: 0o600})
    else assert.equal(actorId, (await readFile('/state/actor', 'utf8')).trim(), 'sign-in reached a different account')
    if (phase === 'signin') {
      // Hold a live Administrative Shell session as well, so recovery's cross-origin revocation can be checked.
      const adminSession = await context.request.post(admin + '/api/v1/auth/local/login', {headers: {Origin: admin},
        data: {login: account.login, password: account.password, code: await freshCode(account.key)}})
      assert.equal(adminSession.status(), 200, await adminSession.text())
      assert.equal((await context.request.get(admin + '/api/v1/session', {headers: {Origin: admin}})).status(), 200)
    }
    await writeFile(session, JSON.stringify(await context.storageState()), {mode: 0o600})
    pass('signed in to the workspace Shell with password and a fresh authenticator code')
    if (phase === 'recover') {
      // AR-5: Identity delivered the recovery's metadata-only events to the organization's Audit ledger.
      const adminLogin = await context.request.post(admin + '/api/v1/auth/local/login', {headers: {Origin: admin},
        data: {login: account.login, password: account.password, code: await freshCode(account.key)}})
      assert.equal(adminLogin.status(), 200, await adminLogin.text())
      const expected = ['request', 'contain', 'complete'].map(step => 'fp.identity.account.recovery.' + step)
        .concat('fp.identity.account.sessions.revoke', 'fp.auth.credential.retire', 'fp.auth.credential.enroll')
      let events = []
      for (let attempt = 0; attempt < 30; attempt++) {
        events = []
        for (let after = 0; ;) {
          const page = await context.request.get(`${admin}/api/v1/admin/audit?after=${after}`,
            {headers: {Origin: admin, 'X-FP-Organization': organization}})
          assert.equal(page.status(), 200, await page.text())
          const body = await page.json()
          events.push(...body.items.filter(item => item.target === actorId))
          if (body.nextSequence == null) break
          after = body.nextSequence
        }
        if (expected.every(action => events.some(event => event.action === action))) break
        await new Promise(resolve => setTimeout(resolve, 2000))
      }
      for (const action of expected) assert.ok(events.some(event => event.action === action), `Audit has no ${action}`)
      const actor = action => events.find(event => event.action === action).actorId
      for (const action of expected.slice(0, 2).concat(expected[3])) assert.equal(actor(action), 'installer', action)
      assert.equal(actor('fp.auth.credential.retire'), 'operator')
      for (const action of [expected[2], 'fp.auth.credential.enroll']) assert.equal(actor(action), actorId, action)
      assert.ok(events.every(event => Object.keys(event).every(key =>
        ['id', 'organizationId', 'actorId', 'action', 'outcome', 'target', 'occurredAt', 'requestId'].includes(key))),
        'an Audit event carries more than metadata')
      pass('Audit holds attributed, metadata-only events for the recovery request, containment, session revocation, credential retirement, re-enrollment and completion')
    }
  } else if (phase === 'settings') {
    // A fresh installation grants this permission to its first administrator. Do not assume
    // an installation upgraded from an older policy has granted it to an existing account.
    const account = JSON.parse(await readFile('/state/account.json', 'utf8'))
    const login = await context.request.post(admin + '/api/v1/auth/local/login', {headers: {Origin: admin},
      data: {login: account.login, password: account.password, code: await freshCode(account.key)}})
    assert.equal(login.status(), 200, await login.text())
    const path = '/api/v1/admin/server-appearance'
    const headers = {'X-FP-Organization': organization, Origin: admin}
    const read = () => context.request.get(admin + path, {headers})
    const effective = () => context.request.get(origin + '/api/v1/session/organization-appearance',
      {headers: {...headers, Origin: origin}})
    const policy = {allowOverrides: false, branding: {schemaVersion: 1, name: 'Suite theme', font: 'serif',
      light: {accent: '#234e70', onAccent: '#ffffff'}, dark: {accent: '#a8c9ef', onAccent: '#132c46'}}}
    const write = (value, tag, id = randomUUID(), from = admin) => context.request.put(admin + path, {
      headers: {...headers, Origin: from, 'Content-Type': 'application/json', 'Idempotency-Key': id,
        ...(tag ? {'If-Match': tag} : {})}, data: JSON.stringify(value)})
    const snapshot = async (response, revision, appearance) => {
      assert.equal(response.status(), 200, await response.text())
      assert.equal(response.headers()['cache-control'], 'no-store')
      assert.equal(response.headers().etag, '"' + revision + '"')
      assert.deepEqual(await response.json(), {revision, appearance})
      return response.headers().etag
    }
    assert.equal((await context.request.get(origin + path, {headers: {...headers, Origin: origin}})).status(), 404)
    const initial = await snapshot(await read(), 0, null)
    assert.equal((await write(policy, initial, randomUUID(), origin)).status(), 403)
    assert.equal((await write(policy, null)).status(), 428)
    assert.equal((await write({...policy, branding: null}, initial)).status(), 400)
    await snapshot(await read(), 0, null)
    pass('only Administration exposes server appearance, and cross-origin, unconditional and malformed writes changed nothing')

    await tab.goto(admin)
    const nav = tab.getByRole('navigation',{name:'Workspace'})
    await nav.getByRole('button',{name:'Server settings',exact:true}).click()
    await tab.getByLabel('Workspace display name',{exact:true}).waitFor()
    await tab.getByRole('region',{name:'Workspace appearance',exact:true}).waitFor()
    const workspacePolicy = tab.getByRole('region',{name:'Workspace sign-in',exact:true})
    await workspacePolicy.getByRole('button',{name:'Review sign-in policy',exact:true}).click()
    const review = tab.getByRole('dialog',{name:'Confirm workspace sign-in policy',exact:true})
    await review.getByRole('button',{name:'Close',exact:true}).click()
    assert.equal(await tab.getByRole('heading',{name:/^Organization (profile|appearance|sign-in)$/}).count(),0)
    await tab.getByRole('button',{name:'Save server theme'}).waitFor()
    assert.equal(await nav.getByRole('button',{name:'Organization settings',exact:true}).count(), 0)
    pass('the first administrator can edit the profile and theme together under Server settings')
    const signInPath = '/api/v1/admin/server-authentication-policy'
    assert.equal((await context.request.get(origin + signInPath, {headers:{...headers, Origin:origin}})).status(),404)
    const signIn = tab.getByRole('region',{name:'Server sign-in',exact:true})
    const restriction = signIn.getByRole('checkbox',{name:'Restrict server sign-in to selected providers'})
    for (const restricted of [true,false]) {
      await restriction.setChecked(restricted)
      await signIn.getByRole('button',{name:'Review server sign-in policy'}).click()
      const saved = tab.waitForResponse(r=>r.url()===admin+signInPath && r.request().method()==='PUT')
      await tab.getByRole('button',{name:'Confirm server sign-in policy'}).click()
      const response = await saved
      assert.equal(response.status(),200)
      assert.equal(response.request().postDataJSON().restricted,restricted)
      assert.equal(response.request().headers()['if-match'],restricted ? '"0"' : '"1"')
      const check = await context.request.get(admin+signInPath,{headers})
      assert.equal(check.status(),200)
      const current = await check.json()
      assert.equal(current.restricted,restricted)
      assert.equal(current.revision,restricted ? 1 : 2)
      assert.deepEqual(current.providers.filter(p=>p.allowed).map(p=>p.id),restricted ? [current.currentProvider] : [])
    }
    pass('server sign-in is administration only and retains the active provider through restriction and clear')

    await tab.emulateMedia({colorScheme: 'light'})
    await tab.goto(origin)
    const selector = tab.getByRole('combobox', {name: 'Palette', exact: true})
    await selector.waitFor()
    const original = await effective()
    assert.equal(original.status(), 200)
    const before = await original.json()
    const id = randomUUID()
    const current = await snapshot(await write(policy, initial, id), 1, policy)
    // Observe the open workspace without reloading it or using the administrative session.
    await tab.waitForFunction(() => document.documentElement.style.getPropertyValue('--accent') === '#234e70',
      undefined, {timeout: 5000})
    assert.equal(await selector.count(), 0)
    assert.deepEqual(await (await effective()).json(), policy)
    await tab.getByRole('button', {name:'Account',exact:true}).first().click()
    await tab.getByRole('heading', {name:'Personal settings',exact:true}).waitFor()
    const editor = tab.getByRole('region', {name:'Appearance'})
    const palette = editor.getByLabel('Workspace palette')
    const font = editor.getByLabel('Interface typography')
    await editor.getByText(/server administrator has locked the theme and font/).waitFor()
    await editor.getByText(/Server default · Suite theme · Serif/).waitFor()
    assert.equal(await palette.isDisabled(), true)
    assert.equal(await font.isDisabled(), true)
    assert.equal(await palette.locator('option:checked').textContent(), 'Suite theme')
    assert.equal(await font.inputValue(), 'serif')
    const personalPath = origin + '/api/v1/session/personal-appearance'
    const memberHeaders = {...headers, Origin: origin}
    const personal = async () => {
      const reply = await context.request.get(personalPath, {headers: memberHeaders})
      assert.equal(reply.status(), 200)
      return reply.json()
    }
    const saved = await personal()
    const preferences = saved.preferences ?? {appearance:'system', density:'standard', selected:'default', custom:null, font:'system'}
    const changed = {...preferences, font:preferences.font === 'sans' ? 'serif' : 'sans'}
    const refused = await context.request.put(personalPath, {
      headers: {...memberHeaders, 'Idempotency-Key':randomUUID()}, data:{revision:saved.revision,preferences:changed}})
    assert.equal(refused.status(), 403)
    assert.deepEqual(await personal(), saved)
    pass('the server lock refused a direct personal font write and preserved the saved revision and preferences')
    await snapshot(await write(policy, initial, id), 1, policy)
    assert.equal((await write(null, initial, id)).status(), 409)
    assert.equal((await write(null, initial)).status(), 409)
    await snapshot(await read(), 1, policy)
    pass('a signed server policy reached the open workspace within five seconds, exact retries replayed and conflicting writes failed')

    await snapshot(await write(null, current), 2, null)
    await editor.getByText(/server administrator has locked the theme and font/).waitFor({state:'detached',timeout:5000})
    assert.equal(await palette.isEnabled(), true)
    assert.equal(await font.isEnabled(), true)
    await selector.waitFor({timeout: 5000})
    assert.deepEqual(await (await effective()).json(), before)
    pass('clearing the server lock restored the prior effective policy and palette control')
  } else if (phase === 'inheritance' || phase === 'second_organization') {
    const account = JSON.parse(await readFile('/state/account.json', 'utf8'))
    const login = await context.request.post(admin + '/api/v1/auth/local/login', {headers: {Origin: admin},
      data: {login: account.login, password: account.password, code: await freshCode(account.key)}})
    assert.equal(login.status(), 200, await login.text())
    const documents = 'org.fuzzypeanut.documents'
    const setup = documents + '.page-setup'
    const layout = 'legal portrait 48 48 48 48 #ffffff'
    const read = async (base, path, organizationId = organization) => {
      const response = await context.request.get(base + path, {headers: {'X-FP-Organization': organizationId, Origin: base}})
      assert.equal(response.status(), 200, `${path} ${organizationId}: ${response.status()} ${await response.text()}`)
      return response.json()
    }
    const change = (path, data, headers = {}) => context.request.put(admin + path, {data,
      headers: {'X-FP-Organization': organization, Origin: admin, ...headers}})
    const themePath = '/api/v1/admin/server-appearance'
    const documentsPath = '/api/v1/admin/application-settings/server/' + documents
    const effectivePath = '/api/v1/session/organization-appearance'
    // Everything that creating an organization must leave alone.
    const current = async () => ({theme: await read(admin, themePath), documents: (await read(admin, documentsPath)).snapshot,
      effectiveTheme: await read(origin, effectivePath), effectiveDocuments: await api('GET', documents, '/settings/effective')})
    await tab.goto(admin)
    const nav = tab.getByRole('navigation', {name: 'Workspace'})
    await nav.getByRole('button', {name: 'Server settings', exact: true}).click()
    if (phase === 'inheritance') {
      const appearance = {allowOverrides: true, branding: {schemaVersion: 1, name: 'Inherited theme', font: 'serif',
        light: {accent: '#234e70', onAccent: '#ffffff'}, dark: {accent: '#a8c9ef', onAccent: '#132c46'}}}
      const {revision} = await read(admin, themePath)
      const theme = await change(themePath, appearance, {'If-Match': `"${revision}"`, 'Idempotency-Key': randomUUID()})
      assert.equal(theme.status(), 200, await theme.text())
      const {snapshot} = await read(admin, documentsPath)
      const saved = await change(documentsPath, {revision: snapshot.revision, requestId: randomUUID(),
        values: {[setup]: {value: layout, locked: true}}})
      assert.equal(saved.status(), 200, await saved.text())
      assert.equal(await nav.getByRole('button', {name: 'Organization settings', exact: true}).count(), 0)
      await tab.getByRole('button', {name: 'Preview inherited settings'}).click()
      const preview = tab.getByRole('dialog', {name: 'Defaults for a new organization'})
      await preview.getByText('Inherited theme · Serif', {exact: true}).waitFor()
      await preview.getByText(layout + ' · Locked', {exact: true}).waitFor()
      assert.equal(await preview.getByRole('definition').count(), 1, 'the preview lists a value that no server level stores')
      const state = await current()
      assert.equal(state.effectiveDocuments.values[setup].value, layout)
      await writeFile('/state/inheritance.json', JSON.stringify({appearance, state}), {mode: 0o600})
      pass('the preview lists the saved server theme and default page setup of Documents for a new organization')
    } else {
      const {appearance, state} = JSON.parse(await readFile('/state/inheritance.json', 'utf8'))
      const created = process.env.FP_SECOND_ORGANIZATION
      assert.ok(created, 'Supply the second organization')
      assert.deepEqual(await current(), state)
      await nav.getByRole('button', {name: 'Organization settings', exact: true}).waitFor()
      assert.deepEqual(await read(origin, effectivePath, created), appearance)
      pass('the new organization uses the previewed theme, and the first organization and every server value are unchanged')
    }
  } else if (['replaced', 'disable', 'enable'].includes(phase)) {
    // replaced does both: a replacement without an install receipt can serve until its first
    // disablement. The controller then misses cleanup and activation stalls.
    const app = apps.find(([, id]) => id === 'org.fuzzypeanut.' + process.argv[3])
    assert.ok(app, `${phase} needs the short name of an application, not ${process.argv[3]}`)
    const [name, plugin, path] = app
    const status = async () => {
      const response = await context.request.get(origin + '/api/v1/plugins/' + plugin + path,
        {headers: {Origin: origin, 'X-FP-Organization': organization}})
      const code = response.status()
      await response.dispose()
      return code
    }
    if (phase === 'enable') assert.ok([403, 404].includes(await status()), name + ' must be unavailable while disabled')
    else assert.equal(await status(), 200)
    const releaseChange = watchReleaseChanges(tab, plugin)
    const watched = watchPage(tab)
    try {
      await tab.goto(admin)
      const nav = tab.getByRole('navigation', {name: 'Workspace'})
      const organizations = nav.getByRole('combobox', {name: 'Organization'})
      if (await organizations.count()) await organizations.selectOption(organization)
      await nav.getByRole('button', {name: 'Manage plugins', exact: true}).click()
      if (phase !== 'enable') {
        await tab.getByRole('button', {name: 'Disable ' + name, exact: true}).click()
        await tab.getByRole('dialog', {name: 'Disable plugin'}).getByRole('button', {name: 'Confirm plugin disablement'}).click()
        await tab.getByText('Disabled ' + name + '.', {exact: true}).waitFor()
        assert.ok([403, 404].includes(await status()), name + ' must be unavailable while disabled')
      }
      if (phase !== 'disable') {
        await tab.getByRole('button', {name: new RegExp('^Re-enable ' + name + ' ')}).click()
        const dialog = tab.getByRole('dialog', {name: 'Review plugin release change'})
        await dialog.getByLabel('Allow the signed frontend to run in the application Shell').check()
        // With an optional permission the approval names several, in the Shell's order.
        const optional = await dialog.locator(`input[type=checkbox][value^="${plugin}."]`).all()
        assert.ok(optional.length || name !== 'Calendar', name + ' offers no optional permission')
        for (const box of optional) await box.check()
        await dialog.getByRole('button', {name: 'Confirm re-enablement', exact: true}).click()
        await dialog.waitFor({state: 'hidden'})
        if (await tab.getByText('The release change was rejected. Review the available packages.').count())
          assert.fail(`the Registry rejected re-enabling ${name}: ${await releaseChange()}`)
        const deadline = Date.now() + 180000
        while (await status() !== 200) {
          assert.ok(Date.now() < deadline, name + ' did not return after re-enabling its upgraded release')
          await tab.waitForTimeout(1000)
        }
      }
    } catch (error) {
      console.error(await watched.explain(phase + '-' + process.argv[3]))
      console.error('release changes: ' + await releaseChange())
      throw error
    } finally { watched.stop() }
    pass(phase === 'replaced' ? 'the administrator disabled and re-enabled the installer replacement for ' + name
      : `the administrator ${phase}d ${name} in the Administrative Shell`)
  } else if (phase === 'uninstall' || phase === 'purge') {
    const app = apps.find(([, id]) => id === 'org.fuzzypeanut.' + process.argv[3])
    assert.ok(app, `${phase} needs the short name of an application, not ${process.argv[3]}`)
    const [name, plugin] = app
    const administrator = JSON.parse(await readFile('/state/account.json', 'utf8'))
    const watched = watchPage(tab)
    try {
      await tab.goto(admin)
      await signIn(tab, administrator.login, administrator.password, administrator.key)
      const nav = tab.getByRole('navigation', {name: 'Workspace'})
      // The caller has two organizations. Wait for the choice, so that nothing happens to the other one.
      await nav.getByRole('combobox', {name: 'Organization'}).selectOption(organization)
      if (phase === 'uninstall') await uninstallPlugin(tab, nav, plugin, name)
      else await confirmPurge(tab, nav, plugin)
    } catch (error) {
      console.error(await watched.explain(phase + '-' + process.argv[3]))
      throw error
    } finally { watched.stop() }
    pass(phase === 'uninstall' ? `the administrator uninstalled ${name} of ${organization} with its data retained`
      : `the administrator confirmed the permanent deletion of ${name}'s data of ${organization}`)
  } else if (phase === 'apps') {
    await openApps(context, tab, 'administrator')
  } else if (phase === 'accessibility') {
    await (await import('./accessibility.mjs')).accessibility({browser, context, tab, signIn, api, origin, admin, organization, pass})
  } else if (phase === 'actions') {
    await contextualActions(false)
  } else if (phase === 'actions_withdraw') {
    await contextualActions(true)
  } else if (phase.startsWith('reinstall_')) {
    await reinstall(phase.slice('reinstall_'.length))
  } else if (phase === 'plugin') {
    await plugin()
  } else if (phase === 'members') {
    await members()
    if (process.env.FP_TEST_MAIL_PASSWORD) await mailProductivity()
  } else if (phase === 'carddav') {
    await carddav()
  } else if (phase === 'webdav') {
    await webdav()
  } else if (phase === 'webdav_revoke') {
    await webdavRevoke()
  } else if (phase === 'external') {
    // PRD 0048 E-16: after suite.sh files-external-storage approved the test-only "household" destination, the
    // administrator offers it as an external folder, and a file stored there reads back identically.
    const listing = await api('GET', files, '/admin/external')
    assert.deepEqual(listing.destinations, [{id: 'household', name: 'Household bucket (test)'}])
    const folder = await api('POST', files, '/admin/external', {name: 'Suite external ' + randomUUID().slice(0, 8),
      destination: 'household', quotaBytes: 1 << 30}, [201])
    const session = await context.request.get(origin + '/api/v1/session', {headers: {Origin: origin}})
    await api('PUT', files, `/admin/external/access?id=${folder.id}`, {granteeId: (await session.json()).actorId, role: 'editor'})
    const content = randomBytes(64 * 1024)
    const digest = createHash('sha256').update(content).digest('hex')
    const upload = await api('POST', files, '/uploads', {parent: folder.id, name: 'external.bin', size: content.length}, [200, 201])
    const stored = await context.request.fetch(`${origin}/api/v1/plugins/${files}/upload?id=${upload.id}&offset=0&sha256=${digest}`,
      {method: 'PUT', data: content, headers: {'X-FP-Organization': organization, Origin: origin, 'Idempotency-Key': randomUUID(),
        'Content-Type': 'application/octet-stream'}})
    assert.ok(stored.ok(), `chunk upload: ${stored.status()} ${await stored.text()}`)
    const file = await api('POST', files, `/upload/complete?id=${upload.id}`, undefined, [200, 201])
    assert.equal(file.external, true)
    const chunk = await api('GET', files, `/content/chunk?id=${file.id}&seq=0`)
    assert.equal(createHash('sha256').update(Buffer.from(chunk.data, 'base64')).digest('hex'), digest)
    pass('the administrator offered the operator-approved destination as an external folder, and a file stored there read back identically')
  } else if (phase === 'subscriptions') {
    const calendar = 'org.fuzzypeanut.calendar', on = process.argv[3] === 'on'
    const list = () => api('GET', calendar, '/subscriptions')
    const add = (source, expected) => {
      const id = randomUUID()
      return call(context, 'POST', calendar, '/subscriptions', {operation: 'add', id, name: 'Suite subscription', url: source, minutes: 1440}, expected)
        .then(() => id)
    }
    // On Helm the Gateway reaches a restarted application about a second after its Pod is ready. A denial is not waited for.
    for (let attempt = 0; attempt < 30 && !await api('GET', calendar, '/subscriptions', undefined, [200, 502, 503]); attempt++) {
      await new Promise(resolve => setTimeout(resolve, 1000))
    }
    assert.equal((await list()).enabled, on)
    await add('https://unnamed.example.test/calendar.ics', [403])
    const id = await add(process.env.FP_TEST_CALENDAR_ORIGIN + '/calendar.ics', [on ? 200 : 403])
    if (on) {
      let item
      for (let attempt = 0; attempt < 60 && !item?.refreshedAt; attempt++) {
        await new Promise(resolve => setTimeout(resolve, 1000))
        item = (await list()).items.find(entry => entry.id === id)
        assert.ok(item && !item.lastError, 'the subscription failed: ' + item?.lastError)
      }
      assert.ok(item.refreshedAt, 'the subscription was not read within a minute')
      await api('POST', calendar, '/subscriptions', {operation: 'remove', id})
    }
    pass(on ? 'Calendar read a subscription from the approved server and refused one from another server'
      : 'Calendar refuses every subscription')
  } else if (phase === 'seed') {
    const name = 'Suite Persistence ' + randomUUID().slice(0, 8)
    const contact = await api('POST', 'org.fuzzypeanut.contacts', '/contacts',
      {name, email: 'persistence@example.invalid', telephone: '+1 555 0100'}, [201])
    const folder = await api('POST', 'org.fuzzypeanut.files', '/folders', {parent: 'root', name}, [200, 201])
    // upgrade.sh seeds while images are built, and a busy host can answer 503. The same key makes a repeated write the same write.
    const share = async (plugin, path, data, extra) => {
      const key = randomUUID()
      for (let attempt = 1; ; attempt++) {
        if (await api('POST', plugin, path, data, attempt < 5 ? [200, 503] : [200], {...extra, 'Idempotency-Key': key})) return
        console.log(`the share in ${plugin} got a 503 (attempt ${attempt})`)
        await new Promise(resolve => setTimeout(resolve, 2000 * attempt))
      }
    }
    // Files exercise the object storage provider as well as the Files database.
    const store = async target => {
      const content = randomBytes(64 * 1024)
      const digest = createHash('sha256').update(content).digest('hex')
      const upload = await api('POST', 'org.fuzzypeanut.files', '/uploads', {parent: folder.id, size: content.length, ...target}, [200, 201])
      const stored = await context.request.fetch(`${origin}/api/v1/plugins/org.fuzzypeanut.files/upload?id=${upload.id}&offset=0&sha256=${digest}`,
        {method: 'PUT', data: content, headers: {'X-FP-Organization': organization, Origin: origin, 'Idempotency-Key': randomUUID(),
          'Content-Type': 'application/octet-stream'}})
      assert.ok(stored.ok(), `chunk upload: ${stored.status()} ${await stored.text()}`)
      return {id: (await api('POST', 'org.fuzzypeanut.files', `/upload/complete?id=${upload.id}`, undefined, [200, 201])).id, digest}
    }
    const first = await store({name: 'persistence.bin'})
    const file = await store({name: 'persistence.bin', replace: first.id})
    assert.equal(file.id, first.id)
    const trashed = await store({name: 'trashed.bin'})
    await api('POST', 'org.fuzzypeanut.files', '/nodes/trash', {ids: [trashed.id]})
    await share('org.fuzzypeanut.files', `/shares?id=${folder.id}`, {groupId: 'members', role: 'viewer'})
    // A contact with a photo (128 by 128 pixels) in an address book that the members share.
    const book = (await api('POST', 'org.fuzzypeanut.contacts', '/books', {name, access: 'private'}, [201])).id
    await share('org.fuzzypeanut.contacts', '/books/shares', {revision: 0, grant: {bookId: book, groupId: 'members', role: 'view'}},
      {'If-Match': '"0"'})
    const photo = randomBytes(128 * 128 * 3).toString('base64')
    const portrait = (await api('POST', 'org.fuzzypeanut.contacts', `/contacts?book=${book}`,
      {name, email: '', telephone: '', profile: {photo}}, [201])).id
    const calendar = randomUUID()
    await api('POST', 'org.fuzzypeanut.calendar', '/calendars', {id: calendar, name, color: '#23716c'},
      [200, 201], {'Idempotency-Key': calendar})
    // Three weekly occurrences of which the second is changed, in a calendar that the members share.
    const details = (title, start, end) => ({title, description: '', location: '', calendarId: calendar, when: {kind: 'allDay', start, end}})
    const event = (await api('POST', 'org.fuzzypeanut.calendar', '/events', {operation: 'create',
      details: {...details(name, '2027-03-01', '2027-03-02'), repeat: {frequency: 'weekly', interval: 1, end: {kind: 'count', count: 3}}}})).id
    await api('POST', 'org.fuzzypeanut.calendar', '/events', {operation: 'update', id: event, revision: 1, scope: 'occurrence',
      occurrence: '2027-03-08', details: details(name + ' moved', '2027-03-10', '2027-03-11')}, [200], {'If-Match': '"1"'})
    await share('org.fuzzypeanut.calendar', '/shares', {revision: 0, grant: {calendarId: calendar, groupId: 'members', access: 'limited'}},
      {'If-Match': '"0"'})
    const office = {}
    for (const [, plugin] of officeLibraries) {
      const {reference} = await api('POST', plugin, '/resources', {title: name}, [200, 201])
      assert.ok(reference.id)
      office[plugin] = reference.id
    }
    // A member's template exercises Mail storage without contacting an external mail server.
    // Keep any existing templates, including those created before an interrupted upgrade.
    const mail = 'org.fuzzypeanut.mail'
    const {revision, value} = await api('GET', mail, '/preferences')
    const template = {id: randomUUID(), name, subject: name, html: '<p>' + name + '</p>'}
    await api('PUT', mail, '/preferences', {...value, templates: [...value.templates, template]},
      [200], {'If-Match': '"' + revision + '"'})
    // upgrade.sh verifies the records of the earlier revision with this browser too. Those have format 2 without `more`,
    // so `verify` accepts both.
    await writeFile('/state/seed.json', JSON.stringify({format: 2, name, contact: contact.id, folder: folder.id,
      file: file.id, digest: file.digest, calendar, office, template,
      more: {earlier: first.digest, trashed: trashed.id, trashedDigest: trashed.digest, book, portrait, photo, event}}), {mode: 0o600})
    pass('created synthetic records in all seven applications, including a 64 KiB file with two revisions in object storage, a file in the trash, a photo, a changed recurring event and shares with the members')
  } else if (phase === 'open_document') {
    const seed = JSON.parse(await readFile('/state/seed.json', 'utf8'))
    await tab.goto(`${origin}/apps/${encodeURIComponent(organization)}/org.fuzzypeanut.documents`)
    await tab.getByRole('searchbox').fill(seed.name)
    await tab.getByRole('link', {name: new RegExp(seed.name)}).first().click()
    const editor = tab.locator('.fp-editor').first()
    const saved = () => tab.getByRole('status').filter({hasText: /^\s*Saved/}).first().waitFor({timeout: 180000})
    const words = ['before', 'after'].map(when => `${when} ${randomUUID().slice(0, 8)}`)
    const type = async text => { await editor.click(); await tab.keyboard.press('Control+End'); await tab.keyboard.type(text + '. ') }
    const file = async name => {
      for (const deadline = Date.now() + 1800000; Date.now() < deadline; await new Promise(resolve => setTimeout(resolve, 500))) {
        if (await readFile('/state/' + name).then(() => true, () => false)) return
      }
      throw new Error(name + ' did not come')
    }
    await type(words[0])
    await saved()
    await writeFile('/state/document-open', '')
    // The Shell removes an application while it cannot verify the member's organization.
    await file('document-back')
    await tab.reload()
    await editor.waitFor({timeout: 180000})
    await type(words[1])
    await saved()
    const again = await context.newPage()
    await again.goto(tab.url())
    for (const text of words) await again.locator('.fp-editor').first().getByText(text).waitFor({timeout: 60000})
    pass('a document that was open during the renewal opens again after a reload, in the same session, with what was typed before and after it')
  } else if (phase === 'verify') {
    const seed = JSON.parse(await readFile('/state/seed.json', 'utf8'))
    const contact = await api('GET', 'org.fuzzypeanut.contacts', `/contacts?id=${seed.contact}`)
    assert.equal(contact.name, seed.name)
    const node = await api('GET', 'org.fuzzypeanut.files', `/node?id=${seed.folder}`)
    assert.equal(node.name, seed.name)
    const chunk = await api('GET', 'org.fuzzypeanut.files', `/content/chunk?id=${seed.file}&seq=0`)
    assert.equal(createHash('sha256').update(Buffer.from(chunk.data, 'base64')).digest('hex'), seed.digest)
    pass('the seeded contact, Files folder and file content (SHA-256 verified) are intact')
    // upgrade.sh also verifies records written by the previous revision's browser.
    if (Object.hasOwn(seed, 'format')) {
      assert.equal(seed.format, 2)
      const calendars = await api('GET', 'org.fuzzypeanut.calendar', '/calendars')
      assert.equal(calendars.find(item => item.id === seed.calendar)?.name, seed.name)
      for (const [name, plugin, path, query] of officeLibraries) {
        const {items} = await api('GET', plugin, path + '?' + new URLSearchParams({[query]: seed.name}))
        assert.equal(items.find(item => item.id === seed.office[plugin])?.title, seed.name, name + ' retained title')
      }
      const {value} = await api('GET', 'org.fuzzypeanut.mail', '/preferences')
      assert.deepEqual(value.templates.find(item => item.id === seed.template.id), seed.template)
      pass('the same calendar, document, workbook, presentation and personal Mail template are intact')
    }
    if (seed.more) {
      const {earlier, trashed, trashedDigest, book, portrait, photo, event} = seed.more
      const members = (grants, wanted) => assert.ok(grants.some(grant => grant.groupId === 'members'
        && Object.entries(wanted).every(([key, value]) => grant[key] === value)), 'the share with the members is missing: ' + JSON.stringify(grants))

      const calendar = 'org.fuzzypeanut.calendar'
      const occurrences = await api('GET', calendar, '/events?start=2027-03-01T00:00:00Z&end=2027-04-01T00:00:00Z'
        + `&startDate=2027-03-01&endDate=2027-04-01&calendarId=${seed.calendar}`)
      assert.deepEqual(occurrences.map(item => [item.id, item.occurrence, item.details.title, item.details.when.start]).sort((a, b) => a[1].localeCompare(b[1])), [
        [event, '2027-03-01', seed.name, '2027-03-01'], [event, '2027-03-08', seed.name + ' moved', '2027-03-10'], [event, '2027-03-15', seed.name, '2027-03-15']])
      members((await api('GET', calendar, `/shares?calendarId=${seed.calendar}`)).grants, {access: 'limited'})

      const contacts = 'org.fuzzypeanut.contacts'
      const card = await api('GET', contacts, `/contacts?id=${portrait}&book=${book}`)
      assert.equal(card.name, seed.name)
      assert.ok(card.profile.photo === photo, 'the photo changed')
      members((await api('GET', contacts, `/books/shares?book=${book}`)).grants, {role: 'view'})

      const files = 'org.fuzzypeanut.files'
      const {items} = await api('GET', files, `/revisions?id=${seed.file}`)
      assert.deepEqual(items.map(item => [item.number, item.current]), [[2, true], [1, false]])
      const old = await api('GET', files, `/content/chunk?id=${seed.file}&seq=0&revision=1`)
      assert.equal(createHash('sha256').update(Buffer.from(old.data, 'base64')).digest('hex'), earlier, 'the earlier revision changed')
      assert.ok((await api('GET', files, '/trash?limit=500')).items.some(item => item.id === trashed), 'the trashed file is missing')
      members((await api('GET', files, `/shares?id=${seed.folder}`)).groups, {role: 'viewer'})
      pass('the recurring event with its changed occurrence, the contact photo, both file revisions, the entry in the trash and the shares of calendar, address book and folder are intact')
      // Only the last `verify` of a run asks for this, because the entry is then gone.
      if (process.argv[3] === 'restore-trash') {
        await api('POST', files, '/nodes/restore', {ids: [trashed]})
        const back = await api('GET', files, `/content/chunk?id=${trashed}&seq=0`)
        assert.equal(createHash('sha256').update(Buffer.from(back.data, 'base64')).digest('hex'), trashedDigest, 'the file from the trash changed')
        pass('the file restored from the trash has its original content (SHA-256 verified)')
      }
    } else {
      assert.notEqual(process.argv[3], 'restore-trash', 'these records have no file in the trash')
      console.log('SKIP events, photo, revisions, trash and shares: these records were made by an earlier revision without them')
    }
  } else if (!fresh) {
    throw new Error('Unknown phase ' + phase)
  }
  assert.deepEqual(failures, [], 'no page errors')
} finally {
  await browser.close()
}
