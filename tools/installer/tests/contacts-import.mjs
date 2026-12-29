// PRD 0055 on an installation: a direct import into Contacts through the real Shell and Gateway, from the synthetic
// CardDAV server contacts-import-source.py. Run by contacts-migration-update.sh with the session of suite-browser.mjs
// signin. Phases:
//   absent    a Contacts release without approved import inputs offers no direct import
//   refused   the inputs are approved, but no source: Contacts refuses the address
//   closed    the source is approved, but its network is closed: connecting fails. Contacts imported before are kept
//   import    the network is open: refused password, preview, import, and a repeated import that adds nothing
//   failures  after import: addresses that are not approved, a second member, a source that breaks off, sends part of
//             a page or withdraws the password, and a restart of Contacts during a read (the caller restarts it when
//             /state/restart-contacts appears). Afterwards a repeat completes the import without duplicates
// Except in import and failures, the source must not receive a request.
import assert from 'node:assert/strict'
import {createHmac, randomBytes, randomUUID} from 'node:crypto'
import {readFile, writeFile} from 'node:fs/promises'
import {chromium} from 'playwright-core'

const origin = process.env.FP_APP_ORIGIN
const admin = process.env.FP_ADMIN_ORIGIN
const organization = process.env.FP_ORGANIZATION
const phase = process.argv[2]
const source = 'https://dav.example.test:9456'
const password = 'fixture-secret-password'
const requests = async () => (await readFile('/state/import-source/requests', 'utf8').catch(() => '')).split('\n').filter(Boolean)
const pass = text => console.log('PASS PRD 0055: ' + text)
const before = await requests()
const browser = await chromium.launch({args: ['--no-sandbox']})
try {
  const context = await browser.newContext({ignoreHTTPSErrors: true, viewport: {width: 1440, height: 900},
    reducedMotion: 'reduce', storageState: '/state/session.json'})
  context.setDefaultTimeout(30000)
  const sender = client => (method, path, data) => client.request.fetch(`${origin}/api/v1/plugins/org.fuzzypeanut.contacts${path}`, {method, data,
    headers: {'X-FP-Organization': organization, Origin: origin, ...(method === 'GET' ? {} : {'Idempotency-Key': randomUUID()})}})
  const send = sender(context)
  const call = async (method, path, data, status = 200) => {
    const response = await send(method, path, data)
    assert.equal(response.status(), status, `${method} ${path}: ${await response.text()}`)
    return response.json()
  }
  // The change of a source or of the access restarts Contacts. The Gateway refuses it until its route is active again.
  const ready = async () => {
    const until = Date.now() + 60000
    while (!(await send('GET', '/books')).ok()) {
      assert.ok(Date.now() < until, 'Contacts did not answer within a minute')
      await new Promise(resolve => setTimeout(resolve, 1000))
    }
  }
  const ask = async (client, body) => {
    const response = await client('POST', '/import-source', body)
    const answer = await response.json().catch(() => ({}))
    return response.status() === 200 ? answer : [response.status(), answer.code]
  }
  const login = {operation: 'connect', url: source, username: 'source-user', password}
  const connect = async () => {
    const answer = await ask(send, login)
    return Array.isArray(answer) ? answer : [200, undefined]
  }
  const saved = async () => JSON.parse(await readFile('/state/import-book', 'utf8').catch(() => 'null'))
  const contacts = async book => {
    const items = (await call('GET', `/contacts?book=${book}`)).items
    return Promise.all(items.sort((a, b) => a.name.localeCompare(b.name)).map(item => call('GET', `/contacts?id=${item.id}&book=${book}`)))
  }
  const imported = async book => {
    const found = await contacts(book)
    // Contacts keeps an address with a type (the source has TYPE=HOME) under its label.
    assert.deepEqual(found.map(({name, profile, groups}) => ({name, emails: profile.emails, groups: [...groups].sort()})), [
      {name: 'Import One', emails: [{label: 'home', value: 'one@import.invalid'}], groups: ['Family']},
      {name: 'Import Two', emails: [{label: 'home', value: 'two@import.invalid'}], groups: ['Chess club', 'Family']}])
    // Direct imports leave photographs out (the migration guide of Contacts).
    for (const contact of found) assert.ok(!contact.profile.photo, 'a direct import stored a photograph')
  }

  const page = await context.newPage()
  const failures = []
  page.on('pageerror', error => failures.push(error.message))
  const dialog = page.getByRole('dialog', {name: 'Import or export contacts'})
  const button = name => dialog.getByRole('button', {name, exact: true})
  const open = async () => {
    await page.goto(`${origin}/apps/${encodeURIComponent(organization)}/org.fuzzypeanut.contacts`)
    await page.getByText('Manage Contacts', {exact: true}).click()
    await page.getByRole('button', {name: 'Import or export', exact: true}).click()
    await dialog.getByLabel('Import source').waitFor()
  }
  const offered = async () => dialog.getByLabel('Import source').locator('option').evaluateAll(options =>
    options.map(option => option.value).filter(value => value.startsWith('direct-')))

  // A second account in the `members` group, signed in to the workspace Shell.
  const secondMember = async () => {
    const code = (key, step) => {
      const bits = [...key.toUpperCase().replace(/[^A-Z2-7]/g, '')].map(letter =>
        'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'.indexOf(letter).toString(2).padStart(5, '0')).join('')
      const counter = Buffer.alloc(8)
      counter.writeBigUInt64BE(BigInt(step))
      const hash = createHmac('sha1', Buffer.from(bits.match(/.{8}/g).map(byte => parseInt(byte, 2)))).update(counter).digest()
      return String((hash.readUInt32BE(hash[19] & 15) & 0x7fffffff) % 1_000_000).padStart(6, '0')
    }
    // Each code is accepted once, so every use waits for the next interval.
    const freshCode = async key => {
      await new Promise(resolve => setTimeout(resolve, 30500 - Date.now() % 30000))
      return code(key, Math.floor(Date.now() / 30000))
    }
    const administrator = JSON.parse(await readFile('/state/account.json', 'utf8'))
    const shell = await browser.newContext({ignoreHTTPSErrors: true})
    const client = await browser.newContext({ignoreHTTPSErrors: true})
    const request = async (from, method, path, data, extra = {}) => {
      const response = await from.request.fetch(admin + path, {method, data,
        headers: {Origin: admin, ...(method === 'GET' ? {} : {'Idempotency-Key': randomUUID()}), ...extra}})
      assert.ok(response.ok(), `${method} ${path}: ${response.status()} ${await response.text()}`)
      return response.status() === 204 ? null : response.json()
    }
    const scope = {'X-FP-Organization': organization}
    await request(shell, 'POST', '/api/v1/auth/local/login',
      {login: administrator.login, password: administrator.password, code: await freshCode(administrator.key)})
    const {accountId} = await request(shell, 'POST', '/api/v1/admin/accounts', {displayName: 'Import Bystander'})
    const token = randomBytes(32).toString('base64url')
    await request(shell, 'POST', '/api/v1/admin/accounts/invitations', {accountId, token})
    const addition = '/api/v1/admin/organization-members/addition'
    const joined = await request(shell, 'GET', addition, undefined, scope)
    await request(shell, 'POST', addition, {memberId: accountId}, {...scope, 'If-Match': `"${joined.revision}"`})
    const groups = await request(shell, 'GET', '/api/v1/admin/groups', undefined, scope)
    await request(shell, 'PUT', '/api/v1/admin/groups', {groupId: 'members', memberId: accountId, assigned: true},
      {...scope, 'If-Match': `"${groups.revision}"`})
    const {seed, setupToken} = await request(client, 'POST', '/api/v1/auth/local/enrollment/setup', {token})
    const account = {login: 'import-' + accountId.slice(0, 8), password: 'Import bystander ' + randomUUID()}
    await request(client, 'POST', '/api/v1/auth/local/enrollment/finish', {token, setupToken, ...account, code: await freshCode(seed)})
    const signedIn = await client.request.post(origin + '/api/v1/auth/local/login',
      {headers: {Origin: origin}, data: {...account, code: await freshCode(seed)}})
    assert.equal(signedIn.status(), 200, await signedIn.text())
    return client
  }

  await ready()
  if (phase === 'absent') {
    const response = await send('GET', '/import-source')
    if (response.ok()) assert.deepEqual(await response.json(), {google: false, microsoft: false, carddav: []})
    await open()
    await page.waitForLoadState('networkidle')
    assert.deepEqual(await offered(), [])
    assert.notEqual((await connect())[0], 200)
    pass('without approved inputs Contacts offers no direct import and connects to no source')
  } else if (phase === 'refused') {
    assert.deepEqual(await call('GET', '/import-source'), {google: false, microsoft: false, carddav: []})
    assert.deepEqual(await connect(), [403, 'IMPORT_DESTINATION_DENIED'])
    pass('with approved inputs but no approved source Contacts refused to connect')
  } else if (phase === 'closed') {
    assert.deepEqual((await call('GET', '/import-source')).carddav, [source])
    assert.deepEqual(await connect(), [502, 'IMPORT_SOURCE_FAILED'])
    const book = await saved()
    if (book) await imported(book)
    pass('with its network closed Contacts could not reach the approved source' + (book ? ', and kept the contacts imported before' : ''))
  } else if (phase === 'failures') {
    const denied = [403, 'IMPORT_DESTINATION_DENIED']
    const expired = [409, 'IMPORT_SOURCE_EXPIRED']
    for (const url of ['https://dav.example.test:9457', 'https://other.example.test:9456', 'https://dav.example.test']) {
      assert.deepEqual(await ask(send, {...login, url}), denied, url)
    }
    assert.deepEqual((await requests()).slice(before.length), [], 'an address that is not approved received a request')
    pass('with the network open Contacts refused every address that is not approved, and none received a request')

    const behave = mode => writeFile('/state/import-source/mode', mode)
    const linked = async () => {
      const answer = await ask(send, login)
      assert.equal(answer.folders?.length, 1, JSON.stringify(answer))
      return {operation: 'read', connection: answer.connection, folder: answer.folders[0].id, page: 0}
    }
    const earlier = await saved()
    const {id: book} = await call('POST', '/books', {name: 'Interrupted import', access: 'private'}, 201)
    const names = async () => (await call('GET', `/contacts?book=${book}`)).items.map(item => item.name).sort()
    // What the dialog does with a loaded page: preview, then confirm.
    const bringIn = async page => {
      const path = `/import?format=vcard&book=${book}`
      const batch = {text: page.contacts.map(contact => contact.text).join(''), skip_duplicates: true}
      const {confirmation} = await call('POST', path, batch)
      return (await call('POST', path, {...batch, confirmation})).affected
    }

    let read = await linked()
    const member = await secondMember()
    const memberSend = sender(member)
    assert.deepEqual(await ask(memberSend, read), expired)
    assert.deepEqual(await ask(memberSend, {operation: 'close', connection: read.connection}), expired)
    const visible = await (await memberSend('GET', '/books')).json()
    assert.ok(Array.isArray(visible.items) && !visible.items.some(item => [book, earlier].includes(item.id)), 'a private book is listed')
    for (const id of [book, earlier]) assert.ok([403, 404].includes((await memberSend('GET', `/contacts?book=${id}`)).status()))
    pass('a second member can neither use nor close the connection, and sees neither private address book')

    await behave('partial')
    const part = await ask(send, read)
    assert.deepEqual([part.contacts?.length, part.skipped], [1, ['two.vcf']], JSON.stringify(part))
    assert.equal(await bringIn(part), 1)
    assert.deepEqual(await names(), ['Import One'])
    // The answer to a page that breaks off carries no contact, so there is nothing to import, and the book stays as it is.
    await behave('broken')
    const broken = await send('POST', '/import-source', read)
    const rest = await broken.json()
    assert.deepEqual([broken.status(), rest.code, rest.contacts], [502, 'IMPORT_SOURCE_FAILED', undefined])
    const nothing = await send('POST', `/import?format=vcard&book=${book}`, {text: '', skip_duplicates: true})
    assert.ok(nothing.status() >= 400 && nothing.status() < 500, `an import without a contact answered ${nothing.status()}`)
    assert.deepEqual(await names(), ['Import One'])
    pass('a card the source left out is named, and a page that breaks off brings nothing to import')

    await behave('withdrawn')
    assert.deepEqual(await ask(send, read), [409, 'IMPORT_SOURCE_REFUSED'])
    await behave('')
    assert.deepEqual(await ask(send, read), expired)
    pass('a password withdrawn at the source ends the connection')

    read = await linked()
    await behave('hang')
    const waiting = (await requests()).length
    const interrupted = ask(send, read).catch(error => [0, error.message])
    for (const until = Date.now() + 10000; !(await requests()).slice(waiting).some(line => line.startsWith('REPORT '));) {
      assert.ok(Date.now() < until, 'the read never reached the source')
      await new Promise(resolve => setTimeout(resolve, 100))
    }
    await writeFile('/state/restart-contacts', '')
    assert.ok(Array.isArray(await interrupted), 'the read survived a restart of Contacts')
    for (const until = Date.now() + 120000; await readFile('/state/restart-contacts').then(() => true, () => false);) {
      assert.ok(Date.now() < until, 'Contacts was not restarted')
      await new Promise(resolve => setTimeout(resolve, 500))
    }
    await behave('')
    await ready()
    assert.deepEqual(await ask(send, read), expired)
    assert.deepEqual(await names(), ['Import One'])
    for (const expected of [1, 0]) {
      assert.equal(await bringIn(await ask(send, await linked())), expected)
      assert.deepEqual(await names(), ['Import One', 'Import Two'])
    }
    pass('a restart of Contacts during a read ended the connection, and repeating the import completed it without duplicates')
    const received = (await requests()).slice(before.length)
    assert.deepEqual(received.filter(line => !/^(PROPFIND|REPORT) /.test(line)), [], 'Contacts did more than read')
  } else {
    assert.equal(phase, 'import')
    const {id: book} = await call('POST', '/books', {name: 'Direct import', access: 'private'}, 201)
    const start = async secret => {
      await dialog.getByLabel('Server address').fill(source + '/')
      await dialog.getByLabel('Source user name').fill('source-user')
      await dialog.getByLabel('Source password').fill(secret)
      await button('Connect').click()
    }
    const review = async () => {
      await dialog.getByLabel('Source address book').selectOption({label: 'Family book'})
      await button('Load contacts').click()
      await dialog.getByLabel(/Import One/).waitFor()
      await dialog.getByLabel(/Import Two/).waitFor()
      await button('Preview import').click()
      await dialog.getByText('Review 2 contact(s) before importing.').waitFor()
    }
    const choose = async () => {
      await open()
      await dialog.getByLabel('Import source').selectOption('direct-carddav')
      await dialog.getByLabel('Destination address book').selectOption(book)
    }
    await choose()
    await start('wrong')
    await dialog.getByText('The source refused access. Check your account and permission, then connect again.').waitFor()
    await start(password)
    await review()
    await page.screenshot({path: '/evidence/contacts-import-preview.png'})
    assert.deepEqual(await contacts(book), [], 'the preview wrote contacts')
    await button('Import contacts').click()
    await dialog.getByText('2 contact(s) imported from this page.').waitFor()
    await imported(book)
    await choose()
    await start(password)
    await review()
    await button('Import contacts').click()
    await dialog.getByText('0 contact(s) imported from this page.').waitFor()
    await imported(book)
    const received = (await requests()).slice(before.length)
    assert.ok(received.some(line => line === 'REPORT /dav/books/family/'), 'the source never served a card')
    assert.deepEqual(received.filter(line => !/^(PROPFIND|REPORT) /.test(line)), [], 'Contacts did more than read')
    await writeFile('/state/import-book', JSON.stringify(book))
    pass('Contacts previewed and imported an address book with its groups from the approved CardDAV source, '
      + 'added nothing when it was repeated, and only read the source')
  }
  if (!['import', 'failures'].includes(phase)) assert.deepEqual((await requests()).slice(before.length), [], 'the source received a request')
  assert.deepEqual(failures, [])
} catch (error) {
  await browser.contexts()[0]?.pages()[0]?.screenshot({path: `/evidence/contacts-import-${phase}-failure.png`}).catch(() => {})
  throw error
} finally { await browser.close() }
