// Complete-suite installation check through the real Shells with one synthetic administrator.
// Phases: enroll | signin | apps | seed | verify
//   enroll  native enrollment of the first administrator with the installer's one-time invitation
//   signin  password and authenticator sign-in to the workspace Shell
//   apps    every application mounts in the workspace and answers its live API through the Gateway
//   seed    synthetic records in Contacts and Files, recorded for later phases
//   verify  the seeded records are still present (after restart, reboot or restore)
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
  const api = async (method, plugin, path, data, expected = [200]) => {
    const headers = {'X-FP-Organization': organization, Origin: origin}
    if (method !== 'GET') headers['Idempotency-Key'] = randomUUID()
    const response = await context.request.fetch(`${origin}/api/v1/plugins/${plugin}${path}`, {method, data, headers})
    assert.ok(expected.includes(response.status()), `${method} ${plugin}${path}: ${response.status()} ${await response.text()}`)
    return response.status() === 204 ? null : response.json()
  }

  if (phase === 'enroll') {
    const login = 'suite-administrator'
    const password = 'Suite qualification ' + randomUUID()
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
    pass('the first administrator enrolled in the Administrative Shell with the installer invitation, a password and an authenticator')
  }
  if (fresh) {
    const account = JSON.parse(await readFile('/state/account.json', 'utf8'))
    const signedIn = await context.request.post(origin + '/api/v1/auth/local/login', {headers: {Origin: origin},
      data: {login: account.login, password: account.password, code: await freshCode(account.key)}})
    assert.equal(signedIn.status(), 200, await signedIn.text())
    await writeFile(session, JSON.stringify(await context.storageState()), {mode: 0o600})
    pass('signed in to the workspace Shell with password and a fresh authenticator code')
  } else if (phase === 'apps') {
    for (const [name, plugin, path] of apps) {
      await api('GET', plugin, path)
      const messages = []
      const record = message => messages.push(`${message.type()}: ${message.text()}`)
      const failed = request => messages.push(`request failed: ${request.url()} ${request.failure()?.errorText}`)
      tab.on('console', record)
      tab.on('requestfailed', failed)
      try {
        const ready = tab.waitForResponse(response => response.url().includes(`/api/v1/plugins/${plugin}/`) && response.ok(), {timeout: 60000})
        await tab.goto(`${origin}/apps/${encodeURIComponent(organization)}/${plugin}`)
        await ready
        await tab.locator('#content').waitFor()
      } catch (error) {
        await tab.screenshot({path: `/evidence/app-${plugin}-failure.png`})
        console.error(`${name} did not mount:\n${messages.join('\n')}`)
        throw error
      } finally {
        tab.off('console', record)
        tab.off('requestfailed', failed)
      }
      await tab.screenshot({path: `/evidence/app-${plugin}.png`})
      pass(`${name} mounted in the workspace and its live API answered through the Gateway`)
    }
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
