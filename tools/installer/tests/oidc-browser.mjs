// PRD 0041: the complete suite with an external OIDC identity provider (FP_IDENTITY=oidc) through the real Shells.
// The provider is a TEST FIXTURE ONLY Keycloak realm (keycloak-realm.json) with synthetic users anchor, member and
// intruder; oidc.sh starts it and runs these phases in order.
//   enroll  the bootstrap invitation link, in a browser holding nothing, signs in at the provider and makes `anchor`
//           the account suite.sh created (IDP-4); the used link is refused for `anchor` again and for `intruder`
//   local   no native credential route, control or device password exists; device credentials are refused with
//           DEVICE_CREDENTIALS_UNAVAILABLE and Contacts and Calendar explain why (IDP-8)
//   apps    every application mounts in the workspace and answers its live API (IDP-7)
//   members the administrator invites a member in Membership, `member` accepts by signing in at the provider and
//           joins the organization once, with no scopes; added to `members`, it opens every application (IDP-5, IDP-7)
//   stepup  appointing `member` an account administrator needs a fresh provider sign-in; the change is saved, and the
//           Administrative Shell warns that the provider reported no multi-factor authentication (IDP-6)
//   seed / verify  synthetic Contacts data written, then read back after restart, update or restore
//   idp_down  with the provider stopped: sign-in reports an error and offers no other method, while the signed-in
//           session and the applications keep working (IDP-10)
//   signin  a browser holding nothing signs in again (after the provider is back, or after a restore)
//   recover after suite.sh recover-administrator: earlier sessions answer 401 at both Shells, and the recovery link
//           binds the identity that accepts it to the same account (IDP-9)
import assert from 'node:assert/strict'
import {randomUUID} from 'node:crypto'
import {writeSync} from 'node:fs'
import {readFile, writeFile} from 'node:fs/promises'
import {inspect} from 'node:util'
import {chromium} from 'playwright-core'

// CI logs are public. An uncaught error is printed without what the test typed (Playwright repeats it as fill("...")),
// without the invitation of an enrollment link, and without the cookies and credentials of a failed API request, whose
// headers Playwright lists. withhold-error-test.sh runs this block; both browser suites have it.
process.on('uncaughtException', error => {
  const text = inspect(error)
    .replace(/fill\("[^\n]*/g, 'fill([withheld])')
    .replace(/((?:#|%23)invitation(?:=|%3D))[^\s"'`<>)\]]+/gi, '$1[withheld]')
    .replace(/((?:cookie|authorization):)[^\n]*/gi, '$1 [withheld]')
  writeSync(2, text + '\n')
  process.exit(1)
})
// End of the block.

const origin = process.env.FP_APP_ORIGIN
const admin = process.env.FP_ADMIN_ORIGIN
const organization = process.env.FP_ORGANIZATION
const idp = process.env.FP_IDP_ORIGIN
assert.ok(origin && admin && organization && idp, 'Supply both Shell origins, the organization and the provider origin')
const phase = process.argv[2]
const pass = text => console.log('PASS ' + text)
const apps = [
  ['Contacts', 'org.fuzzypeanut.contacts', '/contacts'],
  ['Calendar', 'org.fuzzypeanut.calendar', '/calendars'],
  ['Mail', 'org.fuzzypeanut.mail', '/accounts'],
  ['Documents', 'org.fuzzypeanut.documents', '/library'],
  ['Spreadsheets', 'org.fuzzypeanut.spreadsheets', '/workbooks'],
  ['Presentations', 'org.fuzzypeanut.presentations', '/decks'],
  ['Files', 'org.fuzzypeanut.files', '/recent'],
]
const local = ['login', 'recover', 'recovery-codes/rotate', 'authenticator/replace', 'authenticator/replace/confirm',
  'authenticator/replace/cancel', 'passkeys/remove-all', 'passkeys/list', 'passkeys/remove', 'password/change',
  'enrollment/setup', 'enrollment/finish', 'passkeys/begin', 'passkeys/finish', 'passkeys/enroll',
  'passkeys/enroll/finish']
const sessionFile = '/state/oidc-session.json'
const memberFile = '/state/oidc-member.json'

const browser = await chromium.launch({args: ['--no-sandbox']})
const failures = []
const contexts = []
async function newContext(state) {
  const context = await browser.newContext({ignoreHTTPSErrors: true, viewport: {width: 1440, height: 900},
    reducedMotion: 'reduce', storageState: state})
  contexts.push(context)
  return context
}
async function newPage(context) {
  const page = await context.newPage()
  page.setDefaultTimeout(30000)
  page.on('pageerror', error => failures.push(error.message))
  return page
}
// Submits the provider's login form as USER and waits for the return to SHELL.
async function submitLogin(page, shell, user) {
  // A re-authentication (prompt=login with a live provider session) asks only for the password of the known user.
  await page.locator('#password').waitFor()
  if (await page.locator('#username').count()) await page.locator('#username').fill(user)
  await page.locator('#password').fill('password')
  await Promise.all([page.waitForURL(url => url.origin === shell, {timeout: 60000}), page.locator('#kc-login').click()])
}
// The next navigation leaves for the provider.
async function atProvider(page) {
  await page.waitForURL(url => url.origin === idp, {timeout: 60000})
  await page.locator('#password').waitFor()
}
async function session(context, shell) {
  const response = await context.request.get(`${shell}/api/v1/session`, {headers: {Origin: shell}})
  return {status: response.status(), body: response.ok() ? await response.json() : null}
}
async function waitSession(context, shell) {
  for (let attempt = 0; attempt < 30; attempt++) {
    const current = await session(context, shell)
    if (current.status === 200) return current.body
    await new Promise(resolve => setTimeout(resolve, 1000))
  }
  throw new Error(`no session at ${shell}`)
}
async function signInWithProvider(page, shell, user) {
  await page.goto(shell)
  // The provider either asks for credentials or, holding a session, returns at once.
  await Promise.all([page.waitForNavigation({timeout: 60000}),
    page.getByRole('button', {name: 'Sign in with your identity provider'}).click()])
  if (new URL(page.url()).origin === idp) await submitLogin(page, shell, user)
  return waitSession(page.context(), shell)
}
async function call(context, method, plugin, path, data, expected = [200]) {
  const headers = {'X-FP-Organization': organization, Origin: origin}
  if (method !== 'GET') headers['Idempotency-Key'] = randomUUID()
  const response = await context.request.fetch(`${origin}/api/v1/plugins/${plugin}${path}`, {method, data, headers})
  assert.ok(expected.includes(response.status()), `${method} ${plugin}${path}: ${response.status()} ${await response.text()}`)
  return response.status() === 204 || response.status() >= 400 ? null : response.json()
}
async function openApps(context, page, label) {
  for (const [name, plugin, path] of apps) {
    await call(context, 'GET', plugin, path)
    const ready = page.waitForResponse(response => response.url().includes(`/api/v1/plugins/${plugin}/`) && response.ok(), {timeout: 60000})
    await page.goto(`${origin}/apps/${encodeURIComponent(organization)}/${plugin}`)
    await ready
    await page.locator('#content').waitFor()
    await page.screenshot({path: `/evidence/oidc-${label}-${plugin}.png`})
    pass(`${name} mounted in the workspace for the ${label} and its live API answered through the Gateway`)
  }
}
// Opens LINK (an invitation) in PAGE and signs in as USER at the provider; returns where the Shell landed.
async function acceptInvitation(page, link, user) {
  await page.goto(link)
  await atProvider(page)
  await submitLogin(page, admin, user)
  await page.waitForLoadState('networkidle')
}
async function joined(context) {
  for (let attempt = 0; attempt < 30; attempt++) {
    const memberships = await context.request.get(`${origin}/api/v1/session/organizations`, {headers: {Origin: origin}})
    if (memberships.ok() && (await memberships.json()).organizations.includes(organization)) return true
    await new Promise(resolve => setTimeout(resolve, 2000))
  }
  return false
}

try {
  if (phase === 'enroll' || phase === 'recover') {
    const token = (await readFile('/state/enrollment-invitation', 'utf8')).trim()
    const actor = (await readFile('/state/actor', 'utf8')).trim()
    const link = `${admin}/#invitation=${token}`
    if (phase === 'recover') {
      // IDP-9: suite.sh recover-administrator revoked every earlier session at both Shells.
      const earlier = await newContext(sessionFile)
      for (const shell of [origin, admin]) assert.equal((await session(earlier, shell)).status, 401, `an earlier session still works at ${shell}`)
      pass('after recover-administrator, the earlier sessions answer 401 at both Shells')
    }
    const context = await newContext()
    const page = await newPage(context)
    await acceptInvitation(page, link, 'anchor')
    const accepted = await waitSession(context, admin)
    assert.equal(accepted.actorId, actor, 'the invitation bound another account')
    await page.screenshot({path: `/evidence/oidc-${phase}-administrator.png`})
    pass(phase === 'enroll'
      ? 'the bootstrap invitation link, opened with no cookies, signed in at the identity provider and made it the anchor administrator suite.sh created'
      : 'the recovery link bound the identity provider sign-in to the same administrator account')
    // The used link is refused, for the same identity and for another, and changes nothing.
    for (const user of ['anchor', 'intruder']) {
      const again = await newContext()
      const retry = await newPage(again)
      await acceptInvitation(retry, link, user)
      await retry.getByText('The invitation could not be accepted.', {exact: false}).waitFor()
      assert.equal((await session(again, admin)).status, 401, `${user} gained a session from a used invitation`)
    }
    pass('the used invitation was refused for the same identity and for a second provider user, with no session')
    // The workspace Shell signs in through the provider's existing session.
    const workspace = await signInWithProvider(page, origin, 'anchor')
    assert.equal(workspace.actorId, actor)
    await context.storageState({path: sessionFile})
    pass('the administrator signed in to the workspace Shell through the identity provider')
  } else if (phase === 'signin') {
    const actor = (await readFile('/state/actor', 'utf8')).trim()
    const context = await newContext()
    const page = await newPage(context)
    for (const shell of [admin, origin]) assert.equal((await signInWithProvider(page, shell, 'anchor')).actorId, actor)
    await context.storageState({path: sessionFile})
    pass('a browser holding nothing signed in at both Shells through the identity provider as the same administrator')
  } else if (phase === 'local') {
    const context = await newContext(sessionFile)
    for (const shell of [origin, admin]) {
      for (const route of local) {
        const response = await context.request.post(`${shell}/api/v1/auth/local/${route}`, {headers: {Origin: shell}, data: {}})
        assert.equal(response.status(), 404, `${shell} /api/v1/auth/local/${route} answered ${response.status()}`)
      }
    }
    for (const route of ['administrators', 'authenticator-reset']) {
      const response = await context.request.post(`${admin}/api/v1/admin/accounts/${route}`, {headers: {Origin: admin}, data: {}})
      assert.equal(response.status(), 404, `/api/v1/admin/accounts/${route} answered ${response.status()}`)
    }
    pass('every native credential route answers 404 at both Shells, and so do native administrator verification routes')
    for (const protocol of [undefined, 'caldav']) {
      const response = await context.request.post(`${origin}/api/v1/auth/local/devices`, {headers: {Origin: origin},
        data: {organization, ...(protocol ? {protocol} : {}), name: 'Phone', books: ['personal'], login: 'x', password: 'x', code: '000000'}})
      assert.equal(response.status(), 409)
      assert.equal((await response.json()).code, 'DEVICE_CREDENTIALS_UNAVAILABLE')
    }
    pass('CardDAV and CalDAV device credentials are refused with 409 DEVICE_CREDENTIALS_UNAVAILABLE')
    const methods = await (await context.request.get(`${origin}/api/v1/auth/methods`)).json()
    assert.equal(methods.local, false)
    assert.equal(methods.deviceCredentials, false)
    const page = await newPage(context)
    for (const plugin of ['org.fuzzypeanut.contacts', 'org.fuzzypeanut.calendar']) {
      await page.goto(`${origin}/apps/${encodeURIComponent(organization)}/${plugin}`)
      // The panels live in Contacts' "Manage Contacts" disclosure and in Calendar's settings menu.
      if (plugin.endsWith('contacts')) {
        const management = page.getByText('Manage Contacts', {exact: true})
        await management.waitFor()
        if (!await management.evaluate(summary => summary.parentElement.open)) await management.click()
      } else {
        await page.getByLabel('Calendar settings', {exact: true}).click()
      }
      await page.getByText("this installation's identity provider does not issue device passwords", {exact: false}).waitFor()
      assert.equal(await page.getByRole('button', {name: 'Connected devices'}).count(), 0)
    }
    pass('Contacts and Calendar explain that the identity provider issues no device passwords, and offer no device control')
    await page.goto(origin)
    await page.getByRole('button', {name: 'Account', exact: true}).first().click()
    await page.getByRole('heading', {name: 'Session'}).waitFor()
    // Exact matches: the page description itself mentions "sign-in options".
    for (const text of ['Sign-in options', 'Enroll a passkey', 'Recovery codes', 'Change password', 'Replace authenticator']) {
      assert.equal(await page.getByText(text, {exact: true}).count(), 0, `the Account view shows ${text}`)
    }
    const fresh = await newPage(await newContext())
    for (const shell of [origin, admin]) {
      await fresh.goto(shell)
      await fresh.getByRole('button', {name: 'Sign in with your identity provider'}).waitFor()
      for (const label of ['Password', 'Verification code', 'Recovery code']) assert.equal(await fresh.getByLabel(label).count(), 0)
      for (const name of ['Sign in with a passkey', 'Use a recovery code']) assert.equal(await fresh.getByRole('button', {name}).count(), 0)
    }
    pass('neither Shell shows a password, authenticator, passkey or recovery-code control')
  } else if (phase === 'apps') {
    const context = await newContext(sessionFile)
    await openApps(context, await newPage(context), 'administrator')
  } else if (phase === 'members') {
    const context = await newContext(sessionFile)
    const shell = await newPage(context)
    await shell.goto(admin)
    const nav = shell.getByRole('navigation', {name: 'Workspace'})
    await nav.getByRole('button', {name: 'Membership', exact: true}).click()
    await shell.getByLabel('New member display name').fill('Invited Member ' + randomUUID().slice(0, 8))
    const inviting = shell.waitForResponse(response => response.url().endsWith('/api/v1/admin/accounts/invitations'))
    await shell.getByRole('button', {name: 'Invite new member', exact: true}).click()
    assert.equal((await inviting).status(), 200)
    const invitedId = (await shell.getByText(/^Invited account [0-9a-f-]{36}\.$/).innerText()).match(/[0-9a-f-]{36}/)[0]
    const token = await shell.getByRole('textbox', {name: 'Organization invitation code'}).inputValue()
    pass('the administrator invited a new member in Membership')

    const memberContext = await newContext()
    const member = await newPage(memberContext)
    await member.goto(admin)
    await member.getByRole('button', {name: 'Use an enrollment invitation'}).click()
    await member.getByLabel('Invitation code').fill(token)
    await member.getByRole('button', {name: 'Continue with your identity provider'}).click()
    await atProvider(member)
    await submitLogin(member, admin, 'member')
    assert.equal((await waitSession(memberContext, admin)).actorId, invitedId)
    const signedIn = await signInWithProvider(member, origin, 'member')
    assert.equal(signedIn.actorId, invitedId)
    assert.ok(await joined(memberContext), 'the invitation did not make the account a member')
    // A plain member, with no scopes: no group, so no application opens.
    for (const [, plugin, path] of apps) await call(memberContext, 'GET', plugin, path, undefined, [403])
    // The invitation joined the organization once: reusing it is refused.
    const reuse = await newPage(await newContext())
    await reuse.goto(admin)
    await reuse.getByRole('button', {name: 'Use an enrollment invitation'}).click()
    await reuse.getByLabel('Invitation code').fill(token)
    await reuse.getByRole('button', {name: 'Continue with your identity provider'}).click()
    await atProvider(reuse)
    await submitLogin(reuse, admin, 'intruder')
    await reuse.getByText('The invitation could not be accepted.', {exact: false}).waitFor()
    pass('the member accepted the invitation by signing in at the identity provider and joined the organization once, as a plain member with no application access')

    await nav.getByRole('button', {name: 'Groups', exact: true}).click()
    await shell.getByRole('combobox', {name: 'Group', exact: true}).selectOption('members')
    await shell.getByLabel('Organization member account ID').fill(invitedId)
    await shell.getByLabel('Membership change').selectOption({label: 'Add to group'})
    await shell.getByRole('button', {name: 'Update membership'}).click()
    await shell.getByText('Added the account to the group.').waitFor()
    await openApps(memberContext, member, 'member')
    await writeFile(memberFile, JSON.stringify({accountId: invitedId}), {mode: 0o600})
  } else if (phase === 'stepup') {
    const {accountId} = JSON.parse(await readFile(memberFile, 'utf8'))
    const context = await newContext(sessionFile)
    const shell = await newPage(context)
    await shell.goto(admin)
    await shell.getByRole('navigation', {name: 'Workspace'}).getByRole('button', {name: 'Manage accounts'}).click()
    await shell.getByRole('textbox', {name: 'Account ID'}).fill(accountId)
    await shell.getByRole('button', {name: 'Look up account'}).click()
    await shell.getByRole('button', {name: 'Appoint account administrator'}).click()
    const dialog = shell.getByRole('dialog')
    assert.equal(await dialog.getByLabel('Administrator password').count(), 0)
    const started = shell.waitForResponse(response => response.url().endsWith('/api/v1/admin/accounts/administrators/step-up'))
    await dialog.getByRole('button', {name: 'Confirm with your identity provider'}).click()
    assert.equal((await started).status(), 200)
    // prompt=login: the provider asks again although its session is current.
    await atProvider(shell)
    await submitLogin(shell, admin, 'anchor')
    await shell.getByText('Account administrator change saved after a fresh sign-in.').waitFor()
    await shell.getByText('your identity provider did not report multi-factor authentication', {exact: false}).waitFor()
    await shell.screenshot({path: '/evidence/oidc-step-up.png'})
    await shell.getByRole('navigation', {name: 'Workspace'}).getByRole('button', {name: 'Manage accounts'}).click()
    await shell.getByRole('textbox', {name: 'Account ID'}).fill(accountId)
    await shell.getByRole('button', {name: 'Look up account'}).click()
    await shell.getByRole('button', {name: 'Remove account administrator'}).waitFor()
    pass('appointing an account administrator required a fresh identity provider sign-in (prompt=login), was saved, and the Shell warned that the provider reported no MFA')
  } else if (phase === 'seed' || phase === 'verify') {
    const context = await newContext(sessionFile)
    if (phase === 'seed') {
      const name = 'OIDC Persistence ' + randomUUID().slice(0, 8)
      const contact = await call(context, 'POST', 'org.fuzzypeanut.contacts', '/contacts', {name, email: 'oidc@example.invalid', telephone: '+1 555 0100'}, [201])
      await writeFile('/state/oidc-seed.json', JSON.stringify({name, contact: contact.id}), {mode: 0o600})
      pass('created a synthetic contact')
    } else {
      const seed = JSON.parse(await readFile('/state/oidc-seed.json', 'utf8'))
      assert.equal((await call(context, 'GET', 'org.fuzzypeanut.contacts', `/contacts?id=${seed.contact}`)).name, seed.name)
      pass('the seeded contact is intact')
    }
  } else if (phase === 'idp_down') {
    const context = await newContext(sessionFile)
    assert.equal((await session(context, origin)).status, 200)
    await call(context, 'GET', 'org.fuzzypeanut.contacts', '/contacts')
    await call(context, 'GET', 'org.fuzzypeanut.files', '/recent')
    pass('with the identity provider stopped, the signed-in session and the applications keep working')
    const page = await newPage(await newContext())
    await page.goto(origin)
    await page.getByRole('button', {name: 'Sign in with your identity provider'}).click()
    await page.getByText('Federated sign-in is temporarily unavailable.').waitFor()
    assert.equal(new URL(page.url()).origin, origin)
    assert.equal(await page.getByLabel('Password').count(), 0)
    assert.equal(await page.getByRole('button', {name: /Sign in with/}).count(), 1)
    pass('with the identity provider stopped, sign-in shows an error and offers no other provider or method')
  } else {
    throw new Error('Unknown phase ' + phase)
  }
  assert.deepEqual(failures, [], 'no page errors')
} finally {
  for (const context of contexts) await context.close().catch(() => {})
  await browser.close()
}
