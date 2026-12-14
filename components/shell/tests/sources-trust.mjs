// PRD 0031 increment 5: source and publisher-trust administration in the administrative Shell against real
// Identity, Authorization, Registry and Audit (run-browser.sh with FP_TEST_ADMIN_SHELL=1 FP_TEST_SOURCE_TRUST=1).
import assert from 'node:assert/strict'
import {createHash, createHmac, generateKeyPairSync, randomBytes} from 'node:crypto'
import {readFile} from 'node:fs/promises'
import {chromium} from 'playwright-core'

const origin = 'https://localhost:8446'
const credentials = JSON.parse(await readFile('/fixture-ready/credentials.json', 'utf8'))
function totp() {
  const time = Buffer.alloc(8)
  time.writeBigUInt64BE(BigInt(Math.floor(Date.now() / 30_000)))
  const hmac = createHmac('sha1', Buffer.from(credentials.seed, 'hex')).update(time).digest()
  return String((hmac.readUInt32BE(hmac.at(-1) & 15) & 0x7fffffff) % 1_000_000).padStart(6, '0')
}
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex')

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
  const nav = page.getByRole('navigation', {name:'Workspace'})
  await nav.getByRole('combobox', {name:'Organization'}).selectOption('org-household')

  // Add a source with the fingerprint of its index key, from the keyboard.
  await nav.getByRole('button', {name:'Sources', exact:true}).click()
  await page.getByRole('heading', {name:'Configured sources'}).waitFor()
  const indexKey = randomBytes(32)
  const indexFingerprint = sha256(indexKey)
  await page.getByLabel('Source name').fill('household-mirror')
  await page.getByLabel('Source address').fill('https://apps.example.org/stable/')
  await page.getByLabel('Index key fingerprint (SHA-256)').fill(indexFingerprint)
  await page.keyboard.press('Enter')
  const sourceDialog = page.getByRole('dialog', {name:'Add source'})
  await sourceDialog.getByText(indexFingerprint, {exact:true}).waitFor()
  await sourceDialog.getByRole('button', {name:'Confirm source change'}).focus()
  await page.keyboard.press('Enter')
  await page.getByRole('status').filter({hasText:'Added source household-mirror.'}).waitFor()
  const sources = page.getByRole('table', {name:'Configured sources'})
  const sourceRow = sources.getByRole('row').filter({hasText:'household-mirror'})
  await sourceRow.getByText(indexFingerprint, {exact:true}).waitFor()
  await sourceRow.getByText('https://apps.example.org/stable/').waitFor()
  assert.equal(await page.evaluate(() => document.activeElement?.id), 'sources-heading')
  console.log('PASS a source was added from the keyboard and its index key fingerprint is shown')
  // Adding the source requested its first refresh, which the fetcher performs; another request within the limit is
  // answered without queueing a second one.
  await sourceRow.getByText(/Refresh requested|Refreshing|Refreshed|Last refresh refused/).waitFor()
  await sourceRow.getByRole('button', {name:'Refresh source household-mirror'}).click()
  await page.getByRole('status').filter({hasText:'A refresh of household-mirror was requested recently.'}).waitFor()
  console.log('PASS adding a source requested its index refresh, and Refresh shows the hourly limit')

  // Trust a publisher for one namespace: the full-trust warning must be acknowledged first.
  await nav.getByRole('button', {name:'Publishers', exact:true}).click()
  const publishers = page.getByRole('table', {name:'Trusted publisher keys'})
  await publishers.getByRole('row').filter({hasText:'org.fuzzypeanut'}).getByText(/^[0-9a-f]{64}$/).waitFor()
  const {publicKey} = generateKeyPairSync('ed25519')
  const raw = Buffer.from(publicKey.export({format:'jwk'}).x, 'base64url')
  const publisherKey = raw.toString('base64url')
  const publisherFingerprint = sha256(raw)
  await page.getByLabel('Key ID').fill('net.example.release')
  await page.getByLabel('Publisher', {exact:true}).fill('net.example')
  await page.getByLabel('Namespace').fill('net.example')
  await page.getByLabel('Public key (Ed25519, base64url)').fill(publisherKey)
  await page.getByLabel('Key fingerprint (SHA-256)').fill(publisherFingerprint)
  await page.getByRole('button', {name:'Review publisher'}).click()
  const trustDialog = page.getByRole('dialog', {name:'Trust publisher'})
  const warning = trustDialog.getByRole('note', {name:'Full trust warning'})
  await warning.getByText('Plugins from this publisher are fully trusted').waitFor()
  await trustDialog.getByText(publisherFingerprint, {exact:true}).waitFor()
  const trust = trustDialog.getByRole('button', {name:'Trust publisher'})
  assert.equal(await trust.isDisabled(), true, 'trust needs the full-trust acknowledgement')
  await trustDialog.getByRole('checkbox').focus()
  await page.keyboard.press('Space')
  assert.equal(await trust.isEnabled(), true)
  await trust.click()
  await page.getByRole('status').filter({hasText:'Trusted net.example for net.example.'}).waitFor()
  const publisherRow = publishers.getByRole('row').filter({hasText:'net.example.release'})
  await publisherRow.getByText(publisherFingerprint, {exact:true}).waitFor()
  await publisherRow.getByRole('cell', {name:'Trusted', exact:true}).waitFor()
  console.log('PASS a publisher was trusted for one namespace after the full-trust warning and its fingerprint is shown')

  // Revoke it (ADR 008).
  await publisherRow.getByRole('button', {name:'Revoke key net.example.release'}).click()
  const revokeDialog = page.getByRole('dialog', {name:'Revoke publisher key'})
  await revokeDialog.getByText(publisherFingerprint, {exact:true}).waitFor()
  await revokeDialog.getByRole('checkbox').check()
  await revokeDialog.getByRole('button', {name:'Revoke key'}).click()
  await page.getByRole('status').filter({hasText:'Revoked key net.example.release.'}).waitFor()
  await publisherRow.getByRole('cell', {name:'Revoked', exact:true}).waitFor()
  assert.equal(await publisherRow.getByRole('button', {name:'Revoke key net.example.release'}).count(), 0)
  console.log('PASS the trusted publisher key was revoked')

  // Each change reaches the organization's Audit ledger, which the Registry delivers asynchronously.
  await nav.getByRole('button', {name:'Audit', exact:true}).click()
  for (const [action, target] of [['fp.registry.source.add', `household-mirror:${indexFingerprint}`],
    ['fp.registry.publisher.trust', publisherFingerprint], ['fp.registry.publisher.revoke', publisherFingerprint]]) {
    const records = page.getByRole('table', {name:'Organization security events'})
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
  console.log('PASS the source, trust and revocation changes are in the organization Audit ledger')

  // An administrator without platform.sources.manage is refused: org-work grants it to no one.
  await nav.getByRole('combobox', {name:'Organization'}).selectOption('org-work')
  await nav.getByRole('button', {name:'Sources', exact:true}).click()
  await page.getByRole('alert').filter({hasText:'You do not have permission to manage sources.'}).waitFor()
  await nav.getByRole('button', {name:'Publishers', exact:true}).click()
  await page.getByRole('alert').filter({hasText:'You do not have permission to manage publisher trust.'}).waitFor()
  const refused = await page.evaluate(async ({fingerprint, key}) => {
    const write = (path, method, body) => fetch(path, {method, headers:{'X-FP-Organization':'org-work', 'If-Match':'"0"',
      'Idempotency-Key':crypto.randomUUID(), 'Content-Type':'application/json'}, body:JSON.stringify(body)})
    return [
      (await fetch('/api/v1/admin/sources', {headers:{'X-FP-Organization':'org-work'}})).status,
      (await write('/api/v1/admin/sources', 'PUT', {operation:'add', name:'work-mirror',
        url:'https://work.example.org/', fingerprint})).status,
      (await write('/api/v1/admin/publishers', 'PUT', {operation:'trust', keyId:'net.work.release', publisher:'net.work',
        namespace:'net.work', publicKey:key, fingerprint})).status,
    ]
  }, {fingerprint:indexFingerprint, key:publisherKey})
  assert.deepEqual(refused, [403, 403, 403])
  console.log('PASS an administrator without platform.sources.manage is refused in the Shell and at the API')
  assert.deepEqual(errors, [])
} finally { await browser.close() }
