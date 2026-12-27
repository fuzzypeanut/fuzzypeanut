// PRD 0061 application gates on an installed suite, through the real Shells and Gateway with synthetic accounts.
// Run by foundation-applications.sh after suite-browser.mjs enroll. Phases:
//   accounts  the administrator creates six members, who enroll and sign in; /state/members.json holds them
//   caldav    PRD 0012-4 shared-calendar writes with connected-device passwords issued through the Gateway: grant
//             levels, conditional writes, private details, races, direct revocation, group grant and withdrawal
//   office    sustained collaboration in Documents, Spreadsheets and Presentations at the same time: six members in a
//             browser each per application edit for FP_SUSTAIN_SECONDS, each loses its application route once, and
//             the harness restarts the three workloads halfway. Every edit must reach every peer and storage
//   reopen    the documents of the office phase open with their final content in a fresh browser
// Edits are typed in the editors. Latency runs from the last keystroke to the edit in a peer's page.
import assert from 'node:assert/strict'
import {createHmac, randomBytes, randomUUID} from 'node:crypto'
import {access, readFile, writeFile} from 'node:fs/promises'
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
// One signed-in client's calls to an application API.
const caller = context => async (method, plugin, path, data, expected, extra = {}) => ok(
  await context.request.fetch(`${origin}/api/v1/plugins/org.fuzzypeanut.${plugin}${path}`, {method, data,
    headers: {...headers, ...(method === 'GET' ? {} : {'Idempotency-Key': randomUUID()}), ...extra}, timeout: 60000}),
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
  const {revision} = await ok(await shell.request.get(admin + '/api/v1/admin/groups', {headers: scope}), 'group revision')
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
      return (method, path, {status, body, ...extra} = {}) => client.request.fetch(origin + '/dav/caldav/calendars/' + path,
        {method, data: body, maxRedirects: 0, headers: {Authorization: authorization, Depth: '1',
          ...(body ? {'Content-Type': 'text/calendar; charset=utf-8'} : {}), ...extra}}).then(async response => {
        if (status !== undefined) assert.equal(response.status(), status, `${method} ${path} as ${account.login}: ${response.status()} ${await response.text()}`)
        return {status: response.status(), text: await response.text(), etag: response.headers().etag}
      })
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

    // Audit: the editor, not the calendar owner, is the actor of the editor's writes.
    const wanted = [[created.id, editor.id, 'create'], [created.id, editor.id, 'update'], [created.id, editor.id, 'delete'], [groupEvent.id, grouped.id, 'create']]
    await eventually(async () => {
      const events = []
      for (let after = 0; after !== null;) {
        const page = await ok(await shell.request.get(`${admin}/api/v1/admin/audit?after=${after}`, {headers: {Origin: admin, 'X-FP-Organization': organization}}), 'Audit')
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
  for (const end = Date.now() + timeout; Date.now() < end; await sleep(200)) {
    undisturbed()
    if (await locator.isVisible().catch(() => false)) return true
  }
  return false
}
async function downloaded(page, button, timeout = 30000) {
  const [download] = await Promise.all([page.waitForEvent('download', {timeout}), button.click({timeout})])
  return readFile(await download.path(), 'utf8')
}
const created = async (api, plugin, title) => (await api('POST', plugin, '/resources', {title}, [200, 201])).reference.id

// Each adapter prepares one shared file, edits it as member INDEX with edit number K (from 1), and reads in a page the
// newest edit number of every editor. `editors` of the six members edit; the others only watch. `draft` takes the local
// recovery draft that the application offers after a page reload, and `holds` tells whether content has an edit.
// `sent` lists the edit numbers of member INDEX in the body of a write, and `kept` tells whether a draft has an edit or,
// where edits replace each other, a newer one.
// The editors look for a draft for up to 120 s while the service is away.
const draftSearch = 125_000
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
    async edit(page, index, k) {
      // The offer of a draft can come late, when the member has already continued. Its Cancel keeps the draft.
      const late = page.getByRole('dialog').filter({hasText: 'Recover unsent edits?'})
      if (await late.isVisible()) await late.getByRole('button', {name: 'Cancel', exact: true}).click()
      // By position: an edit at the start of a paragraph divides its section name.
      const paragraph = page.locator('.fp-documents-host .fp-editor p').nth(index * 80 + k % 80)
      await paragraph.click({position: {x: 18, y: 10}})
      await page.keyboard.press('End')
      // No hyphen: a line could end there, and a later edit at that line's end would divide the marker.
      const marker = `edit${index}x${k};`
      await page.keyboard.insertText(` ${marker} `)
      const typed = await paragraph.textContent()
      if (!typed.includes(marker)) throw new Error('the editor did not take the text')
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
    holds: (content, index, k) => content.includes(`edit${index}x${k};`),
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
    async edit(page, index, k) {
      const grid = await page.getByTestId('grid-canvas').boundingBox()
      const enter = async (row, value) => {
        await page.mouse.click(grid.x + 46 + 100 * index + 50, grid.y + 24 + 21 * (row - 1) + 10)
        await page.keyboard.type(value)
        await page.keyboard.press('Enter')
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
    content: async (api, id) => JSON.stringify((await api('GET', 'spreadsheets', '/workbooks?id=' + id)).content),
    holds(content, index, k) {
      const cell = (row, column) => JSON.parse(content).sheets[0].cells.find(([r, c]) => r === row && c === column)?.[2]
      return cell(2 + k % 20, index)?.f === `J${k + 1}*${k}` && Math.floor((cell(1, index)?.v ?? -1) / 100 ** index) === k % 100
    },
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
      const {content} = await api('GET', 'spreadsheets', '/workbooks?id=' + id)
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
    async edit(page, index, k) {
      const object = page.getByTestId('slide-host').locator(`[data-eid="object-${index}-0"]`).first()
      await object.dblclick()
      await page.locator('[contenteditable="true"]').first().waitFor()
      await page.keyboard.press('Control+A')
      await page.keyboard.insertText(`edit-${index}-${k};`)
      await page.keyboard.press('Escape')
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
    holds: (content, index, k) => content.includes(`edit-${index}-${k};`),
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

async function sustain(name, adapter, seconds, restart) {
  const browser = await chromium.launch({args: ['--no-sandbox', '--disable-dev-shm-usage']})
  const events = []
  const log = text => { events.push(`${new Date().toISOString()} ${text}`) }
  // The first successful write that carried each edit, and every change of each member's save status.
  const acknowledged = {}
  const saveStates = Array.from({length: 6}, () => [])
  const drafts = Array.from({length: 6}, () => [])
  try {
    const people = (await accounts()).slice(0, 6)
    const contexts = await Promise.all(people.map(person => newContext(browser, person)))
    await Promise.all(contexts.map(context => context.addInitScript(watchDrafts)))
    const pages = await Promise.all(contexts.map(context => context.newPage()))
    pages.forEach((page, index) => {
      page.setDefaultTimeout(30000)
      page.on('console', message => { if (message.text().startsWith('fp-draft ')) drafts[index].push([Date.now(), message.text().slice(9)]) })
      page.on('pageerror', error => log(`member ${index} page error: ${error.message}`))
      page.on('response', response => {
        if (response.status() >= 400 && response.url().includes('org.fuzzypeanut.' + adapter.plugin)) {
          log(`member ${index} HTTP ${response.status()} ${response.request().method()} ${new URL(response.url()).pathname.split('.').at(-1)}`)
        } else if (response.status() < 300 && response.request().method() !== 'GET' && response.url().includes('/plugins/org.fuzzypeanut.' + adapter.plugin)) {
          const written = adapter.sent(response.request().postData() ?? '', index)
          if (written.length) void response.json().catch(() => ({})).then(({accepted, revision}) => {
            if (accepted === false) return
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
    const shown = page => page.evaluate(() => performance.timeOrigin)
    const resume = async index => {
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
          const saved = mine.findLast(edit => adapter.holds(content, index, edit.k))?.k ?? 0
          const rest = mine.filter(edit => edit.k > saved)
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
        for (let wait = (await unsaved()).length ? draftSearch : 2000; ; wait = 2000) {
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
          await adapter.edit(page, index, edit.k)
          Object.assign(edit, {at: performance.now(), clock: Date.now(), kind: 'recovered', divided: false, origin, seen: {}})
        }
      } catch (error) {
        log(`member ${index} resume: ${error.message.split('\n')[0]}`)
        interrupted[index] = true
        await page.keyboard.press('Escape').catch(() => {})
        throw error
      }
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
        const newest = await adapter.read(page, index, seen[index]).catch(error => { log(`member ${index} read: ${error.message.split('\n')[0]}`); return null })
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
    // When each member's route was away, up to the first edits that they saw again.
    const away = pages.map(() => null)
    const watchersOf = edit => pages.map((_, index) => index).filter(index => index !== edit.index && (name !== 'Spreadsheets' || index >= 5))
    const visible = edit => watchersOf(edit).every(index => edit.seen[index] !== undefined)
    const type = async (index, kind) => {
      const k = counts[index] + 1
      const page = pages[index]
      const before = await shown(page)
      // The page was replaced since the member last looked: first the draft, then the next edit.
      if (interrupted[index]) throw new Error('the page reloaded before the edit')
      await adapter.edit(page, index, k)
      counts[index] = k
      const edit = {index, k, at: performance.now(), clock: Date.now(), kind, origin: before, seen: {}}
      // A reload in the middle of the keystrokes: the application never had the whole edit.
      edit.divided = await shown(page).then(after => after !== before, () => true)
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
              await sleep(8000)
            } finally { await page.unroute(route) }
            reconnected = true
            const back = performance.now()
            // No further typing: the application itself must deliver the edit made while disconnected.
            await eventually(async () => { await resume(index); return visible(edit) }, `delivery of ${name} editor ${index}'s disconnected edit`, 45000)
              .then(() => recoveries.push(Math.round(performance.now() - back)), error => log('RECOVERY ' + error.message))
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
      undelivered: undelivered.length, missing: missing.length, repeated, reloads: reloads.length, recovered: recovered.length, divided: divided.length, lost: lost.length, vanished: vanished.length, restored: adapter.restored, heapMiB: Math.round(heap.usedSize / 1048576), trouble, statuses}
    measure(`${name} ${JSON.stringify(result)}`)
    await writeFile(`/evidence/office-${name.toLowerCase()}.json`, JSON.stringify({result, undelivered, missing, recovered, divided, lost, vanished, events, saveStates, drafts, acknowledged,
      edits: edits.map(({seen, ...edit}) => ({...edit, at: undefined, seen}))}, null, 1))
    for (const [index, page] of pages.entries()) if (index === 0 || undelivered.length) await page.screenshot({path: `/evidence/office-${name.toLowerCase()}-${index}.png`}).catch(() => {})
    const problems = [...missing.slice(0, 5).map(item => 'not stored: ' + item), ...undelivered.slice(0, 5).map(item => 'not shown: ' + item)]
    if (adapter.reverted) problems.push(adapter.reverted)
    if (lost.length) problems.push(`lost at a page reload: ${lost.join(', ')}`)
    if (vanished.length) problems.push(`acknowledged by the server and gone at a page reload: ${vanished.join(', ')}`)
    if (repeated) problems.push(`${repeated} repeated edits`)
    if (recoveries.length !== adapter.editors) problems.push(`${adapter.editors - recoveries.length} disconnected edits needed more input or were lost`)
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

await {accounts: createAccounts, caldav, office, reopen}[phase]()
