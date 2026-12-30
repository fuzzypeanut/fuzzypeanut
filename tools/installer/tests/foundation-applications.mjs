// PRD 0061 application gates on an installed suite, through the real Shells and Gateway with synthetic accounts.
// Run by foundation-applications.sh after suite-browser.mjs enroll. Phases:
//   accounts  the administrator creates six members, who enroll and sign in; /state/members.json holds them
//   caldav    PRD 0012-4 shared-calendar writes with connected-device passwords issued through the Gateway: grant
//             levels, conditional writes, private details, races, direct revocation, group grant and withdrawal
//   office    sustained collaboration in Documents, Spreadsheets and Presentations at the same time: six members in a
//             browser each per application edit for FP_SUSTAIN_SECONDS, each loses its application route once, and
//             the harness restarts the three workloads halfway. Every edit must reach every peer and storage
//   reopen    the documents of the office phase open with their final content in a fresh browser
//   presenter PRD 0016: signed-in presenter and audience windows stay in step through reloads and a workload restart, and
//             both drop the presentation within five seconds when the session ends or access is withdrawn
// Edits are typed in the editors. Latency runs from the last keystroke to the edit in a peer's page.
import assert from 'node:assert/strict'
import {createHmac, randomBytes, randomUUID} from 'node:crypto'
import {access, readFile, rm, writeFile} from 'node:fs/promises'
import {deflateSync} from 'node:zlib'
import {chromium} from 'playwright-core'

const origin = process.env.FP_APP_ORIGIN
const admin = process.env.FP_ADMIN_ORIGIN
const organization = process.env.FP_ORGANIZATION
assert.ok(origin && admin && organization, 'Supply both Shell origins and the organization')
const phase = process.argv[2]
const pass = text => console.log('PASS ' + text)
const measure = text => console.log('MEASURE ' + text)
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

function totp(input) {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'
  const bits = input.toUpperCase().replace(/[^A-Z2-7]/g, '').split('').map(c => alphabet.indexOf(c).toString(2).padStart(5, '0')).join('')
  const secret = Buffer.from((bits.match(/.{8}/g) || []).map(value => parseInt(value, 2)))
  const time = Buffer.alloc(8)
  time.writeBigUInt64BE(BigInt(Math.floor(Date.now() / 30_000)))
  const hash = createHmac('sha1', secret).update(time).digest()
  return String((hash.readUInt32BE(hash[19] & 15) & 0x7fffffff) % 1_000_000).padStart(6, '0')
}
// An authenticator code is accepted once; wait for the next interval.
async function freshCode(key) {
  await sleep(30_000 - Date.now() % 30_000 + 500)
  return totp(key)
}
async function ok(response, what, expected = [200, 201, 204]) {
  assert.ok(expected.includes(response.status()), `${what}: ${response.status()} ${await response.text()}`)
  return response.status() === 204 || response.status() >= 400 ? null : response.json()
}
const headers = {'X-FP-Organization': organization, Origin: origin}
// One signed-in client's calls to an application API. A GET is repeated once, as a browser does, when it meets the end
// of a connection that was kept over a long pause.
const caller = context => async (method, plugin, path, data, expected, extra = {}) => ok(
  await context.request.fetch(`${origin}/api/v1/plugins/org.fuzzypeanut.${plugin}${path}`, {method, data,
    headers: {...headers, ...(method === 'GET' ? {} : {'Idempotency-Key': randomUUID()}), ...extra}, timeout: 60000, maxRetries: method === 'GET' ? 1 : 0}),
  `${method} ${plugin}${path}`, expected)
async function eventually(check, what, timeout = 30000) {
  const deadline = Date.now() + timeout
  for (;;) {
    let failure
    try { const value = await check(); if (value) return value } catch (error) { failure = error }
    if (Date.now() > deadline) throw new Error(`${what} did not happen within ${timeout / 1000} s${failure ? ': ' + failure.message : ''}`)
    await sleep(250)
  }
}
const accounts = async () => [
  {...JSON.parse(await readFile('/state/account.json', 'utf8')), id: (await readFile('/state/actor', 'utf8')).trim(), session: '/state/session.json'},
  ...JSON.parse(await readFile('/state/members.json', 'utf8').catch(() => '[]'))]
const newContext = (browser, account) => browser.newContext({ignoreHTTPSErrors: true, reducedMotion: 'reduce',
  viewport: {width: 1440, height: 900}, storageState: account?.session})
async function administrator(browser) {
  const [account] = await accounts()
  const context = await newContext(browser)
  await ok(await context.request.post(admin + '/api/v1/auth/local/login', {headers: {Origin: admin},
    data: {login: account.login, password: account.password, code: await freshCode(account.key)}}), 'administrator sign-in')
  return context
}

// Applications are open to the `members` group.
async function setMembership(shell, memberId, assigned) {
  const scope = {Origin: admin, 'X-FP-Organization': organization}
  const {revision} = await ok(await shell.request.get(admin + '/api/v1/admin/groups', {maxRetries: 1, headers: scope}), 'group revision')
  await ok(await shell.request.put(admin + '/api/v1/admin/groups', {data: {groupId: 'members', memberId, assigned},
    headers: {...scope, 'If-Match': `"${revision}"`, 'Idempotency-Key': randomUUID()}}), 'group membership')
}

async function createAccounts() {
  const browser = await chromium.launch({args: ['--no-sandbox']})
  try {
    const shell = await administrator(browser)
    const post = (path, data, extra = {}) => shell.request.post(admin + path, {data, headers: {Origin: admin, 'Idempotency-Key': randomUUID(), ...extra}})
    const members = []
    for (let index = 1; index <= 6; index++) {
      const {accountId: id} = await ok(await post('/api/v1/admin/accounts', {displayName: `Foundation Member ${index}`}), 'account creation')
      const token = randomBytes(32).toString('base64url')
      await ok(await post('/api/v1/admin/accounts/invitations', {accountId: id, token}), 'invitation')
      const addition = '/api/v1/admin/organization-members/addition'
      const {revision} = await ok(await shell.request.get(admin + addition, {headers: {Origin: admin, 'X-FP-Organization': organization}}), 'membership revision')
      await ok(await post(addition, {memberId: id}, {'X-FP-Organization': organization, 'If-Match': `"${revision}"`}), 'membership')
      await setMembership(shell, id, true)
      const context = await newContext(browser)
      // Enrollment allows eight requests a minute; six members need twelve.
      const enrollment = async (step, data) => {
        const request = () => context.request.post(`${admin}/api/v1/auth/local/enrollment/${step}`, {headers: {Origin: admin}, data: data()})
        const response = await request()
        if (response.status() !== 429) return response
        await sleep(60_000 - Date.now() % 60_000 + 500)
        return request()
      }
      const {seed, setupToken} = await ok(await enrollment('setup', () => ({token})), 'enrollment setup')
      const member = {id, login: `foundation-${index}-${id.slice(0, 8)}`, password: 'Foundation member ' + randomUUID(), key: seed, session: `/state/member-${index}.json`}
      await ok(await enrollment('finish', () => ({token, setupToken, login: member.login, password: member.password, code: totp(seed)})), 'enrollment')
      members.push(member)
      await context.close()
    }
    // Sign in with the interval after enrollment's; every member has its own authenticator, so one wait serves all.
    await freshCode(members[0].key)
    for (const member of members) {
      const context = await newContext(browser)
      await ok(await context.request.post(origin + '/api/v1/auth/local/login', {headers: {Origin: origin},
        data: {login: member.login, password: member.password, code: totp(member.key)}}), 'member sign-in')
      await context.storageState({path: member.session})
      await context.close()
    }
    await writeFile('/state/members.json', JSON.stringify(members), {mode: 0o600})
    pass('six members enrolled with their invitations, joined the organization and signed in')
  } finally { await browser.close() }
}

async function caldav() {
  const browser = await chromium.launch({args: ['--no-sandbox']})
  try {
    const [owner, editor, , , , , grouped] = await accounts()
    const contexts = Object.fromEntries(await Promise.all([owner, editor, grouped].map(async account => [account.id, await newContext(browser, account)])))
    const api = caller(contexts[owner.id])
    const makeCalendar = async name => {
      const id = randomUUID()
      await api('POST', 'calendar', '/calendars', {id, name, color: '#23716c'}, [200, 201], {'Idempotency-Key': id})
      return id
    }
    const calendar = await makeCalendar('Shared CalDAV writes')
    const revisions = {}
    const share = async (target, grant) => {
      const revision = revisions[target] ?? 0
      await api('POST', 'calendar', '/shares', {revision, grant: {calendarId: target, ...grant}}, [200], {'If-Match': `"${revision}"`})
      revisions[target] = revision + 1
    }
    const level = access => share(calendar, {granteeId: editor.id, access})
    // A connected-device password for the account, limited to the calendars.
    const device = async (account, books) => {
      const {id, password} = await issue(account, books)
      const authorization = 'Basic ' + Buffer.from(`${id}:${password}`).toString('base64')
      const client = await newContext(browser)
      const send = (method, path, {status, body, ...extra} = {}) => client.request.fetch(origin + '/dav/caldav/calendars/' + path,
        {method, data: body, maxRedirects: 0, headers: {Authorization: authorization, Depth: '1',
          ...(body ? {'Content-Type': 'text/calendar; charset=utf-8'} : {}), ...extra}}).then(async response => {
        if (status !== undefined) assert.equal(response.status(), status, `${method} ${path} as ${account.login}: ${response.status()} ${await response.text()}`)
        return {status: response.status(), text: await response.text(), etag: response.headers().etag}
      })
      return Object.assign(send, {id})
    }
    const issue = async (account, books) => {
      const response = await contexts[account.id].request.post(origin + '/api/v1/auth/local/devices', {headers: {Origin: origin},
        data: {organization, protocol: 'caldav', name: 'Foundation CalDAV device', books, login: account.login,
          password: account.password, code: await freshCode(account.key)}})
      return ok(response, 'device issuance', [201])
    }
    const event = (uid, summary, extra = '', day = '20261209') => 'BEGIN:VCALENDAR\r\nVERSION:2.0\r\nBEGIN:VEVENT\r\n'
      + `UID:${uid}@example.test\r\nDTSTAMP:20261207T120000Z\r\nSUMMARY:${summary}\r\nDTSTART;VALUE=DATE:${day}\r\n`
      + `DTEND;VALUE=DATE:${Number(day) + 1}\r\n${extra}END:VEVENT\r\nEND:VCALENDAR\r\n`
    const attendee = 'ATTENDEE;ROLE=REQ-PARTICIPANT:mailto:friend@example.test\r\n'
    const range = '/events?start=2026-12-07T00:00:00Z&end=2026-12-14T00:00:00Z&startDate=2026-12-07&endDate=2026-12-14'
    const listed = (title, target = calendar) => api('GET', 'calendar', `${range}&calendarId=${target}&q=${encodeURIComponent(title)}`)
    const create = {'If-None-Match': '*'}
    const home = calendar + '/'

    await level('editor')
    const [own, other] = await Promise.all([device(owner, [calendar]), device(editor, [calendar])])
    const tag = async (name, who = own) => ({'If-Match': (await who('GET', home + name, {status: 200})).etag})
    const privileges = async who => /<current-user-privilege-set>([\s\S]*?)<\/current-user-privilege-set>/.exec((await who('PROPFIND', home, {status: 207})).text)[1]

    await own('PUT', home + 'seed.ics', {status: 201, body: event('seed', 'Shared seed'), ...create})
    assert.ok((await privileges(own)).includes('<write/>'))
    const seeded = await tag('seed.ics')
    for (const access of [null, 'availability', 'limited', 'full']) {
      await level(access)
      if (access === 'full') {
        assert.ok(!(await privileges(other)).includes('<write/>'), 'Full access reports the write privilege')
        assert.deepEqual(await tag('seed.ics', other), seeded)
      } else await other('PROPFIND', home, {status: 403})
      await other('PUT', home + 'denied.ics', {status: 403, body: event('denied', 'Denied'), ...create})
      await other('PUT', home + 'seed.ics', {status: 403, body: event('seed', 'Denied update'), ...seeded})
      await other('DELETE', home + 'seed.ics', {status: 403, ...seeded})
    }
    assert.deepEqual(await tag('seed.ics'), seeded)
    assert.equal((await listed('Denied')).length, 0)
    pass('through the Gateway, no grant, Availability, Limited and Full cannot create, update or delete over CalDAV and the stored event is unchanged')

    await level('editor')
    assert.ok((await privileges(other)).includes('<write/>'))
    await other('PUT', home + 'editor.ics', {status: 201, body: event('editor', 'Editor created'), ...create})
    const [created] = await listed('Editor created')
    assert.match((await own('GET', home + 'editor.ics', {status: 200})).text, /SUMMARY:Editor created/)
    const first = await tag('editor.ics', other)
    await other('PUT', home + 'editor.ics', {status: 428, body: event('editor', 'Editor updated')})
    await other('PUT', home + 'editor.ics', {status: 412, body: event('editor', 'Editor updated'), 'If-Match': '"stale"'})
    await other('PUT', home + 'editor.ics', {status: 204, body: event('editor', 'Editor updated'), ...first})
    assert.equal((await listed('Editor updated')).length, 1)
    await other('DELETE', home + 'editor.ics', {status: 412, ...first})
    await other('DELETE', home + 'editor.ics', {status: 204, ...await tag('editor.ics', other)})
    await own('GET', home + 'editor.ics', {status: 404})
    pass('an Editor creates, updates and deletes over CalDAV in the owner\'s calendar; unconditional and stale writes are refused')

    await other('PUT', home + 'private.ics', {status: 403, body: event('private', 'Editor private', 'CLASS:PRIVATE\r\n'), ...create})
    await other('PUT', home + 'invite.ics', {status: 403, body: event('invite', 'Editor invite', attendee), ...create})
    await other('PUT', home + 'seed.ics', {status: 412, body: event('seed', 'Shared seed', attendee), ...await tag('seed.ics', other)})
    await other('PUT', home + 'seed.ics', {status: 204, body: event('seed', 'Shared seed kept', 'CLASS:PRIVATE\r\n'), ...await tag('seed.ics', other)})
    assert.deepEqual((await listed('Shared seed kept'))[0].details.visibility, {kind: 'default'})
    await own('PUT', home + 'invited.ics', {status: 201, body: event('invited', 'Invited shared', attendee), ...create})
    const guarded = (await own('GET', home + 'invited.ics', {status: 200})).text
    const guard = await tag('invited.ics', other)
    await other('PUT', home + 'invited.ics', {status: 412, body: event('invited', 'Overwritten by editor'), ...guard})
    await other('DELETE', home + 'invited.ics', {status: 412, ...guard})
    assert.equal((await own('GET', home + 'invited.ics', {status: 200})).text, guarded)
    await own('PUT', home + 'hidden.ics', {status: 201, body: event('hidden', 'Hidden shared', 'CLASS:PRIVATE\r\n'), ...create})
    await other('GET', home + 'hidden.ics', {status: 404})
    await other('DELETE', home + 'hidden.ics', {status: 412, ...await tag('hidden.ics')})
    pass('an Editor cannot set visibility, invite attendees, or replace or delete events with attendees or private details')

    for (let round = 0; round < 5; round++) {
      const shared = await tag('seed.ics')
      const outcomes = await Promise.all([[own, 'Owner race ' + round], [other, 'Editor race ' + round]].map(([who, title]) =>
        who('PUT', home + 'seed.ics', {body: event('seed', title), ...shared}).then(result => ({title, status: result.status}))))
      assert.deepEqual(outcomes.map(outcome => outcome.status).sort(), [204, 412], JSON.stringify(outcomes))
      assert.equal((await listed(outcomes.find(outcome => outcome.status === 204).title)).length, 1)
      assert.equal((await listed(outcomes.find(outcome => outcome.status === 412).title)).length, 0)
    }
    pass('in five races the owner and an Editor wrote with one ETag and exactly one write committed')

    await level('manager')
    assert.ok((await privileges(other)).includes('<write/>'))
    await other('PUT', home + 'manager.ics', {status: 201, body: event('manager', 'Manager created'), ...create})
    await other('PUT', home + 'manager.ics', {status: 204, body: event('manager', 'Manager updated'), ...await tag('manager.ics', other)})
    await other('DELETE', home + 'manager.ics', {status: 204, ...await tag('manager.ics', other)})
    pass('a Manager creates, updates and deletes over CalDAV')

    const current = await tag('seed.ics', other)
    await level(null)
    await other('PUT', home + 'seed.ics', {status: 403, body: event('seed', 'After revoke'), ...current})
    await other('PUT', home + 'revoked.ics', {status: 403, body: event('revoked', 'After revoke'), ...create})
    await other('DELETE', home + 'seed.ics', {status: 403, ...current})
    const unscoped = await makeCalendar('Outside the device scope')
    await share(unscoped, {granteeId: editor.id, access: 'editor'})
    // Identity refuses the credential itself outside its calendars, as it does an unknown one.
    await other('PUT', unscoped + '/scope.ics', {status: 401, body: event('scope', 'Outside scope'), ...create})
    assert.equal((await listed('After revoke')).length + (await listed('Outside scope', unscoped)).length, 0)
    pass('revoking the grant refuses the next CalDAV write, and a device cannot write to a shared calendar outside its scope')

    const team = await makeCalendar('Group CalDAV writes')
    await share(team, {groupId: 'members', access: 'editor'})
    const member = await device(grouped, [team])
    await member('PUT', team + '/group.ics', {status: 201, body: event('group', 'Group editor created'), ...create})
    const [groupEvent] = await listed('Group editor created', team)
    const held = {'If-Match': (await member('GET', team + '/group.ics', {status: 200})).etag}
    const shell = await administrator(browser)
    await setMembership(shell, grouped.id, false)
    for (const [method, body] of [['PUT', event('group', 'Group withdrawn')], ['DELETE', undefined]]) {
      const answer = await member(method, team + '/group.ics', {body, ...held})
      assert.ok([401, 403, 404].includes(answer.status), `${method} after the group removal: ${answer.status}`)
    }
    assert.equal((await listed('Group withdrawn', team)).length, 0)
    assert.equal((await listed('Group editor created', team)).length, 1)
    pass('a group grant allows a CalDAV write, and removing the member from the group refuses the next one')
    await setMembership(shell, grouped.id, true)

    const kept = await tag('seed.ics')
    await ok(await contexts[owner.id].request.post(origin + '/api/v1/devices', {headers: {Origin: origin},
      data: {organization, protocol: 'caldav', revoke: own.id}}), 'device revocation')
    await own('GET', home + 'seed.ics', {status: 401})
    await own('PUT', home + 'seed.ics', {status: 401, body: event('seed', 'After device revocation'), ...kept})
    assert.equal((await listed('After device revocation')).length, 0)
    // Another device still works.
    await member('PROPFIND', team + '/', {status: 207})
    pass('revoking a CalDAV device refuses its next read and write, and no other device')

    // Audit: the editor, not the calendar owner, is the actor of the editor's writes.
    const wanted = [[created.id, editor.id, 'create'], [created.id, editor.id, 'update'], [created.id, editor.id, 'delete'], [groupEvent.id, grouped.id, 'create']]
    await eventually(async () => {
      const events = []
      for (let after = 0; after !== null;) {
        const page = await ok(await shell.request.get(`${admin}/api/v1/admin/audit?after=${after}`, {maxRetries: 1, headers: {Origin: admin, 'X-FP-Organization': organization}}), 'Audit')
        events.push(...page.items)
        after = page.nextSequence ?? null
      }
      return wanted.every(([target, actor, action]) => events.some(item => item.target === target && item.actorId === actor
        && item.action === 'org.fuzzypeanut.calendar.event.' + action))
    }, 'Audit attribution', 60000)
    pass('platform Audit attributes the shared CalDAV writes to the member who made them')
  } finally { await browser.close() }
}

// A PNG of random pixels, so neither the wire nor PostgreSQL compresses it.
function noise(width, height) {
  const crcTable = Array.from({length: 256}, (_, n) => { for (let k = 0; k < 8; k++) n = n & 1 ? 0xedb88320 ^ (n >>> 1) : n >>> 1; return n >>> 0 })
  const chunk = (type, data) => {
    const body = Buffer.concat([Buffer.from(type), data])
    let crc = 0xffffffff
    for (const byte of body) crc = crcTable[(crc ^ byte) & 255] ^ (crc >>> 8)
    const framed = Buffer.alloc(body.length + 8)
    framed.writeUInt32BE(data.length)
    body.copy(framed, 4)
    framed.writeUInt32BE((crc ^ 0xffffffff) >>> 0, body.length + 4)
    return framed
  }
  const header = Buffer.alloc(13)
  header.writeUInt32BE(width)
  header.writeUInt32BE(height, 4)
  header.set([8, 2], 8)
  const rows = Buffer.concat(Array.from({length: height}, () => Buffer.concat([Buffer.alloc(1), randomBytes(width * 3)])))
  return Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), chunk('IHDR', header), chunk('IDAT', deflateSync(rows)), chunk('IEND', Buffer.alloc(0))])
}
const appUrl = (plugin, path) => `${origin}/apps/${encodeURIComponent(organization)}/org.fuzzypeanut.${plugin}${path}`
// Whether LOCATOR shows within TIMEOUT. `undisturbed` throws when the page reloaded meanwhile.
async function appears(locator, timeout, undisturbed) {
  for (let end = Date.now() + timeout; Date.now() < end; await sleep(200)) {
    undisturbed()
    // Nothing shows while the page is covered, and that time does not count.
    if (await covered(locator.page())) end += 200
    if (await locator.isVisible().catch(() => false)) return true
  }
  return false
}
// The Shell covers the page while its checks have no answer. A member sees the notice then and does nothing in the page.
const covered = page => page.evaluate(() => document.documentElement.hasAttribute('data-fp-covered')).catch(() => false)
async function uncovered(page, undisturbed) {
  for (undisturbed(); await covered(page); await sleep(200)) undisturbed()
  undisturbed()
}
async function downloaded(page, button, timeout = 30000) {
  const [download] = await Promise.all([page.waitForEvent('download', {timeout}), button.click({timeout})])
  return readFile(await download.path(), 'utf8')
}
const created = async (api, plugin, title) => (await api('POST', plugin, '/resources', {title}, [200, 201])).reference.id

// Each adapter prepares one shared file, edits it as member INDEX with edit number K (from 1), and reads in a page the
// newest edit number of every editor. `editors` of the six members edit; the others only watch. `draft` takes the local
// recovery draft that the application offers after a page reload. `edit` calls INTACT before the first key: it throws when
// the page was replaced while a click waited, so nothing is typed in a new page before the member has seen the draft.
// It returns when the editor shows the whole edit, and throws when that does not happen: only an edit that the member has
// seen counts. The same edit can be entered again.
// `sent` lists the edit numbers of member INDEX in the body of a write, and `kept` tells whether a draft or the stored
// content has an edit or, where edits replace each other, a newer one.
// The editors look for a draft for up to 120 s while the service is away.
const draftSearch = 125_000
class Untaken extends Error {}
// A workbook above 4 MiB is stored and read in parts, as its own frontend does.
async function readWorkbook(api, id) {
  const path = '/workbooks?id=' + id
  const whole = await api('GET', 'spreadsheets', path, undefined, [200, 413])
  if (whole) return whole
  const parts = []
  for (let part, next = ''; !part || part.nextOffset !== null; next = `&version=${part.revision}&offset=${part.nextOffset}`) {
    part = await api('GET', 'spreadsheets', path + '&operation=chunk' + next)
    parts.push(Buffer.from(part.contentChunk, 'base64url'))
    if (part.nextOffset === null) return {...part, content: JSON.parse(Buffer.concat(parts).toString())}
  }
}
async function storeWorkbook(api, content) {
  const id = randomUUID(), bytes = Buffer.from(JSON.stringify(content)), size = 512 * 1024
  const route = offset => `/workbooks?operation=import&id=${id}&offset=${offset}`
  for (let offset = 0; offset < bytes.length; offset += size) {
    await api('PUT', 'spreadsheets', route(offset), {data: bytes.subarray(offset, offset + size).toString('base64url')})
  }
  await api('POST', 'spreadsheets', route(bytes.length))
  return id
}
// The application's own "Large dataset" example, 8 cells and 3 formulas in each row and a summary with 20 SUMIFS, SUMIF
// and COUNTIF over whole columns, from column G, so that the members type beside it. The units of five rows come from the
// members' counters, so each counter calculates a row and the whole summary again.
function transactions(content, rows) {
  const [sheet] = content.sheets
  const regions = ['North', 'South', 'East', 'West', 'Central'], prices = [12.5, 24, 7.25, 3.4, 49.99, 18]
  const products = ['Widget', 'Gadget', 'Doohickey', 'Sprocket', 'Gizmo', 'Thingamajig']
  const date = {fmt: 'yyyy-mm-dd'}, money = {fmt: '$#,##0.00'}
  const cells = ['Date', 'Region', 'Product', 'Units', 'Unit price', 'Revenue', 'Cost', 'Profit'].map((v, column) => [0, 6 + column, {v}])
  for (let row = 1; row <= rows; row++) {
    const at = row + 1, editor = row - 1000
    cells.push([row, 6, {v: 45292 + (row * 37) % 730, s: date}], [row, 7, {v: regions[(row * 7) % 5]}], [row, 8, {v: products[(row * 11) % 6]}],
      [row, 9, editor >= 0 && editor < 5 ? {f: `1+MOD(ROUND(${'ABCDE'[editor]}2/${100 ** editor},0),40)`} : {v: 1 + (row * 13) % 40}],
      [row, 10, {v: prices[(row * 11) % 6], s: money}], [row, 11, {f: `J${at}*K${at}`, s: money}],
      [row, 12, {f: `L${at}*0.62`, s: money}], [row, 13, {f: `L${at}-M${at}`, s: money}])
  }
  const data = `'${sheet.name}'!`, column = name => `${data}${name}:${name}`
  const summary = [['Region', 'Revenue', 'Profit', 'Units', 'Orders', 'Avg order'].map(v => ({v})),
    ...regions.map((v, index) => [{v}, ...[`SUMIFS(${column('L')},${column('H')},A${index + 2})`, `SUMIFS(${column('N')},${column('H')},A${index + 2})`,
      `SUMIF(${column('H')},A${index + 2},${column('J')})`, `COUNTIF(${column('H')},A${index + 2})`, `B${index + 2}/E${index + 2}`].map(f => ({f}))]),
    [{v: 'Total'}, ...['SUM(B2:B6)', 'SUM(C2:C6)', 'SUM(D2:D6)', 'SUM(E2:E6)', 'B7/E7'].map(f => ({f}))],
    [{v: 'Check'}, {f: `SUM(${column('L')})`}, {f: 'B8=B7'}]]
  const second = {...structuredClone(sheet), id: 'summary', name: 'Summary', cells: summary.flatMap((line, row) => line.map((cell, at) => [row, at, cell]))}
  sheet.cells = cells
  sheet.meta = {...sheet.meta, dims: {rows: rows + 200, cols: 26}}
  content.sheets = [sheet, second]
  const all = content.sheets.flatMap(({cells}) => cells)
  measure(`the workbook has ${all.length} cells and ${all.filter(([, , cell]) => cell.f).length} formulas, ${JSON.stringify(content).length} bytes`)
  return content
}

const adapters = {
  Documents: {
    plugin: 'documents', editors: 6,
    async prepare(api, page) {
      const id = await created(api, 'documents', 'Sustained document')
      const {revision} = await api('GET', 'documents', '/documents?id=' + id)
      const text = 'Representative collaborative document text. '.repeat(18).trim()
      await api('PUT', 'documents', '/documents?id=' + id, {title: 'Sustained document', content: {type: 'doc', content:
        Array.from({length: 480}, (_, index) => ({type: 'paragraph', content: [{type: 'text', text: `Section ${String(index).padStart(3, '0')} ${text}`}]}))}},
      [200], {'If-Match': `"${revision}"`})
      await page.goto(this.url(id))
      await this.ready(page)
      await page.locator('#fp-image-input').setInputFiles([1, 2].map(n => ({name: `Photograph ${n}.png`, mimeType: 'image/png', buffer: noise(256, 256)})))
      await eventually(async () => await page.locator('.fp-documents-host .fp-editor img').count() >= 1, 'the images')
      await sleep(3000)
      return id
    },
    draftKey: id => '/draft-key/' + id,
    url: id => appUrl('documents', '/document/' + id),
    async ready(page) {
      await page.locator('.fp-documents-host .fp-editor').first().waitFor({timeout: 60000})
      await page.locator('.fp-loading').waitFor({state: 'hidden', timeout: 60000})
    },
    async edit(page, index, k, intact) {
      // The offer of a draft can come late, when the member has already continued. Its Cancel keeps the draft.
      const late = page.getByRole('dialog').filter({hasText: 'Recover unsent edits?'})
      if (await late.isVisible()) await late.getByRole('button', {name: 'Cancel', exact: true}).click()
      // By position: an edit at the start of a paragraph divides its section name.
      const paragraph = page.locator('.fp-documents-host .fp-editor p').nth(index * 80 + k % 80)
      if ((await paragraph.textContent()).includes(`edit${index}x${k};`)) return
      await paragraph.click({position: {x: 18, y: 10}})
      intact()
      await page.keyboard.press('End')
      // No hyphen: a line could end there, and a later edit at that line's end would divide the marker.
      const marker = `edit${index}x${k};`
      await page.keyboard.insertText(` ${marker} `)
      const typed = await paragraph.textContent()
      if (!typed.includes(marker)) throw new Untaken('the editor did not take the text')
    },
    read: page => page.evaluate(() => {
      const newest = Array(6).fill(0)
      const text = document.querySelector('.fp-documents-host .fp-editor')?.textContent ?? ''
      for (const [, index, k] of text.matchAll(/edit(\d)x(\d+);/g)) newest[index] = Math.max(newest[index], Number(k))
      return newest
    }),
    status: page => page.locator('.fp-documents-host .tb [role=status]').textContent({timeout: 1000}).catch(() => ''),
    async draft(page, wait, undisturbed) {
      const offer = page.getByRole('button', {name: 'Download draft', exact: true})
      const reopen = page.getByRole('button', {name: 'Recover local draft', exact: true})
      if (!await appears(offer.or(reopen).first(), wait, undisturbed)) return null
      // While the service cannot confirm access, Documents keeps the draft and asks the member to try again.
      for (let attempt = 1; ; attempt++) {
        undisturbed()
        try {
          if (!await offer.isVisible()) await reopen.click({timeout: 5000})
          return await downloaded(page, offer, 5000)
        } catch (error) { if (attempt === 10) throw error }
      }
    },
    content: async (api, id) => JSON.stringify((await api('GET', 'documents', '/documents?id=' + id)).content),
    kept: (draft, index, k) => draft.includes(`edit${index}x${k};`),
    sent: (body, index) => [...body.matchAll(/edit(\d)x(\d+);/g)].filter(([, editor]) => Number(editor) === index).map(([, , k]) => Number(k)),
    // Every edit stays in the document, once.
    async stored(api, id, counts) {
      const text = JSON.stringify((await api('GET', 'documents', '/documents?id=' + id)).content)
      const found = [...text.matchAll(/edit(\d)x(\d+);/g)].map(([marker]) => marker)
      const wanted = counts.flatMap((count, index) => Array.from({length: count}, (_, k) => `edit${index}x${k + 1};`))
      return {missing: wanted.filter(marker => !found.includes(marker)), repeated: found.length - new Set(found).size, bytes: text.length}
    },
  },
  Spreadsheets: {
    // Member INDEX types a counter into row 2 of its column and a formula over the ledger below it. The counters are
    // base-100 digits of the sum of A2:E2, which a watching viewer reads in the status bar.
    plugin: 'spreadsheets', editors: 5,
    async prepare(api) {
      const id = await created(api, 'spreadsheets', 'Sustained workbook')
      const {revision, content} = await api('GET', 'spreadsheets', '/workbooks?id=' + id)
      if (process.env.FP_SUSTAIN_ROWS) return storeWorkbook(api, transactions({...content, title: 'Sustained workbook'}, Number(process.env.FP_SUSTAIN_ROWS)))
      const cells = []
      // The 12,000-row ledger of the Increment 1 measurement (60,000 cells, 24,000 formulas) from column G.
      for (let row = 0; row < 12000; row++) {
        cells.push([row, 6, {v: row + 1}], [row, 7, {v: 'Entry ' + (row + 1)}], [row, 8, {v: (row * 37) % 1000}],
          [row, 9, {f: `G${row + 1}*I${row + 1}`}], [row, 10, {f: `J${row + 1}*0.2`}])
      }
      content.sheets[0].cells = cells
      await api('PUT', 'spreadsheets', '/workbooks?id=' + id, {title: 'Sustained workbook', content}, [200], {'If-Match': `"${revision}"`})
      return id
    },
    draftKey: id => `/workbooks?id=${id}&operation=draft-key`,
    url: id => appUrl('spreadsheets', '/workbook/' + id),
    async ready(page, index) {
      await page.getByTestId('grid-canvas').waitFor({timeout: 60000})
      if (index >= 5) await this.watch(page)
    },
    async watch(page) {
      const name = page.getByRole('textbox', {name: 'Name box'})
      await name.fill('A2:E2')
      await name.press('Enter')
    },
    async edit(page, index, k, intact) {
      const grid = await page.getByTestId('grid-canvas').boundingBox()
      intact()
      const select = row => page.mouse.click(grid.x + 46 + 100 * index + 50, grid.y + 24 + 21 * (row - 1) + 10)
      const enter = async (row, value) => {
        await select(row)
        await page.keyboard.type(value)
        await page.keyboard.press('Enter')
        // The formula bar shows what the selected cell holds, not what a member is still typing.
        await select(row)
        const bar = page.getByTestId('formula-input')
        for (const end = Date.now() + 5000; await bar.inputValue({timeout: 1000}).catch(() => '') !== value; await sleep(100)) {
          intact()
          if (Date.now() > end) throw new Untaken(`row ${row} does not show ${value}`)
        }
      }
      await enter(3 + k % 20, `=J${k + 1}*${k}`)
      await enter(2, String((k % 100) * 100 ** index))
    },
    // Only a watcher's page can read the sum; counters are digits, so the harness restores the hundreds.
    async read(page, index, previous) {
      if (index < 5) return null
      const text = await page.getByRole('button', {name: /^Sum: /}).textContent({timeout: 1000}).catch(() => '')
      const sum = Number(/Sum: ([\d,]+)/.exec(text)?.[1].replaceAll(',', '') ?? NaN)
      if (!Number.isSafeInteger(sum)) {
        // No sum: nothing is typed yet, or the selection was lost.
        if (await page.getByRole('textbox', {name: 'Name box'}).inputValue() !== 'A2:E2') await this.watch(page)
        return null
      }
      return [...previous.slice(0, 5).map((known, editor) => {
        const digits = Math.floor(sum / 100 ** editor) % 100
        return known + (digits - known % 100 + 100) % 100
      }), 0]
    },
    status: page => page.getByTestId('save-status').getAttribute('aria-label', {timeout: 1000}).catch(() => ''),
    async draft(page, wait, undisturbed) {
      const offer = page.getByRole('button', {name: 'Download draft', exact: true})
      if (!await appears(offer, wait, undisturbed)) return null
      const draft = await downloaded(page, offer)
      await page.getByRole('button', {name: 'Discard draft', exact: true}).click()
      return draft
    },
    content: async (api, id) => JSON.stringify((await readWorkbook(api, id)).content),
    // The next edit replaces the counter, so a draft with a newer counter and the formula of this edit has it too. So does
    // a draft with the next formula: it is typed after this counter. The next counter may then be there half typed, because
    // the application puts the text of an open cell in the draft when the page is replaced.
    kept(draft, index, k) {
      const cell = (row, column) => JSON.parse(draft).sheets[0].cells.find(([r, c]) => r === row && c === column)?.[2]
      const counter = Math.floor((cell(1, index)?.v ?? NaN) / 100 ** index)
      return cell(2 + k % 20, index)?.f === `J${k + 1}*${k}`
        && ((counter - k % 100 + 100) % 100 < 50 || cell(2 + (k + 1) % 20, index)?.f === `J${k + 2}*${k + 1}`)
    },
    describe: (draft, index) => 'cells ' + JSON.stringify(JSON.parse(draft).sheets[0].cells.filter(([row, column]) => column === index && row < 23)
      .map(([row, , cell]) => [row, cell.f ?? cell.v])),
    // A write has only changed cells. The counter is typed last, so it completes its edit and the ones before.
    sent(body, index) {
      const written = [...body.matchAll(/"J\d+\*(\d+)"/g)].map(([, k]) => Number(k))
      const newest = Math.max(...written.filter(k => new RegExp(`"v":${(k % 100) * 100 ** index}[,}]`).test(body)))
      return written.filter(k => k <= newest)
    },
    async stored(api, id, counts) {
      const {content} = await readWorkbook(api, id)
      const cells = new Map(content.sheets[0].cells.map(([row, column, cell]) => [`${row}:${column}`, cell]))
      const missing = []
      counts.slice(0, 5).forEach((count, index) => {
        if (cells.get(`1:${index}`)?.v !== (count % 100) * 100 ** index) missing.push(`counter of editor ${index}: ${JSON.stringify(cells.get('1:' + index))}, expected edit ${count}`)
        for (let k = Math.max(1, count - 19); k <= count; k++) {
          if (cells.get(`${2 + k % 20}:${index}`)?.f !== `J${k + 1}*${k}`) missing.push(`formula ${k} of editor ${index}`)
        }
      })
      // Each edit overwrites cells, so a repeated edit leaves no trace. Only the newest 19 formulas still exist.
      return {missing, repeated: null, bytes: JSON.stringify(content).length}
    },
  },
  Presentations: {
    plugin: 'presentations', editors: 6,
    async prepare(api, page) {
      const id = await created(api, 'presentations', 'Sustained presentation')
      await page.goto(this.url(id))
      await page.getByLabel('Presentation title').waitFor({timeout: 60000})
      const host = await page.getByTestId('slide-host').boundingBox()
      await page.getByTestId('tool-text').click()
      await page.mouse.move(host.x + 70, host.y + 75)
      await page.mouse.down()
      await page.mouse.move(host.x + 450, host.y + 135, {steps: 5})
      await page.mouse.up()
      await page.locator('[contenteditable="true"]').first().waitFor()
      await page.keyboard.type('edit-0-0;')
      await page.keyboard.press('Escape')
      await page.getByTestId('save-state').getByText('Saved', {exact: true}).waitFor()
      const part = name => api('GET', 'presentations', `/decks?id=${id}&part=${encodeURIComponent(name)}`)
      const meta = await part('meta')
      const source = await part('slide:' + meta.slideIds[0])
      const beat = source.elements.find(element => JSON.stringify(element).includes('edit-0-0;'))
      // One hundred slides of six text objects; the first six belong to one editor each.
      const slides = Array.from({length: 100}, (_, slide) => ({...source, id: 'sustained-' + slide, notes: 'Notes '.repeat(60),
        elements: Array.from({length: 6}, (_, n) => ({...JSON.parse(JSON.stringify(beat).replace('edit-0-0;', n ? `Object ${n}` : `edit-${slide}-0;`)),
          id: `object-${slide}-${n}`, y: 60 + n * 75, h: 65}))}))
      await page.goto('about:blank')
      let {revision} = await api('GET', 'presentations', '/decks?id=' + id)
      const save = async (parts, slideCount) => {
        ({revision} = await api('POST', 'presentations', '/decks', {operation: 'save', id, requestId: randomUUID(), parts, ...(slideCount ? {slideCount} : {})},
          [200], {'If-Match': `"${revision}"`}))
      }
      await save([{key: 'slide:' + source.id, body: null}, {key: 'meta', body: {...meta, slideIds: slides.map(slide => slide.id)}},
        ...slides.slice(0, 50).map(slide => ({key: 'slide:' + slide.id, body: slide}))], 100)
      await save(slides.slice(50).map(slide => ({key: 'slide:' + slide.id, body: slide})))
      return id
    },
    draftKey: id => `/decks?id=${id}&draftKey=true`,
    url: id => appUrl('presentations', '/presentation/' + id),
    async ready(page, index) {
      await page.getByLabel('Presentation title').waitFor({timeout: 90000})
      const height = await page.evaluate(() => document.documentElement.scrollHeight - innerHeight)
      assert.ok(height < 100, `a long deck stretches the page ${height} px beyond the window`)
      await page.getByRole('option', {name: `Slide ${index + 1}`, exact: true}).click()
      assert.ok(await page.getByTestId('slide-host').locator('.fp-text-content p[style]').first().evaluate(element => element.style.length),
        'the content security policy removes the formatting of slide text')
    },
    async edit(page, index, k, intact) {
      const object = page.getByTestId('slide-host').locator(`[data-eid="object-${index}-0"]`).first()
      await object.dblclick()
      await page.locator('[contenteditable="true"]').first().waitFor()
      intact()
      await page.keyboard.press('Control+A')
      await page.keyboard.insertText(`edit-${index}-${k};`)
      await page.keyboard.press('Escape')
      for (const end = Date.now() + 5000; !(await object.textContent({timeout: 1000}).catch(() => '')).includes(`edit-${index}-${k};`); await sleep(100)) {
        intact()
        if (Date.now() > end) throw new Untaken('the slide does not show the text')
      }
    },
    read: page => page.evaluate(() => {
      const newest = Array(6).fill(0)
      for (const thumbnail of [...document.querySelectorAll('[data-testid=thumb]')].slice(0, 6)) {
        for (const [, index, k] of (thumbnail.textContent ?? '').matchAll(/edit-(\d)-(\d+);/g)) newest[index] = Math.max(newest[index], Number(k))
      }
      return newest
    }),
    status: page => page.getByTestId('save-state').textContent({timeout: 1000}).catch(() => ''),
    async draft(page, wait, undisturbed, api, id, member) {
      const offer = page.getByRole('button', {name: 'Discard local draft', exact: true})
      if (!await appears(offer, wait, undisturbed)) return null
      // The draft can be restored while the server has no newer revision. Otherwise it can only be downloaded.
      const newest = () => Promise.all(Array.from({length: 6}, async (_, index) =>
        Number(/edit-\d-(\d+);/.exec(await this.content(api, id, index))?.[1])))
      const before = await newest()
      const restored = await page.getByRole('button', {name: 'Restore local draft', exact: true}).click({timeout: 500}).then(() => true, () => false)
      if (restored) {
        await page.getByTestId('save-state').getByText('Saved', {exact: true}).waitFor()
        const after = await newest()
        // Thrown again at the end of the run: restoring a draft must not undo what other members saved.
        if (after.some((k, index) => k < before[index])) this.reverted = `a restored draft took back saved edits: ${before} became ${after}`
        this.restored = (this.restored ?? 0) + 1
        return JSON.stringify(await api('GET', 'presentations', `/decks?id=${id}&part=slide:sustained-${member}`))
      }
      const draft = await downloaded(page, page.getByRole('button', {name: 'Download local draft', exact: true}))
      await offer.click()
      return draft
    },
    content: async (api, id, index) => JSON.stringify(await api('GET', 'presentations', `/decks?id=${id}&part=slide:sustained-${index}`)),
    kept: (draft, index, k) => Number(new RegExp(`edit-${index}-(\\d+);`).exec(draft)?.[1] ?? 0) >= k,
    sent: (body, index) => [...body.matchAll(/edit-(\d)-(\d+);/g)].filter(([, editor]) => Number(editor) === index).map(([, , k]) => Number(k)),
    async stored(api, id, counts) {
      const missing = []
      for (const [index, count] of counts.entries()) {
        const slide = JSON.stringify(await api('GET', 'presentations', `/decks?id=${id}&part=slide:sustained-${index}`))
        if (!slide.includes(`edit-${index}-${count};`)) missing.push(`edit ${count} of editor ${index}: ${slide.match(/edit-\d-\d+;/)?.[0]}`)
      }
      // Each edit replaces the text, so only the newest one still exists and a repeated one leaves no trace.
      return {missing, repeated: null, bytes: 0}
    },
  },
}

const percentile = (values, fraction) => values.length ? Math.round(values[Math.ceil(fraction * values.length) - 1]) : null
const summary = values => {
  values.sort((a, b) => a - b)
  return {samples: values.length, p50: percentile(values, .5), p95: percentile(values, .95), p99: percentile(values, .99), max: percentile(values, 1)}
}

// Runs in every page: reports each local draft write, how long it took and how it ended.
function watchDrafts() {
  for (const method of ['put', 'delete']) {
    const original = IDBObjectStore.prototype[method]
    IDBObjectStore.prototype[method] = function (...args) {
      const slot = String(method === 'put' ? args[0]?.slot : args[0]).slice(-8)
      const from = Date.now()
      const report = outcome => console.debug(`fp-draft ${method} ${slot} ${outcome} after ${Date.now() - from} ms`)
      this.transaction.addEventListener('complete', () => report('done'))
      this.transaction.addEventListener('abort', () => report('ABORTED ' + this.transaction.error))
      return original.apply(this, args)
    }
  }
}

// Runs in every page: reports when the Shell covers it and when the cover goes.
function watchCovers() {
  let was = false
  new MutationObserver(() => {
    const now = document.documentElement?.hasAttribute('data-fp-covered') ?? false
    if (now !== was) console.debug(`fp-cover ${now ? 'on' : 'off'}`)
    was = now
  }).observe(document, {subtree: true, attributes: true, attributeFilter: ['data-fp-covered']})
}

async function sustain(name, adapter, seconds, restart) {
  const browser = await chromium.launch({args: ['--no-sandbox', '--disable-dev-shm-usage']})
  const events = []
  const log = text => { events.push(`${new Date().toISOString()} ${text}`) }
  // The first successful write that carried each edit, and every change of each member's save status.
  const acknowledged = {}
  const saveStates = Array.from({length: 6}, () => [])
  const drafts = Array.from({length: 6}, () => [])
  // When each member's page was covered: [from, to], without the end while it still is.
  const covers = Array.from({length: 6}, () => [])
  // How often the pages ask whether they may still show the application.
  const questions = {'/api/v1/registry/contributions': 0, '/api/v1/session/organizations': 0}
  try {
    const people = (await accounts()).slice(0, 6)
    const contexts = await Promise.all(people.map(person => newContext(browser, person)))
    await Promise.all(contexts.map(context => context.addInitScript(watchDrafts)))
    await Promise.all(contexts.map(context => context.addInitScript(watchCovers)))
    const pages = await Promise.all(contexts.map(context => context.newPage()))
    pages.forEach((page, index) => {
      page.setDefaultTimeout(30000)
      page.on('console', message => { if (message.text().startsWith('fp-draft ')) drafts[index].push([Date.now(), message.text().slice(9)]) })
      page.on('console', message => {
        if (message.text() === 'fp-cover on') { covers[index].push([Date.now()]); log(`member ${index} page covered`) }
        if (message.text() === 'fp-cover off') { covers[index].at(-1)?.push(Date.now()); log(`member ${index} page uncovered`) }
      })
      page.on('pageerror', error => log(`member ${index} page error: ${error.message}`))
      page.on('request', request => {
        const path = new URL(request.url()).pathname
        if (path in questions) questions[path]++
      })
      page.on('response', response => {
        if (response.status() >= 400 && response.url().includes('org.fuzzypeanut.' + adapter.plugin)) {
          log(`member ${index} HTTP ${response.status()} ${response.request().method()} ${new URL(response.url()).pathname.split('.').at(-1)}`)
        } else if (response.status() < 300 && response.request().method() !== 'GET' && response.url().includes('/plugins/org.fuzzypeanut.' + adapter.plugin)) {
          const written = adapter.sent(response.request().postData() ?? '', index)
          if (written.length) void response.json().catch(() => ({})).then(({accepted, revision}) => {
            // An answer that cannot be read, because the page was replaced, can be a refusal.
            if (accepted === false || revision === undefined) return
            for (const k of written) acknowledged[`${index}-${k}`] ??= {clock: Date.now(), revision}
          })
        }
      })
    })
    const api = caller(contexts[0])
    const id = await adapter.prepare(api, pages[0])
    for (const [index, person] of people.entries()) {
      if (!index) continue
      const grant = {recipient: person.id, role: index < adapter.editors ? 'editor' : 'viewer'}
      if (name === 'Documents') await api('PUT', 'documents', '/sharing/' + id, grant)
      else if (name === 'Spreadsheets') await api('PUT', 'spreadsheets', `/workbooks?id=${id}&operation=sharing`, grant)
      else await api('POST', 'presentations', '/decks', {operation: 'share', id, requestId: randomUUID(), grant})
    }
    const opening = Date.now()
    await Promise.all(pages.map(async (page, index) => { await page.goto(adapter.url(id)); await adapter.ready(page, index) }))
    const openMs = Date.now() - opening
    const counts = Array(6).fill(0)
    const edits = []
    // The Shell reloads the page when it cannot confirm the application within its time limit.
    const reloads = []
    const interrupted = pages.map(() => false)
    const replacements = pages.map(() => [])
    // At once when the new page replaces the old one: its `load` event can come seconds after the editor is usable.
    pages.forEach((page, index) => {
      page.on('framenavigated', frame => {
        if (frame !== page.mainFrame()) return
        reloads.push(index)
        replacements[index].push(Date.now())
        if (covers[index].at(-1)?.length === 1) covers[index].at(-1).push(Date.now())
        interrupted[index] = true
        log(`member ${index} page reloaded`)
      })
    })
    // Edits which were not saved at a reload. The application must offer them in the local draft; the member then
    // enters them again. An edit that is in neither place is lost.
    const recovered = []
    const lost = []
    const divided = []
    // Acknowledged by the server, and gone at a reload. Nothing excuses this, not even a draft.
    const vanished = []
    const drafted = pages.map(() => new Set())
    // Entered while the page was neither covered nor replaced, and never shown by the editor. Nothing explains that.
    const untaken = []
    // One edit as a member makes it: not on a covered page, and again when the cover came in the middle of it.
    const enter = async (page, index, k, undisturbed) => {
      for (;;) {
        await uncovered(page, undisturbed)
        const before = covers[index].length
        try {
          await adapter.edit(page, index, k, undisturbed)
          return
        } catch (error) {
          undisturbed()
          if (covers[index].length === before && !await covered(page)) {
            if (error instanceof Untaken) untaken.push(`${index}-${k}: ${error.message}`)
            throw error
          }
          log(`member ${index} enters edit ${k} again, the page was covered meanwhile`)
          await uncovered(page, undisturbed)
          await page.keyboard.press('Escape').catch(() => {})
        }
      }
    }
    const shown = page => page.evaluate(() => performance.timeOrigin)
    const deal = async index => {
      if (!interrupted[index]) return
      interrupted[index] = false
      const page = pages[index]
      // The page can reload again before the member has dealt with the draft. They then start over.
      const undisturbed = () => { if (interrupted[index]) throw new Error('the page reloaded again') }
      try {
        // The Shell asks for a click when it cannot confirm the session at once.
        const retry = page.getByRole('button', {name: 'Retry', exact: true})
        let opened = false
        await Promise.all([adapter.ready(page, index).finally(() => { opened = true }), (async () => {
          while (!opened) {
            await sleep(1000)
            if (await retry.isVisible().catch(() => false)) { log(`member ${index} pressed Retry`); await retry.click({timeout: 1000}).catch(() => {}) }
          }
        })()])
        if (index >= adapter.editors || !counts[index]) return
        // The old page stays on screen until the answer for the new one arrives.
        const origin = await shown(page)
        // Only the newest edit of an editor stays in a slide; a document or ledger keeps earlier ones too.
        const mine = edits.filter(edit => edit.index === index).slice(name === 'Presentations' ? -1 : -10)
        const unsaved = async () => {
          const asked = Date.now()
          const content = await adapter.content(api, id, index)
          const rest = mine.filter(edit => !adapter.kept(content, index, edit.k))
          for (const {k} of rest) {
            const answer = acknowledged[`${index}-${k}`]
            if (answer?.clock < asked && !vanished.includes(`${index}-${k}`)) {
              vanished.push(`${index}-${k}`)
              log(`member ${index} edit ${k} VANISHED: acknowledged at revision ${answer.revision}, not in the stored file`)
            }
          }
          return rest
        }
        // The offer can take a while if the service is still busy. Without an unsaved edit there may be none. An older
        // draft is offered after the newest one, so the member looks on until no offer is left. An open one covers the editor.
        const search = Date.now()
        let previous
        const offers = []
        // The draft of an earlier attempt is not offered again, and an edit of this page is in none.
        const sought = (await unsaved()).some(edit => edit.origin !== origin && !drafted[index].has(edit.k))
        for (let wait = sought ? draftSearch : 2000; ; wait = 2000) {
          const draft = await adapter.draft(page, wait, undisturbed, api, id, index)
          // The member keeps the draft: another reload can come before they have entered everything again.
          if (draft) for (const edit of mine) if (adapter.kept(draft, index, edit.k)) drafted[index].add(edit.k)
          if (draft) offers.push(`${draft.length} bytes, ${adapter.describe?.(draft, index) ?? ''} with ${mine.filter(edit => adapter.kept(draft, index, edit.k)).map(edit => edit.k).join(' ') || 'none'} of ${mine.map(edit => edit.k).join(' ')}`)
          if (!draft || draft === previous) break
          previous = draft
        }
        const again = await unsaved()
        undisturbed()
        for (const edit of again) {
          // The member typed it in this page, which is still open and must save it by itself.
          if (edit.origin === origin) { log(`member ${index} edit ${edit.k} was typed after the reload and is not saved yet`); continue }
          const kept = drafted[index].has(edit.k)
          const list = kept ? recovered : edit.divided ? divided : lost
          if (!list.includes(`${index}-${edit.k}`)) list.push(`${index}-${edit.k}`)
          // The end of the page in which it was typed. That page can be two reloads back.
          const replaced = replacements[index].find(at => at > edit.clock) ?? edit.clock
          const states = saveStates[index].filter(([at]) => at > edit.clock - 1000 && at < replaced).map(([at, text]) => `${at - edit.clock} ms ${text}`)
          log(`member ${index} edit ${edit.k} was not saved at the reload: ${kept ? 'in the local draft' : edit.divided ? 'the page was replaced while it was typed' : 'LOST'}; `
            + `entered ${replaced - edit.clock} ms before the page was replaced; ${acknowledged[`${index}-${edit.k}`] ? 'acknowledged' : 'never acknowledged'}; `
            + `save status around it: ${states.join(', ') || 'no change'}; searched ${Date.now() - search} ms for drafts: ${offers.join('; ') || 'no offer'}`)
          await enter(page, index, edit.k, undisturbed)
          Object.assign(edit, {at: performance.now(), clock: Date.now(), kind: 'recovered', divided: false, origin, seen: {}})
        }
      } catch (error) {
        log(`member ${index} resume: ${error.message.split('\n')[0]}`)
        interrupted[index] = true
        await page.keyboard.press('Escape').catch(() => {})
        throw error
      }
    }
    // One after the other for each member: a second reload must not let two of them type in the same page at once.
    const dealing = pages.map(() => Promise.resolve())
    const resume = index => {
      const turn = dealing[index].then(() => deal(index))
      dealing[index] = turn.catch(() => {})
      return turn
    }

    await restart.arrive()
    const started = Date.now()
    const end = started + seconds * 1000
    const seen = pages.map(() => Array(6).fill(0))
    const trouble = {}
    let watching = true
    // One watcher per page records when each editor's newest edit first shows there.
    const watchers = pages.map(async (page, index) => {
      while (watching) {
        if (index >= adapter.editors) await resume(index).catch(() => {})
        // A member sees nothing on a covered page.
        const newest = await covered(page) ? null : await adapter.read(page, index, seen[index]).catch(error => { log(`member ${index} read: ${error.message.split('\n')[0]}`); return null })
        const now = performance.now()
        if (newest) for (const edit of edits) {
          if (edit.index !== index && edit.k > seen[index][edit.index] && edit.k <= newest[edit.index]) edit.seen[index] ??= now - edit.at
        }
        if (newest) seen[index] = newest
        const status = await adapter.status(page).catch(() => '')
        if (status && status !== saveStates[index].at(-1)?.[1]) saveStates[index].push([Date.now(), status])
        if (/could\s?n.t|could not|offline|error|recovery|changed in/i.test(status ?? '')) trouble[status] = (trouble[status] ?? 0) + 1
        await sleep(150)
      }
    })
    const recoveries = []
    const late = []
    let disconnected = 0
    // When each member's route was away, up to the first edits that they saw again.
    const away = pages.map(() => null)
    const watchersOf = edit => pages.map((_, index) => index).filter(index => index !== edit.index && (name !== 'Spreadsheets' || index >= 5))
    const visible = edit => watchersOf(edit).every(index => edit.seen[index] !== undefined)
    const type = async (index, kind) => {
      const k = counts[index] + 1
      const page = pages[index]
      const before = await shown(page)
      // The page was replaced since the member last looked: first the draft, then the next edit.
      const intact = () => { if (interrupted[index]) throw new Error('the page reloaded before the edit') }
      intact()
      await enter(page, index, k, intact)
      counts[index] = k
      const edit = {index, k, at: performance.now(), clock: Date.now(), kind, origin: before, seen: {}}
      // A reload in the middle of the keystrokes: the application never had the whole edit.
      edit.divided = await shown(page).then(after => after !== before, () => true)
      // A peer can show the edit before the editor's own page was asked whether it does.
      for (const watcher of watchersOf(edit)) if (seen[watcher][index] >= k) edit.seen[watcher] = 0
      edits.push(edit)
      return edit
    }
    await Promise.all(pages.slice(0, adapter.editors).map(async (page, index) => {
      // Each editor loses the application's route once, at its own time in the first or last third of the run.
      const lost = started + seconds * 1000 * (index < 3 ? .1 + .07 * index : .7 + .07 * (index - 3))
      let reconnected = false
      const route = `**/api/v1/plugins/org.fuzzypeanut.${adapter.plugin}/**`
      await sleep(300 * index)
      while (Date.now() < end) {
        const turn = Date.now()
        try {
          await resume(index)
          if (!reconnected && turn > lost) {
            away[index] = [Date.now(), Infinity]
            await page.route(route, request => request.abort('internetdisconnected'))
            let edit
            try {
              await sleep(1500)
              edit = await type(index, 'offline')
              disconnected++
              await sleep(8000)
            } finally { await page.unroute(route) }
            reconnected = true
            const back = performance.now()
            // No further typing: the application itself must deliver the edit made while disconnected.
            await eventually(async () => { await resume(index); return visible(edit) }, `delivery of ${name} editor ${index}'s disconnected edit`, 45000)
              .then(() => recoveries.push(Math.round(performance.now() - back)), async error => {
                log('RECOVERY ' + error.message)
                // Late or lost? The member still types nothing.
                await eventually(async () => { await resume(index); return visible(edit) }, 'more time', 120000)
                  .then(() => late.push(`${index}-${edit.k} after ${Math.round(performance.now() - back)} ms`),
                    async () => log(`edit ${index}-${edit.k} made while disconnected is still not at every member; stored: ${adapter.kept(await adapter.content(api, id, index).catch(() => '{}'), index, edit.k)}`))
              })
            away[index][1] = Date.now()
          } else await type(index, 'steady')
        } catch (error) { log(`editor ${index} edit ${counts[index] + 1}: ${error.message.split('\n')[0]}`); await page.keyboard.press('Escape').catch(() => {}) }
        await sleep(Math.max(200, 2000 - (Date.now() - turn)))
      }
    }))
    const duration = Math.round((Date.now() - started) / 1000)
    const restarted = await restart.window()
    // The last edits settle without any further input.
    const settling = performance.now()
    // First every member deals with their draft and enters again what was not saved. The time for delivery starts then.
    await eventually(async () => { await Promise.all(pages.map((_, index) => resume(index))); return true },
      `${name}: every member continues after a reload`, 240000).catch(error => log('SETTLE ' + error.message))
    await eventually(async () => {
      await Promise.all(pages.map((_, index) => resume(index)))
      return edits.every(visible)
    }, `${name}: every edit at every peer`, 60000).catch(error => log('SETTLE ' + error.message))
    const settledMs = Math.round(performance.now() - settling)
    watching = false
    await Promise.all(watchers)
    const statuses = await Promise.all(pages.map(page => adapter.status(page).catch(() => '')))
    const undelivered = edits.flatMap(edit => watchersOf(edit).filter(index => edit.seen[index] === undefined).map(index => `edit ${edit.index}-${edit.k} (${edit.kind}) at member ${index}`))
    const {missing, repeated, bytes} = await eventually(() => adapter.stored(api, id, counts), `${name}: a read of the stored file`, 60000)
    // Delivery times by circumstance: while both members were connected and the workloads ran, around the workload
    // restart, or while the editor's or the watcher's route was away.
    const times = {steady: [], restart: [], away: []}
    const overlaps = (span, from, to) => span && from < span[1] && to > span[0]
    for (const edit of edits) for (const [watcher, taken] of Object.entries(edit.seen)) {
      const span = [edit.clock, edit.clock + taken]
      times[overlaps([restarted[0], restarted[1] + 5000], ...span) ? 'restart'
        : overlaps(away[watcher], ...span) || overlaps(away[edit.index], ...span) ? 'away' : 'steady'].push(taken)
    }
    const heap = await (await contexts[0].newCDPSession(pages[0])).send('Runtime.getHeapUsage')
    const result = {duration, members: 6, editors: adapter.editors, edits: edits.length, contentBytes: bytes, openMs,
      steadyMs: summary(times.steady), restartMs: summary(times.restart), awayMs: summary(times.away), recoveriesMs: recoveries.sort((a, b) => a - b), settledMs,
      undelivered: undelivered.length, missing: missing.length, repeated, reloads: reloads.length, questions, covers: covers.flat().length,
      coveredMs: summary(covers.flat().map(([from, to = Date.now()]) => to - from)), untaken: untaken.length, late: late.length, recovered: recovered.length, divided: divided.length, lost: lost.length, vanished: vanished.length, restored: adapter.restored, heapMiB: Math.round(heap.usedSize / 1048576), trouble, statuses}
    measure(`${name} ${JSON.stringify(result)}`)
    await writeFile(`/evidence/office-${name.toLowerCase()}.json`, JSON.stringify({result, undelivered, missing, recovered, divided, lost, vanished, untaken, late, covers, replacements, events, saveStates, drafts, acknowledged,
      edits: edits.map(({seen, ...edit}) => ({...edit, at: undefined, seen}))}, null, 1))
    for (const [index, page] of pages.entries()) if (index === 0 || undelivered.length) await page.screenshot({path: `/evidence/office-${name.toLowerCase()}-${index}.png`}).catch(() => {})
    const problems = [...missing.slice(0, 5).map(item => 'not stored: ' + item), ...undelivered.slice(0, 5).map(item => 'not shown: ' + item)]
    if (adapter.reverted) problems.push(adapter.reverted)
    if (lost.length) problems.push(`lost at a page reload: ${lost.join(', ')}`)
    if (vanished.length) problems.push(`acknowledged by the server and gone at a page reload: ${vanished.join(', ')}`)
    if (untaken.length) problems.push(`not shown by the editor although the page was neither covered nor replaced: ${untaken.join(', ')}`)
    if (repeated) problems.push(`${repeated} repeated edits`)
    if (disconnected !== adapter.editors) problems.push(`only ${disconnected} of ${adapter.editors} editors came to their edit while disconnected; the run was too short or disturbed`)
    if (recoveries.length !== disconnected) problems.push(`${disconnected - recoveries.length} disconnected edits were not delivered within 45 s${late.length ? `; these came later: ${late.join(', ')}` : ''}`)
    if (problems.length) throw new Error(`${name}: ${problems.join('; ')}`)
    pass(`${name}: ${adapter.editors} concurrent editors made ${edits.length} edits in ${duration} s; after ${adapter.editors} reconnects and a workload restart every edit reached every watching peer and storage`)
    return {id, counts, draftKey: (await api('GET', adapter.plugin, adapter.draftKey(id))).key}
  } finally { await browser.close() }
}

async function office() {
  const seconds = Number(process.env.FP_SUSTAIN_SECONDS ?? 300)
  const chosen = Object.entries(adapters).filter(([name]) => !process.env.FP_SUSTAIN_APPS || process.env.FP_SUSTAIN_APPS.split(',').includes(name))
  // All applications start editing together; the harness restarts their workloads at half time.
  let arrivals = 0
  let start
  const together = new Promise(resolve => { start = resolve })
  let window
  const half = together.then(async () => {
    await writeFile('/state/office-started', String(Date.now()))
    await sleep(seconds * 500)
    const from = Date.now()
    await writeFile('/state/office-restart', String(from))
    await eventually(() => access('/state/office-restarted').then(() => true), 'the workload restart', 180000)
    window = [from, Date.now()]
    measure(`the three workloads were replaced in ${window[1] - window[0]} ms`)
  })
  const restart = {arrive: () => { if (++arrivals === chosen.length) start(); return together }, window: async () => { await half; return window }}
  const results = await Promise.allSettled(chosen.map(([name, adapter]) => sustain(name, adapter, seconds, restart).catch(error => { if (++arrivals >= chosen.length) start(); throw error })))
  const finished = Object.fromEntries(chosen.flatMap(([name], index) => results[index].status === 'fulfilled' ? [[name, results[index].value]] : []))
  await writeFile('/state/office.json', JSON.stringify(finished))
  const failures = results.filter(result => result.status === 'rejected').map(result => result.reason.stack)
  if (failures.length) throw new Error(failures.join('\n'))
}

async function reopen() {
  const finished = JSON.parse(await readFile('/state/office.json', 'utf8'))
  const browser = await chromium.launch({args: ['--no-sandbox', '--disable-dev-shm-usage']})
  try {
    const context = await newContext(browser, (await accounts())[0])
    for (const [name, {id, counts, draftKey}] of Object.entries(finished)) {
      const {key} = await caller(context)('GET', adapters[name].plugin, adapters[name].draftKey(id))
      assert.ok(key === draftKey, `${name}: the draft protection key changed, so local drafts became unreadable`)
      const {missing, repeated} = await adapters[name].stored(caller(context), id, counts)
      assert.deepEqual([missing, repeated ?? 0], [[], 0], name)
      const page = await context.newPage()
      await page.goto(adapters[name].url(id))
      await adapters[name].ready(page, name === 'Spreadsheets' ? 5 : 0)
      await eventually(async () => {
        const newest = await adapters[name].read(page, 5, counts)
        return newest && counts.every((count, index) => newest[index] === count)
      }, `${name} final content`, 60000)
    }
    pass(`${Object.keys(finished).join(', ')} reopened with every editor's final content after the workloads were replaced again`)
  } finally { await browser.close() }
}

// PRD 0002: the time from a committed revocation to its effect.
const revocationLimit = 5000

async function presenter() {
  const browser = await chromium.launch({args: ['--no-sandbox', '--disable-dev-shm-usage']})
  const everyone = await accounts()
  const pageErrors = []
  // The harness expires a member's sessions in Identity's database, or restarts the workload. It answers with the time before it acted.
  const harness = async request => {
    await rm('/state/presenter-answer', {force: true})
    await writeFile('/state/presenter-request', request + '\n')
    return eventually(async () => Number(/^(\d{13})\n$/.exec(await readFile('/state/presenter-answer', 'utf8'))[1]), 'the harness request ' + request, 120000)
  }
  const signIn = async (context, account) => {
    await ok(await context.request.post(origin + '/api/v1/auth/local/login', {headers: {Origin: origin},
      data: {login: account.login, password: account.password, code: await freshCode(account.key)}}), 'sign-in again')
    await context.storageState({path: account.session})
  }
  const shape = (id, text, y) => ({id, x: 100, y, w: 400, h: 80, rotation: 0, opacity: 1, type: 'shape', shape: 'rect', fill: '#1a73e8',
    stroke: {color: null, width: 1, dash: 'solid'}, text: {paragraphs: [{runs: [{text}]}], vAlign: 'top', insets: [8, 10, 8, 10], autofit: 'none',
      wrap: true, defaults: {size: 18, color: '#ffffff', font: 'theme:body'}}})
  /** One, Two (two animations), Skipped, Four and Five. Every slide and note has the word that must disappear. */
  const deck = async (api, title) => {
    const id = await created(api, 'presentations', title)
    const read = name => api('GET', 'presentations', `/decks?id=${id}&part=${encodeURIComponent(name)}`)
    const meta = await read('meta')
    const source = {...await read('slide:' + meta.slideIds[0]), notes: 'Protected note', elements: [], animations: []}
    const step = (name, elementId) => ({id: name, elementId, effect: 'fade', trigger: 'click', duration: 200, delay: 0})
    const slides = [{id: 'one', elements: [shape('text-one', 'Protected one', 100)]},
      {id: 'two', elements: [shape('text-two', 'Protected two', 100), shape('step-a', 'Protected A', 220), shape('step-b', 'Protected B', 340)],
        transition: {type: 'fade', duration: 200}, animations: [step('a', 'step-a'), step('b', 'step-b')]},
      {id: 'skipped', hidden: true, elements: [shape('text-skipped', 'Protected skipped', 100)]},
      {id: 'four', elements: [shape('text-four', 'Protected four', 100)]},
      {id: 'five', elements: [shape('text-five', 'Protected five', 100)]}].map(slide => ({...source, ...slide}))
    const {revision} = await api('GET', 'presentations', '/decks?id=' + id)
    await api('POST', 'presentations', '/decks', {operation: 'save', id, requestId: randomUUID(), slideCount: slides.length, parts: [
      {key: 'slide:' + meta.slideIds[0], body: null}, {key: 'meta', body: {...meta, slideIds: slides.map(slide => slide.id)}},
      ...slides.map(slide => ({key: 'slide:' + slide.id, body: slide}))]}, [200], {'If-Match': `"${revision}"`})
    return id
  }
  const state = page => page.evaluate(() => {
    const slide = document.querySelector('[data-testid=show-slide]')
    const blank = document.querySelector('.fp-presentations .blank')
    return {slide: slide?.dataset.slideId ?? null, blank: blank ? blank.classList.contains('white') ? 'white' : 'black' : null,
      elements: [...slide?.querySelectorAll('[data-eid]') ?? []].filter(item => item.checkVisibility({visibilityProperty: true, opacityProperty: true}))
        .map(item => item.dataset.eid).sort(), ended: !!document.querySelector('.fp-presentations .end')}
  })
  const at = (slide, elements = ['text-' + slide], other = {}) => ({slide, blank: null, elements, ended: false, ...other})
  const both = (show, expected, what) => eventually(async () => {
    for (const name of ['presenter', 'audience']) assert.deepEqual(await state(show[name]), expected, name)
    return true
  }, what, 5000)
  const present = async page => {
    await page.locator('[data-testid=app][data-ready=true]').waitFor({timeout: 60000})
    await page.getByRole('button', {name: 'More presentation options'}).click()
    await page.locator('.present-pop').getByText('Presenter view').click()
    await page.locator('.show.presenter').waitFor()
  }
  /** Opens the audience window. After a reload the browser may use the one that is still open. */
  const audience = async (page, open) => {
    const popup = page.waitForEvent('popup', {timeout: open ? 3000 : 30000}).catch(() => null)
    await page.getByTestId('open-audience').click()
    const window = await popup ?? open
    assert.ok(window, 'the audience window did not open')
    await window.getByTestId('show-slide').waitFor({timeout: 60000})
    return window
  }
  /** A member in a browser of their own, showing the presentation in two windows. */
  const start = async (account, id) => {
    const context = await newContext(browser, account)
    context.on('page', page => page.on('pageerror', error => pageErrors.push(`${account.login}: ${error.message}`)))
    // Records the synchronization messages of every window.
    await context.addInitScript(() => {
      window.messages = []
      window.BroadcastChannel = class extends BroadcastChannel {
        constructor(name) { super(name); this.addEventListener('message', event => window.messages.push(event.data)) }
        postMessage(data) { window.messages.push({...data, sent: true}); super.postMessage(data) }
      }
    })
    // An earlier run on this installation may have ended the session.
    if (!(await context.request.get(origin + '/api/v1/session', {maxRetries: 1, headers: {Origin: origin}})).ok()) await signIn(context, account)
    const api = caller(context)
    id ??= await deck(api, 'Presenter gate')
    const page = await context.newPage()
    await page.goto(appUrl('presentations', '/presentation/' + id))
    await present(page)
    const show = {id, api, context, account, presenter: page, audience: await audience(page),
      next: () => page.getByTestId('presenter-next').click(), previous: () => page.getByTestId('presenter-prev').click(),
      jump: (slide, options) => page.getByRole('button', {name: 'Go to slide ' + slide, exact: true}).click(options)}
    await both(show, at('one'), 'both windows on the first slide')
    return show
  }
  /** Both windows drop the presentation within the limit after `since` and do not show it again. */
  const gone = async (show, since, what) => {
    const hidden = page => page.evaluate(() => !document.querySelector('.fp-presentations [data-eid]') && !document.documentElement.outerHTML.includes('Protected'))
      // The page is being replaced. Ask again.
      .catch(() => false)
    const times = await Promise.all(['presenter', 'audience'].map(async name => {
      await eventually(() => hidden(show[name]), `${what}: the ${name} window without the presentation`, 30000)
      return Date.now() - since
    }))
    measure(`${what}: presenter window ${times[0]} ms, audience window ${times[1]} ms`)
    assert.ok(Math.max(...times) <= revocationLimit, `${what}: the presentation stayed for ${Math.max(...times)} ms`)
    await sleep(3000)
    for (const name of ['presenter', 'audience']) await eventually(() => hidden(show[name]), `${what}: the ${name} window stays without the presentation`, 5000)
  }
  /** What code in a window that was left open can still do with the member's browser. */
  const refused = async show => {
    // The harness's own route, not the platform, would refuse the write below.
    await show.presenter.unroute('**/api/v1/plugins/org.fuzzypeanut.presentations/decks')
    for (const name of ['presenter', 'audience']) {
      const statuses = await show[name].evaluate(async ([organization, id, requestId]) => {
        const call = (path, options = {}) => fetch('/api/v1/plugins/org.fuzzypeanut.presentations' + path, {...options,
          headers: {'X-FP-Organization': organization, 'Content-Type': 'application/json', 'Idempotency-Key': crypto.randomUUID(), 'If-Match': '"2"'}}).then(answer => answer.status)
        return [await call('/decks?id=' + id), await call(`/decks?id=${id}&part=slide%3Aone&at=2`),
          await call('/decks', {method: 'POST', body: JSON.stringify({operation: 'save', id, requestId, title: 'Changed by a stale window', parts: []})})]
      }, [organization, show.id, randomUUID()])
      assert.ok(statuses.every(status => [401, 403, 404].includes(status)), `the ${name} window got ${statuses}`)
    }
  }
  const title = show => show.api('GET', 'presentations', '/decks?id=' + show.id).then(item => item.title)
  /** An edit that the service has not received when the session ends. */
  const unsavedEdit = async show => {
    await show.presenter.getByTestId('show-exit').click()
    await eventually(() => show.audience.isClosed(), 'the end of the show closes the audience window')
    await show.presenter.route('**/api/v1/plugins/org.fuzzypeanut.presentations/decks', route => route.request().method() === 'POST' ? route.abort() : route.continue())
    const field = show.presenter.getByLabel('Presentation title')
    await field.fill('Edited before the end')
    await field.press('Enter')
    await sleep(3000)
    assert.equal(await title(show), 'Presenter gate')
    await present(show.presenter)
    show.audience = await audience(show.presenter)
    await show.next()
    await both(show, at('two'), 'the show with an unsaved edit')
  }
  /** The member signs in again, finds the unsaved edit and shows the presentation again. */
  const again = async (show, edited) => {
    await show.presenter.goto(appUrl('presentations', '/presentation/' + show.id))
    if (edited) {
      assert.equal(await title(show), 'Presenter gate', 'a stale window changed the presentation')
      await show.presenter.getByRole('button', {name: 'Restore local draft'}).click({timeout: 60000})
      await eventually(async () => await title(show) === 'Edited before the end', 'the unsaved edit in storage')
    }
    await present(show.presenter)
    show.audience = await audience(show.presenter, show.audience.isClosed() ? undefined : show.audience)
    await both(show, at('one'), 'the show after the session')
    await show.next()
    await both(show, at('two'), 'next after the session')
  }

  const [, owner, leaver, expiring, reset, withdrawn, viewer] = everyone
  const cases = {
    async 'P1 next, animation steps, back, jump, black screen and end'() {
      const show = await start(owner)
      await show.next(); await both(show, at('two'), 'next')
      await show.next(); await both(show, at('two', ['step-a', 'text-two']), 'first animation step')
      await show.next(); await both(show, at('two', ['step-a', 'step-b', 'text-two']), 'second animation step')
      await show.previous(); await both(show, at('two', ['step-a', 'text-two']), 'a step back')
      await show.next(); await show.next(); await both(show, at('four'), 'the skipped slide is passed')
      await show.presenter.getByRole('button', {name: 'Black screen'}).click(); await both(show, at('four', undefined, {blank: 'black'}), 'black screen')
      await show.presenter.getByRole('button', {name: 'Unblank'}).click(); await both(show, at('four'), 'unblank')
      await show.audience.keyboard.press('ArrowLeft'); await both(show, at('two', ['step-a', 'step-b', 'text-two']), 'previous from the audience window')
      await show.jump(5); await both(show, at('five'), 'jump')
      await show.next(); await both(show, at('five', undefined, {ended: true}), 'end')
    },
    async 'P2 a reload of either window and a reopened audience window'() {
      const show = await start(owner)
      await show.next(); await show.next()
      await show.presenter.getByRole('button', {name: 'Black screen'}).click()
      const expected = at('two', ['step-a', 'text-two'], {blank: 'black'})
      await both(show, expected, 'before the reload')
      await show.audience.reload()
      await show.audience.getByTestId('show-slide').waitFor({timeout: 60000}); await both(show, expected, 'after the audience window reloaded')
      await show.audience.close()
      show.audience = await audience(show.presenter); await both(show, expected, 'after the audience window was reopened')
      await show.presenter.reload()
      await show.presenter.locator('.show.presenter').waitFor({timeout: 60000}); await both(show, expected, 'after the presenter window reloaded')
      await show.presenter.getByRole('button', {name: 'Unblank'}).click()
      await show.next(); await both(show, at('two', ['step-a', 'step-b', 'text-two']), 'next')
    },
    async 'P3 the show runs on while the Presentations service is away, and through its restart'() {
      const show = await start(owner)
      const route = '**/api/v1/plugins/org.fuzzypeanut.presentations/**'
      await show.context.route(route, request => request.abort('internetdisconnected'))
      await show.next(); await both(show, at('two'), 'next while disconnected from the service')
      await sleep(8000)
      await show.next(); await both(show, at('two', ['step-a', 'text-two']), 'a step after eight seconds')
      await show.context.unroute(route)
      // On a busy host the Shell can miss its limit for confirming access meanwhile and reload a window. The show must then
      // continue without the member starting it again.
      const reloads = {presenter: 0, audience: 0}
      for (const name of ['presenter', 'audience']) show[name].on('load', () => { reloads[name]++ })
      const reach = (slide, expected, what) => eventually(async () => {
        await show.jump(slide, {timeout: 2000})
        return both(show, expected, what)
      }, what, 60000)
      const restarted = harness('restart')
      for (const [slide, name] of [[5, 'five'], [4, 'four'], [1, 'one'], [5, 'five']]) { await reach(slide, at(name), 'jump during the restart'); await sleep(700) }
      await restarted
      await sleep(4000)
      await reach(2, at('two'), 'jump after the restart')
      measure(`page reloads by the Shell around the workload restart: ${JSON.stringify(reloads)}`)
    },
    async 'P4 a network interruption of 0.4 s does not stop the show'() {
      const show = await start(owner)
      for (let count = 0; count < 5; count++) {
        await show.context.setOffline(true); await sleep(400); await show.context.setOffline(false)
        await sleep(2300)
      }
      await show.next(); await both(show, at('two'), 'next after the interruptions')
    },
    async 'P5 without the network both windows close, and the show starts again when it is back'() {
      const show = await start(owner)
      const since = Date.now()
      await show.context.setOffline(true)
      await gone(show, since, 'network lost')
      await show.context.setOffline(false)
      await again(show, false)
    },
    async 'P6 sign-out in another tab'() {
      const show = await start(leaver)
      await unsavedEdit(show)
      const tab = await show.context.newPage()
      await tab.goto(origin)
      const left = tab.waitForResponse(answer => answer.url().includes('/logout'))
      await tab.getByRole('button', {name: 'Sign out', exact: true}).click()
      assert.ok((await left).ok())
      await gone(show, Date.now(), 'sign-out')
      await refused(show)
      await signIn(show.context, leaver)
      await again(show, true)
    },
    async 'P7 session expiry'() {
      const show = await start(expiring)
      await unsavedEdit(show)
      await gone(show, await harness('expire ' + expiring.id), 'session expiry')
      await refused(show)
      await signIn(show.context, expiring)
      await again(show, true)
    },
    async 'P8 the administrator revokes the member\'s sessions with an authenticator reset'() {
      const show = await start(reset)
      const shell = await administrator(browser)
      const [admin0] = everyone
      const token = randomBytes(32).toString('base64url')
      const code = await freshCode(admin0.key)
      const answer = await shell.request.post(admin + '/api/v1/admin/accounts/authenticator-reset', {headers: {Origin: admin, 'Idempotency-Key': randomUUID()},
        data: {login: admin0.login, password: admin0.password, code, accountId: reset.id, token}})
      const since = Date.now()
      await ok(answer, 'authenticator reset')
      // The member gets new credentials whatever the checks find, so that the installation can be used again.
      let failure
      const enrollment = async (step, data) => ok(await show.context.request.post(`${admin}/api/v1/auth/local/enrollment/${step}`, {headers: {Origin: admin}, data}), 're-enrollment ' + step)
      try {
        await gone(show, since, 'session revocation')
        await refused(show)
      } catch (error) { failure = error }
      const {seed, setupToken} = await enrollment('setup', {token})
      Object.assign(reset, {key: seed, password: 'Foundation member ' + randomUUID()})
      await enrollment('finish', {token, setupToken, login: reset.login, password: reset.password, code: totp(seed)})
      await writeFile('/state/members.json', JSON.stringify(everyone.slice(1)), {mode: 0o600})
      if (failure) throw failure
      await signIn(show.context, reset)
      await again(show, false)
    },
    async 'P9 the administrator withdraws the application'() {
      const show = await start(withdrawn)
      const shell = await administrator(browser)
      await setMembership(shell, withdrawn.id, false)
      try {
        await gone(show, Date.now(), 'application access withdrawn')
        await refused(show)
      } finally { await setMembership(shell, withdrawn.id, true) }
      await again(show, false)
    },
    async 'P10 the owner withdraws the share during a viewer\'s show'() {
      const context = await newContext(browser, owner)
      const id = await deck(caller(context), 'Presenter gate')
      const grant = role => caller(context)('POST', 'presentations', '/decks', {operation: 'share', id, requestId: randomUUID(), grant: {recipient: viewer.id, role}}, [200])
      await grant('viewer')
      const show = await start(viewer, id)
      await grant('revoked')
      await gone(show, Date.now(), 'share withdrawn')
      await refused(show)
      await context.close()
    },
    async 'P11 another member and another organization receive nothing'() {
      const show = await start(owner)
      const grant = role => show.api('POST', 'presentations', '/decks', {operation: 'share', id: show.id, requestId: randomUUID(), grant: {recipient: viewer.id, role}}, [200])
      const other = await newContext(browser, viewer)
      const page = await other.newPage()
      await page.addInitScript(() => {
        window.received = []
        window.BroadcastChannel = class extends BroadcastChannel { constructor(name) { super(name); this.addEventListener('message', event => window.received.push(event.data)) } }
      })
      // The complete address of the audience window, first without and then with access to the presentation.
      await page.goto(show.audience.url())
      await page.getByText('The presentation could not be opened.').waitFor({timeout: 60000})
      await grant('viewer')
      await page.reload()
      await page.getByTestId('show-slide').waitFor({timeout: 60000})
      await show.next(); await both(show, at('two'), 'next')
      await page.keyboard.press('ArrowRight')
      await sleep(1000)
      assert.deepEqual(await state(page), at('one'), 'another member follows the show')
      assert.deepEqual(await page.evaluate(() => window.received), [])
      await both(show, at('two'), 'another member steers the show')
      const messages = JSON.stringify([await show.presenter.evaluate(() => window.messages), await show.audience.evaluate(() => window.messages)])
      assert.ok(messages.includes('"state"') && !/Protected|Presenter gate/.test(messages), 'the messages carry content')
      const elsewhere = await show.context.newPage()
      await elsewhere.goto(show.audience.url().replace(`/apps/${organization}/`, '/apps/elsewhere/'))
      await sleep(5000)
      assert.ok(!(await elsewhere.content()).includes('Protected'), 'another organization shows the presentation')
      assert.deepEqual(await elsewhere.evaluate(() => window.messages), [])
      await ok(await show.context.request.get(`${origin}/api/v1/plugins/org.fuzzypeanut.presentations/decks?id=${show.id}`,
        {headers: {...headers, 'X-FP-Organization': 'elsewhere'}}), 'another organization', [401, 403, 404])
      await grant('revoked')
      await other.close()
    },
  }
  const failures = []
  const chosen = process.env.FP_PRESENTER_CASES?.split(' ').filter(Boolean)
  try {
    for (const [name, run] of Object.entries(cases)) {
      if (chosen?.length && !chosen.includes(name.split(' ')[0])) continue
      try { await run(); pass(name) } catch (error) {
        failures.push(name)
        console.log(`FAIL ${name}: ${error.message}`)
        for (const [index, page] of browser.contexts().flatMap(context => context.pages()).entries()) {
          await page.screenshot({path: `/evidence/presenter-${name.split(' ')[0]}-${index}.png`, timeout: 5000}).catch(() => {})
        }
      }
      await Promise.all(browser.contexts().map(context => context.close()))
    }
    assert.deepEqual(pageErrors, [], 'page errors')
    assert.deepEqual(failures, [], 'failed cases')
  } finally { await browser.close() }
}

await {accounts: createAccounts, caldav, office, reopen, presenter}[phase]()
