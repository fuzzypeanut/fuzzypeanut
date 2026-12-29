// PRD 0041. What a member meets when the identity provider is slow to confirm a sign-in, against real Dex, the OIDC
// adapter and Identity (run-browser.sh with FP_TEST_SLOW_PROVIDER=1 and the modes that link an account).
import assert from 'node:assert/strict'
import {createHmac} from 'node:crypto'
import {readFile, writeFile} from 'node:fs/promises'
import {chromium} from 'playwright-core'

const origin = 'https://localhost:8446'
const slow = 'Your identity provider took too long to answer. Nothing was changed. Try again.'
const credentials = JSON.parse(await readFile('/fixture-ready/credentials.json', 'utf8'))
function totp() {
  const time = Buffer.alloc(8)
  time.writeBigUInt64BE(BigInt(Math.floor(Date.now() / 30_000)))
  const hmac = createHmac('sha1', Buffer.from(credentials.seed, 'hex')).update(time).digest()
  return String((hmac.readUInt32BE(hmac.at(-1) & 15) & 0x7fffffff) % 1_000_000).padStart(6, '0')
}
const delay = seconds => writeFile('/fixture-ready/provider-delay', String(seconds))

const browser = await chromium.launch({args:['--no-sandbox']})
let page
try {
  const context = await browser.newContext({ignoreHTTPSErrors:true, viewport:{width:1280, height:900}})
  page = await context.newPage()
  const failures = []
  page.on('pageerror', error => failures.push(error.message))
  const actor = async () => {
    const reply = await context.request.get(origin + '/api/v1/session')
    return reply.status() === 200 ? (await reply.json()).actorId : null
  }
  // Signs in at Dex and waits for the page to say TEXT. Answers how long the return to FuzzyPeanut took.
  async function atProvider(text) {
    await page.waitForURL(url => url.origin === 'https://fp-client:5556' && url.pathname.startsWith('/dex/auth/local'))
    await page.locator('input[name=login]').fill('admin@example.com')
    await page.locator('input[name=password]').fill('password')
    const began = Date.now()
    await page.locator('button[type=submit]').click()
    await page.waitForURL(url => url.origin === origin, {waitUntil:'load'})
    const took = Date.now() - began
    await context.clearCookies({domain:'fp-client'})
    try { await text().waitFor({timeout:10_000}) }
    catch (error) {
      const body = (await page.locator('body').innerText()).slice(0, 400)
      throw new Error(`after ${took} ms at ${new URL(page.url()).pathname} the page says: "${body}"`, {cause:error})
    }
    return took
  }
  const says = text => () => page.getByText(text, {exact:true})
  const account = page.getByRole('navigation', {name:'Workspace'}).getByRole('button', {name:'Account', exact:true})
  async function link(text) {
    await account.click()
    await page.getByRole('button', {name:'Link an identity provider', exact:true}).click()
    await page.getByRole('button', {name:'Continue to identity provider'}).click()
    return atProvider(says(text))
  }
  async function signIn(text) {
    await page.getByRole('button', {name:/^Sign in with (your identity provider|fixture-oidc)$/}).click()
    return atProvider(text)
  }

  await page.goto(origin)
  if (Date.now() % 30_000 > 27_000) await new Promise(resolve => setTimeout(resolve, 3100))
  await page.getByLabel('Sign-in name').fill(credentials.login)
  await page.getByLabel('Password', {exact:true}).fill(credentials.password)
  await page.getByLabel('Verification code').fill(totp())
  await page.getByRole('button', {name:'Sign in', exact:true}).click()
  await account.waitFor()
  const member = await actor()
  assert.ok(member)

  // Every case runs, so that one run shows what works and what does not.
  const broken = []
  async function check(name, test) {
    try { console.log(`PASS ${name} (${await test()} ms)`) }
    catch (error) {
      broken.push(name)
      console.log(`FAIL ${name}: ${error.message}`)
      await page.goto(origin)
    }
  }
  await delay(20)
  await check('linking at a provider that is too slow ends with a clear text, and the member stays signed in', async () => {
    const took = await link(slow)
    assert.equal(await actor(), member)
    assert.ok(took < 10_000, `it took ${took} ms`)
    return took
  })
  await delay(3)
  await check('linking at a provider that needs three seconds succeeds at the next try', () => link('Identity provider linked.'))
  await delay(0)
  if (broken.length) await check('linking without a delay succeeds', () => link('Identity provider linked.'))
  await page.getByRole('button', {name:'Sign out', exact:true}).click()
  await page.getByLabel('Sign-in name').waitFor()
  assert.equal(await actor(), null)
  await delay(20)
  await check('signing in at a provider that is too slow ends with a clear text and without a session', async () => {
    const took = await signIn(says(slow))
    assert.equal(await actor(), null)
    assert.ok(took < 10_000, `it took ${took} ms`)
    return took
  })
  await check('a reload during the wait says that the result is not known', async () => {
    await page.getByRole('button', {name:/^Sign in with (your identity provider|fixture-oidc)$/}).click()
    await page.waitForURL(url => url.origin === 'https://fp-client:5556' && url.pathname.startsWith('/dex/auth/local'))
    await page.locator('input[name=login]').fill('admin@example.com')
    await page.locator('input[name=password]').fill('password')
    const first = page.waitForRequest(request => request.url().startsWith(origin + '/api/v1/auth/oidc/callback?'))
    await page.locator('button[type=submit]').click({noWaitAfter:true})
    const callback = (await first).url()
    await new Promise(resolve => setTimeout(resolve, 1000))
    const began = Date.now()
    await page.goto(callback)
    await context.clearCookies({domain:'fp-client'})
    await page.getByText('No answer came in time, so the result is not known.', {exact:false}).waitFor({timeout:10_000})
    assert.equal(await actor(), null)
    return Date.now() - began
  })
  await delay(3)
  await check('signing in at a provider that needs three seconds succeeds at the next try', async () => {
    const took = await signIn(() => account)
    assert.equal(await actor(), member)
    return took
  })
  assert.deepEqual(failures, [])
  assert.deepEqual(broken, [])
} finally {
  await delay(0)
  await browser.close()
}
