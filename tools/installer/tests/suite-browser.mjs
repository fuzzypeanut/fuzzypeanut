// Complete-suite installation check through the real Shells with synthetic accounts.
// Phases: enroll | signin | apps | members | seed | verify | recover
//   enroll  native enrollment of the first administrator with the installer's one-time invitation
//   signin  password and authenticator sign-in to the workspace Shell
//   apps    every application mounts in the workspace and answers its live API through the Gateway
//   members an account the administrator creates and adds to `members` in the Administrative Shell opens every
//           application and appears in each sharing directory (Mail's when FP_TEST_MAIL_PASSWORD names a mailbox on
//           the approved mail server); removal from `members` revokes both
//   seed    synthetic records in Contacts and Files, recorded for later phases
//   verify  the seeded records are still present (after restart, reboot or restore)
//   recover after suite.sh recover-administrator: the old session and factors are refused, the administrator
//           re-enrolls with the recovery invitation in a browser holding nothing, and the same account remains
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
const apps = [
  ['Contacts', 'org.example.contacts', '/contacts'],
  ['Calendar', 'org.example.calendar', '/calendars'],
  ['Mail', 'org.example.mail', '/accounts'],
  ['Documents', 'org.example.documents', '/library'],
  ['Spreadsheets', 'org.example.spreadsheets', '/workbooks'],
  ['Presentations', 'org.example.presentations', '/decks'],
  ['Files', 'org.example.files', '/recent'],
]

// Chromium aborts a navigation with ERR_NETWORK_CHANGED when the host's interfaces change mid-load, which happens
// while Docker attaches containers on the test host. That says nothing about the Shell, so the load is retried.
async function open(page, url) {
  for (let attempt = 1; ; attempt++) {
    try {
      return await page.goto(url)
    } catch (error) {
      if (attempt >= 5 || !String(error?.message).includes('net::ERR_NETWORK_CHANGED')) throw error
      await new Promise(resolve => setTimeout(resolve, 2000))
    }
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
    const response = await client.request.fetch(`${origin}/api/v1/plugins/${plugin}${path}`, {method, data, headers})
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
        await open(page, `${origin}/apps/${encodeURIComponent(organization)}/${plugin}`)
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
    {name: 'Contacts', plugin: 'org.example.contacts',
      create: async () => (await call(context, 'POST', 'org.example.contacts', '/books',
        {name: 'Shared with members', access: 'private'}, [201])).id,
      search: (id, query) => call(context, 'POST', 'org.example.contacts', '/books/shares/search', {bookId: id, query}),
      grant: (id, account) => call(context, 'POST', 'org.example.contacts', '/books/shares',
        {revision: 0, grant: {bookId: id, granteeId: account, role: 'view'}}, [200], {'If-Match': '"0"'}),
      seen: async (client, id) => (await call(client, 'GET', 'org.example.contacts', '/books')).items.some(item => item.id === id),
    },
    {name: 'Calendar', plugin: 'org.example.calendar',
      create: async () => {
        const id = randomUUID()
        await call(context, 'POST', 'org.example.calendar', '/calendars', {id, name: 'Shared with members', color: '#23716c'},
          [200, 201], {'Idempotency-Key': id})
        return id
      },
      search: (id, query) => call(context, 'POST', 'org.example.calendar', '/shares/recipients', {calendarId: id, query}),
      grant: (id, account) => call(context, 'POST', 'org.example.calendar', '/shares',
        {revision: 0, grant: {calendarId: id, granteeId: account, access: 'full'}}, [200], {'If-Match': '"0"'}),
      seen: async (client, id) => (await call(client, 'GET', 'org.example.calendar', '/calendars')).some(item => item.id === id),
    },
    {name: 'Files', plugin: 'org.example.files',
      create: async () => (await call(context, 'POST', 'org.example.files', '/folders',
        {parent: 'root', name: 'Shared with members ' + randomUUID().slice(0, 8)}, [200, 201])).id,
      search: (id, query) => call(context, 'POST', 'org.example.files', `/shares/recipients?id=${id}`, {query}),
      grant: (id, account) => call(context, 'POST', 'org.example.files', `/shares?id=${id}`, {granteeId: account, role: 'viewer'}),
      seen: async (client, id) => (await call(client, 'GET', 'org.example.files', '/shared')).items.some(item => item.id === id),
    },
    ...[['Documents', 'org.example.documents', id => `/sharing/${id}/recipients`,
         (id, grant) => ['PUT', `/sharing/${id}`, grant], '/library?view=shared'],
        ['Spreadsheets', 'org.example.spreadsheets', id => `/workbooks/${id}/recipients`,
         (id, grant) => ['PUT', `/workbooks?id=${id}&operation=sharing`, grant], '/workbooks?view=shared'],
        ['Presentations', 'org.example.presentations', id => `/decks/${id}/recipients`,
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
    ...(process.env.FP_TEST_MAIL_PASSWORD ? [{name: 'Mail', plugin: 'org.example.mail',
      create: async () => {
        const settings = {displayName: 'Household mailbox', email: 'alice@example.test', provider: 'household',
          username: 'alice@example.test', password: process.env.FP_TEST_MAIL_PASSWORD}
        // The mail server may still be starting: retry the connection test briefly.
        for (let attempt = 1; ; attempt++) {
          const response = await context.request.post(`${origin}/api/v1/plugins/org.example.mail/accounts`, {data: settings,
            headers: {'X-FP-Organization': organization, Origin: origin, 'Idempotency-Key': randomUUID()}})
          if (response.status() === 201) return (await response.json()).id
          assert.ok(attempt < 20 && response.status() === 422, `Mail account connection: ${response.status()} ${await response.text()}`)
          await new Promise(resolve => setTimeout(resolve, 3000))
        }
      },
      search: (id, query) => call(context, 'POST', 'org.example.mail', `/accounts/access/recipients?account=${id}`, {query}),
      grant: (id, account) => call(context, 'POST', 'org.example.mail', `/accounts/grants?account=${id}`,
        {granteeId: account, access: 'read'}),
      seen: async (client, id) => (await call(client, 'GET', 'org.example.mail', '/accounts')).items.some(item => item.id === id),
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

  async function members() {
    const administrator = JSON.parse(await readFile('/state/account.json', 'utf8'))
    const newContext = () => browser.newContext({ignoreHTTPSErrors: true, viewport: {width: 1440, height: 900}, reducedMotion: 'reduce'})
    const shellContext = await newContext()
    const memberContext = await newContext()
    try {
      const shell = await shellContext.newPage()
      shell.setDefaultTimeout(30000)
      shell.on('pageerror', error => failures.push(error.message))
      await open(shell, admin)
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
      // Enrollment is offered by the Administrative Shell; the member then signs in to the workspace Shell.
      await open(member, admin)
      await member.getByRole('button', {name: 'Use an enrollment invitation'}).click()
      await member.getByLabel('Invitation code', {exact: true}).fill(token)
      await member.getByRole('button', {name: 'Open invitation'}).click()
      await member.getByText('Enter the setup key manually', {exact: true}).click()
      const key = await member.getByLabel('Authenticator setup key').inputValue()
      await member.getByLabel('Choose a sign-in name').fill(login)
      await member.getByLabel('Choose a password').fill(password)
      if (Date.now() % 30000 > 27000) await new Promise(resolve => setTimeout(resolve, 3500))
      await member.getByLabel('Authenticator verification code').fill(totp(key))
      await member.getByRole('checkbox', {name: 'I saved the recovery codes'}).check()
      await member.getByRole('button', {name: 'Finish enrollment'}).click()
      await member.getByText('Enrollment complete.', {exact: false}).waitFor()
      await open(member, origin)
      await signIn(member, login, password, key)
      pass('the second account enrolled with its invitation and signed in to the workspace Shell')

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
      assert.equal((await memberContext.request.get(origin + '/api/v1/session', {headers: {Origin: origin}})).status(), 200,
        'replacing the authenticator signed out the session that performed it')
      pass('the member replaced their authenticator in the Account screen; the old one is refused and the new one signs in')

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
    } finally {
      await shellContext.close()
      await memberContext.close()
    }
  }

  if (phase === 'recover') {
    const previous = JSON.parse(await readFile('/state/account.json', 'utf8'))
    // AR-4: the sessions held at both Shell origins before recovery (signin proved them live) are refused, and the
    // administrative one can no longer reach an administrative API.
    for (const shell of [origin, admin]) {
      assert.ok((await context.cookies(shell)).length > 0, `no session from before recovery is held for ${shell}`)
      const before = await context.request.get(shell + '/api/v1/session', {headers: {Origin: shell}})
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
  if (phase === 'enroll' || phase === 'recover') {
    const login = 'suite-administrator'
    const password = 'Suite qualification ' + randomUUID()
    if (phase === 'recover') await tab.context().clearCookies()
    await open(tab, admin)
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
  } else if (phase === 'apps') {
    await openApps(context, tab, 'administrator')
  } else if (phase === 'members') {
    await members()
  } else if (phase === 'seed') {
    const name = 'Suite Persistence ' + randomUUID().slice(0, 8)
    const contact = await api('POST', 'org.example.contacts', '/contacts',
      {name, email: 'persistence@example.invalid', telephone: '+1 555 0100'}, [201])
    const folder = await api('POST', 'org.example.files', '/folders', {parent: 'root', name}, [200, 201])
    // A file exercises the object storage provider as well as the Files database.
    const content = randomBytes(64 * 1024)
    const digest = createHash('sha256').update(content).digest('hex')
    const upload = await api('POST', 'org.example.files', '/uploads', {parent: folder.id, name: 'persistence.bin', size: content.length}, [200, 201])
    const stored = await context.request.fetch(`${origin}/api/v1/plugins/org.example.files/upload?id=${upload.id}&offset=0&sha256=${digest}`,
      {method: 'PUT', data: content, headers: {'X-FP-Organization': organization, Origin: origin, 'Idempotency-Key': randomUUID(),
        'Content-Type': 'application/octet-stream'}})
    assert.ok(stored.ok(), `chunk upload: ${stored.status()} ${await stored.text()}`)
    const file = await api('POST', 'org.example.files', `/upload/complete?id=${upload.id}`, undefined, [200, 201])
    await writeFile('/state/seed.json', JSON.stringify({name, contact: contact.id, folder: folder.id, file: file.id, digest}), {mode: 0o600})
    pass('created a synthetic contact, a Files folder and a 64 KiB file in object storage')
  } else if (phase === 'verify') {
    const seed = JSON.parse(await readFile('/state/seed.json', 'utf8'))
    const contact = await api('GET', 'org.example.contacts', `/contacts?id=${seed.contact}`)
    assert.equal(contact.name, seed.name)
    const node = await api('GET', 'org.example.files', `/node?id=${seed.folder}`)
    assert.equal(node.name, seed.name)
    const chunk = await api('GET', 'org.example.files', `/content/chunk?id=${seed.file}&seq=0`)
    assert.equal(createHash('sha256').update(Buffer.from(chunk.data, 'base64')).digest('hex'), seed.digest)
    pass('the seeded contact, Files folder and file content (SHA-256 verified) are intact')
  } else if (!fresh) {
    throw new Error('Unknown phase ' + phase)
  }
  assert.deepEqual(failures, [], 'no page errors')
} finally {
  await browser.close()
}
