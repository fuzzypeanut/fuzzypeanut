// PRD 0055 on an installation: a direct import into Contacts through the real Shell and Gateway, from the synthetic
// CardDAV server contacts-import-source.py. Run by contacts-migration-update.sh with the session of suite-browser.mjs
// signin. Phases:
//   absent    a Contacts release without approved import inputs offers no direct import
//   refused   the inputs are approved, but no source: Contacts refuses the address
//   closed    the source is approved, but its network is closed: connecting fails. Contacts imported before are kept
//   import    the network is open: refused password, preview, import, and a repeated import that adds nothing
// Except in import, the source must not receive a request.
import assert from 'node:assert/strict'
import {randomUUID} from 'node:crypto'
import {readFile, writeFile} from 'node:fs/promises'
import {chromium} from 'playwright-core'

const origin = process.env.FP_APP_ORIGIN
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
  const send = (method, path, data) => context.request.fetch(`${origin}/api/v1/plugins/org.fuzzypeanut.contacts${path}`, {method, data,
    headers: {'X-FP-Organization': organization, Origin: origin, ...(method === 'GET' ? {} : {'Idempotency-Key': randomUUID()})}})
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
  const connect = async () => {
    const response = await send('POST', '/import-source', {operation: 'connect', url: source, username: 'source-user', password})
    return [response.status(), (await response.json().catch(() => ({}))).code]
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
    pass('Contacts previewed and imported an address book with its groups from the approved CardDAV source, left its '
      + 'photographs out, added nothing when it was repeated, and only read the source')
  }
  if (phase !== 'import') assert.deepEqual((await requests()).slice(before.length), [], 'the source received a request')
  assert.deepEqual(failures, [])
} catch (error) {
  await browser.contexts()[0]?.pages()[0]?.screenshot({path: `/evidence/contacts-import-${phase}-failure.png`}).catch(() => {})
  throw error
} finally { await browser.close() }
