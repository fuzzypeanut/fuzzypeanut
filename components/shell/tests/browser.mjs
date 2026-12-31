import assert from 'node:assert/strict'
import { createHmac, randomUUID } from 'node:crypto'
import { readFile, rm, writeFile } from 'node:fs/promises'
import { chromium } from 'playwright-core'
import { lifecycleState, watchLifecycle } from './lifecycle.mjs'

const origin = 'https://localhost:8446'
const credentials = JSON.parse(await readFile('/fixture-ready/credentials.json', 'utf8'))
function totp(seed = credentials.seed) {
  const time = Buffer.alloc(8)
  time.writeBigUInt64BE(BigInt(Math.floor(Date.now() / 30_000)))
  const hmac = createHmac('sha1', Buffer.from(seed, 'hex')).update(time).digest()
  return String((hmac.readUInt32BE(hmac.at(-1) & 15) & 0x7fffffff) % 1_000_000).padStart(6, '0')
}
function seedFromBase32(value) {
  let bits = 0, pending = 0
  const bytes = []
  for (const char of value) {
    pending = (pending << 5) | 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'.indexOf(char)
    bits += 5
    if (bits >= 8) {
      bits -= 8
      bytes.push((pending >> bits) & 255)
    }
  }
  return Buffer.from(bytes).toString('hex')
}
const browser = await chromium.launch({args:['--no-sandbox']})
// At narrow widths the workspace Shell keeps its navigation behind the menu disclosure, and choosing
// an item closes it again. Open it when it is closed. The administrative Shell and wide layouts
// have no visible disclosure, so this only waits for the navigation there.
async function showNavigation(target) {
  await target.locator('#workspace-navigation').waitFor({state:'attached'})
  const disclosure = target.getByRole('button', {name:'Show workspace navigation'})
  if (await disclosure.isVisible()) await disclosure.click()
  await target.getByRole('navigation', {name:'Workspace'}).waitFor()
}
// With one enabled provider the sign-in page offers a generic button; with several, one button per provider ID.
async function signInWithDex(page, provider='fixture-oidc', login='admin@example.com') {
  await page.getByRole('button', {name:new RegExp(`^Sign in with (your identity provider|${provider})$`)}).click()
  await authenticateDex(page, login)
}

async function authenticateDex(page, login='admin@example.com') {
  await page.waitForURL(url => url.origin === 'https://fp-client:5556' && url.pathname.startsWith('/dex/auth/local'))
  await page.locator('input[name=login]').fill(login)
  await page.locator('input[name=password]').fill('password')
  await page.locator('button[type=submit]').click()
}

// Without the query: the logs of CI are public.
const failedRequests = []
try {
  // The fixture CA is private and disposable. Every upstream authority uses strict TLS.
  const context = await browser.newContext({ignoreHTTPSErrors:true, viewport:{width:320, height:640}})
  context.on('requestfailed', request => failedRequests.push(
    `${new Date().toISOString()} ${request.method()} ${new URL(request.url()).pathname} ${request.failure()?.errorText}`))
  const page = await context.newPage()
  const errors = []
  page.on('pageerror', error => errors.push(error.message))
  page.on('response', response => {
    if (response.url().endsWith('/summary')) console.log('Fixture API response status', response.status())
  })
  page.on('requestfailed', request => {
    if (request.url().endsWith('/summary')) console.log('Fixture API request failed', request.failure()?.errorText)
  })
  const response = await page.goto(origin)
  assert.equal(response.status(), 200)
  assert.match(await response.headerValue('content-security-policy'), /frame-ancestors 'none'/)
  await page.getByRole('heading', {name:'Sign in', exact:true}).waitFor().catch(async error => {
    // Nobody has signed in yet, so the page holds nothing private.
    console.error('The first page shows:', JSON.stringify(await page.locator('body').innerText().catch(() => 'nothing')))
    throw error
  })
  await page.keyboard.press('Tab')
  assert.equal(await page.evaluate(() => document.activeElement?.textContent?.trim()), 'Skip to content')
  await page.getByLabel('Theme').selectOption('dark')
  assert.equal(await page.locator('html').getAttribute('data-theme'), 'dark')
  await page.reload()
  await page.getByLabel('Verification code').waitFor()
  assert.equal(await page.getByLabel('Theme').inputValue(), 'dark')
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
  await page.evaluate(() => document.documentElement.style.fontSize = '200%')
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
  await page.evaluate(() => document.documentElement.style.removeProperty('font-size'))
  await page.setViewportSize({width:768,height:900})
  await page.emulateMedia({forcedColors:'active',reducedMotion:'reduce'})
  assert.ok(await page.evaluate(() => matchMedia('(forced-colors: active)').matches &&
    matchMedia('(prefers-reduced-motion: reduce)').matches && document.documentElement.scrollWidth <= innerWidth))
  await page.emulateMedia({forcedColors:'none',reducedMotion:'no-preference'})
  await page.setViewportSize({width:320,height:640})

  if (credentials.bootstrapInvitation) {
    await page.getByRole('button',{name:'Use an enrollment invitation'}).click()
    await page.getByLabel('Invitation code',{exact:true}).fill(credentials.bootstrapInvitation)
    const setup = page.waitForResponse(response=>response.url().endsWith('/api/v1/auth/local/enrollment/setup'))
    await page.getByRole('button',{name:'Open invitation'}).click()
    const prepared = await setup
    assert.ok(prepared.request().postDataJSON().token===credentials.bootstrapInvitation,
      'Browser submitted a different invitation')
    if (prepared.status()!==200) {
      const retried = await context.request.post(origin+'/api/v1/auth/local/enrollment/setup',{
        headers:{Origin:origin},data:{token:credentials.bootstrapInvitation}
      })
      const result = await prepared.json()
      throw new Error(`Bootstrap setup returned ${prepared.status()} (${result.code}) and direct Gateway retry returned ${retried.status()}`)
    }
    await page.getByRole('img',{name:'Scan to set up your authenticator'}).waitFor()
    await page.getByText('Enter the setup key manually',{exact:true}).click()
    credentials.seed = seedFromBase32(await page.getByLabel('Authenticator setup key').inputValue())
    await page.getByLabel('Choose a sign-in name').fill(credentials.login)
    await page.getByLabel('Choose a password').fill(credentials.password)
    if (Date.now()%30_000>28_000) await new Promise(resolve=>setTimeout(resolve,2100))
    await page.getByLabel('Authenticator verification code').fill(totp())
    await page.getByRole('checkbox',{name:'I saved the recovery codes'}).check()
    const finish = page.waitForResponse(response=>response.url().endsWith('/api/v1/auth/local/enrollment/finish'))
    await page.getByRole('button',{name:'Finish enrollment'}).click()
    assert.equal((await finish).status(),200)
    await page.getByText('Enrollment complete.',{exact:false}).waitFor()
    assert.equal(await page.getByLabel('Authenticator setup key').count(),0)
    await page.getByRole('button',{name:'Return to sign in'}).click()
  }

  async function signIn(password) {
    await page.getByLabel('Sign-in name').fill(credentials.login)
    await page.getByLabel('Password', {exact:true}).fill(password)
    await page.getByLabel('Verification code').fill(totp())
    const pending = page.waitForResponse(response => response.url().endsWith('/api/v1/auth/local/login'), {timeout:6000})
    await page.getByRole('button', {name:'Sign in', exact:true}).click()
    return (await pending).status()
  }
  assert.equal(await signIn('incorrect-password'), 401)
  await page.getByRole('alert').filter({hasText:'Check your sign-in'}).waitFor()
  // The provider can have spent the code before it stopped answering.
  await page.route(/\/api\/v1\/auth\/local\/(login|recover)$/, route => route.fulfill({status:503}))
  assert.equal(await signIn(credentials.password), 503)
  await page.getByRole('alert').getByText('Sign-in is temporarily unavailable. Wait for a new verification code, then try again.', {exact:true}).waitFor()
  await page.getByRole('button', {name:'Use a recovery code'}).click()
  await page.getByLabel('Password', {exact:true}).fill(credentials.password)
  await page.getByLabel('Recovery code').fill('A'.repeat(43))
  await page.getByRole('button', {name:'Sign in', exact:true}).click()
  await page.getByRole('alert').getByText('Sign-in is temporarily unavailable. This recovery code may be used up. Try another one.', {exact:true}).waitFor()
  await page.unrouteAll({behavior:'wait'})
  await page.getByRole('button', {name:'Use a verification code'}).click()
  console.log('PASS a sign-in without an answer says to use another code')
  const protectedRoles = process.env.FP_TEST_PROTECTED_ROLES === '1'
  if (Date.now() % 30_000 > 28_000) await new Promise(resolve => setTimeout(resolve, 2100))
  const signInStep = Math.floor(Date.now() / 30_000)
  if (protectedRoles) {
    assert.equal((await context.request.post(origin+'/api/v1/auth/local/recover',{
      headers:{Origin:origin},data:{login:credentials.login,password:credentials.password,code:credentials.recovery}
    })).status(),200)
    await page.reload()
  } else {
    assert.equal(await signIn(credentials.password), 200)
  }
  if (process.env.FP_TEST_ADMIN_SHELL !== '1') {
    // Audit export exists only on the administrative origin.
    assert.equal((await context.request.get(origin+'/api/v1/admin/audit/export',{
      headers:{'X-FP-Organization':'org-household'}})).status(), 404)
    console.log('PASS the application origin does not serve Audit export')
  }
  await showNavigation(page)
  const session = (await context.cookies(origin)).find(cookie => cookie.name === '__Host-fp_session')
  assert.ok(session?.httpOnly && session.secure && session.path === '/' && session.sameSite === 'Lax')
  assert.equal(await page.evaluate(() => document.cookie.includes('__Host-fp_session')), false)
  assert.equal(await page.evaluate(() => Object.keys(localStorage).join(',')), 'fp.theme')
  const organization = page.getByRole('combobox', {name:'Organization'})
  const nav = page.getByRole('navigation', {name:'Workspace'})
  assert.equal(await nav.getByRole('button', {name:'Component catalog'}).count(), 0)

  async function captureThemes(surface) {
    await page.setViewportSize({width:1280,height:820})
    for (const theme of ['light','dark']) {
      await page.getByLabel('Theme').selectOption(theme)
      const contrasts = await page.evaluate(() => {
        const root = getComputedStyle(document.documentElement)
        const luminance = name => {
          const color = root.getPropertyValue(name).trim()
          const channels = (color.length === 4 ? [...color.slice(1)].map(n => n + n) : color.slice(1).match(/../g))
          return channels.reduce((sum, channel, index) => {
            const rgb = Number.parseInt(channel, 16) / 255
            return sum + [0.2126,0.7152,0.0722][index] *
              (rgb <= 0.04045 ? rgb / 12.92 : ((rgb + 0.055) / 1.055) ** 2.4)
          }, 0)
        }
        return [['--text','--canvas'],['--muted','--sidebar'],['--accent','--selected'],
                ['--on-accent','--accent'],['--danger','--danger-surface'],['--success','--success-surface']].map(
          pair => {
            const levels = pair.map(luminance).sort((a,b) => a-b)
            return (levels[1] + 0.05) / (levels[0] + 0.05)
          })
      })
      assert.ok(contrasts.every(ratio => ratio >= 4.5), `${theme} text contrast ${contrasts.join(', ')}`)
      await page.screenshot({path:`/fixture-ready/${surface}-${theme}.png`})
    }
  }
  if (credentials.bootstrapInvitation) {
    const result = await context.request.get(origin+'/api/v1/session')
    assert.equal(result.status(),200)
    assert.equal((await result.json()).actorId,credentials.actor)
    console.log('PASS first administrator completed browser invitation enrollment and signed in as the canonical actor')
  } else if (process.env.FP_TEST_PLUGIN_DISABLE === '1') {
    const org = 'org-household', pluginId = 'org.fuzzypeanut.calendar'
    const path = origin+'/api/v1/admin/plugins'
    const history = watchLifecycle(context, origin)
    const headers = {'X-FP-Organization':org}
    const initial = await context.request.get(path,{headers})
    assert.equal(initial.status(),200)
    const catalog = await initial.json()
    assert.ok(catalog.plugins.some(plugin=>plugin.pluginId===pluginId))
    assert.equal((await context.request.get(path,{headers:{'X-FP-Organization':'org-work'}})).status(),403)
    assert.equal((await context.request.put(path,{
      headers:{...headers,Origin:'https://applications.invalid','If-Match':`"${catalog.generation}"`,'Idempotency-Key':randomUUID()},
      data:{pluginId}
    })).status(),403)
    const ordinary = await browser.newContext({ignoreHTTPSErrors:true})
    try {
      const {login,password,recovery} = credentials.ordinary
      assert.equal((await ordinary.request.post(origin+'/api/v1/auth/local/recover',{
        headers:{Origin:origin},data:{login,password,code:recovery}
      })).status(),200)
      assert.equal((await ordinary.request.get(path,{headers})).status(),403)
      if (process.env.FP_TEST_PLUGIN_UNINSTALL === '1') {
        assert.equal((await ordinary.request.get(path+'/uninstall',{headers})).status(),403)
      }
      if (process.env.FP_TEST_PLUGIN_ADMISSION === '1') {
        const manifest = await readFile('/fixture-ready/admission-manifest.json','utf8')
        assert.equal((await ordinary.request.post(path+'/admission',{
          headers:{...headers,Origin:origin,'Content-Type':'application/json'},data:manifest
        })).status(),403)
      }
    } finally { await ordinary.close() }
    await showNavigation(page)
    // The fixture has one plugin. Add dependents to the real answers; the Registry source suite checks the real ones.
    const reader = {pluginId:'org.example.reader',name:'Reader'}
    let approvedAnswer = json => json, retainedAnswer = json => json
    const answerWith = (url,change) => page.route(url, async route => {
      if (route.request().method()!=='GET') return route.fallback()
      const response = await route.fetch()
      await route.fulfill({response,json:change(await response.json())})
    })
    await answerWith(path,json => approvedAnswer(json))
    await answerWith(path+'/uninstall',json => retainedAnswer(json))
    const withDependents = (field,dependents,rows=[]) => json => ({...json,plugins:[...rows,
      ...json.plugins.map(plugin => plugin.pluginId===pluginId ? {...plugin,[field]:dependents} : plugin)]})
    // The next read is held until `release`, and then fails.
    const failNextRead = async url => {
      let release
      const held = new Promise(resolve => { release = resolve })
      await page.route(url, async route => {
        assert.equal(route.request().method(),'GET')
        await held
        await route.fulfill({status:503})
      }, {times:1})
      return release
    }
    await nav.getByRole('button',{name:'Manage plugins'}).click()
    if (process.env.FP_TEST_PLUGIN_ADMISSION === '1') {
      const admissionPath = path+'/admission'
      const manifest = await readFile('/fixture-ready/admission-manifest.json','utf8')
      const uploadHeaders = {...headers,Origin:origin,'Content-Type':'application/json'}
      const request = (data, overrides = {}) => context.request.post(admissionPath,{
        headers:{...uploadHeaders,...overrides},data
      })
      assert.equal((await request(manifest,{Origin:'https://applications.invalid'})).status(),403)
      assert.equal((await request(manifest,{'X-FP-Organization':'org-work'})).status(),403)
      assert.equal((await request('{"id":"duplicate",'+manifest.slice(1))).status(),400)
      assert.equal((await request(await readFile('/fixture-ready/admission-missing.json','utf8'))).status(),409)
      const input = page.getByLabel('Signed plugin manifest')
      const submit = page.getByRole('button',{name:'Verify and admit package'})
      const tampered = {...JSON.parse(manifest),name:'Tampered name'}
      await input.setInputFiles({name:'tampered.json',mimeType:'application/json',buffer:Buffer.from(JSON.stringify(tampered))})
      await submit.click()
      await page.getByText('Registry could not verify the signed manifest and staged artifacts.',{exact:true}).waitFor()
      await input.setInputFiles('/fixture-ready/admission-manifest.json')
      await submit.click()
      await page.getByText('Admitted Calendar 1.1.0.',{exact:true}).waitFor()
      const replay = await request(manifest)
      assert.equal(replay.status(),200)
      assert.match((await replay.json()).candidate,/^sha256:[a-f0-9]{64}$/)
      assert.deepEqual(await (await context.request.get(path,{headers})).json(),catalog)
      console.log('PASS browser signed admission of real OCI bytes, exact replay, malformed and tampered rejection, and scoped grant checks')
    }
    const disable = page.getByRole('button',{name:'Disable Calendar',exact:true})
    const dialog = page.getByRole('dialog',{name:'Disable plugin'})
    const disabledDependents = dialog.getByRole('list',{name:'Disabled dependent plugins'})
    const confirmDisable = dialog.getByRole('button',{name:'Confirm plugin disablement'})
    // The page has loaded without a dependent. The dialog must show the one that exists when it opens.
    await disable.waitFor()
    approvedAnswer = withDependents('disabledDependents',[reader])
    const releaseApproved = await failNextRead(path)
    await disable.click()
    // One status element stays in the dialog and changes its text, so that a screen reader announces each result.
    const checkOf = (dialog,text) => dialog.getByRole('status').filter({hasText:text})
    const status = await checkOf(dialog,'Checking which plugins require Calendar…').elementHandle()
    assert.equal(await confirmDisable.count(),0)
    releaseApproved()
    await dialog.getByRole('alert').filter({hasText:'The plugins that require Calendar could not be loaded.'}).waitFor()
    assert.equal(await confirmDisable.count(),0)
    await dialog.getByRole('button',{name:'Try again'}).press('Enter')
    await confirmDisable.waitFor()
    assert.deepEqual(await status.evaluate(element => [element.isConnected,element.textContent,document.activeElement===element]),
      [true,'1 plugin requires Calendar.',true])
    assert.equal(await dialog.getByRole('alert').count(),0)
    assert.equal(await dialog.getByRole('list',{name:'Affected plugins'}).count(), 0)
    assert.equal(await disabledDependents.innerText(),'Reader org.example.reader')
    await dialog.getByRole('button',{name:'Close',exact:true}).click()
    approvedAnswer = json => json
    await disable.click()
    await confirmDisable.waitFor()
    assert.equal(await disabledDependents.count(),0)
    assert.equal(await status.textContent(),'No plugin requires Calendar.')
    console.log('PASS the disable dialog announces loading, failure and result, and keeps the focus after a retry')
    console.log('PASS the disable dialog loads the disabled dependents when it opens, also after a failure and without a page reload')
    await dialog.getByRole('button',{name:'Close',exact:true}).click()
    assert.equal((await (await context.request.get(path,{headers})).json()).generation,catalog.generation)
    await disable.click()
    let lostDisabledRead = false
    let disableRequests = 0
    page.on('request', request => {
      if (request.method()==='PUT' && request.url()===path) disableRequests++
    })
    if (process.env.FP_TEST_PLUGIN_UNINSTALL === '1') {
      await page.route(path+'/uninstall', async route => {
        assert.equal(route.request().method(),'GET')
        const result = await route.fetch()
        assert.equal(result.status(),200)
        assert.ok((await result.json()).plugins.some(p=>p.pluginId===pluginId && p.state==='disabled'))
        lostDisabledRead = true
        await route.abort()
      }, {times:1})
    }
    const original = page.waitForRequest(req=>req.method()==='PUT' && req.url()===path)
    await dialog.getByRole('button',{name:'Confirm plugin disablement'}).click()
    const sent = await original
    await page.getByText('Disabled Calendar.',{exact:true}).waitFor()
    await page.getByText('This organization has no approved plugins.').waitFor()
    const replay = await context.request.put(path,{
      headers:{...headers,Origin:origin,'If-Match':sent.headers()['if-match'],'Idempotency-Key':sent.headers()['idempotency-key']},
      data:{pluginId}
    })
    assert.equal(replay.status(),200)
    assert.equal((await replay.json()).generation,catalog.generation+1)
    assert.equal((await context.request.put(path,{
      headers:{...headers,Origin:origin,'If-Match':sent.headers()['if-match'],'Idempotency-Key':randomUUID()},
      data:{pluginId}
    })).status(),409)
    console.log('PASS native plugin disablement, confirmation and cancellation, scoped authorization, replay and stale generation')
    if (process.env.FP_TEST_PLUGIN_UNINSTALL === '1') {
      const uninstallPath = path+'/uninstall'
      assert.equal((await context.request.get(uninstallPath,{headers:{'X-FP-Organization':'org-work'}})).status(),403)
      const uninstall = page.getByRole('button',{name:`Uninstall ${pluginId}`,exact:true})
      const confirm = page.getByRole('dialog',{name:'Uninstall plugin and keep its data'})
      await uninstall.waitFor()
      assert.ok(lostDisabledRead)
      assert.equal(disableRequests,1)
      console.log('PASS recovered the disabled plugin list after a lost response without repeating disablement')
      const first = confirm.getByRole('list',{name:'Plugins to uninstall first'})
      const confirmUninstall = confirm.getByRole('button',{name:'Confirm uninstall'})
      const close = confirm.getByRole('button',{name:'Close',exact:true})
      const releaseRetained = await failNextRead(uninstallPath)
      await uninstall.click()
      const uninstallStatus = await checkOf(confirm,`Checking which plugins require ${pluginId}…`).elementHandle()
      assert.equal(await confirmUninstall.count(),0)
      releaseRetained()
      await confirm.getByRole('alert').filter({hasText:`The plugins that require ${pluginId} could not be loaded.`}).waitFor()
      assert.equal(await confirmUninstall.count(),0)
      await confirm.getByRole('button',{name:'Try again'}).press('Enter')
      await confirmUninstall.waitFor()
      assert.deepEqual(await uninstallStatus.evaluate(element => [element.isConnected,element.textContent,document.activeElement===element]),
        [true,`No plugin requires ${pluginId}.`,true])
      await close.click()
      // The page stays open while the dependent is disabled, waits for cleanup and is uninstalled.
      for (const [rows,state] of [[[],'still enabled'],[[{...reader,state:'disabled',request:null}],'disabled'],
          [[{...reader,state:'cleanupPending',request:null}],'cleanup pending, use Check cleanup']]) {
        retainedAnswer = withDependents('dependents',[reader],rows)
        await uninstall.click()
        await first.waitFor()
        assert.equal(await first.innerText(),'Reader org.example.reader: '+state)
        assert.equal(await uninstallStatus.textContent(),`1 plugin requires ${pluginId}.`)
        assert.equal(await confirmUninstall.count(),0)
        await close.click()
      }
      retainedAnswer = json => json
      console.log('PASS the uninstall dialog loads the plugins to uninstall first with their state, and offers no confirmation until they are gone')
      await uninstall.click()
      await confirm.getByRole('button',{name:'Confirm uninstall'}).waitFor()
      await confirm.getByRole('button',{name:'Close',exact:true}).click()
      assert.equal((await (await context.request.get(uninstallPath,{headers})).json()).plugins[0].state,'disabled')
      await uninstall.click()
      await confirmUninstall.waitFor()
      // Lose only the acknowledgement. The real Registry must already have accepted the command.
      await page.route(uninstallPath, async route => {
        assert.equal(route.request().method(),'PUT')
        const result = await route.fetch()
        assert.deepEqual(await result.json(),{state:'cleanupPending',data:'retained'})
        await route.abort()
      }, {times:1})
      const send = async () => {
        const pending = page.waitForRequest(req=>req.method()==='PUT' && req.url()===uninstallPath)
        await confirm.getByRole('button',{name:'Confirm uninstall'}).click()
        const sent = await pending
        assert.equal(sent.headers()['x-fp-organization'],org)
        assert.deepEqual(sent.postDataJSON(),{pluginId})
        assert.ok(sent.headers()['if-match'] && sent.headers()['idempotency-key'])
        return sent
      }
      const started = await send()
      await confirm.getByText('Uninstall could not be confirmed. Retry to check the same request.',{exact:true}).waitFor()
      assert.equal(await lifecycleState(page), 'uninstall-unconfirmed')
      const retried = await send()
      for (const header of ['if-match','idempotency-key']) assert.equal(retried.headers()[header],started.headers()[header])
      console.log('PASS an unconfirmed uninstall retried the original request and generation for the same organization')
      const originalHeaders = {...headers,Origin:origin,'If-Match':started.headers()['if-match'],
        'Idempotency-Key':started.headers()['idempotency-key']}
      await page.getByText('Uninstall requested. Workload cleanup is pending.',{exact:true}).waitFor()
      const unchanged = await context.request.put(uninstallPath,{headers:originalHeaders,data:{pluginId}})
      assert.deepEqual(await unchanged.json(),{state:'cleanupPending',data:'retained'})
      assert.equal((await context.request.put(uninstallPath,{
        headers:{...originalHeaders,Origin:'https://applications.invalid'},data:{pluginId}
      })).status(),403)
      assert.equal((await context.request.put(uninstallPath,{
        headers:{...originalHeaders,'Idempotency-Key':randomUUID()},data:{pluginId}
      })).status(),409)
      const check = page.getByRole('button',{name:`Check uninstall for ${pluginId}`})
      await check.focus()
      const refresh = page.waitForResponse(response=>response.url()===uninstallPath && response.request().method()==='GET')
      await check.press('Enter')
      assert.equal((await refresh).status(),200)
      await page.waitForFunction(() => document.querySelector('button[aria-label^="Check uninstall for "]:not(:disabled):not([aria-disabled="true"])'))
      assert.ok(await check.evaluate(button=>document.activeElement===button))
      assert.equal(await lifecycleState(page), 'cleanup-pending')
      console.log('PASS keyboard focus stays on Check cleanup while the same uninstall is pending')
      await writeFile('/fixture-ready/cleanup-uninstall','')
      for (let attempt=0;attempt<50;attempt++) {
        try { await readFile('/fixture-ready/cleanup-uninstall-observed'); break }
        catch (failure) { if (failure.code!=='ENOENT' || attempt===49) throw failure }
        await new Promise(resolve=>setTimeout(resolve,100))
      }
      await page.reload()
      await showNavigation(page)
      await page.route(uninstallPath, async route => {
        assert.equal(route.request().method(),'GET')
        await route.fulfill({status:503})
      }, {times:1})
      await nav.getByRole('button',{name:'Manage plugins'}).click()
      await page.getByText('Disabled plugins could not be loaded.',{exact:true}).waitFor()
      assert.equal(await lifecycleState(page), 'catalog-unavailable')
      await page.getByRole('button',{name:'Reload disabled plugins'}).click()
      const approvedAgain = page.waitForRequest(request=>request.method()==='GET' && request.url()===path)
      await page.getByRole('button',{name:`Check uninstall for ${pluginId}`}).click()
      assert.equal(await page.getByText('Disabled plugins could not be loaded.',{exact:true}).count(),0)
      await page.getByText(`Uninstalled ${pluginId}. Its data was retained.`,{exact:true}).waitFor()
      await approvedAgain
      console.log('PASS a completed uninstall loads the approved plugins again')
      const completed = await context.request.put(uninstallPath,{headers:originalHeaders,data:{pluginId}})
      assert.deepEqual(await completed.json(),{state:'uninstalled',data:'retained'})
      const trace = history()
      assert.ok(trace.some(entry => entry.operation === 'disable' && entry.status === 200))
      assert.ok(trace.some(entry => entry.operation === 'retained-catalog' && entry.outcome === 'lost-read'))
      assert.ok(trace.some(entry => entry.operation === 'retained-catalog' && entry.status === 503))
      assert.ok(trace.some(entry => entry.operation === 'uninstall' && entry.outcome === 'complete'))
      assert.ok(trace.some(entry => entry.operation === 'uninstall' && entry.outcome === 'unconfirmed-write'))
      assert.equal(await lifecycleState(page), 'other')
      console.log('PASS the trace separates a lost uninstall reply from visible confirmation, cleanup and catalog states')
      for (const sensitive of [org, pluginId, origin, sent.headers()['idempotency-key']]) {
        assert.ok(!JSON.stringify(trace).includes(sensitive))
      }
      console.log('PASS lifecycle evidence distinguishes the lost catalog response and explicit 503 without tenant or command data')
      console.log('PASS native retained uninstall waits for cleanup, resumes after reload and replays exactly')
    }
  } else if (process.env.FP_TEST_PROVIDER_POLICY === '1') {
    const org = 'org-household'
    const path = origin+'/api/v1/admin/authentication-policy'
    const serverPath = origin+'/api/v1/admin/server-authentication-policy'
    const migration = process.env.FP_TEST_PROVIDER_MIGRATION === '1'
    const providersPath = origin+'/api/v1/admin/authentication-providers'
    const discoveryPath = providersPath+'/fixture-oidc/test-discovery'
    const header = {'X-FP-Organization':org}
    const deploymentProviders = process.env.FP_TEST_PROVIDER_ACTIVATION === '1'
    const providerPage = deploymentProviders ? 'Server settings' : 'Organization settings'
    if (deploymentProviders) {
      const profilePath = providersPath+'/fixture-oidc'
      const activationPath = profilePath+'/activate'
      const setupHeaders = {...header,Origin:origin,'If-Match':'"0"','Idempotency-Key':randomUUID()}
      const list = async () => (await (await context.request.get(providersPath,{headers:header})).json()).providers
      const profile = async () => (await list()).find(entry=>entry.id==='fixture-oidc')
      const listed = await list()
      assert.deepEqual(listed.map(entry=>entry.id),migration ? ['fixture-oidc','fixture-secondary'] : ['fixture-oidc'])
      if (migration) assert.equal(listed[1].state,'active')
      const initial = await profile()
      assert.equal(initial.state,'available')
      assert.match(initial.profileId,/^[0-9a-f]{8}-[0-9a-f]{4}-8[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/)
      assert.equal((await profile()).profileId,initial.profileId)
      for (const forbidden of ['/fixture','address','caFile','clientId','fp-conformance','secret']) {
        assert.equal(JSON.stringify(listed).includes(forbidden),false,forbidden)
      }
      for (const data of [{issuer:'https://unapproved.invalid'},{url:'https://unapproved.invalid'},{address:'192.0.2.1'},
        {clientId:'other'},{secret:'inline'}]) {
        assert.equal((await context.request.put(profilePath,{headers:setupHeaders,data})).status(),400)
      }
      assert.equal((await context.request.put(providersPath+'/unknown-provider',{headers:setupHeaders})).status(),404)
      assert.equal((await context.request.put(providersPath+'/unknown-provider/activate',{headers:setupHeaders})).status(),404)
      await showNavigation(page)
      await nav.getByRole('button',{name:'Server settings',exact:true}).click()
      await page.getByRole('button',{name:'Review fixture-oidc configuration'}).click()
      if (process.env.FP_TEST_OIDC_PROFILE_CATALOG === '1') {
        const review = page.getByRole('dialog',{name:'Stage provider configuration'})
        await review.getByText('Approved endpoint primary',{exact:true}).waitFor()
        await review.getByText('Credential reference calendar-auth',{exact:true}).waitFor()
        const configured = await profile()
        assert.equal(configured.endpointReference,'primary')
        assert.equal(configured.credentialReference,'calendar-auth')
        assert.equal(JSON.stringify(configured).includes('fixture-profile-credential'),false)
        assert.equal(JSON.stringify(configured).includes('approved-provider-credential'),false)
      }
      const staged = page.waitForResponse(response=>response.url()===profilePath && response.request().method()==='PUT')
      await page.getByRole('button',{name:'Confirm provider configuration'}).click()
      const stageResult = await staged
      assert.equal(stageResult.status(),200,await stageResult.text())
      await page.getByText('Staged and disabled.',{exact:false}).waitFor()
      assert.equal((await profile()).state,'staged')
      assert.equal((await context.request.put(activationPath,{headers:setupHeaders})).status(),409)
      assert.equal((await context.request.put(activationPath,{
        headers:{...setupHeaders,'X-FP-Organization':'org-work'}
      })).status(),403)
      await page.getByRole('button',{name:'Test fixture-oidc sign-in'}).click()
      await authenticateDex(page)
      await page.getByText('Provider sign-in test passed. Provider activation is unchanged.',{exact:true}).waitFor()
      assert.equal((await profile()).state,'staged')
      assert.equal((await context.request.put(activationPath,{
        headers:{...setupHeaders,'If-Match':'"1"'}
      })).status(),409)
      await showNavigation(page)
      await nav.getByRole('button',{name:'Server settings',exact:true}).click()
      await page.getByRole('button',{name:'Review fixture-oidc activation'}).click()
      const submitted = page.waitForRequest(req=>req.url()===activationPath && req.method()==='PUT')
      const activated = page.waitForResponse(response=>response.url()===activationPath && response.request().method()==='PUT')
      await page.getByRole('button',{name:'Confirm provider activation'}).click()
      const request = await submitted
      const activationResult = await activated
      assert.equal(activationResult.status(),200,await activationResult.text())
      await page.getByText('Provider fixture-oidc is active.',{exact:true}).waitFor()
      assert.equal((await profile()).state,'active')
      assert.equal((await context.request.put(activationPath,{
        headers:{...request.headers(),Origin:origin}
      })).status(),200)
      await context.clearCookies({domain:'fp-client'})
      console.log('PASS staged the pinned OIDC profile, required a real test and explicitly activated with replay protection')
    }
    const read = await context.request.get(path,{headers:header})
    assert.equal(read.status(),200)
    const policy = await read.json()
    assert.equal(policy.restricted,false)
    assert.equal(policy.revision,0)
    assert.ok(policy.providers.some(provider=>provider.id==='fixture-oidc' && provider.enabled))
    const serverRead = await context.request.get(serverPath,{headers:header})
    assert.equal(serverRead.status(),200)
    const initialPolicy = await serverRead.json()
    assert.equal(initialPolicy.revision,0)
    assert.equal(initialPolicy.restricted,false)
    const putServer = (headers,data)=>context.request.put(serverPath,{headers,data})
    const restricted = {restricted:true,allowedProviders:[policy.currentProvider]}
    const unrestricted = {restricted:false,allowedProviders:[]}
    const changeHeaders = {...header,Origin:origin,'Idempotency-Key':randomUUID(),'If-Match':'"0"'}
    const foreign = {...changeHeaders,'X-FP-Organization':'org-work'}
    assert.equal((await context.request.get(serverPath,{headers:foreign})).status(),403)
    assert.equal((await putServer(foreign,restricted)).status(),403)
    assert.equal((await putServer({...changeHeaders,Origin:'https://outside.invalid'},restricted)).status(),403)
    assert.equal((await putServer(changeHeaders,{...restricted,issuer:'https://other.invalid'})).status(),400)
    const openServerPolicy = async current=>{
      await showNavigation(current)
      await current.getByRole('navigation',{name:'Workspace'}).getByRole('button',{name:'Server settings',exact:true}).click()
      return current.getByRole('region',{name:'Server sign-in',exact:true})
    }
    const startReview = async current=>{
      const panel = await openServerPolicy(current)
      assert.equal(await panel.getAttribute('data-setting'),'fp.identity.sign-in.providers')
      await panel.getByRole('checkbox',{name:'Restrict server sign-in to selected providers'}).check()
      assert.equal(await panel.getByRole('checkbox',{name:/your current provider/}).isDisabled(),true)
      await panel.getByRole('button',{name:'Review server sign-in policy'}).click()
      const sent = current.waitForRequest(r=>r.method()==='PUT' && r.url()===serverPath)
      await current.getByRole('button',{name:'Confirm server sign-in policy'}).click()
      return sent
    }
    // Hold only the read after the first successful write. A quick next edit would
    // otherwise be accepted briefly and then erased by the arriving policy.
    const reload = Promise.withResolvers()
    let submittedPolicy = false
    const delayReload = async route=>{
      if (route.request().method()==='PUT') submittedPolicy = true
      else if (submittedPolicy && route.request().method()==='GET') await reload.promise
      await route.continue()
    }
    await page.route(serverPath,delayReload)
    const submitted = await startReview(page)
    assert.deepEqual(submitted.postDataJSON(),restricted)
    const serverPanel = page.getByRole('region',{name:'Server sign-in',exact:true})
    const restrictServer = serverPanel.getByRole('checkbox',{name:'Restrict server sign-in to selected providers'})
    const otherProvider = serverPanel.getByRole('checkbox',{name:'fixture-oidc',exact:true})
    try {
      await page.getByText('Server sign-in policy updated.',{exact:true}).waitFor()
      assert.equal(await restrictServer.isDisabled(),true,'do not lose a change while reloading the saved limit')
      assert.equal(await otherProvider.isDisabled(),true,'do not lose a provider edit while reloading')
    } finally {
      reload.resolve()
    }
    await restrictServer.and(page.locator(':enabled')).waitFor()
    await page.unroute(serverPath,delayReload)
    assert.equal(await restrictServer.isChecked(),true)
    assert.equal(await otherProvider.isEnabled(),true)
    await serverPanel.getByText('Allowed by the saved policy · '+policy.currentProvider,{exact:true}).waitFor()
    console.log('PASS server sign-in controls stayed read-only until the saved policy arrived')
    await restrictServer.uncheck()
    await serverPanel.getByRole('button',{name:'Review server sign-in policy'}).click()
    const removal = page.getByRole('dialog',{name:'Confirm server sign-in policy'})
    await removal.getByText('Remove the server limit. Existing organization restrictions stay in place.',{exact:true}).waitFor()
    await removal.getByRole('button',{name:'Close',exact:true}).click()
    await page.getByRole('button',{name:'Preview inherited settings'}).click()
    const inheritedSignIn = page.getByRole('dialog',{name:'Defaults for a new organization'})
    await inheritedSignIn.getByText('Allowed providers · '+policy.currentProvider,{exact:true}).waitFor()
    assert.doesNotMatch(await inheritedSignIn.innerText(),/fixture-oidc/)
    await inheritedSignIn.getByRole('button',{name:'Close'}).click()
    console.log('PASS inheritance preview shows only the saved server sign-in choices')
    const replay = {...changeHeaders,'Idempotency-Key':submitted.headers()['idempotency-key']}
    assert.deepEqual(await (await putServer(replay,restricted)).json(),{revision:1})
    assert.equal((await putServer(replay,unrestricted)).status(),409)
    await showNavigation(page)
    await nav.getByRole('button',{name:'Organization settings',exact:true}).click()
    const inherited = page.getByRole('region',{name:'Organization sign-in',exact:true})
    assert.equal(await inherited.getAttribute('data-setting'),'fp.identity.sign-in.providers')
    await inherited.getByText('Server limit · '+policy.currentProvider,{exact:true}).waitFor()
    await inherited.getByText('Allowed by the saved policy · '+policy.currentProvider,{exact:true}).waitFor()
    await inherited.getByRole('checkbox',{name:'Restrict sign-in to selected providers'}).check()
    assert.equal(await inherited.getByRole('checkbox',{name:'fixture-oidc (excluded by server)'}).isDisabled(),true)
    const constrained = await (await context.request.get(path,{headers:header})).json()
    assert.equal(constrained.revision,0)
    assert.equal(constrained.serverRestricted,true)
    assert.equal(constrained.providers.find(p=>p.id==='fixture-oidc').serverAllowed,false)
    assert.deepEqual((await (await context.request.get(origin+'/api/v1/auth/methods')).json()).providers,[])
    assert.equal((await context.request.put(path,{headers:{...changeHeaders,'Idempotency-Key':randomUUID()},
      data:{restricted:true,allowedProviders:[policy.currentProvider,'fixture-oidc']}})).status(),409)
    assert.equal((await putServer({...changeHeaders,'Idempotency-Key':randomUUID(),'If-Match':'"1"'},unrestricted)).status(),200)
    assert.ok((await (await context.request.get(origin+'/api/v1/auth/methods')).json()).providers.includes('fixture-oidc'))
    console.log('PASS server sign-in narrows organization choices, rejects other origins and organizations, replays once and restores provider discovery')
    const revisionHeaders = {...header,Origin:origin,'If-Match':'"0"','Idempotency-Key':randomUUID()}
    assert.equal((await context.request.put(path,{headers:revisionHeaders,data:{
      restricted:true,allowedProviders:['fixture-oidc']
    }})).status(),409)
    assert.equal((await context.request.get(path,{headers:{'X-FP-Organization':'org-work'}})).status(),403)
    assert.equal((await context.request.post(discoveryPath,{
      headers:{...header,Origin:'https://applications.invalid'}
    })).status(),403)
    assert.equal((await context.request.post(discoveryPath,{
      headers:{...header,Origin:origin},data:{issuer:'https://applications.invalid'}
    })).status(),400)
    assert.equal((await context.request.put(path,{headers:{...revisionHeaders,Origin:'https://applications.invalid'},data:{
      restricted:true,allowedProviders:[policy.currentProvider]
    }})).status(),403)
    const ordinary = await browser.newContext({ignoreHTTPSErrors:true})
    try {
      const {login,password,recovery} = credentials.ordinary
      assert.equal((await ordinary.request.post(origin+'/api/v1/auth/local/recover',{
        headers:{Origin:origin},data:{login,password,code:recovery}
      })).status(),200)
      assert.equal((await ordinary.request.get(path,{headers:header})).status(),403)
      assert.equal((await ordinary.request.get(serverPath,{headers:header})).status(),403)
      assert.equal((await ordinary.request.put(serverPath,{headers:changeHeaders,data:restricted})).status(),403)
      assert.equal((await ordinary.request.post(discoveryPath,{headers:{...header,Origin:origin}})).status(),403)
      assert.equal((await ordinary.request.post(providersPath+'/fixture-oidc/test-sign-in',{headers:{...header,Origin:origin}})).status(),403)
      if (process.env.FP_TEST_PROVIDER_LINK === '1') {
        const start = origin+'/api/v1/auth/oidc/link'
        assert.equal((await ordinary.request.post(start,{headers:{Origin:'https://applications.invalid'}})).status(),403)
        const noSession = await browser.newContext({ignoreHTTPSErrors:true})
        try { assert.equal((await noSession.request.post(start,{headers:{Origin:origin}})).status(),401) }
        finally { await noSession.close() }
        const original = (await context.cookies(origin)).find(cookie => cookie.name==='__Host-fp_session')
        const other = (await ordinary.cookies(origin)).find(cookie => cookie.name==='__Host-fp_session')
        assert.ok(original && other)
        await showNavigation(page)
        await nav.getByRole('button',{name:'Account',exact:true}).click()
        await page.getByRole('button',{name:'Link an identity provider',exact:true}).click()
        await page.getByRole('button',{name:'Continue to identity provider'}).click()
        await page.waitForURL(url => url.origin==='https://fp-client:5556')
        await context.addCookies([other])
        await authenticateDex(page)
        await page.getByText('Federated sign-in could not be completed.',{exact:true}).waitFor()
        assert.equal((await (await context.request.get(origin+'/api/v1/session')).json()).actorId,credentials.ordinary.actor)
        await context.addCookies([original])
        await context.clearCookies({domain:'fp-client'})
        await page.reload()
        await showNavigation(page)
        await nav.getByRole('button',{name:'Account',exact:true}).click()
        await page.getByRole('button',{name:'Link an identity provider',exact:true}).click()
        await page.getByRole('button',{name:'Continue to identity provider'}).click()
        await authenticateDex(page)
        await page.getByText('Identity provider linked.',{exact:true}).waitFor()
        assert.equal((await context.cookies(origin)).find(cookie=>cookie.name===original.name).value,original.value)
        const conflictingPage = await ordinary.newPage()
        await conflictingPage.goto(origin)
        await conflictingPage.getByRole('button',{name:'Account',exact:true}).click()
        await conflictingPage.getByRole('button',{name:'Link an identity provider',exact:true}).click()
        await conflictingPage.getByRole('button',{name:'Continue to identity provider'}).click()
        await authenticateDex(conflictingPage)
        await conflictingPage.getByText('The identity provider could not be linked.',{exact:true}).waitFor()
        console.log('PASS native real Dex linking, signed-in session substitution denial, and duplicate binding denial')
      }
    } finally { await ordinary.close() }
    const testSignInPath = providersPath+'/fixture-oidc/test-sign-in'
    assert.equal((await context.request.post(providersPath+'/unknown-provider/test-sign-in',{
      headers:{...header,Origin:origin}
    })).status(),404)
    assert.equal((await context.request.post(testSignInPath,{
      headers:{...header,Origin:'https://applications.invalid'}
    })).status(),403)
    assert.equal((await context.request.post(testSignInPath,{
      headers:{'X-FP-Organization':'org-work',Origin:origin}
    })).status(),403)
    assert.equal((await context.request.post(testSignInPath,{
      headers:{...header,Origin:origin},data:{issuer:'https://applications.invalid'}
    })).status(),400)
    async function providerFixture(action) {
      await writeFile('/fixture-ready/'+action,'')
      for (let attempt=0;attempt<50;attempt++) {
        try { await readFile('/fixture-ready/'+action+'-complete'); return }
        catch (failure) { if (failure.code!=='ENOENT' || attempt===49) throw failure }
        await new Promise(resolve=>setTimeout(resolve,100))
      }
    }
    await providerFixture('stage-provider-test')
    await context.clearCookies({domain:'fp-client'})
    const beforeTest = (await context.cookies(origin)).find(cookie=>cookie.name==='__Host-fp_session')
    await showNavigation(page)
    await nav.getByRole('button',{name:providerPage,exact:true}).click()
    await page.getByRole('button',{name:'Test fixture-oidc sign-in',exact:true}).click()
    const callback = page.waitForRequest(request => request.url().startsWith(origin+'/api/v1/auth/oidc/callback?'))
    await authenticateDex(page)
    const completed = await callback
    await page.getByText('Provider sign-in test passed. Provider activation is unchanged.',{exact:true}).waitFor()
    assert.equal((await context.cookies(origin)).find(cookie=>cookie.name===beforeTest.name).value,beforeTest.value)
    assert.equal((await (await context.request.get(path,{headers:header})).json()).providers
      .find(provider=>provider.id==='fixture-oidc').enabled,false)
    assert.equal((await context.request.get(completed.url(),{maxRedirects:0})).status(),403)
    await providerFixture('restore-provider-test')
    await context.clearCookies({domain:'fp-client'})
    // The operator re-enabled the provider outside this page: reload so the page offers it again.
    await page.reload()
    console.log('PASS browser tested the disabled OIDC provider with Dex, preserved the existing session, and rejected callback replay')
    const external = await browser.newContext({ignoreHTTPSErrors:true})
    const externalPage = await external.newPage()
    await externalPage.goto(origin)
    await signInWithDex(externalPage)
    await externalPage.waitForURL(origin+'/')
    const externalSession = await external.request.get(origin+'/api/v1/session')
    assert.equal(externalSession.status(),200)
    assert.equal((await externalSession.json()).actorId,credentials.actor)
    // The external session must be able to sign in after its own proposal. Work
    // currently admits only the local provider, so a switch would strand it.
    const externalHeaders = {...changeHeaders,'Idempotency-Key':randomUUID(),'If-Match':'"2"'}
    const externalOnly = {restricted:true,allowedProviders:['fixture-oidc']}
    const updateFromDex = data=>external.request.put(serverPath,{headers:externalHeaders,data})
    const lockout = await updateFromDex(externalOnly)
    assert.equal(lockout.status(),409)
    assert.equal((await lockout.json()).code,'SIGN_IN_LOCKOUT')
    await providerFixture('approve-provider')
    const warned = await startReview(externalPage)
    const review = await (await warned.response()).json()
    assert.equal(review.code,'LIMIT_CONFIRMATION_REQUIRED')
    assert.deepEqual(review.organizations,['org-work'])
    const confirm = externalPage.getByRole('dialog',{name:'Confirm server sign-in policy'})
    await confirm.getByText(/Anyone who relies on an excluded provider will lose access/).waitFor()
    await confirm.getByText('org-work',{exact:true}).waitFor()
    assert.equal((await (await context.request.get(serverPath,{headers:header})).json()).revision,2)
    const confirming = externalPage.waitForRequest(r=>r.method()==='PUT' && r.url()===serverPath)
    await confirm.getByRole('button',{name:'Apply to these organizations'}).click()
    const accepted = await confirming
    assert.deepEqual(accepted.postDataJSON(),{...externalOnly,confirmation:review.confirmation})
    assert.equal(accepted.headers()['idempotency-key'],warned.headers()['idempotency-key'])
    assert.equal((await accepted.response()).status(),200)
    assert.equal((await (await context.request.get(origin+'/api/v1/auth/methods')).json()).local,false)
    const recoveryClient = await browser.newContext({ignoreHTTPSErrors:true})
    try {
      const {login,password,secondRecovery} = credentials.ordinary
      const recover = ()=>recoveryClient.request.post(origin+'/api/v1/auth/local/recover',{
        headers:{Origin:origin},data:{login,password,code:secondRecovery}
      })
      assert.equal((await recover()).status(),403)
      // The local session of this page is excluded too. The Shell learns that at its next check and shows the sign-in.
      await page.locator('#workspace-navigation').waitFor({state:'detached'})
      assert.equal((await external.request.put(serverPath,{headers:{...externalHeaders,
        'Idempotency-Key':randomUUID(),'If-Match':'"3"'},data:unrestricted})).status(),200)
      assert.equal((await (await context.request.get(origin+'/api/v1/auth/methods')).json()).local,true)
      // The migration scenario uses this same code later.
      if (!migration) assert.equal((await recover()).status(),200)
      await page.reload() // The limit is gone, so the same session works again.
      await showNavigation(page)
    } finally { await recoveryClient.close() }
    await providerFixture('disallow-provider')
    console.log('PASS a lockout is refused, affected organizations require confirmation and excluded sign-in never consumes a recovery code')
    async function checkPolicy(status) {
      assert.equal((await external.request.get(path,{headers:header})).status(),status)
    }
    await showNavigation(page)
    await nav.getByRole('button',{name:providerPage,exact:true}).click()
    await page.getByRole('button',{name:'Test fixture-oidc discovery'}).click()
    await page.getByText('Provider discovery passed.',{exact:true}).waitFor()
    if (deploymentProviders) {
      await showNavigation(page)
      await nav.getByRole('button',{name:'Organization settings',exact:true}).click()
    }
    const restriction = page.getByRole('checkbox',{name:'Restrict sign-in to selected providers'})
    await inherited.getByText('Server limit · All enabled providers',{exact:true}).waitFor()
    await restriction.check()
    await inherited.getByRole('group',{name:'Allowed sign-in providers'}).waitFor()
    const enabled = policy.providers.filter(p=>p.enabled).map(p=>p.id).join(', ')
    await inherited.getByText('Allowed by the saved policy · '+enabled,{exact:true}).waitFor()
    await page.getByRole('button',{name:'Review sign-in policy'}).click()
    const first = page.waitForRequest(req=>req.method()==='PUT' && req.url()===path)
    await page.getByRole('button',{name:'Confirm sign-in policy'}).click()
    const sent = await first
    await page.getByText('Organization sign-in policy updated.',{exact:true}).waitFor()
    await inherited.getByText('Allowed by the saved policy · '+policy.currentProvider,{exact:true}).waitFor()
    console.log('PASS the declared sign-in setting shows the saved server limit and the effective organization selection')
    await checkPolicy(403)
    const replayHeaders = {...revisionHeaders,'Idempotency-Key':sent.headers()['idempotency-key']}
    assert.equal((await context.request.put(path,{headers:replayHeaders,data:sent.postDataJSON()})).status(),200)
    assert.equal((await context.request.put(path,{headers:replayHeaders,data:{
      restricted:false,allowedProviders:[policy.currentProvider]
    }})).status(),409)
    assert.equal((await context.request.put(path,{headers:revisionHeaders,data:sent.postDataJSON()})).status(),409)
    await restriction.uncheck()
    await page.getByRole('button',{name:'Review sign-in policy'}).click()
    await page.getByRole('button',{name:'Confirm sign-in policy'}).click()
    await page.getByText('Organization sign-in policy updated.',{exact:true}).waitFor()
    await checkPolicy(200)
    if (process.env.FP_TEST_PROVIDER_LINK === '1') {
      async function beginUnlink(currentPage) {
        await showNavigation(currentPage)
        await currentPage.getByRole('navigation',{name:'Workspace'}).getByRole('button',{name:'Account',exact:true}).click()
        await currentPage.getByRole('button',{name:'Unlink an identity provider'}).click()
        await currentPage.getByRole('button',{name:'Continue to identity provider'}).click()
        await authenticateDex(currentPage)
      }
      await external.clearCookies({domain:'fp-client'})
      await beginUnlink(externalPage)
      await externalPage.getByText('The identity provider could not be unlinked.',{exact:false}).waitFor()
      await checkPolicy(200)
      await context.clearCookies({domain:'fp-client'})
      await beginUnlink(page)
      await page.getByText('Identity provider unlinked.',{exact:true}).waitFor()
      assert.equal((await external.request.get(origin+'/api/v1/session')).status(),401)
      const remaining = await context.request.get(origin+'/api/v1/session')
      assert.equal(remaining.status(),200)
      assert.equal((await remaining.json()).actorId,credentials.actor)
      await externalPage.reload()
      await external.clearCookies({domain:'fp-client'})
      await signInWithDex(externalPage)
      await externalPage.getByText('Federated sign-in could not be completed.',{exact:true}).waitFor()
      assert.equal((await external.request.get(origin+'/api/v1/session')).status(),401)
      console.log('PASS native Dex unlinking protects the current sign-in method, revokes existing sessions, and denies future sign-in')
    }
    if (migration) {
      const start = origin+'/api/v1/auth/oidc/migrate'
      const methods = await (await context.request.get(origin+'/api/v1/auth/methods')).json()
      assert.deepEqual(methods.providers,['fixture-oidc','fixture-secondary'])
      assert.equal(methods.federatedAccountMigration,true)
      for (const forbidden of ['id_token','access_token','https://fp-client:5556/dex','fp-conformance']) {
        assert.equal(JSON.stringify(methods).includes(forbidden),false,forbidden)
      }
      assert.equal((await context.request.post(start,{headers:{Origin:origin},data:{providerId:'unknown-provider'}})).status(),404)
      for (const data of [{providerId:'fixture-secondary',issuer:'https://unapproved.invalid'},{issuer:'https://unapproved.invalid'},
        {providerId:'fixture-secondary',clientId:'other'},{providerId:'fixture-secondary',secret:'inline'}]) {
        assert.equal((await context.request.post(start,{headers:{Origin:origin},data})).status(),400)
      }
      assert.equal((await context.request.post(start,{headers:{Origin:'https://applications.invalid'},
        data:{providerId:'fixture-secondary'}})).status(),403)
      const anonymous = await browser.newContext({ignoreHTTPSErrors:true})
      try {
        assert.equal((await anonymous.request.post(start,{headers:{Origin:origin},data:{providerId:'fixture-secondary'}})).status(),401)
        // A flow started with one adapter and completed under another adapter's name fails that adapter's state check.
        const tamperedPage = await anonymous.newPage()
        await tamperedPage.goto(origin)
        await tamperedPage.getByRole('button',{name:'Sign in with fixture-secondary'}).click()
        await tamperedPage.waitForURL(url => url.origin==='https://fp-client:5556')
        await anonymous.addCookies([{name:'__Host-fp_oidc_provider',value:'fixture-oidc',url:origin,secure:true,httpOnly:true,sameSite:'Lax'}])
        await authenticateDex(tamperedPage,'migrate@example.com')
        await tamperedPage.getByText('Federated sign-in could not be completed.',{exact:true}).waitFor()
        assert.equal((await anonymous.request.get(origin+'/api/v1/session')).status(),401)
      } finally { await anonymous.close() }
      async function beginMigration(currentPage, provider, login) {
        await showNavigation(currentPage)
        await currentPage.getByRole('navigation',{name:'Workspace'}).getByRole('button',{name:'Account',exact:true}).click()
        await currentPage.getByRole('button',{name:'Move sign-in to another provider'}).click()
        const dialog = currentPage.getByRole('dialog',{name:'Move sign-in to another provider'})
        await dialog.getByLabel('Identity provider').selectOption(provider)
        await dialog.getByRole('button',{name:'Continue to identity provider'}).click()
        await authenticateDex(currentPage,login)
      }
      // A destination identity already bound to another account is refused and leaves this session intact.
      await context.clearCookies({domain:'fp-client'})
      await beginMigration(page,'fixture-secondary','admin@example.com')
      await page.getByText('That identity already belongs to an account. Your sign-in was not changed.',{exact:true}).waitFor()
      assert.equal((await (await context.request.get(origin+'/api/v1/session')).json()).actorId,credentials.actor)
      const {login,password,secondRecovery,actor} = credentials.ordinary
      const mover = await browser.newContext({ignoreHTTPSErrors:true})
      try {
        assert.equal((await mover.request.post(origin+'/api/v1/auth/local/recover',{
          headers:{Origin:origin},data:{login,password,code:secondRecovery}
        })).status(),200)
        const before = (await (await mover.request.get(origin+'/api/v1/session/organizations')).json()).organizations
        const moverPage = await mover.newPage()
        await moverPage.goto(origin)
        await beginMigration(moverPage,'fixture-secondary','migrate@example.com')
        await moverPage.getByText('Sign-in moved to the new identity provider. Sign in with it to continue.',{exact:true}).waitFor()
        assert.equal((await mover.request.get(origin+'/api/v1/session')).status(),401)
        await mover.clearCookies({domain:'fp-client'})
        await signInWithDex(moverPage,'fixture-secondary','migrate@example.com')
        await moverPage.waitForURL(origin+'/')
        const moved = await mover.request.get(origin+'/api/v1/session')
        assert.equal(moved.status(),200)
        assert.equal((await moved.json()).actorId,actor)
        const after = (await (await mover.request.get(origin+'/api/v1/session/organizations')).json()).organizations
        // Organization sign-in policy may admit only the previous provider somewhere; memberships are unchanged.
        assert.deepEqual(after.filter(id=>id!=='org-work').sort(),before.filter(id=>id!=='org-work').sort())
        const bootstrap = JSON.stringify(await moverPage.evaluate(() => ({storage:{...sessionStorage},local:{...localStorage}})))
        for (const forbidden of ['id_token','access_token','https://fp-client:5556/dex','6c9b3f1e']) {
          assert.equal(bootstrap.includes(forbidden),false,forbidden)
        }
      } finally { await mover.close() }
      console.log('PASS browser binding migration with proof of ownership, claimed destination refusal, tampered adapter routing denial, old session withdrawal and preserved actor and memberships')
    }
    await external.close()
    console.log('PASS native provider policy, current-provider protection, organization and origin denial, and live Dex-authenticated session restrictions')
  } else if (process.env.FP_TEST_REMOVE_PASSKEYS === '1') {
    const cdp = await context.newCDPSession(page)
    await cdp.send('WebAuthn.enable')
    const {authenticatorId} = await cdp.send('WebAuthn.addVirtualAuthenticator',{options:{
      protocol:'ctap2',transport:'internal',hasResidentKey:true,hasUserVerification:true,
      isUserVerified:true,automaticPresenceSimulation:true
    }})
    let previousStep = signInStep
    const fresh = async () => {
      const next = (previousStep+1)*30_000
      if (Date.now()<next) await new Promise(resolve=>setTimeout(resolve,next-Date.now()+300))
      if (Date.now()%30_000>28_000) await new Promise(resolve=>setTimeout(resolve,2100))
      previousStep = Math.floor(Date.now()/30_000)
      return totp()
    }
    const removal = origin+'/api/v1/auth/local/passkeys/remove-all'
    const factors = {login:credentials.login,password:credentials.password,code:totp()}
    assert.equal((await context.request.post(removal,{
      headers:{Origin:'https://applications.invalid'},data:factors
    })).status(),403)
    const enroll = async () => {
      await page.getByRole('button',{name:'Enroll a passkey'}).click()
      await page.getByLabel('Sign-in name',{exact:true}).fill(credentials.login)
      await page.getByLabel('Password',{exact:true}).fill(credentials.password)
      await page.getByLabel('Verification code').fill(await fresh())
      await page.getByRole('button',{name:'Verify and enroll'}).click()
    }
    await showNavigation(page)
    await nav.getByRole('button',{name:'Account',exact:true}).click()
    await enroll()
    await page.getByText('Passkey enrolled.',{exact:true}).waitFor()
    const original = (await cdp.send('WebAuthn.getCredentials',{authenticatorId})).credentials[0]
    if (process.env.FP_TEST_INDIVIDUAL_PASSKEY === '1') {
      await enroll()
      await page.getByText('Passkey enrolled.',{exact:true}).waitFor()
      const inventory = origin+'/api/v1/auth/local/passkeys/list'
      const listing = await context.request.post(inventory,{headers:{Origin:origin},data:{login:credentials.login}})
      assert.equal(listing.status(),200)
      const {keys} = await listing.json()
      assert.equal(keys.length,2)
      assert.equal((await context.request.post(inventory,{
        headers:{Origin:origin},data:{login:'another-account'}
      })).status(),401)
      await page.getByRole('button',{name:'Remove a passkey',exact:true}).click()
      const selected = page.getByRole('dialog',{name:'Remove a passkey'})
      await selected.getByLabel('Local sign-in name').fill(credentials.login)
      await selected.getByRole('button',{name:'List passkeys'}).click()
      await selected.getByLabel('Passkey to remove').selectOption(keys[1].id)
      await selected.getByLabel('Current password').fill(credentials.password)
      await selected.getByLabel('Authenticator code').fill(await fresh())
      await selected.getByRole('button',{name:'Verify and remove passkey',exact:true}).click()
      await selected.getByText('Passkey removed.',{exact:true}).waitFor()
      await selected.getByRole('button',{name:'Close',exact:true}).click()
      const retained = await context.request.post(inventory,{headers:{Origin:origin},data:{login:credentials.login}})
      assert.deepEqual((await retained.json()).keys,[keys[0]])
      const second = (await cdp.send('WebAuthn.getCredentials',{authenticatorId})).credentials
        .find(key=>key.credentialId!==original.credentialId)
      assert.ok(second)
      const currentKeys = (await cdp.send('WebAuthn.getCredentials',{authenticatorId})).credentials
      if (currentKeys.some(key=>key.credentialId===original.credentialId)) {
        await cdp.send('WebAuthn.removeCredential',{authenticatorId,credentialId:original.credentialId})
      }
      await page.getByRole('button',{name:'Sign out',exact:true}).click()
      const removed = page.waitForResponse(response=>response.url().endsWith('/api/v1/auth/local/passkeys/finish'))
      await page.getByRole('button',{name:'Sign in with a passkey'}).click()
      assert.equal((await removed).status(),401)
      await cdp.send('WebAuthn.removeCredential',{authenticatorId,credentialId:second.credentialId})
      await cdp.send('WebAuthn.addCredential',{authenticatorId,credential:original})
      const assertion = page.waitForResponse(response=>response.url().endsWith('/api/v1/auth/local/passkeys/finish'))
      await page.getByRole('button',{name:'Sign in with a passkey'}).click()
      const remaining = await assertion
      assert.equal(remaining.status(),200)
      assert.equal((await remaining.json()).actorId,credentials.actor)
      await showNavigation(page)
      await nav.getByRole('button',{name:'Account',exact:true}).click()
      console.log('PASS selected passkey removal preserved the other authenticator and canonical actor')
    }
    const finishPath = origin+'/api/v1/auth/local/passkeys/enroll/finish'
    let stale
    await page.route(finishPath,async route=> {
      stale = route.request().postDataJSON()
      await route.abort()
    })
    await enroll()
    await page.getByText('Passkey enrollment could not be completed.',{exact:true}).waitFor()
    await page.unroute(finishPath)
    assert.ok(stale)
    const keys = (await cdp.send('WebAuthn.getCredentials',{authenticatorId})).credentials
    for (const key of keys) if (key.credentialId!==original.credentialId) {
      await cdp.send('WebAuthn.removeCredential',{authenticatorId,credentialId:key.credentialId})
    }
    if (!keys.some(key=>key.credentialId===original.credentialId)) {
      await cdp.send('WebAuthn.addCredential',{authenticatorId,credential:original})
    }
    await page.getByRole('button',{name:'Remove all passkeys'}).click()
    const dialog = page.getByRole('dialog',{name:'Remove all passkeys'})
    await dialog.getByLabel('Local sign-in name').fill(credentials.login)
    await dialog.getByLabel('Current password').fill(credentials.password)
    await dialog.getByLabel('Authenticator code').fill(await fresh())
    await dialog.getByRole('button',{name:'Verify and remove passkeys'}).click()
    await dialog.getByText('Passkeys removed.',{exact:false}).waitFor()
    await dialog.getByRole('button',{name:'Close',exact:true}).click()
    assert.equal((await context.request.post(finishPath,{headers:{Origin:origin},data:stale})).status(),401)
    await page.getByRole('button',{name:'Sign out',exact:true}).click()
    const assertion = page.waitForResponse(response=>response.url().endsWith('/api/v1/auth/local/passkeys/finish'))
    await page.getByRole('button',{name:'Sign in with a passkey'}).click()
    assert.equal((await assertion).status(),401)
    const native = await context.request.post(origin+'/api/v1/auth/local/login',{
      headers:{Origin:origin},data:{...factors,code:await fresh()}
    })
    assert.equal(native.status(),200)
    assert.equal((await native.json()).actorId,credentials.actor)
    console.log('PASS removed passkey and unfinished registration denial, origin enforcement and native recovery of access')
  } else if (protectedRoles) {
    const ordinary = await browser.newContext({ignoreHTTPSErrors:true})
    const target = credentials.ordinary
    const path = origin+'/api/v1/admin/accounts/administrators'
    const lookup = (client,accountId) => client.post(origin+'/api/v1/admin/accounts/lookup',{
      headers:{Origin:origin},data:{accountId}
    })
    let previousStep = -1
    async function freshCode() {
      const next = (previousStep+1)*30_000
      if (Date.now()<next) await new Promise(resolve=>setTimeout(resolve,next-Date.now()+300))
      if (Date.now()%30_000>28_000) await new Promise(resolve=>setTimeout(resolve,2100))
      previousStep = Math.floor(Date.now()/30_000)
      return totp()
    }
    try {
      assert.equal((await ordinary.request.post(origin+'/api/v1/auth/local/recover',{
        headers:{Origin:origin},data:{login:target.login,password:target.password,code:target.recovery}
      })).status(),200)
      assert.equal((await lookup(ordinary.request,target.actor)).status(),403)
      const anchor = await lookup(context.request,target.backupAdministrator)
      const anchorInfo = await anchor.json()
      assert.equal(anchorInfo.operatorManaged,true)
      const protectedChange = {login:credentials.login,password:credentials.password,code:await freshCode(),
        accountId:target.backupAdministrator,assigned:false}
      const revision = { 'If-Match':`"${anchorInfo.administratorRevision}"`,'Idempotency-Key':randomUUID() }
      assert.equal((await context.request.post(path,{
        headers:{Origin:'https://applications.invalid',...revision},data:protectedChange
      })).status(),403)
      assert.equal((await context.request.post(path,{headers:{Origin:origin,...revision},data:protectedChange})).status(),403)
      await showNavigation(page)
      await nav.getByRole('button',{name:'Manage accounts'}).click()
      await page.getByRole('textbox',{name:'Account ID',exact:true}).fill(target.actor)
      await page.getByRole('button',{name:'Look up account'}).click()
      const change = async (title,result) => {
        await page.getByRole('button',{name:title,exact:true}).click()
        const modal = page.getByRole('dialog',{name:title,exact:true})
        await modal.getByLabel('Administrator sign-in name').fill(credentials.login)
        await modal.getByLabel('Administrator password').fill(credentials.password)
        await modal.getByLabel('Administrator authenticator code').fill(await freshCode())
        await modal.getByRole('button',{name:'Confirm administrator change'}).click()
        await page.getByText(result,{exact:true}).waitFor()
      }
      await change('Appoint account administrator','Account administrator appointed.')
      const granted = await lookup(ordinary.request,target.actor)
      assert.equal(granted.status(),200)
      assert.equal((await granted.json()).canManageAdministrators,false)
      if (Date.now()%30_000>28_000) await new Promise(resolve=>setTimeout(resolve,2100))
      assert.equal((await ordinary.request.post(path,{
        headers:{Origin:origin,'If-Match':'"1"','Idempotency-Key':randomUUID()},
        data:{login:target.login,password:target.password,code:totp(target.seed),accountId:randomUUID(),assigned:true}
      })).status(),403)
      await change('Remove account administrator','Account administrator removed.')
      assert.equal((await lookup(ordinary.request,target.actor)).status(),403)
      console.log('PASS native administrator appointment and withdrawal, no delegation, protected recovery and live revocation')
    } finally { await ordinary.close() }
  } else if (process.env.FP_TEST_APPLICATION_ACCESS === '1') {
    const org = 'org-household'
    const path = origin+'/api/v1/admin/application-access'
    const memberId = credentials.ordinary.actor
    const action = 'org.fuzzypeanut.calendar.read'
    const resource = {organizationId:org,owner:'org.fuzzypeanut.calendar',type:'platform.route',id:'calendar',capabilityVersion:'1.0.0'}
    const current = async () => (await (await context.request.get(path,{headers:{'X-FP-Organization':org}})).json()).revision
    const write = async (change, revision, key = randomUUID(), organization = org, from = origin) =>
      (await context.request.put(path,{
        headers:{Origin:from,'X-FP-Organization':organization,'If-Match':`"${revision}"`,'Idempotency-Key':key},data:change
      })).status()
    const verifyDecision = async decision => {
      const marker = '/fixture-ready/application-access-'+decision
      await rm(marker+'-verified',{force:true})
      await writeFile(marker,'')
      for (let i=0;i<30;i++) {
        try { await readFile(marker+'-verified'); return }
        catch (error) { if (error.code!=='ENOENT') throw error }
        await new Promise(resolve=>setTimeout(resolve,100))
      }
      assert.fail('Authorization decision was not verified')
    }
    const role = {kind:'role',memberId,groupId:'calendar-reader',assigned:true}
    const grant = {kind:'grant',memberId,action,resource,assigned:true}
    const revision = await current()
    assert.equal(await write(role,revision),403)
    assert.equal(await write({...grant,resource:{...resource,id:'private-calendar'}},revision),403)
    assert.equal(await write({...role,groupId:'platform-operators'},revision),403)
    const rule = {kind:'rule',groupId:'calendar-reader',action,effect:'deny',assigned:true}
    assert.equal(await write({...rule,groupId:'platform-operators'},revision),403)
    assert.equal(await write({...rule,action:'org.example.unapproved.read'},revision),403)
    assert.equal(await write(rule,revision,randomUUID(),'org-work'),403)
    assert.equal(await write(role,revision,randomUUID(),'org-work'),403)
    assert.equal(await write(role,revision,randomUUID(),org,'https://applications.invalid'),403)
    const ordinary = await browser.newContext({ignoreHTTPSErrors:true})
    try {
      const {login,password,recovery} = credentials.ordinary
      assert.equal((await ordinary.request.post(origin+'/api/v1/auth/local/recover',{
        headers:{Origin:origin},data:{login,password,code:recovery}
      })).status(),200)
      assert.equal((await ordinary.request.get(path,{headers:{'X-FP-Organization':org}})).status(),403)
      assert.equal((await ordinary.request.put(path,{headers:{Origin:origin,'X-FP-Organization':org,
        'If-Match':`"${revision}"`,'Idempotency-Key':randomUUID()},data:rule})).status(),403)
    } finally { await ordinary.close() }
    assert.equal(await write({...grant,assigned:false,resource:{...resource,id:'private-calendar'}},revision),200)
    await showNavigation(page)
    await nav.getByRole('button',{name:'Application access',exact:true}).click()
    const chooseRole = async change => {
      await page.getByRole('combobox',{name:'Member',exact:true}).selectOption(memberId)
      await page.getByRole('combobox',{name:'Application role',exact:true}).selectOption('calendar-reader')
      await page.getByRole('combobox',{name:'Role change',exact:true}).selectOption({label:change})
      await page.getByRole('button',{name:'Review role change'}).click()
    }
    const chooseRule = async change => {
      await page.getByRole('combobox',{name:'Role to change',exact:true}).selectOption('calendar-reader')
      await page.getByRole('combobox',{name:'Permission',exact:true}).selectOption({label:'Read calendars'})
      await page.getByRole('combobox',{name:'Effect',exact:true}).selectOption('deny')
      await page.getByRole('combobox',{name:'Rule change',exact:true}).selectOption({label:change})
      await page.getByRole('button',{name:'Review rule change'}).click()
    }
    // PRD 0102 PP-01: the page lists the installed plugins' permissions by name. No ID is typed anywhere.
    assert.equal(await page.getByRole('main').getByRole('textbox').count(),0)
    await page.getByRole('combobox',{name:'Group or member',exact:true}).selectOption('member:'+memberId)
    const calendar = page.getByRole('table',{name:'Calendar',exact:true})
    await calendar.getByRole('row').filter({hasText:'Read calendars'}).getByRole('cell',{name:'No',exact:true}).waitFor()
    // Wait for this confirmation's own PUT to complete before reading the status message: consecutive changes
    // show the same message, so a message still visible from the previous change must not end the wait early.
    const confirm = async message => {
      const done = page.waitForResponse(response=>response.url()===path && response.request().method()==='PUT')
      await page.getByRole('button',{name:'Confirm access change'}).click()
      const response = await done
      await page.getByText(message,{exact:true}).waitFor()
      return response.request()
    }
    await chooseRole('Give the role')
    const assigned = await confirm('Role assignment updated.')
    const originalRevision = Number(assigned.headers()['if-match'].replaceAll('"',''))
    const originalKey = assigned.headers()['idempotency-key']
    assert.equal(await write(role,originalRevision,originalKey),200)
    assert.equal(await write({...role,assigned:false},originalRevision,originalKey),409)
    assert.equal(await write(grant,revision),409)
    assert.equal(await write({...rule,effect:'allow',action:'org.fuzzypeanut.calendar.write'},await current()),403)
    await calendar.getByRole('button',{name:'Give Read calendars'}).click()
    await confirm('Access given.')
    await calendar.getByRole('cell',{name:'Yes',exact:true}).waitFor()
    await verifyDecision('allow')
    await calendar.getByRole('button',{name:'Withdraw Read calendars'}).click()
    await confirm('Access withdrawn.')
    await verifyDecision('deny')
    // PP-02: a group receives and loses the permission, effective for its member at once.
    const holder = page.getByRole('combobox',{name:'Group or member',exact:true})
    await holder.selectOption('group:readers')
    await calendar.getByRole('button',{name:'Give Read calendars'}).click()
    await confirm('Access given.')
    await verifyDecision('allow')
    await calendar.getByRole('button',{name:'Withdraw Read calendars'}).click()
    const withdrawing = Date.now()
    await confirm('Access withdrawn.')
    await verifyDecision('deny')
    assert.ok(Date.now()-withdrawing < 5000,'a withdrawal takes effect within 5 seconds')
    console.log('PASS access is given to and withdrawn from a member and a group from lists, effective within 5 seconds')
    await holder.selectOption('member:'+memberId)
    await chooseRole('Withdraw the role')
    await confirm('Role assignment updated.')
    await chooseRule('Add rule')
    const defined = await confirm('Role rule updated.')
    const ruleRevision = Number(defined.headers()['if-match'].replaceAll('"',''))
    const ruleKey = defined.headers()['idempotency-key']
    assert.equal(await write(rule,ruleRevision,ruleKey),200)
    assert.equal(await write({...rule,assigned:false},ruleRevision,ruleKey),409)
    assert.equal(await write({...rule,assigned:false},ruleRevision),409)
    await chooseRule('Remove rule')
    await confirm('Role rule updated.')
    console.log('PASS native role definition, assignments and resource grants, current authorization, fencing and escalation prevention')
    // PRD 0018: rules of a role that a member currently holds.
    await chooseRole('Give the role')
    await confirm('Role assignment updated.')
    await calendar.getByRole('button',{name:'Give Read calendars'}).click()
    await confirm('Access given.')
    await verifyDecision('allow')
    const roles = page.getByRole('combobox',{name:'Role to change',exact:true})
    await roles.locator('option',{hasText:'calendar-reader (assigned)'}).waitFor({state:'attached'})
    assert.deepEqual(await roles.locator('option').allTextContents(),
      ['Select a role','calendar-reader (assigned)','readers (assigned)'])
    const reviewAssigned = async change => {
      await chooseRule(change)
      const dialog = page.getByRole('dialog',{name:'Confirm application access change'})
      await dialog.getByText('calendar-reader is assigned to members.',{exact:false}).waitFor()
      const confirmChange = dialog.getByRole('button',{name:'Confirm access change'})
      assert.equal(await confirmChange.isDisabled(), true)
      await dialog.getByLabel('I understand this changes access for every member assigned to calendar-reader').check()
      const sent = page.waitForRequest(request=>request.url()===path && request.method()==='PUT')
      await confirmChange.click()
      await page.getByText('Role rule updated.',{exact:true}).waitFor()
      return sent
    }
    const held = await reviewAssigned('Add rule')
    await verifyDecision('deny')
    const heldRule = {kind:'rule',groupId:'calendar-reader',action,effect:'deny',assigned:true}
    const heldRevision = Number(held.headers()['if-match'].replaceAll('"',''))
    const heldKey = held.headers()['idempotency-key']
    assert.equal(await write(heldRule,heldRevision,heldKey),200)
    assert.equal(await write({...heldRule,assigned:false},heldRevision,heldKey),409)
    assert.equal(await write(heldRule,heldRevision-1,heldKey),409)
    assert.equal(await write({...heldRule,assigned:false},heldRevision),409)
    await reviewAssigned('Remove rule')
    await verifyDecision('allow')
    const writeAction = 'org.fuzzypeanut.calendar.write'
    assert.equal(await write({...heldRule,effect:'allow',action:writeAction},await current()),403)
    assert.equal(await write({...heldRule,groupId:'self-managed'},await current()),403)
    assert.equal(await write({...heldRule,action:'platform.audit.read'},await current()),403)
    assert.equal(await write({...heldRule,groupId:'platform-operators'},await current()),403)
    assert.equal(await write(heldRule,await current(),randomUUID(),'org-work'),403)
    assert.equal(await write(heldRule,await current(),randomUUID(),org,'https://applications.invalid'),403)
    assert.equal(await write({...heldRule,action:writeAction},await current()),200)
    assert.equal(await write({...heldRule,action:writeAction,assigned:false},await current()),403)
    await verifyDecision('allow')
    console.log('PASS assigned role rule edits change live authorization with confirmation, exact replay, changed intent, stale revision, escalation, tenant and origin refusal')
  } else if (process.env.FP_TEST_CHANGE_PASSWORD === '1') {
    const path = origin+'/api/v1/auth/local/password/change'
    const ordinary = credentials.ordinary
    const newPassword = 'changed test password '+ randomUUID()
    if (Date.now()%30_000>28_000) await new Promise(resolve => setTimeout(resolve,2100))
    const different = {login:ordinary.login,password:ordinary.password,code:totp(ordinary.seed),newPassword}
    const update = (data,from=origin) => context.request.post(path,{headers:{Origin:from},data})
    assert.equal((await update(different,'https://applications.invalid')).status(),403)
    assert.equal((await update(different)).status(),401)
    assert.equal((await update({login:credentials.login,password:'wrong-password',code:totp(),newPassword})).status(),401)
    await showNavigation(page)
    await nav.getByRole('button',{name:'Account',exact:true}).click()
    await page.getByRole('button',{name:'Change password',exact:true}).click()
    const dialog = page.getByRole('dialog',{name:'Change password',exact:true})
    await dialog.getByLabel('Local sign-in name').fill(credentials.login)
    await dialog.getByLabel('Current password').fill(credentials.password)
    await dialog.getByLabel('New password').fill(newPassword)
    const nextStep = (signInStep + 1)*30_000
    if (Date.now()<nextStep) await new Promise(resolve=>setTimeout(resolve,nextStep-Date.now()+300))
    if (Date.now()%30_000>28_000) await new Promise(resolve=>setTimeout(resolve,2100))
    await dialog.getByLabel('Authenticator code').fill(totp())
    await dialog.getByRole('button',{name:'Verify and change password'}).click()
    await dialog.getByText('Password changed.',{exact:false}).waitFor()
    const recover = password => context.request.post(origin+'/api/v1/auth/local/recover',{
      headers:{Origin:origin},data:{login:credentials.login,password,code:credentials.recovery}
    })
    assert.equal((await recover(credentials.password)).status(),401)
    const changed = await recover(newPassword)
    assert.equal(changed.status(),200)
    assert.equal((await changed.json()).actorId,credentials.actor)
    console.log('PASS native password change, account binding, origin denial, old-password rejection and canonical sign-in')
  } else if (process.env.FP_TEST_ROTATE_RECOVERY === '1') {
    const route = origin + '/api/v1/auth/local/recovery-codes/rotate'
    const ordinary = credentials.ordinary
    if (Date.now() % 30_000 > 28_000) await new Promise(resolve => setTimeout(resolve, 2100))
    const different = {login:ordinary.login,password:ordinary.password,code:totp(ordinary.seed)}
    assert.equal((await context.request.post(route, {
      headers:{Origin:'https://applications.invalid'},data:different
    })).status(),403)
    assert.equal((await context.request.post(route, {headers:{Origin:origin},data:different})).status(),401)
    assert.equal((await context.request.post(route, {
      headers:{Origin:origin},data:{login:credentials.login,password:'wrong-password',code:totp()}
    })).status(),401)
    await showNavigation(page)
    await nav.getByRole('button',{name:'Account',exact:true}).click()
    await page.getByRole('button',{name:'Replace recovery codes'}).click()
    const dialog = page.getByRole('dialog',{name:'Replace recovery codes'})
    await dialog.getByLabel('Local sign-in name').fill(credentials.login)
    await dialog.getByLabel('Current password').fill(credentials.password)
    const nextStep = (signInStep + 1) * 30_000
    if (Date.now() < nextStep) await new Promise(resolve => setTimeout(resolve,nextStep - Date.now() + 300))
    if (Date.now() % 30_000 > 28_000) await new Promise(resolve => setTimeout(resolve,2100))
    await dialog.getByLabel('Authenticator code').fill(totp())
    await dialog.getByRole('button',{name:'Verify and replace codes'}).click()
    const list = dialog.getByRole('list',{name:'New recovery codes'})
    await list.waitFor()
    const codes = await list.getByRole('listitem').allTextContents()
    assert.equal(new Set(codes).size,8)
    assert.ok(codes.every(code => /^[A-Za-z0-9_-]{43}$/.test(code)))
    await dialog.getByRole('button',{name:'Close',exact:true}).click()
    await page.getByRole('button',{name:'Replace recovery codes'}).click()
    await dialog.getByLabel('Current password').waitFor()
    assert.equal(await list.count(),0)
    const recover = code => context.request.post(origin+'/api/v1/auth/local/recover',{
      headers:{Origin:origin},data:{login:credentials.login,password:credentials.password,code}
    })
    assert.equal((await recover(credentials.recovery)).status(),401)
    const replacement = await recover(codes[0])
    assert.equal(replacement.status(),200)
    assert.equal((await replacement.json()).actorId,credentials.actor)
    assert.equal((await recover(codes[0])).status(),401)
    console.log('PASS native recovery rotation, origin and account binding, old-code invalidation and replacement single use')
  } else if (process.env.FP_TEST_FEDERATED_ENROLLMENT === '1') {
    // PRD 0008 AC7 against Dex: a federated-only account enrolls native credentials through an administrator's
    // invitation and keeps its federated binding; an authenticator reset later keeps federated sign-in too.
    const accountId = credentials.federatedOnly
    const dexLogin = 'migrate@example.com'
    let adminStep = signInStep
    let memberStep = -1
    async function nextStep(after) {
      const next = (after+1)*30_000
      if (Date.now()<next) await new Promise(resolve=>setTimeout(resolve,next-Date.now()+300))
      if (Date.now()%30_000>28_000) await new Promise(resolve=>setTimeout(resolve,2100))
      return Math.floor(Date.now()/30_000)
    }
    const sessionActor = async client => {
      const current = await client.request.get(origin+'/api/v1/session',{maxRetries:1})
      return current.status()===200 ? (await current.json()).actorId : current.status()
    }
    const opened = []
    async function federatedSignIn() {
      const federated = await browser.newContext({ignoreHTTPSErrors:true})
      opened.push(federated)
      const federatedPage = await federated.newPage()
      await federatedPage.goto(origin)
      await signInWithDex(federatedPage,'fixture-oidc',dexLogin)
      await federatedPage.waitForURL(origin+'/')
      assert.equal(await sessionActor(federated),accountId,'federated sign-in did not reach the federated-only account')
      return federated
    }
    async function enroll(token, login, password) {
      const recipient = await browser.newContext({ignoreHTTPSErrors:true,viewport:{width:320,height:640}})
      opened.push(recipient)
      const enrollment = await recipient.newPage()
      await enrollment.goto(origin)
      await enrollment.getByRole('button',{name:'Use an enrollment invitation'}).click()
      await enrollment.getByLabel('Invitation code',{exact:true}).fill(token)
      await enrollment.getByRole('button',{name:'Open invitation'}).click()
      await enrollment.getByRole('img',{name:'Scan to set up your authenticator'}).waitFor()
      await enrollment.getByText('Enter the setup key manually',{exact:true}).click()
      const setupKey = await enrollment.getByLabel('Authenticator setup key').inputValue()
      const seed = seedFromBase32(setupKey)
      await enrollment.getByLabel('Choose a sign-in name').fill(login)
      await enrollment.getByLabel('Choose a password').fill(password)
      memberStep = await nextStep(memberStep)
      await enrollment.getByLabel('Authenticator verification code').fill(totp(seed))
      await enrollment.getByRole('checkbox',{name:'I saved the recovery codes'}).check()
      const finished = enrollment.waitForResponse(response=>response.url()===origin+'/api/v1/auth/local/enrollment/finish')
      await enrollment.getByRole('button',{name:'Finish enrollment'}).click()
      assert.equal((await finished).status(),200)
      await enrollment.getByText('Enrollment complete.',{exact:false}).waitFor()
      assert.equal((await enrollment.locator('body').innerText()).includes(setupKey),false,'the setup key is shown again')
      return seed
    }
    async function nativeSignIn(login, password, seed) {
      const native = await browser.newContext({ignoreHTTPSErrors:true})
      opened.push(native)
      memberStep = await nextStep(memberStep)
      const answer = await native.request.post(origin+'/api/v1/auth/local/login',{
        headers:{Origin:origin},data:{login,password,code:totp(seed)}
      })
      return {status:answer.status(),actor:await sessionActor(native)}
    }
    const accountInput = page.getByRole('textbox',{name:'Account ID'})
    async function lookUp() {
      await accountInput.fill(accountId)
      await page.getByRole('button',{name:'Look up account'}).click()
      await page.getByRole('heading',{name:'Account status'}).waitFor()
      await page.getByText(accountId,{exact:true}).waitFor()
    }
    try {
      // Before any native credential exists, Dex sign-in reaches the canonical account, which offers an invitation only.
      await federatedSignIn()
      await showNavigation(page)
      await nav.getByRole('button',{name:'Manage accounts'}).click()
      await lookUp()
      await page.getByRole('button',{name:'Issue enrollment invitation'}).waitFor()
      assert.equal(await page.getByRole('button',{name:'Reset authenticator'}).count(),0)
      const invitationsPath = origin+'/api/v1/admin/accounts/invitations'
      const issuing = page.waitForResponse(response=>response.url()===invitationsPath)
      await page.getByRole('button',{name:'Issue enrollment invitation'}).click()
      const issued = await issuing
      assert.equal(issued.status(),200)
      assert.deepEqual(Object.keys(await issued.json()),['expiresAt'])
      const token = await page.getByRole('textbox',{name:'Enrollment invitation code'}).inputValue()
      const login = 'federated-member-'+randomUUID().slice(0,8)
      const password = 'federated member native password'
      const seed = await enroll(token,login,password)
      const native = await nativeSignIn(login,password,seed)
      assert.deepEqual(native,{status:200,actor:accountId},'the invitation enrolled a different account')
      const afterEnrollment = await federatedSignIn()
      console.log('PASS a federated-only account enrolled native credentials through an administrator invitation in the shared interaction, signs in natively as the same canonical account and keeps Dex sign-in')

      // A reset retires the native factors and sessions but keeps the federated binding.
      await page.getByRole('button',{name:'Hide invitation'}).click()
      await lookUp()
      await page.getByRole('button',{name:'Reset authenticator'}).click()
      const resetDialog = page.getByRole('dialog',{name:'Reset authenticator'})
      await resetDialog.getByLabel('Administrator sign-in name').fill(credentials.login)
      await resetDialog.getByLabel('Administrator password').fill(credentials.password)
      adminStep = await nextStep(adminStep)
      await resetDialog.getByLabel('Administrator authenticator code').fill(totp())
      const resetting = page.waitForResponse(response=>response.url()===origin+'/api/v1/admin/accounts/authenticator-reset')
      await resetDialog.getByRole('button',{name:'Confirm authenticator reset'}).click()
      const resetAnswer = await resetting
      assert.equal(resetAnswer.status(),200,await resetAnswer.text())
      assert.deepEqual(Object.keys(await resetAnswer.json()),['expiresAt'])
      await page.getByText('Authenticator reset.',{exact:false}).waitFor()
      const resetToken = await page.getByRole('textbox',{name:'Enrollment invitation code'}).inputValue()
      assert.equal(await sessionActor(afterEnrollment),401,'a session from before the reset still works')
      assert.equal((await nativeSignIn(login,password,seed)).status,401,'the retired native factors still sign in')
      await federatedSignIn()
      console.log('PASS an authenticator reset of the account revoked its sessions and native factors and kept federated Dex sign-in to the same canonical account')

      const newPassword = 'federated member password after reset'
      const resetSeed = await enroll(resetToken,login,newPassword)
      assert.deepEqual(await nativeSignIn(login,newPassword,resetSeed),{status:200,actor:accountId},
        'the reset invitation enrolled a different account')
      await federatedSignIn()
      console.log('PASS the reset invitation re-enrolled native credentials for the same canonical account, and Dex sign-in still works')
    } finally {
      for (const client of opened) await client.close()
    }
  } else if (process.env.FP_TEST_ACCOUNT_ADMIN === '1') {
    const target = credentials.ordinary
    const lookupPath = origin + '/api/v1/admin/accounts/lookup'
    const statusPath = origin + '/api/v1/admin/accounts/status'
    const lookup = (client, accountId, from = origin) => client.post(lookupPath, {
      headers:{Origin:from},data:{accountId}
    })
    const ordinary = await browser.newContext({ignoreHTTPSErrors:true})
    try {
      const recover = code => ordinary.request.post(origin + '/api/v1/auth/local/recover', {
        headers:{Origin:origin},data:{login:target.login,password:target.password,code}
      })
      assert.equal((await recover(target.recovery)).status(),200)
      assert.equal((await lookup(ordinary.request,target.actor)).status(),403)
      assert.equal((await lookup(context.request,target.actor,'https://applications.invalid')).status(),403)
      await showNavigation(page)
      await nav.getByRole('button',{name:'Manage accounts'}).click()
      const createPath = origin + '/api/v1/admin/accounts'
      const creationData = {displayName:'New household account'}
      const foreign = await context.request.post(createPath,{
        headers:{Origin:'https://applications.invalid','Idempotency-Key':crypto.randomUUID()},data:creationData
      })
      assert.equal(foreign.status(),403)
      assert.equal((await ordinary.request.post(createPath,{
        headers:{Origin:origin,'Idempotency-Key':crypto.randomUUID()},data:creationData
      })).status(),403)
      await page.getByRole('textbox',{name:'Account display name'}).fill(creationData.displayName)
      const creationResponse = page.waitForResponse(response =>
        response.url() === createPath && response.request().method() === 'POST')
      await page.getByRole('button',{name:'Create account',exact:true}).click()
      const created = await creationResponse
      assert.equal(created.status(),200)
      const {accountId} = await created.json()
      await page.getByText(`Created account ${accountId}. Sign-in requires enrollment.`).waitFor()
      const createHeaders = {Origin:origin,'Idempotency-Key':created.request().headers()['idempotency-key']}
      const replay = await context.request.post(createPath,{headers:createHeaders,data:creationData})
      assert.equal(replay.status(),200)
      assert.deepEqual(await replay.json(),{accountId})
      assert.equal((await context.request.post(createPath,{headers:createHeaders,
        data:{displayName:'Changed request'}})).status(),409)
      const input = page.getByRole('textbox',{name:'Account ID'})
      assert.equal(await input.inputValue(),accountId)
      await page.getByRole('button',{name:'Look up account'}).click()
      await page.getByRole('heading',{name:'Account status'}).waitFor()
      if (process.env.FP_TEST_ENROLLMENT === '1') {
        const invitations = origin+'/api/v1/admin/accounts/invitations'
        const responsePending = page.waitForResponse(response => response.url()===invitations)
        await page.getByRole('button',{name:'Issue enrollment invitation'}).click()
        const issued = await responsePending
        assert.equal(issued.status(),200)
        const invitation = page.getByRole('textbox',{name:'Enrollment invitation code'})
        await invitation.waitFor()
        const token = await invitation.inputValue()
        const key = issued.request().headers()['idempotency-key']
        const invite = (client,from,body) => client.post(invitations,{
          headers:{Origin:from,'Idempotency-Key':key},data:body
        })
        assert.equal((await invite(ordinary.request,origin,{accountId,token})).status(),403)
        assert.equal((await invite(context.request,'https://applications.invalid',{accountId,token})).status(),403)
        const retry = await invite(context.request,origin,{accountId,token})
        assert.equal(retry.status(),200)
        assert.deepEqual(await retry.json(),await issued.json())
        assert.equal((await invite(context.request,origin,{accountId,token:'A'.repeat(43)})).status(),409)
        const recipient = await browser.newContext({ignoreHTTPSErrors:true,viewport:{width:320,height:640}})
        try {
          const setupPath = origin+'/api/v1/auth/local/enrollment/setup'
          assert.equal((await recipient.request.post(setupPath,{
            headers:{Origin:origin},data:{token:'A'.repeat(43)}
          })).status(),401)
          const enrollment = await recipient.newPage()
          await enrollment.goto(origin)
          await enrollment.getByRole('button',{name:'Use an enrollment invitation'}).click()
          await enrollment.getByLabel('Invitation code',{exact:true}).fill(token)
          await enrollment.getByRole('button',{name:'Open invitation'}).click()
          const qr = enrollment.getByRole('img',{name:'Scan to set up your authenticator'})
          await qr.waitFor()
          assert.equal(await qr.evaluate(canvas => {
            const pixels = canvas.getContext('2d').getImageData(0,0,canvas.width,canvas.height).data
            return pixels.some((value,index) => index % 4 === 3 && value === 255)
          }),true)
          await enrollment.getByText('Enter the setup key manually',{exact:true}).click()
          const seedInput = enrollment.getByLabel('Authenticator setup key')
          await seedInput.waitFor()
          const seed = seedFromBase32(await seedInput.inputValue())
          const password = 'new household login password'
          await enrollment.getByLabel('Choose a sign-in name').fill(target.login)
          await enrollment.getByLabel('Choose a password').fill(password)
          await enrollment.getByLabel('Authenticator verification code').fill(totp(seed))
          await enrollment.getByRole('checkbox',{name:'I saved the recovery codes'}).check()
          await enrollment.getByRole('button',{name:'Finish enrollment'}).click()
          await enrollment.getByText('Choose a different sign-in name.',{exact:false}).waitFor()
          await enrollment.getByLabel('Choose a sign-in name').fill('new-household-seat')
          await enrollment.getByLabel('Choose a password').fill(password)
          if (Date.now()%30_000>28_000) await new Promise(resolve=>setTimeout(resolve,2100))
          await enrollment.getByLabel('Authenticator verification code').fill(totp(seed))
          const finishPath = origin+'/api/v1/auth/local/enrollment/finish'
          const finishPending = enrollment.waitForResponse(response=>response.url()===finishPath)
          await enrollment.getByRole('button',{name:'Finish enrollment'}).click()
          const finished = await finishPending
          assert.equal(finished.status(),200)
          await enrollment.getByText('Enrollment complete.',{exact:false}).waitFor()
          assert.equal((await recipient.request.post(finishPath,{
            headers:{Origin:origin},data:finished.request().postDataJSON()
          })).status(),409)
          await enrollment.getByRole('button',{name:'Return to sign in'}).click()
          await enrollment.getByLabel('Sign-in name',{exact:true}).fill('new-household-seat')
          await enrollment.getByLabel('Password',{exact:true}).fill(password)
          await enrollment.getByLabel('Verification code',{exact:true}).fill(totp(seed))
          const loginPending = enrollment.waitForResponse(response=>response.url().endsWith('/api/v1/auth/local/login'))
          await enrollment.getByRole('button',{name:'Sign in',exact:true}).click()
          const login = await loginPending
          assert.equal(login.status(),200)
          assert.equal((await login.json()).actorId,accountId)
          console.log('PASS account invitation, exact replay, login conflict, enrollment replay denial and canonical sign-in')
        } finally { await recipient.close() }
      }
      const find = async id => {
        await input.fill(id)
        await page.getByRole('button',{name:'Look up account'}).click()
      }
      await find(credentials.actor)
      await page.getByText('This administrator account is managed through the installation operator.').waitFor()
      const protectedWrite = await context.request.put(statusPath, {
        headers:{Origin:origin,'If-Match':'"1"','Idempotency-Key':crypto.randomUUID()},
        data:{accountId:credentials.actor,enabled:false}
      })
      assert.equal(protectedWrite.status(),403)
      await find(target.actor)
      await page.getByRole('button',{name:'Suspend account'}).click()
      const dialog = page.getByRole('dialog',{name:'Suspend account'})
      await dialog.waitFor()
      await page.keyboard.press('Escape')
      await dialog.waitFor({state:'hidden'})
      assert.equal((await ordinary.request.get(origin+'/api/v1/session')).status(),200)
      await page.getByRole('button',{name:'Suspend account'}).click()
      const pending = page.waitForRequest(request => request.url().endsWith('/api/v1/admin/accounts/status'))
      await dialog.getByRole('button',{name:'Confirm suspension'}).click()
      const sent = await pending
      await page.getByText('Account suspended.',{exact:true}).waitFor()
      assert.equal((await ordinary.request.get(origin+'/api/v1/session')).status(),401)
      const headers = {Origin:origin,'If-Match':sent.headers()['if-match'],
        'Idempotency-Key':sent.headers()['idempotency-key']}
      assert.equal((await context.request.put(statusPath,{headers,data:sent.postDataJSON()})).status(),200)
      assert.equal((await context.request.put(statusPath,{headers,data:{accountId:target.actor,enabled:true}})).status(),409)
      assert.equal((await context.request.put(statusPath,{headers:{...headers,'Idempotency-Key':crypto.randomUUID()},
        data:{accountId:target.actor,enabled:true}})).status(),409)
      await page.getByRole('button',{name:'Restore account'}).click()
      await page.getByRole('button',{name:'Confirm restoration'}).click()
      await page.getByText('Account restored.',{exact:true}).waitFor()
      assert.equal((await ordinary.request.get(origin+'/api/v1/session')).status(),401)
      assert.equal((await recover(target.secondRecovery)).status(),200)
      const restored = await ordinary.request.get(origin+'/api/v1/session')
      assert.equal(restored.status(),200)
      assert.equal((await restored.json()).actorId,target.actor)
    } finally { await ordinary.close() }
    console.log('PASS native account creation, lookup, suspension and restoration, replay, stale revision, protection and old session rejection')
  } else if (process.env.FP_TEST_ORGANIZATION_ADD === '1') {
    const path = '/api/v1/admin/organization-members/addition'
    const org = 'org-household'
    const ordinary = await browser.newContext({ignoreHTTPSErrors:true})
    try {
      const {login,password,recovery,actor} = credentials.ordinary
      assert.equal((await ordinary.request.post(origin + '/api/v1/auth/local/recover', {
        headers:{Origin:origin}, data:{login,password,code:recovery}
      })).status(),200)
      const memberships = async () => (await (await ordinary.request.get(origin + '/api/v1/session/organizations')).json()).organizations
      assert.deepEqual(await memberships(),[])
      await showNavigation(page)
      await nav.getByRole('button',{name:'Membership',exact:true}).click()
      await page.getByLabel('Account ID to add').fill(actor)
      const pending = page.waitForResponse(response => response.url().endsWith(path) && response.request().method() === 'POST')
      await page.getByRole('button',{name:'Add membership',exact:true}).click()
      const result = await pending
      assert.equal(result.status(),200)
      await page.getByText('Membership added.',{exact:true}).waitFor()
      assert.deepEqual(await memberships(),[org])
      const sent = await result.request().allHeaders()
      const headers = {Origin:origin,'X-FP-Organization':org,
        'If-Match':sent['if-match'],'Idempotency-Key':sent['idempotency-key']}
      const add = (memberId,changes={}) => context.request.post(origin+path,{headers:{...headers,...changes},data:{memberId}})
      assert.equal((await add(actor)).status(),200)
      assert.equal((await add(actor,{Origin:'https://outside.invalid'})).status(),403)
      assert.equal((await add(actor,{'X-FP-Organization':'org-work'})).status(),403)
      assert.equal((await add(randomUUID(),{'If-Match':`"${(await result.json()).revision}"`,
        'Idempotency-Key':randomUUID()})).status(),409)
      assert.equal((await add(credentials.ordinary.disabled,{'If-Match':`"${(await result.json()).revision}"`,
        'Idempotency-Key':randomUUID()})).status(),409)
      assert.equal((await add(randomUUID())).status(),409)
      assert.equal((await ordinary.request.post(origin+path,{headers,data:{memberId:credentials.actor}})).status(),403)
    } finally { await ordinary.close() }
    console.log('PASS native membership addition, session membership refresh, exact replay and scope rejection')
  } else if (process.env.FP_TEST_ORGANIZATION_MEMBERS === '1') {
    const path = '/api/v1/admin/organization-members'
    const org = 'org-household'
    const ordinary = await browser.newContext({ignoreHTTPSErrors:true})
    try {
      const {login,password,recovery,actor} = credentials.ordinary
      assert.equal((await ordinary.request.post(origin + '/api/v1/auth/local/recover', {
        headers:{Origin:origin}, data:{login,password,code:recovery}
      })).status(), 200)
      const memberships = async () => (await (await ordinary.request.get(origin + '/api/v1/session/organizations')).json()).organizations
      assert.deepEqual(await memberships(), [org])
      await showNavigation(page)
      await nav.getByRole('button',{name:'Membership',exact:true}).click()
      const member = page.getByRole('combobox',{name:'Member account ID'})
      await member.selectOption(actor)
      await page.getByRole('button',{name:'Remove membership',exact:true}).click()
      await page.getByRole('dialog').waitFor()
      await page.keyboard.press('Escape')
      await page.getByRole('dialog').waitFor({state:'hidden'})
      assert.deepEqual(await memberships(), [org])
      await page.getByRole('button',{name:'Remove membership',exact:true}).click()
      const pending = page.waitForResponse(response => response.url().endsWith(path) && response.request().method() === 'DELETE')
      await page.getByRole('button',{name:'Confirm membership removal'}).click()
      const result = await pending
      assert.equal(result.status(), 200)
      await page.getByText('Membership removed.',{exact:true}).waitFor()
      assert.deepEqual(await memberships(), [])
      const sent = await result.request().allHeaders()
      const headers = {Origin:origin,'X-FP-Organization':org,
        'If-Match':sent['if-match'],'Idempotency-Key':sent['idempotency-key']}
      const remove = (memberId, changes = {}) =>
        context.request.delete(origin+path,{headers:{...headers,...changes},data:{memberId}})
      assert.equal((await remove(actor)).status(),200)
      assert.equal((await remove(randomUUID())).status(),409)
      assert.equal((await remove(actor,{Origin:'https://outside.invalid'})).status(),403)
      assert.equal((await remove(actor,{'X-FP-Organization':'org-work'})).status(),403)
      const revision = (await result.json()).revision
      assert.equal((await remove(credentials.actor,{'If-Match':`"${revision}"`,
        'Idempotency-Key':randomUUID()})).status(),409)
      assert.equal((await ordinary.request.delete(origin+path,{headers,data:{memberId:credentials.actor}})).status(),403)
    } finally { await ordinary.close() }
    console.log('PASS native membership removal, cancellation, active membership withdrawal, scoped replay and protected administrator rejection')
  } else if (process.env.FP_TEST_SERVER_SETTINGS === '1') {
    const path = '/api/v1/admin/server-appearance'
    const headers = {Origin:origin, 'X-FP-Organization':'org-household'}
    const appSettings = origin + '/api/v1/admin/application-settings/'
    const appId = 'org.fuzzypeanut.calendar'
    const digest = appId + '.digest'
    const server = appSettings + 'server/' + appId
    const local = appSettings + 'organization/' + appId
    const managed = async (url, status = 200, extra = {}) => {
      const result = await context.request.get(url,{headers:{...headers,...extra}})
      assert.equal(result.status(), status, url)
      if (status === 200) {
        assert.equal(result.headers()['cache-control'],'no-store')
        return result.json()
      }
    }
    const change = {requestId:randomUUID(),revision:0,values:{[digest]:{value:true,locked:false}}}
    const update = (data,extra = {}) => context.request.put(local,{headers:{...headers,...extra},data})
    assert.deepEqual((await managed(appSettings+'server')).applications,[{id:appId,label:'Calendar'}])
    const diagnosis = origin + '/api/v1/admin/application-diagnosis/' + credentials.ordinary.actor
    const detail = diagnosis + '/' + appId
    assert.deepEqual((await managed(diagnosis)).applications,[{id:appId,label:'Calendar'}])
    const recheck = diagnosis+'?plugin='+appId
    assert.deepEqual((await managed(recheck)).applications,[{id:appId,label:'Calendar'}])
    assert.deepEqual(await managed(diagnosis+'?plugin=org.example.other'),{applications:[],unavailable:false})
    await managed(diagnosis+'?plugin=',400)
    await managed(recheck+'&plugin='+appId,400)
    await managed(diagnosis+'?organization=org-work',400)
    await managed(detail+'?plugin='+appId,400)
    await managed(appSettings+'server?plugin='+appId,400)
    const diagnostic = await managed(detail)
    assert.equal(diagnostic.settings.length,8)
    assert.deepEqual(diagnostic.diagnosis.values[appId+'.limits'],{private:true,set:false})
    assert.deepEqual(diagnostic.diagnosis.values[appId+'.collections'],{private:true,set:true})
    assert.equal(diagnostic.settings.find(s=>s.id===appId+'.used').readOnly,true)
    assert.deepEqual(diagnostic.diagnosis.values[appId+'.used'],{value:128,source:'personal'})
    assert.deepEqual(diagnostic.diagnosis.values[appId+'.weekends'],{value:false,source:null})
    assert.equal(diagnostic.diagnosis.values[appId+'.days'].byResource.primary.valueSource,'server')
    assert.deepEqual(diagnostic.diagnosis.values[appId+'.note'],{private:true,set:true})
    assert.deepEqual(diagnostic.diagnosis.values[digest],{value:false,source:'personal',locked:false})
    assert.deepEqual(diagnostic.diagnosis.values[appId+'.tags'],[{value:'team',source:'organization'}])
    await managed(detail.replace(credentials.ordinary.actor,randomUUID()),403)
    await managed(detail,403,{Origin:'https://outside.invalid'})
    await managed(detail+'?organization=org-work',400)
    await managed(detail.replace(credentials.ordinary.actor,'member'),400)
    assert.equal((await context.request.put(detail,{headers,data:change})).status(),405)
    await writeFile('/fixture-ready/unsafe-diagnosis','')
    const unsafe = await context.request.get(detail,{headers})
    assert.equal(unsafe.status(),503)
    assert.doesNotMatch(await unsafe.text(),/hidden-body/)
    await rm('/fixture-ready/unsafe-diagnosis')
    const history = origin+'/api/v1/account/settings-access'
    assert.deepEqual(await managed(history),{items:[],before:null})
    await managed(history+'?member='+credentials.ordinary.actor,400)
    await managed(history+'?before=0',400)
    const recording = async command=>{
      const marker = '/fixture-ready/'+command+'-diagnosis-recording'
      await writeFile(marker,'')
      for (let attempt=0;attempt<100;attempt++) {
        if (await readFile(marker+'-done').then(()=>true,()=>false)) return
        await page.waitForTimeout(50)
      }
      assert.fail('Audit grant did not change')
    }
    const check = (inputs,changes={},url=detail+'/'+appId+'.tags') =>
      context.request.post(url,{headers:{...headers,...changes},data:{inputs}})
    const hiddenTag = await check({tag:'team'})
    assert.equal(hiddenTag.status(),200)
    assert.equal(hiddenTag.headers()['cache-control'],'no-store')
    assert.deepEqual(await hiddenTag.json(),{result:'Hidden by Organization settings.',
      details:[{text:'team',source:'organization',since:'2026-12-24T10:00:00Z'}]})
    assert.deepEqual(await (await check({tag:'other',note:'a note'})).json(),{result:'Not hidden.',details:[]})
    for (const inputs of [{},{note:'no tag'},{tag:''},{tag:'x'.repeat(41)},{tag:'team',member:credentials.actor},{tag:'malformed'}]) {
      const refused = await check(inputs)
      assert.equal(refused.status(),400)
      assert.doesNotMatch(await refused.text(),/hidden-body/)
    }
    const unsafeAnswer = await check({tag:'unsafe'})
    assert.equal(unsafeAnswer.status(),503)
    assert.doesNotMatch(await unsafeAnswer.text(),/hidden-body/)
    assert.equal((await check({tag:'team'},{Origin:'https://outside.invalid'})).status(),403)
    assert.equal((await check({tag:'team'},{'X-FP-Organization':'org-work'})).status(),403)
    assert.equal((await check({tag:'team'},{},detail+'/'+digest)).status(),403)
    assert.equal((await check({tag:'team'},{},detail+'/'+appId+'.note')).status(),403)
    assert.equal((await check({tag:'team'},{},detail.replace(credentials.ordinary.actor,randomUUID())+'/'+appId+'.tags')).status(),403)
    await recording('pause')
    const unrecorded = await check({tag:'team'})
    assert.equal(unrecorded.status(),503)
    assert.doesNotMatch(await unrecorded.text(),/team|Hidden/)
    const blocked = await context.request.get(detail,{headers})
    assert.equal(blocked.status(),503)
    assert.doesNotMatch(await blocked.text(),/diagnosis|settings|private/)
    await recording('restore')
    const memberContext = await browser.newContext({ignoreHTTPSErrors:true})
    try {
      const {login,password,recovery} = credentials.ordinary
      assert.equal((await memberContext.request.post(origin+'/api/v1/auth/local/recover',
        {headers:{Origin:origin},data:{login,password,code:recovery}})).status(),200)
      const accesses = async (suffix='')=>{
        const result = await memberContext.request.get(history+suffix,{headers})
        assert.equal(result.status(),200)
        assert.equal(result.headers()['cache-control'],'no-store')
        return result.json()
      }
      // One diagnosis and the two answered checks. A refused, invalid or unrecorded one disclosed nothing.
      const first = await accesses()
      assert.equal(first.items.length,3)
      assert.deepEqual(first.items.map(row=>row.testId),[appId+'.tags',appId+'.tags',undefined])
      for (const {testId,...row} of first.items) {
        assert.deepEqual(row,{actorId:credentials.actor,applicationId:appId,occurredAt:row.occurredAt})
        assert.ok(Number.isFinite(Date.parse(row.occurredAt)))
      }
      assert.equal((await memberContext.request.get(history,{headers:{...headers,'X-FP-Organization':'org-work'}})).status(),403)
      const memberPage = await memberContext.newPage()
      await memberPage.goto(origin)
      await showNavigation(memberPage)
      await memberPage.getByRole('navigation',{name:'Workspace'}).getByRole('button',{name:'Account',exact:true}).click()
      const access = memberPage.getByRole('region',{name:'Settings access'})
      await access.getByRole('button',{name:'View settings access'}).click()
      await access.getByText(credentials.actor,{exact:true}).first().waitFor()
      await access.getByText(appId,{exact:true}).first().waitFor()
      assert.equal(await access.getByRole('listitem').filter({hasText:'Test '+appId+'.tags'}).count(),2)
      for(let i=0;i<20;i++) await managed(detail)
      const latest = await accesses()
      assert.equal(latest.items.length,20)
      assert.ok(Number.isSafeInteger(latest.before))
      assert.deepEqual(await accesses('?before='+latest.before),first)
      await access.getByRole('button',{name:'Show latest access'}).click()
      await access.getByRole('button',{name:'Show older access'}).click()
      await access.getByRole('button',{name:'Show older access'}).waitFor({state:'detached'})
      assert.equal(await access.getByRole('listitem').count(),3)
      console.log('PASS a durable disclosure is required and only the selected member can browse their value-free access history')
      console.log('PASS a declared application test needs a diagnosis grant and a receipt, takes only its inputs and refuses an unsafe answer')
    } finally { await memberContext.close() }
    const empty = await managed(server)
    assert.deepEqual(empty.settings.map(s=>s.id).sort(),[digest,appId+'.days',appId+'.tags'].sort())
    assert.deepEqual(empty.snapshot,{revision:0,values:{}})
    assert.ok(!Object.hasOwn(empty,'inherited'))
    const workspaceRecords = await managed(local)
    assert.deepEqual(workspaceRecords.inherited,{})
    assert.equal(workspaceRecords.workspaceOrigin,'https://applications.invalid')
    assert.ok(!Object.hasOwn(empty,'workspaceOrigin'))
    assert.ok(!Object.hasOwn(diagnostic,'workspaceOrigin'))
    assert.deepEqual(workspaceRecords.settings.filter(s=>s.editor==='application').map(s=>s.id).sort(),
      [appId+'.collections',appId+'.limits'])
    assert.deepEqual(workspaceRecords.snapshot.values,{})
    for (const [id,raw] of [['.limits',42],['.collections',['entry']]]) {
      for (const value of [raw,null]) {
        const result = await update({...change,values:{...change.values,[appId+id]:value}})
        assert.equal(result.status(),400)
      }
    }
    await writeFile('/fixture-ready/legacy-settings','')
    assert.ok(!Object.hasOwn(await managed(local),'inherited'))
    await rm('/fixture-ready/legacy-settings')
    await writeFile('/fixture-ready/invalid-inheritance','')
    const leaked = await context.request.get(local,{headers})
    assert.equal(leaked.status(),503)
    assert.doesNotMatch(await leaked.text(),/foreign-organization/)
    await rm('/fixture-ready/invalid-inheritance')
    await writeFile('/fixture-ready/unexpected-origin','')
    const substituted = await context.request.get(local,{headers})
    assert.equal(substituted.status(),503)
    assert.doesNotMatch(await substituted.text(),/another\.invalid/)
    await rm('/fixture-ready/unexpected-origin')
    await managed(server+'?organization=org-work',400)
    await managed(appSettings+'personal/'+appId,400)
    await managed(server,403,{Origin:'https://applications.invalid'})
    assert.equal((await context.request.get(origin+'/api/v1/plugins/'+appId+'/settings/server',{headers})).status(),404)
    assert.equal((await update(change,{Origin:'https://applications.invalid'})).status(),403)
    for (const invalid of [{actor:credentials.actor},{organization:'org-work'},
      {values:{[appId+'.note']:'not managed'}},{values:{[digest]:false}}]) {
      assert.equal((await update({...change,...invalid})).status(),400)
    }
    // A faulty workload must not send details of unrelated tenants to this origin.
    for (const revision of [95,96,97,98,99]) {
      const values = revision===95 || revision===97 ? {[appId+'.days']:{max:45}} : change.values
      const invalid = await update({values,revision,requestId:randomUUID()})
      assert.equal(invalid.status(),503)
      assert.doesNotMatch(await invalid.text(),/foreign-organization/)
    }
    assert.equal((await update({...change,inherited:{}})).status(),400)
    const saved = await update(change,{'Idempotency-Key':randomUUID()})
    assert.equal(saved.status(),200)
    const receipt = await saved.json()
    assert.ok(!Object.hasOwn(receipt,'inherited'))
    assert.deepEqual(receipt.snapshot,{revision:1,values:change.values})
    assert.deepEqual((await managed(local)).snapshot.values,change.values)
    assert.deepEqual(await managed(server),empty)
    const conflict = await update({...change,requestId:randomUUID()})
    assert.equal(conflict.status(),409)
    assert.deepEqual(await conflict.json(),{code:'STALE_REVISION'})
    console.log('PASS scoped settings use the signed application and exact level, without exposing application routes')
    // The application splits reading and changing its settings. Either grant
    // alone is not enough for a write, which also returns the whole level.
    const grant = async (marker, method, status) => {
      await writeFile('/fixture-ready/'+marker,'')
      let crossed = false
      for (let i=0;i<50;i++) {
        const result = method === 'PUT' ? await update(change) : await context.request.get(local,{headers})
        if (result.status() === status) {
          // The one write that is under way when the grant ends is refused with an unknown outcome.
          if (!crossed && marker === 'revoke-managed-write' &&
              (await result.json()).code === 'OPERATION_OUTCOME_UNKNOWN') { crossed = true; continue }
          return result
        }
        if (marker === 'restore-managed-write' && result.status() === 403) {
          assert.deepEqual(await result.json(),{code:'OPERATION_DENIED'})
        }
        // Later writes never reach the application. The Gateway says so also when its own check ran out of time.
        if (crossed) assert.deepEqual([result.status(),await result.json()],[503,{code:'OPERATION_NOT_DISPATCHED'}])
        await page.waitForTimeout(100)
      }
      assert.fail('The settings route grant did not change')
    }
    const writeRefused = await grant('revoke-managed-write','PUT',403)
    assert.deepEqual(await writeRefused.json(),{code:'OPERATION_DENIED'})
    assert.deepEqual((await managed(local)).snapshot,receipt.snapshot)
    assert.deepEqual((await grant('restore-managed-write','PUT',200).then(r=>r.json())).snapshot,receipt.snapshot)
    await grant('revoke-managed-read','GET',403)
    const readRefused = await update(change)
    assert.equal(readRefused.status(),403)
    assert.deepEqual(await readRefused.json(),{code:'OPERATION_DENIED'})
    assert.deepEqual((await managed(appSettings+'organization')).applications,[])
    await grant('restore-managed-read','GET',200)
    assert.deepEqual((await managed(local)).snapshot,receipt.snapshot)
    console.log('PASS a managed write needs the separate read and write route permissions, including an exact retry')
    const get = async () => {
      const response = await context.request.get(origin + path, {headers})
      assert.equal(response.status(), 200)
      return response.json()
    }
    await showNavigation(page)
    // The first read fails, with its transport retry. The next one misses the application, whose check was too slow.
    let early = 0
    await page.route(appSettings+'server', route => ++early <= 2 ? route.abort('internetdisconnected')
      : early === 3 ? route.fulfill({json:{applications:[],unavailable:true}}) : route.continue())
    await nav.getByRole('button', {name:'Server settings', exact:true}).click()
    const earlyPanel = page.getByRole('region',{name:'Application settings',exact:true})
    await earlyPanel.getByText('Some application settings are unavailable. Trying again…',{exact:true}).waitFor()
    assert.equal(await earlyPanel.getByRole('status').count(),0)
    const typing = page.getByLabel('Member account ID')
    await typing.fill('not sent yet')
    await earlyPanel.getByRole('button',{name:'Calendar settings',exact:true}).waitFor()
    await earlyPanel.getByRole('status').filter({hasText:'All application settings are available again.'}).waitFor()
    assert.equal(early,4)
    assert.equal(await typing.inputValue(),'not sent yet')
    assert.ok(await typing.evaluate(input => input === document.activeElement))
    await typing.fill('')
    await page.unroute(appSettings+'server')
    console.log('PASS an open settings page finds a missing application by itself, says so once and keeps focus and unsaved input')
    await page.getByText('No server theme is set.').waitFor()
    const days = appId+'.days'
    const tags = appId+'.tags'
    const settingsPanel = (tab,title='Application settings')=>tab.getByRole('region',{name:title,exact:true})
    const dialogFor = (tab,title='Calendar settings')=>tab.getByRole('dialog',{name:title,exact:true})
    const submit = dialog=>dialog.getByRole('button',{name:'Save application setting',exact:true})
    const fieldIn = dialog=>dialog.getByRole('combobox',{name:'Setting',exact:true})
    const closeSettings = async dialog=>{
      await dialog.getByRole('button',{name:'Close',exact:true}).click()
      await dialog.waitFor({state:'hidden'})
    }
    const saveSetting = async (tab,dialog,url,button=submit(dialog))=>{
      const received = tab.waitForResponse(r=>r.url()===url && r.request().method()==='PUT')
      await button.click()
      const result = await received
      assert.equal(result.status(),200)
      await dialog.getByText('Application setting saved.',{exact:true}).waitFor()
      return result.request().postDataJSON()
    }
    const inspect = async tab => {
      const panel = settingsPanel(tab,'Member settings')
      await panel.getByLabel('Member account ID').fill(credentials.ordinary.actor)
      await panel.getByRole('combobox',{name:'Application',exact:true}).selectOption(appId)
      await panel.getByRole('button',{name:'View settings'}).click()
      const report = panel.getByRole('region',{name:'Effective settings'})
      await report.waitFor()
      assert.equal(await report.getByRole('button',{name:/Save|Apply/}).count(),0)
      return {panel, report}
    }
    const {panel:memberPanel,report:memberReport} = await inspect(page)
    const inspectField = memberReport.getByRole('combobox',{name:'Setting',exact:true})
    await inspectField.selectOption(digest)
    await memberReport.getByText('Current value from Personal · Off').waitFor()
    await inspectField.selectOption(appId+'.weekends')
    await memberReport.getByText('Built-in default · Off',{exact:true}).waitFor()
    await inspectField.selectOption(appId+'.used')
    await memberReport.getByText('Calculated for this member · 128',{exact:true}).waitFor()
    assert.doesNotMatch(await memberReport.innerText(),/Current value from Personal/)
    await inspectField.selectOption(days)
    const collection = memberReport.getByRole('combobox',{name:'Resource',exact:true})
    await collection.selectOption('primary')
    await memberReport.getByText('Current value from Server · 7',{exact:true}).waitFor()
    await memberReport.getByText('Maximum from Server · 7').waitFor()
    await collection.selectOption('second')
    await memberReport.getByText('No value is set.').waitFor()
    assert.doesNotMatch(await memberReport.innerText(), /Maximum from Server/)
    await inspectField.selectOption(tags)
    await memberReport.getByText('Organization entries (1)').click()
    await memberReport.getByText('team',{exact:true}).waitFor()
    const tagCheck = memberReport.getByRole('region',{name:'Check an event',exact:true})
    const tagInput = tagCheck.getByRole('textbox',{name:'Event tag',exact:true})
    await tagInput.fill('team')
    await tagInput.press('Enter')
    await tagCheck.getByText('Hidden by Organization settings.').waitFor()
    await tagCheck.getByText(/team · Organization/).waitFor()
    await tagInput.fill('other')
    await tagCheck.getByText('Hidden by Organization settings.').waitFor({state:'detached'})
    await tagCheck.getByRole('button',{name:'Run check'}).click()
    await tagCheck.getByText('Not hidden.').waitFor()
    await tagInput.fill('malformed')
    await tagCheck.getByRole('button',{name:'Run check'}).click()
    await tagCheck.getByText('Check the values and try again.').waitFor()
    await inspectField.selectOption(appId+'.note')
    await memberReport.getByText('Private value set.').waitFor()
    assert.doesNotMatch(await memberReport.innerText(),/hidden-body/)
    await memberPanel.getByLabel('Member account ID').fill(randomUUID())
    await memberReport.waitFor({state:'detached'})
    await memberPanel.getByRole('button',{name:'View settings'}).click()
    await memberPanel.getByRole('alert').waitFor()
    await memberPanel.getByRole('button',{name:'Clear',exact:true}).click()
    assert.equal(await memberPanel.getByLabel('Member account ID').inputValue(),'')
    console.log('PASS single-workspace member diagnosis presents effective sources, limits and private markers, and clears on target change')
    // Stall only the access check for this application. Missing permission
    // evidence must clear the report even when the request never completes.
    const releaseCheck = Promise.withResolvers()
    let checked = false
    await page.route(url=>url.href===recheck, async route=>{
      checked = true
      await releaseCheck.promise
      await route.abort()
    }, {times:1})
    const stalled = await inspect(page)
    try {
      await stalled.report.waitFor({state:'detached',timeout:5000})
      assert.ok(checked)
      await stalled.panel.getByRole('alert').waitFor()
    } finally {
      releaseCheck.resolve()
    }
    console.log('PASS a stalled application permission check clears the report within five seconds')
    const workspaceDefaults = settingsPanel(page,'Workspace application defaults')
    await workspaceDefaults.getByRole('button',{name:'Calendar defaults'}).press('Enter')
    const defaults = dialogFor(page,'Calendar defaults')
    const choice = defaults.getByRole('combobox',{name:'Email digest'})
    await choice.waitFor()
    assert.equal(await choice.inputValue(),'true')
    assert.equal(await fieldIn(defaults).locator('option').count(),5)
    for (const id of ['.limits','.collections']) {
      await fieldIn(defaults).selectOption(appId+id)
      const link = defaults.getByRole('link',{name:'Open Calendar in a new tab'})
      await link.waitFor()
      assert.equal(await link.getAttribute('href'),'https://applications.invalid/apps/org-household/'+appId)
      assert.equal(await link.getAttribute('target'),'_blank')
      assert.equal(await link.getAttribute('rel'),'noopener noreferrer')
      await link.focus()
      assert.ok(await link.evaluate(el=>document.activeElement===el))
      assert.equal(await defaults.locator('form:not([method="dialog"]), input, textarea').count(),0)
      assert.equal(await defaults.getByRole('button',{name:'Close',exact:true}).count(),1)
      assert.equal(await defaults.getByRole('button',{name:/Save application setting|Clear application setting/}).count(),0)
    }
    console.log('PASS private organization records use the application editor and reject settings writes and clears')
    await fieldIn(defaults).selectOption(days)
    assert.equal(await defaults.getByRole('link',{name:'Open Calendar in a new tab'}).count(),0)
    console.log('PASS the application editor link uses only the configured workspace, organization and signed plugin')
    await defaults.getByLabel('Minimum').fill('366')
    await submit(defaults).click()
    await defaults.getByRole('alert').filter({hasText:'Allowed minimum: 0. Maximum: 365.'}).waitFor()
    await defaults.getByLabel('Minimum').fill('30')
    const updated = await saveSetting(page,defaults,local)
    assert.equal(updated.revision,1)
    assert.deepEqual(updated.values,{[days]:{min:30}})
    await closeSettings(defaults)
    assert.deepEqual((await managed(local)).snapshot.values,{...change.values,[days]:{min:30}})
    assert.deepEqual(await managed(server),empty)
    console.log('PASS a single workspace edits its own application values from Server settings, preserving zero and unrelated keys')
    const policyPath = origin + '/api/v1/session/organization-appearance'
    const sources = async (view = '?view=sources') => context.request.get(policyPath + view, {headers})
    assert.equal((await sources('?view=sources&organization=org-work')).status(), 400)
    assert.equal((await sources('?view=sources&view=sources')).status(), 400)
    const membership = async () => (await context.request.get(origin + '/api/v1/session/organizations')).json()
    const orgPage = nav.getByRole('button', {name:'Organization settings', exact:true})
    await page.getByLabel('Allow this workspace and its members to change the theme and font').waitFor()
    const profileName = page.locator('[data-setting="fp.authorization.organization.name"] input')
    await profileName.waitFor()
    assert.equal(await page.getByLabel('Organization display name').count(),0)
    await page.getByRole('heading',{name:'Workspace profile',exact:true}).waitFor()
    const name = page.getByLabel('Workspace display name')
    const workspace = page.getByRole('region',{name:'Workspace appearance',exact:true})
    const memberOverrides = workspace.getByLabel('Allow individual palette and typography overrides')
    const workspaceSave = workspace.getByRole('button',{name:'Save workspace appearance'})
    await memberOverrides.uncheck()
    await name.fill('Household Workspace')
    await page.getByRole('button', {name:'Save workspace profile'}).click()
    await page.getByText('Workspace profile saved.', {exact:true}).waitFor()
    const saveWorkspace = async () => {
      const written = page.waitForResponse(r=>r.url().endsWith('/admin/organization-appearance') && r.request().method()==='PUT')
      await workspaceSave.click()
      assert.equal((await written).status(),200,'the same administrator just saved the profile')
      await workspace.getByText('Workspace appearance saved.',{exact:true}).waitFor()
    }
    await saveWorkspace()
    assert.equal(await memberOverrides.isChecked(),false)
    await memberOverrides.check()
    await saveWorkspace()
    await name.fill('Household Workspace North')
    const renamed = page.waitForResponse(r=>r.url().endsWith('/admin/organization-profile') && r.request().method()==='PUT')
    await page.getByRole('button',{name:'Save workspace profile'}).click()
    assert.equal((await renamed).status(),200,'the same administrator just saved the appearance')
    await page.getByText('Workspace profile saved.', {exact:true}).waitFor()
    console.log('PASS local profile and appearance saves keep the other form current and preserve unsaved choices')
    // Another tab changes the appearance. Only the profile is reloaded
    // after its conflict. Saving that profile must not bless our stale draft.
    const target = origin+'/api/v1/admin/organization-appearance'
    const sibling = await (await context.request.get(target,{headers})).json()
    assert.equal((await context.request.put(target,{headers:{...headers,
      'If-Match':'"'+sibling.revision+'"','Idempotency-Key':randomUUID()},
      data:{...sibling.appearance,allowOverrides:false}})).status(),200)
    await name.fill('Household Workspace')
    await page.getByRole('button',{name:'Save workspace profile'}).click()
    await page.getByText('The workspace changed. Review the current profile before saving again.').waitFor()
    await name.fill('Household Workspace')
    await page.getByRole('button',{name:'Save workspace profile'}).click()
    await page.getByText('Workspace profile saved.', {exact:true}).waitFor()
    const stale = page.waitForResponse(r=>r.url()===target && r.request().method()==='PUT')
    await workspaceSave.click()
    assert.equal((await stale).status(),409,'a different revision must still conflict')
    await workspace.getByText('The workspace changed. Review the current appearance before saving.').waitFor()
    assert.equal(await memberOverrides.isChecked(),false)
    await memberOverrides.check()
    await saveWorkspace()
    console.log('PASS a profile retry cannot overwrite an appearance change from a different tab')
    // The change is stored, but its answer is a 503. The repeat is answered as if it had met the first commit still
    // running, and the next one finds the stored answer: nobody else changed anything.
    const answers = []
    await page.route(target, async route => {
      if (route.request().method() !== 'PUT') return route.fallback()
      answers.push((await route.request().allHeaders())['idempotency-key'])
      if (answers.length === 1) assert.equal((await route.fetch()).status(), 200)
      if (answers.length < 3) return route.fulfill({status:answers.length === 1 ? 503 : 409})
      const stored = await route.fetch()
      assert.equal(stored.status(), 200)
      await route.fulfill({response:stored})
    })
    await memberOverrides.uncheck()
    await workspaceSave.click()
    await workspace.getByText('Workspace appearance saved.',{exact:true}).waitFor()
    assert.equal(answers.length, 3)
    assert.equal(new Set(answers).size, 1)
    await page.unroute(target)
    // The first answer is open and the next one refuses: the page must not say that the change was not saved.
    const refused = [503, 403]
    await page.route(target, route => route.request().method() === 'PUT' ? route.fulfill({status:refused.shift()}) : route.fallback())
    await memberOverrides.check()
    await workspaceSave.click()
    await workspace.getByText('Could not confirm the change. Save again to check the result.').waitFor()
    assert.deepEqual(refused, [])
    await page.unroute(target)
    await workspaceSave.click()
    await workspace.getByText('Workspace appearance saved.',{exact:true}).waitFor()
    // The change is stored, but no answer says so. The form is then edited: the conflict is with this very change.
    let sent = 0
    await page.route(target, async route => {
      if (route.request().method() !== 'PUT') return route.fallback()
      if (++sent === 1) assert.equal((await route.fetch()).status(), 200)
      await route.fulfill({status:503})
    })
    await memberOverrides.uncheck()
    await workspaceSave.click()
    await workspace.getByText('Could not confirm the change. Save again to check the result.').waitFor()
    assert.equal(sent, 3)
    await page.unroute(target)
    await memberOverrides.check()
    await workspaceSave.click()
    await workspace.getByText('Could not confirm the change. Review the current appearance before saving.').waitFor()
    assert.equal(await memberOverrides.isChecked(), false)
    await memberOverrides.check()
    await workspaceSave.click()
    await workspace.getByText('Workspace appearance saved.',{exact:true}).waitFor()
    console.log('PASS an unconfirmed workspace appearance finds its own stored change and is never reported as failed or changed by others')
    assert.equal(await orgPage.count(), 0)
    const own = {organizations:['org-household'],organizationLabels:{'org-household':'Household Workspace'}}
    assert.deepEqual(await membership(), {...own, multipleOrganizations:false})
    const snapshot = async () => ({
      server:await get(),
      effective:await (await sources()).json(),
      profile:await (await context.request.get(origin + '/api/v1/admin/organization-profile', {headers})).json()
    })
    const before = await snapshot()
    const previewButton = page.getByRole('button',{name:'Preview inherited settings'})
    const defaultsPreview = dialogFor(page,'Defaults for a new organization')
    await previewButton.press('Enter')
    await defaultsPreview.getByText('No saved application defaults to show.').waitFor()
    assert.doesNotMatch(await defaultsPreview.innerText(),/Household Workspace|Minimum 30|Email digest|foreign-organization/)
    assert.equal(await defaultsPreview.getByRole('button').count(),1)
    await page.keyboard.press('Escape')
    await defaultsPreview.waitFor({state:'hidden'})
    assert.ok(await previewButton.evaluate(el=>document.activeElement===el))
    assert.deepEqual(await snapshot(),before)
    // Install a second organization without granting this administrator membership in it.
    await writeFile('/fixture-ready/create-org-unrelated','')
    await orgPage.waitFor({state:'attached'})
    assert.equal(await profileName.count(), 0)
    assert.equal(await workspace.count(), 0)
    assert.deepEqual(await membership(), {...own, multipleOrganizations:true})
    assert.deepEqual(await snapshot(), before)
    await writeFile('/fixture-ready/create-org-work','')
    await organization.locator('option[value="org-work"]').waitFor({state:'attached'})
    console.log('PASS single-organization settings split without disclosing another organization or changing stored or effective values')
    await workspaceDefaults.waitFor({state:'detached'})
    await memberPanel.waitFor({state:'detached'})
    const serverEditor = dialogFor(page)
    await settingsPanel(page).getByRole('button',{name:'Calendar settings'}).click()
    await fieldIn(serverEditor).selectOption(days)
    await serverEditor.getByLabel('Maximum').fill('6')
    await submit(serverEditor).click()
    await serverEditor.getByRole('button',{name:'Confirm earlier deletion'}).waitFor()
    await serverEditor.getByRole('alert').filter({hasText:'1 member. It affects 0 items. The new limit cannot delete content for 7 days.'}).waitFor()
    assert.equal(await serverEditor.getByText('org-household',{exact:true}).count(),1)
    assert.equal(await serverEditor.getByRole('button',{name:'Confirm limit',exact:true}).count(),0)
    await serverEditor.getByRole('button',{name:'Keep editing'}).click()
    assert.deepEqual(await managed(server),empty)
    console.log('PASS a server deletion warning showed the grace period and affected organizations together, with cancellation leaving no change')
    await serverEditor.getByLabel('Maximum').fill('7')
    const firstLimit = page.waitForResponse(r=>r.url()===server && r.request().method()==='PUT')
    await submit(serverEditor).click()
    const asked = await firstLimit
    assert.equal(asked.status(),409)
    const confirmLimit = serverEditor.getByRole('button',{name:'Confirm limit',exact:true})
    await confirmLimit.waitFor()
    assert.equal(await serverEditor.getByText('org-household',{exact:true}).count(),1)
    assert.equal(await serverEditor.getByLabel('Maximum').isDisabled(),true)
    assert.deepEqual(await managed(server),empty)
    const appliedLimit = await saveSetting(page,serverEditor,server,confirmLimit)
    assert.notEqual(appliedLimit.requestId,asked.request().postDataJSON().requestId)
    assert.equal(appliedLimit.confirmation,'review-seven')
    assert.deepEqual(appliedLimit.values,{[days]:{max:7}})
    assert.equal((await managed(local)).snapshot.values[days].min,30)
    await closeSettings(serverEditor)
    await previewButton.click()
    await defaultsPreview.getByText('Maximum 7',{exact:true}).waitFor()
    assert.doesNotMatch(await defaultsPreview.innerText(),/Minimum 30|Email digest/)
    await closeSettings(defaultsPreview)
    await settingsPanel(page).getByRole('button',{name:'Calendar settings'}).click()
    await fieldIn(serverEditor).selectOption(days)
    const clear = serverEditor.getByRole('button',{name:'Clear application setting'})
    assert.deepEqual((await saveSetting(page,serverEditor,server,clear)).values,{[days]:null})
    await fieldIn(serverEditor).selectOption(digest)
    await serverEditor.getByRole('combobox',{name:'Email digest',exact:true}).selectOption('false')
    await serverEditor.getByLabel('Lock this setting for lower levels').check()
    assert.deepEqual((await saveSetting(page,serverEditor,server)).values,{[digest]:{value:false,locked:true}})
    assert.deepEqual((await saveSetting(page,serverEditor,server,clear)).values,{[digest]:null})
    await closeSettings(serverEditor)
    let afterChanges = await managed(server)
    assert.deepEqual(afterChanges.snapshot,{revision:4,values:{}})
    console.log('PASS an explicit, fresh server confirmation applies a conflicting limit and clearing preserves the workspace policy')
    const profile = await context.newPage()
    await profile.goto(origin)
    await showNavigation(profile)
    await profile.getByRole('navigation', {name:'Workspace'}).getByRole('button', {name:'Organization settings',exact:true}).click()
    const restored = profile.getByLabel('Organization display name',{exact:true})
    assert.equal(await restored.inputValue(), 'Household Workspace')
    assert.equal(await profile.getByLabel('Workspace display name').count(),0)
    const theme = profile.getByRole('region',{name:'Organization appearance'})
    const editJson = theme.getByRole('button',{name:'Edit theme JSON'})
    await editJson.click()
    const localEditor = dialogFor(profile)
    const localButton = settingsPanel(profile).getByRole('button',{name:'Calendar settings'})
    await localButton.click()
    await fieldIn(localEditor).selectOption(days)
    assert.equal(await localEditor.getByLabel('Minimum').inputValue(),'30')
    await fieldIn(localEditor).selectOption(tags)
    await localEditor.getByRole('textbox',{name:'Hidden tags',exact:true}).fill('first\nsecond')
    let lost
    await profile.route(local,async route=>{
      if (route.request().method()!=='PUT') return route.continue()
      lost = route.request().postDataJSON()
      assert.equal((await route.fetch()).status(),200)
      await route.abort()
    },{times:1})
    await submit(localEditor).click()
    await localEditor.getByRole('alert').filter({hasText:'could not be confirmed'}).waitFor()
    assert.equal(await localEditor.getByRole('textbox',{name:'Hidden tags',exact:true}).isDisabled(),true)
    const retried = await saveSetting(profile,localEditor,local,localEditor.getByRole('button',{name:'Retry the same change'}))
    assert.deepEqual(retried,lost)
    assert.deepEqual((await managed(local)).snapshot,{revision:3,values:{...change.values,[days]:{min:30},[tags]:['first','second']}})
    await fieldIn(localEditor).selectOption(digest)
    await localEditor.getByRole('combobox',{name:'Email digest',exact:true}).selectOption('false')
    assert.equal((await update({revision:3,requestId:randomUUID(),values:{[tags]:['elsewhere']}})).status(),200)
    await submit(localEditor).click()
    await localEditor.getByRole('alert').filter({hasText:'Reload before saving'}).waitFor()
    assert.equal(await submit(localEditor).isDisabled(),true)
    await localEditor.getByRole('button',{name:'Reload settings'}).click()
    await localEditor.getByRole('combobox',{name:'Email digest',exact:true}).waitFor()
    assert.equal(await localEditor.getByRole('combobox',{name:'Email digest',exact:true}).inputValue(),'true')
    assert.deepEqual((await managed(local)).snapshot.values[tags],['elsewhere'])
    await fieldIn(localEditor).selectOption(days)
    await localEditor.getByLabel('Maximum').fill('45')
    const unchanged = await managed(local)
    const approveDeletion = localEditor.getByRole('button',{name:'Confirm earlier deletion'})
    const beforeDeletion = profile.waitForResponse(r=>r.url()===local && r.request().method()==='PUT')
    await submit(localEditor).click()
    const initialReview = await beforeDeletion
    assert.equal(initialReview.status(),409)
    await localEditor.getByRole('alert').filter({hasText:'3 members. It affects 11 items.'}).waitFor()
    await approveDeletion.click()
    await localEditor.getByRole('alert').filter({hasText:'confirmation expired or the impact changed'}).waitFor()
    assert.equal(await approveDeletion.count(),0)
    assert.equal(await localEditor.getByLabel('Maximum').inputValue(),'45')
    assert.ok(await submit(localEditor).isEnabled())
    assert.deepEqual(await managed(local),unchanged)
    const freshReview = profile.waitForResponse(r=>r.url()===local && r.request().method()==='PUT')
    await submit(localEditor).click()
    const preview = await freshReview
    assert.equal(preview.status(),409)
    const newDraft = preview.request().postDataJSON()
    const oldDraft = initialReview.request().postDataJSON()
    assert.notEqual(newDraft.requestId,oldDraft.requestId)
    assert.deepEqual(newDraft,{...oldDraft,requestId:newDraft.requestId})
    console.log('PASS an expired confirmation preserved the draft and obtained fresh counts without resending the old token')
    await approveDeletion.waitFor()
    await localEditor.getByRole('alert').filter({hasText:'3 members. It affects 12 items.'}).waitFor()
    assert.ok(await localEditor.getByLabel('Maximum').isDisabled())
    assert.deepEqual(await managed(local),unchanged)
    const acceptedDeletion = await saveSetting(profile,localEditor,local,approveDeletion)
    const proposedDeletion = preview.request().postDataJSON()
    assert.notEqual(acceptedDeletion.requestId,proposedDeletion.requestId)
    assert.deepEqual(acceptedDeletion,{...proposedDeletion,requestId:acceptedDeletion.requestId,confirmation:'review-45'})
    assert.deepEqual((await managed(local)).snapshot.values[days],{min:30,max:45})
    console.log('PASS organization deletion preview showed only counts, then required explicit confirmation of the same values with a fresh ID')
    await closeSettings(localEditor)
    console.log('PASS lost application responses replay the same command while stale edits require an explicit reload')

    // Independently withdraw the server permission on this account. Organization
    // access must not imply a server read or expose any other tenant's limits.
    const shared = {[days]:{max:7},[digest]:{value:false,locked:true},[tags]:['Company','Shared']}
    const setServer = data => context.request.put(server,{headers,data:{...data,requestId:randomUUID()}})
    const setAll = {revision:4,values:shared}
    const challenge = await setServer(setAll)
    assert.equal(challenge.status(),409)
    assert.equal((await setServer({...setAll,confirmation:(await challenge.json()).confirmation})).status(),200)
    const serverAccess = async (marker,status)=>{
      await writeFile('/fixture-ready/'+marker,'')
      for (let i=0;i<50;i++) {
        if ((await context.request.get(server,{headers})).status()===status) return
        await page.waitForTimeout(100)
      }
      assert.fail('Server grant did not change')
    }
    await serverAccess('revoke-managed-server',403)
    assert.deepEqual((await managed(appSettings+'server')).applications,[])
    assert.equal((await setServer({revision:5,values:{[tags]:null}})).status(),403)
    const projected = await managed(local)
    assert.deepEqual(projected.inherited,shared)
    assert.deepEqual(Object.keys(projected).sort(),['inherited','settings','snapshot','workspaceOrigin'])
    assert.equal(projected.workspaceOrigin,'https://applications.invalid')
    assert.doesNotMatch(JSON.stringify(projected),/org-household|org-work|org-unrelated|foreign-organization/)
    assert.equal((await update({revision:projected.snapshot.revision,requestId:randomUUID(),values:{[digest]:null}})).status(),400)
    await localButton.click()
    await fieldIn(localEditor).selectOption(digest)
    const toggle = localEditor.getByRole('combobox',{name:'Email digest',exact:true})
    await localEditor.getByText('Locked by Server. Your workspace choice is preserved.').waitFor()
    await localEditor.getByText('Server default · Off').waitFor()
    assert.equal(await toggle.isDisabled(),true)
    assert.equal(await toggle.inputValue(),'false')
    assert.equal(await submit(localEditor).isDisabled(),true)
    assert.equal(await localEditor.getByRole('button',{name:'Clear application setting'}).isDisabled(),true)
    await fieldIn(localEditor).selectOption(days)
    await localEditor.getByText('Maximum from Server · 7').waitFor()
    await localEditor.getByText(/The server limit overrides the saved range/).waitFor()
    assert.equal(await localEditor.getByLabel('Minimum').inputValue(),'30')
    assert.equal(await localEditor.getByLabel('Minimum').getAttribute('max'),'7')
    await fieldIn(localEditor).selectOption(tags)
    await localEditor.getByText('Server entries (2)').press('Enter')
    await localEditor.getByText('Company Shared').waitFor()
    const localTags = localEditor.getByRole('textbox',{name:'Hidden tags',exact:true})
    assert.equal(await localTags.inputValue(),'elsewhere')
    await localTags.fill('Shared')
    const onlyLocal = await saveSetting(profile,localEditor,local)
    assert.deepEqual(onlyLocal.values,{[tags]:['Shared']})
    await localEditor.getByText('Server entries (2)').waitFor()
    await closeSettings(localEditor)
    await serverAccess('restore-managed-server',200)
    assert.equal((await setServer({revision:5,values:{[digest]:null,[days]:null,[tags]:null}})).status(),200)
    afterChanges = await managed(server)
    assert.deepEqual(afterChanges.snapshot,{revision:6,values:{}})
    await localButton.click()
    await fieldIn(localEditor).selectOption(digest)
    assert.equal(await toggle.inputValue(),'true')
    assert.equal(await toggle.isEnabled(),true)
    await fieldIn(localEditor).selectOption(days)
    assert.equal(await localEditor.getByLabel('Minimum').inputValue(),'30')
    assert.equal(await localEditor.getByLabel('Minimum').getAttribute('max'),null)
    await closeSettings(localEditor)
    console.log('PASS an organization-only grant sees shared server values, lock and limit notices without access to the server snapshot')
    const orgInput = profile.getByLabel('Branding theme JSON')
    const orgSave = profile.getByRole('button', {name:'Save organization appearance'})
    await orgInput.fill('{"draft":true}')
    const save = page.getByRole('button', {name:'Save server theme'})
    const input = page.getByLabel('Theme name', {exact:true})
    await page.getByLabel('Light accent', {exact:true}).fill('#ffffff')
    await save.click()
    await page.getByText(/Accent contrast is too low/).waitFor()
    assert.deepEqual(await get(), {revision:0, appearance:null})
    await page.getByRole('button', {name:'Use Ocean'}).click()
    await page.getByLabel('Server font').selectOption('serif')
    await page.getByLabel('Allow organizations and members to change the theme and font').uncheck()
    // Drop the first response only after the real service has committed the request.
    let firstKey
    await page.route(origin + path, async route => {
      firstKey = (await route.request().allHeaders())['idempotency-key']
      assert.equal((await route.fetch()).status(), 200)
      await route.abort()
    }, {times:1})
    await save.click()
    await page.getByText(/Could not confirm the change/).waitFor()
    // The next answer is a 503 although the change is stored. The Shell sends the same request again by itself.
    let unconfirmedKey
    await page.route(origin + path, async route => {
      unconfirmedKey = (await route.request().allHeaders())['idempotency-key']
      assert.equal((await route.fetch()).status(), 200)
      await route.fulfill({status:503})
    }, {times:1})
    const retry = page.waitForResponse(response => response.url().endsWith(path) && response.status() === 200 &&
      response.request().method() === 'PUT').then(response => response.request())
    await save.click()
    await retry
    assert.equal(unconfirmedKey, firstKey)
    assert.ok(firstKey)
    assert.equal((await (await retry).allHeaders())['idempotency-key'], firstKey)
    await page.getByText('Server theme saved.').waitFor()
    const result = await get()
    assert.equal(result.revision, 1)
    assert.equal(result.appearance.branding.name, 'Ocean')
    assert.equal(result.appearance.branding.font, 'serif')
    assert.equal(result.appearance.allowOverrides, false)
    await previewButton.click()
    await defaultsPreview.locator('p').filter({hasText:'Ocean · Serif · Locked'}).waitFor()
    await defaultsPreview.getByText('No saved application defaults to show.').waitFor()
    await closeSettings(defaultsPreview)
    await page.route(server,route=>route.abort(),{times:1})
    await previewButton.click()
    await defaultsPreview.getByText('Some application settings are unavailable.').waitFor()
    assert.doesNotMatch(await defaultsPreview.innerText(),/Maximum 7|No saved application defaults/)
    await closeSettings(defaultsPreview)
    await page.route(server,route=>route.fulfill({status:403}),{times:1})
    await previewButton.click()
    await defaultsPreview.getByText(/Server settings could not be verified/).waitFor()
    assert.doesNotMatch(await defaultsPreview.innerText(),/Ocean|Calendar|Maximum 7/)
    await closeSettings(defaultsPreview)
    console.log('PASS inheritance preview reads saved server values, excludes workspace overrides and distinguishes unavailable settings')
    assert.deepEqual(await (await sources('')).json(), result.appearance)
    const inherited = await sources()
    assert.equal(inherited.headers()['cache-control'], 'no-store')
    assert.deepEqual(await inherited.json(), {...result.appearance, brandingSource:'server', lockedBy:'server'})
    const lock = profile.getByText(/server administrator has locked the theme and font/)
    await lock.waitFor({timeout:5000})
    await profile.getByText(/Server default · Ocean · Serif/).waitFor()
    assert.equal(await orgInput.isDisabled(), true)
    assert.equal(await theme.getByRole('button',{name:'Show theme controls'}).isDisabled(),true)
    assert.equal(await theme.getByRole('button',{name:'Use inherited theme and font'}).isDisabled(),true)
    assert.equal(await orgSave.isDisabled(), true)
    assert.equal(await profile.getByLabel('Allow individual palette and typography overrides').isDisabled(), true)

    const changed = {...result.appearance, branding:{...result.appearance.branding, name:'Other administrator'}}
    // The Gateway waits two seconds. A commit that takes longer on a busy disk gives 503 and may still succeed, so
    // repeat the same request, as the Shell does. Its key keeps it one change.
    const other = {data:changed, headers:{...headers, 'If-Match':'"1"', 'Idempotency-Key':randomUUID()}}
    let written = await context.request.put(origin + path, other)
    for (let attempt = 0; written.status() === 503 && attempt < 5; attempt++) {
      await page.waitForTimeout(500)
      written = await context.request.put(origin + path, other)
    }
    assert.equal(written.status(), 200)
    await input.fill('Stale edit')
    await save.click()
    await page.getByText(/Another administrator changed/).waitFor()
    assert.equal(await input.inputValue(), 'Other administrator')
    assert.deepEqual(await get(), {revision:2, appearance:changed})
    await page.getByRole('button', {name:'Clear server theme'}).click()
    await page.getByText('Server theme cleared.').waitFor()
    assert.deepEqual(await get(), {revision:3, appearance:null})
    await lock.waitFor({state:'hidden',timeout:5000})
    assert.equal(await orgInput.isEnabled(), true)
    assert.equal(await orgSave.isEnabled(), true)
    assert.equal(await orgInput.inputValue(), '{"draft":true}')
    await managed(local,403,{'X-FP-Organization':'org-work'})
    await managed(detail,403,{'X-FP-Organization':'org-work'})
    const {panel:orgDiagnosis,report:openReport} = await inspect(profile)
    await writeFile('/fixture-ready/withdraw-during-diagnosis','')
    await managed(detail,403)
    assert.deepEqual((await managed(diagnosis)).applications,[])
    assert.deepEqual((await managed(recheck)).applications,[])
    await openReport.waitFor({state:'detached',timeout:5000})
    await orgDiagnosis.getByText('Access could not be verified. The settings have been cleared.').waitFor()
    console.log('PASS multi-organization diagnosis clears the open report when its separate grant is withdrawn')
    await managed(detail,403)
    await managed(local)
    console.log('PASS diagnosis checks organization, target membership and a separate grant before and after the read, and rejects private content')
    await localButton.click()
    await fieldIn(localEditor).selectOption(digest)
    await localEditor.getByRole('combobox',{name:'Email digest',exact:true}).selectOption('false')
    await writeFile('/fixture-ready/revoke-managed-settings','')
    for (let i=0;i<50;i++) {
      if ((await context.request.get(local,{headers})).status()===403) break
      await page.waitForTimeout(100)
    }
    await managed(local,403)
    assert.deepEqual((await managed(appSettings+'organization')).applications,[])
    assert.equal((await update(change)).status(),403)
    await submit(localEditor).click()
    await localEditor.getByRole('alert').filter({hasText:'access changed'}).waitFor()
    assert.equal(await fieldIn(localEditor).count(),0)
    await closeSettings(localEditor)
    await localButton.waitFor({state:'detached'})
    assert.deepEqual(await managed(server),afterChanges)
    console.log('PASS withdrawing only the organization grant hides the application and denies reads, writes and retries')
    console.log('PASS server lock and unlock reached the organization editor without replacing its draft')

    const custom = theme.getByRole('button',{name:'Customize theme and font'})
    const inheritedTheme = theme.getByRole('button',{name:'Use inherited theme and font'})
    const controls = theme.getByRole('button',{name:'Show theme controls'})
    await controls.click()
    await theme.getByRole('alert').waitFor()
    assert.equal(await orgInput.inputValue(),'{"draft":true}')
    await inheritedTheme.click()
    // Start the save check with a fresh organization snapshot. Grant changes
    // in other scenarios also advance the shared policy revision.
    await profile.goto(origin)
    await showNavigation(profile)
    await profile.getByRole('navigation',{name:'Workspace'}).getByRole('button',{name:'Organization settings',exact:true}).click()
    assert.equal(await profile.getByLabel('Organization display name',{exact:true}).inputValue(),'Household Workspace')
    await custom.click()
    await theme.getByText('Saving sets this theme and font for the workspace', {exact:false}).waitFor()
    const selectOcean = theme.getByRole('button',{name:'Use Ocean'})
    const font = theme.getByLabel('Workspace font')
    await selectOcean.click()
    await theme.getByLabel('Light accent',{exact:true}).fill('#ffffff')
    await orgSave.click()
    await theme.getByText(/Accent contrast is too low/).waitFor()
    assert.equal((await (await sources()).json()).branding,null)
    await selectOcean.click()
    await font.selectOption('serif')
    await editJson.click()
    const palette = JSON.parse(await orgInput.inputValue())
    assert.equal(palette.name,'Ocean')
    assert.equal(palette.font,'serif')
    await orgInput.fill(JSON.stringify({...palette, name:'Household ocean'}))
    await controls.click()
    assert.equal(await font.inputValue(),'serif')
    assert.equal(await theme.getByLabel('Theme name').inputValue(),'Household ocean')
    const commitTheme = async () => {
      const response = profile.waitForResponse(r=>r.url()===target && r.request().method()==='PUT')
      await orgSave.click()
      assert.equal((await response).status(),200)
      await theme.getByText('Organization appearance saved.',{exact:true}).waitFor()
      return (await sources()).json()
    }
    const customized = await commitTheme()
    assert.equal(customized.brandingSource,'organization')
    assert.deepEqual(customized.branding,{...palette,name:'Household ocean'})
    await inheritedTheme.click()
    assert.equal((await commitTheme()).branding,null)
    await custom.waitFor()
    await editJson.click()
    assert.equal(await orgInput.inputValue(),'')
    await controls.click()
    await custom.waitFor()
    assert.equal(await font.count(),0,'switching modes does not create a new override')
    await profile.unrouteAll({behavior:'ignoreErrors'})
    await profile.close()
    console.log('PASS workspace theme controls share the validated JSON draft, apply a font and return to inheritance')

    await showNavigation(page)
    await organization.selectOption('org-work')
    await page.getByText('You need permission to manage server settings.').waitFor()
    assert.equal(await previewButton.count(),0)
    assert.equal(await save.count(), 0)
    assert.equal(await input.count(), 0)
    console.log('PASS server theme contrast, lost response replay, concurrent edit, clearing and permission checks on organization change')
  } else if (process.env.FP_TEST_ORGANIZATION_PROFILE === '1') {
    await showNavigation(page)
    await nav.getByRole('button', {name:'Organization settings', exact:true}).click()
    const input = page.getByLabel('Organization display name')
    await input.fill('Household Workspace')
    const path = '/api/v1/admin/organization-profile'
    const pending = page.waitForResponse(response => response.url().endsWith(path) &&
      response.request().method() === 'PUT')
    await page.getByRole('button', {name:'Save organization profile'}).click()
    const result = await pending
    assert.equal(result.status(), 200)
    await page.getByText('Organization profile saved.',{exact:true}).waitFor()
    await organization.locator('option').filter({hasText:'Household Workspace'}).waitFor({state:'attached'})
    const sent = await result.request().allHeaders()
    const headers = {Origin:origin,'X-FP-Organization':'org-household',
      'If-Match':sent['if-match'], 'Idempotency-Key':sent['idempotency-key']}
    const data = {displayName:'Household Workspace'}
    const update = (fields = data, overrides = {}) =>
      context.request.put(origin + path, {data:fields, headers:{...headers,...overrides}})
    assert.equal((await update()).status(), 200)
    assert.equal((await update({displayName:'Altered'})).status(), 409)
    assert.equal((await update(data, {'Idempotency-Key':randomUUID()})).status(), 409)
    assert.equal((await update(data, {'X-FP-Organization':'org-work'})).status(), 403)
    assert.equal((await update(data, {Origin:'https://outside.invalid'})).status(), 403)
    const ordinary = await browser.newContext({ignoreHTTPSErrors:true})
    try {
      const {login,password,recovery} = credentials.ordinary
      assert.equal((await ordinary.request.post(origin + '/api/v1/auth/local/recover', {
        headers:{Origin:origin}, data:{login,password,code:recovery}
      })).status(), 200)
      assert.equal((await ordinary.request.put(origin + path,{data,headers})).status(), 403)
    } finally { await ordinary.close() }
    await showNavigation(page)
    await nav.getByRole('button',{name:'Account',exact:true}).click()
    await page.getByText('Local user',{exact:true}).waitFor()
    console.log('PASS organization profile save, live label, replay, stale state, account lookup and authorization boundaries')
  } else if (process.env.FP_TEST_GROUP_MEMBERSHIP === '1') {
    await page.getByRole('button', {name:'Group permissions',exact:true}).click()
    await page.getByLabel('Group to review').selectOption('restricted')
    const rules = page.getByRole('table', {name:'Platform',exact:true})
    await rules.getByRole('rowheader', {name:'platform.audit.read'}).waitFor()
    await rules.getByRole('cell', {name:'Deny'}).waitFor()
    await page.getByLabel('Group to review').selectOption('privileged')
    await rules.getByRole('cell', {name:'Allow'}).waitFor()
    await page.getByRole('table', {name:'Calendar',exact:true}).getByRole('rowheader', {name:'Read calendars'}).waitFor()
    const permissions = '/api/v1/admin/group-permissions'
    assert.equal((await context.request.get(origin + permissions, {
      headers: {'X-FP-Organization':'org-work'}
    })).status(),403)
    assert.equal((await context.request.get(origin + permissions + '?groupId=missing', {
      headers: {'X-FP-Organization':'org-household'}
    })).status(),404)
    await page.getByRole('button',{name:'Groups',exact:true}).click()
    const current = await context.request.get(origin + '/api/v1/admin/groups', {
      headers: {'X-FP-Organization':'org-household'}
    })
    assert.equal(current.status(), 200)
    assert.deepEqual((await current.json()).membershipGroups, ['helpers'])
    const group = page.getByRole('combobox', {name:'Group',exact:true})
    await group.selectOption('helpers')
    assert.equal(await group.locator('option[value="privileged"],option[value="restricted"]').count(), 0)
    const actor = credentials.ordinary.actor
    const response = () => page.waitForResponse(reply =>
      reply.url().endsWith('/api/v1/admin/groups') && reply.request().method() === 'PUT')
    const submit = page.getByRole('button', {name:'Update membership'})
    await page.getByLabel('Organization member account ID').fill(actor)
    const adding = response()
    await submit.click()
    const added = await adding
    assert.equal(added.status(), 200)
    await page.getByText('Added the account to the group.').waitFor()
    const sent = added.request()
    const headers = await sent.allHeaders()
    const command = sent.postDataJSON()
    const request = (data, changes = {}) => context.request.put(origin + '/api/v1/admin/groups', {
      data, headers:{Origin:origin, 'X-FP-Organization':'org-household',
        'If-Match':headers['if-match'], 'Idempotency-Key':headers['idempotency-key'], ...changes}
    })
    const currentRevision = (await added.json()).revision
    assert.equal((await request(command)).status(), 200)
    assert.equal((await request({...command,assigned:false})).status(), 409)
    assert.equal((await request(command, {Origin:'https://outside.invalid'})).status(), 403)
    assert.equal((await request(command, {'X-FP-Organization':'org-work'})).status(), 403)
    for (const groupId of ['restricted','privileged']) {
      assert.equal((await request({...command,groupId}, {'Idempotency-Key':randomUUID(),
        'If-Match':`"${currentRevision}"`})).status(), 409)
    }
    assert.equal((await request({...command,memberId:randomUUID()}, {'Idempotency-Key':randomUUID(),
      'If-Match':`"${currentRevision}"`})).status(), 409)
    await page.getByLabel('Organization member account ID').fill(actor)
    await page.getByLabel('Membership change').selectOption({label:'Remove from group'})
    const removing = response()
    await submit.click()
    assert.equal((await removing).status(), 200)
    await page.getByText('Removed the account from the group.').waitFor()
    const ordinary = await browser.newContext({ignoreHTTPSErrors:true})
    try {
      const credential = credentials.ordinary
      const login = await ordinary.request.post(origin + '/api/v1/auth/local/recover', {
        headers:{Origin:origin}, data:{login:credential.login,password:credential.password,code:credential.recovery}
      })
      assert.equal(login.status(), 200)
      assert.equal((await ordinary.request.get(origin + permissions, {
        headers: {'X-FP-Organization':'org-household'}
      })).status(),403)
      const denied = await ordinary.request.put(origin + '/api/v1/admin/groups', {
        headers:{Origin:origin,'X-FP-Organization':'org-household','If-Match':`"${currentRevision + 1}"`,
          'Idempotency-Key':randomUUID()}, data:command
      })
      assert.equal(denied.status(), 403)
    } finally { await ordinary.close() }
    console.log('PASS group membership add, remove, replay, changed intent, foreign origin, tenant, ordinary member and permission-bearing group rejection')
    console.log('PASS native group permission review, allow and deny rules, missing groups, cross-tenant and ordinary member denial')
  } else if (process.env.FP_TEST_ADMIN_SHELL === '1') {
    await page.setViewportSize({width:1280,height:820})
    assert.equal((await context.request.get(origin + '/apps/org-household/org.fuzzypeanut.calendar')).status(), 404)
    await page.getByRole('heading',{name:'Overview'}).waitFor()
    assert.equal(await nav.getByRole('button',{name:'Overview',exact:true}).getAttribute('aria-current'), 'page')
    // The fixture's certificates expire in ten days.
    const renewal = page.getByRole('alert').filter({hasText:'The certificates of this installation expire on'})
    await renewal.getByText('bash tools/installer/suite.sh reissue-certificates',{exact:true}).waitFor()
    console.log('PASS the overview names the end of the certificates and the command that renews them')
    await page.locator('#content').getByRole('button',{name:'Groups',exact:true}).click()
    await page.getByRole('heading',{name:'Groups'}).waitFor()
    console.log('PASS the Administrative Shell opens on an overview whose getting-started steps open their pages')
    await page.getByRole('button', {name:'Audit',exact:true}).click()
    await page.getByRole('heading', {name:'Security audit'}).waitFor()
    await page.getByRole('cell', {name:'Fixture verified'}).waitFor()
    assert.equal(await page.getByRole('cell', {name:'Work',exact:true}).count(), 0)
    assert.equal(await nav.getByRole('button',{name:'Audit',exact:true}).getAttribute('aria-current'), 'page')
    await captureThemes('admin-audit')
    const recorded = page.getByRole('cell', {name:'Fixture verified'})
    const applyFilters = async fields => {
      for (const [label, value] of Object.entries(fields)) await page.getByLabel(label,{exact:true}).fill(value)
      const sent = page.waitForRequest(request => request.url().startsWith(origin+'/api/v1/admin/audit?'))
      await page.getByRole('button',{name:'Apply filters'}).click()
      return new URL((await sent).url()).searchParams
    }
    let sent = await applyFilters({'Actor ID':credentials.actor,'Action':'fixture.verified'})
    assert.equal(sent.get('actorId'), credentials.actor)
    assert.equal(sent.get('action'), 'fixture.verified')
    await recorded.waitFor()
    await applyFilters({'Action':'fixture.absent'})
    await page.getByText('No audit records match these filters.').waitFor()
    sent = await applyFilters({'Action':'fixture.verified','From':'2099-01-01T00:00','To':''})
    assert.ok(sent.get('since').startsWith('2099-01-01') || sent.get('since').startsWith('2098-12-31'))
    await page.getByText('No audit records match these filters.').waitFor()
    await applyFilters({'From':'2000-01-01T00:00','To':'2099-01-01T00:00'})
    await recorded.waitFor()
    const auditStatus = (query, organization = 'org-household', path = '/api/v1/admin/audit') =>
      page.evaluate(async ([path, query, organization]) => (await fetch(`${path}?${query}`, {
        headers:{'X-FP-Organization':organization}})).status, [path, query, organization])
    for (const query of ['since=yesterday', 'actorId=a%20b', 'action=', 'limit=5',
                         'since=2026-01-02T00:00:00Z&until=2026-01-01T00:00:00Z']) {
      assert.equal(await auditStatus(query), 400, query)
      assert.equal(await auditStatus(query, 'org-household', '/api/v1/admin/audit/export'), 400, query)
    }
    assert.equal(await auditStatus('action=fixture.verified', 'org-work'), 403)
    assert.equal(await auditStatus('action=fixture.verified', 'org-work', '/api/v1/admin/audit/export'), 403)
    const download = page.waitForEvent('download')
    await page.getByRole('button',{name:'Export records'}).click()
    const file = await download
    assert.equal(file.suggestedFilename(), 'audit-org-household-1.jsonl')
    const lines = (await readFile(await file.path(),'utf8')).trim().split('\n').map(line => JSON.parse(line))
    assert.ok(lines.length >= 1 && lines.every(line => line.organizationId === 'org-household' && line.action === 'fixture.verified'))
    await page.getByText('Export complete.').waitFor()
    assert.equal(await page.getByRole('button',{name:'Continue export'}).count(), 0)
    await page.route('**/api/v1/admin/audit/export*', route => route.fulfill({status:503, json:{code:'EXPORT_LIMIT'}}), {times:1})
    await page.getByRole('button',{name:'Export records'}).click()
    await page.getByText('Too many exports are running. Wait until one has finished, then try again.').waitFor()
    const exported = await page.evaluate(async () => {
      const response = await fetch('/api/v1/admin/audit/export?action=fixture.verified', {headers:{'X-FP-Organization':'org-household'}})
      return {status:response.status, type:response.headers.get('content-type'), disposition:response.headers.get('content-disposition'),
              cache:response.headers.get('cache-control'), next:response.headers.get('fp-audit-next-sequence'), body:await response.text()}
    })
    assert.equal(exported.status, 200)
    assert.equal(exported.type, 'application/x-ndjson')
    assert.ok(exported.disposition.startsWith('attachment'))
    assert.equal(exported.cache, 'no-store')
    assert.equal(exported.next, null)
    assert.ok(exported.body.endsWith('\n') && !exported.body.includes('"org-work"'))
    assert.equal((await context.request.get(origin+'/api/v1/admin/audit/export',{
      headers:{Origin:'https://applications.invalid','X-FP-Organization':'org-household'}})).status(), 403)
    await page.getByRole('button',{name:'Clear filters'}).click()
    await recorded.waitFor()
    console.log('PASS Audit actor, action and time filters, validation, scoped JSON Lines export, tenant and foreign-origin denial')
    await page.getByRole('button', {name:'Groups',exact:true}).click()
    assert.equal(await page.evaluate(async () => (await fetch('/api/v1/admin/audit', {
      headers: {'X-FP-Organization':'org-work'}
    })).status), 403)
    console.log('PASS authorization-filtered Audit navigation, real ledger data and cross-organization denial')
    const groupName = page.getByLabel('Group name')
    await groupName.fill('Household helpers')
    assert.equal(await groupName.getAttribute('aria-invalid'), 'true')
    assert.equal(await groupName.evaluate(control => control.checkValidity()), false)
    await groupName.fill('household-helpers')
    assert.equal(await groupName.evaluate(control => control.checkValidity()), true)
    await page.getByRole('button',{name:'Create group'}).click()
    await page.getByText('Created group household-helpers.').waitFor()
    await page.getByRole('table',{name:'Organization groups'}).getByRole('rowheader',{name:'household-helpers',exact:true}).waitFor()
    await captureThemes('admin-groups')
    if (process.env.FP_TEST_GROUP_REMOVAL === '1') {
      assert.equal(await page.getByRole('button',{name:'Remove assigned',exact:true}).count(),0)
      assert.equal(await page.getByRole('button',{name:'Remove restricted',exact:true}).count(),0)
      await page.getByRole('button',{name:'Remove disposable',exact:true}).click()
      const confirmation = page.getByRole('dialog',{name:'Remove empty group'})
      await confirmation.waitFor()
      await page.keyboard.press('Escape')
      await confirmation.waitFor({state:'hidden'})
      await page.getByRole('rowheader',{name:'disposable',exact:true}).waitFor()
      await page.getByRole('button',{name:'Remove disposable',exact:true}).click()
      const request = page.waitForRequest(req => req.method() === 'DELETE' && req.url().endsWith('/api/v1/admin/groups'))
      await confirmation.getByRole('button',{name:'Confirm removal'}).click()
      const original = await request
      await page.getByText('Removed group disposable.').waitFor()
      await page.getByRole('rowheader',{name:'disposable',exact:true}).waitFor({state:'detached'})
      const headers = {
        'X-FP-Organization':'org-household', 'Content-Type':'application/json',
        'If-Match': original.headers()['if-match'], 'Idempotency-Key': original.headers()['idempotency-key']
      }
      const results = await page.evaluate(async originalHeaders => {
        const path = '/api/v1/admin/groups'
        const remove = async (groupId, headers) =>
          (await fetch(path,{method:'DELETE',headers,body:JSON.stringify({groupId})})).status
        const policy = await (await fetch(path,{headers:{'X-FP-Organization':'org-household'}})).json()
        return [
          await remove('disposable',originalHeaders),
          await remove('assigned',originalHeaders),
          await remove('assigned',{...originalHeaders,'If-Match':`"${policy.revision}"`,'Idempotency-Key':crypto.randomUUID()}),
          await remove('restricted',{...originalHeaders,'If-Match':`"${policy.revision}"`,'Idempotency-Key':crypto.randomUUID()})
        ]
      },headers)
      assert.deepEqual(results,[200,409,409,409])
      console.log('PASS confirmed empty group removal, replay, cancellation and protection of active groups')
    }
    const checks = await page.evaluate(async () => {
      const path = '/api/v1/admin/groups'
      const header = org => ({'X-FP-Organization':org, 'Content-Type':'application/json'})
      const id = crypto.randomUUID()
      const post = async (name, revision, key = id, org = 'org-household') =>
        (await fetch(path, {method:'POST', headers:{...header(org), 'If-Match':`"${revision}"`,
                                                   'Idempotency-Key':key}, body:JSON.stringify({groupId:name})})).status
      const current = (await (await fetch(path, {headers:header('org-household')})).json()).revision
      const created = await post('reviewers', current)
      const replay = await post('reviewers', current)
      const altered = await post('forged', current)
      const stale = await post('stale', current, crypto.randomUUID())
      const crossTenant = await post('cross-tenant', current, crypto.randomUUID(), 'org-work')
      const injected = (await fetch(path, {method:'POST',
        headers:{...header('org-household'),'If-Match':`"${current + 1}"`,'Idempotency-Key':crypto.randomUUID()},
        body:JSON.stringify({groupId:'elevated',allow:['platform.groups.create']})})).status
      const competing = await Promise.all([
        post('parallel-one', current + 1, crypto.randomUUID()),
        post('parallel-two', current + 1, crypto.randomUUID())
      ])
      const modules = (await fetch('/api/v1/registry/contributions', {headers:header('org-household')})).status
      return [created,replay,altered,stale,crossTenant,injected,modules,...competing.sort()]
    })
    assert.deepEqual(checks, [200,200,409,409,403,400,404,200,409])
    assert.equal((await context.request.post(origin + '/api/v1/admin/groups', {
      headers:{Origin:'https://applications.invalid','X-FP-Organization':'org-household'},data:{groupId:'forged'}
    })).status(),403)
    const beforeOutage = await page.evaluate(async () => (await (await fetch('/api/v1/admin/groups', {
      headers:{'X-FP-Organization':'org-household'}
    })).json()).revision)
    async function waitFixtureMarker(marker) {
      for (let retry = 0; retry < 50; retry++) {
        try { await readFile('/fixture-ready/' + marker); return }
        catch (error) {
          if (error.code !== 'ENOENT') throw error
          await new Promise(resolve => setTimeout(resolve,100))
        }
      }
      throw new Error('Fixture marker not reached')
    }
    await writeFile('/fixture-ready/pause-authorization','1')
    await waitFixtureMarker('authorization-paused')
    const outage = await page.evaluate(async revision => (await fetch('/api/v1/admin/groups', {method:'POST',
      headers:{'X-FP-Organization':'org-household','If-Match':`"${revision}"`,
               'Idempotency-Key':crypto.randomUUID(),'Content-Type':'application/json'},
      body:JSON.stringify({groupId:'authority-unavailable'})
    })).status, beforeOutage)
    await writeFile('/fixture-ready/resume-authorization','1')
    await waitFixtureMarker('authorization-resumed')
    assert.equal(outage,503)
    console.log('PASS an unavailable Authorization authority caused the write to fail closed')
    await writeFile('/fixture-ready/revoke-groups','1')
    const start = Date.now()
    let revokedStatus
    do {
      revokedStatus = await page.evaluate(async () => (await fetch('/api/v1/admin/groups', {
        headers:{'X-FP-Organization':'org-household'}
      })).status)
      if (revokedStatus !== 403) await new Promise(resolve => setTimeout(resolve,100))
    } while (revokedStatus !== 403 && Date.now() - start < 5000)
    assert.equal(revokedStatus,403)
    const denial = Date.now()
    let transactionStart
    for (let retry = 0; retry < 25 && transactionStart === undefined; retry++) {
      try { transactionStart = Number(await readFile('/fixture-ready/revocation-ms', 'utf8')) }
      catch (error) {
        if (error.code !== 'ENOENT') throw error
        await new Promise(resolve => setTimeout(resolve, 40))
      }
    }
    assert.ok(Number.isFinite(transactionStart) && denial >= transactionStart && denial - transactionStart < 5000)
    console.log(`MEASURE operator request to administrative denial ${denial - start}ms`)
    console.log(`MEASURE database transaction start to denial ${denial - transactionStart}ms (commit-to-denial upper bound)`)
    await page.getByRole('button',{name:'Sign out'}).click()
    await page.getByRole('heading',{name:'Sign in',exact:true}).waitFor()
    await context.addCookies([{...session,expires:-1}])
    const expired = await page.evaluate(async () => (await fetch('/api/v1/admin/groups', {
      headers:{'X-FP-Organization':'org-household'}
    })).status)
    assert.equal(expired,403)
    assert.equal(await page.evaluate(async () => (await fetch('/api/v1/session')).status),401)
    console.log('PASS browser group creation, exact replay, stale and altered retry rejection, tenant isolation, foreign origin and revoked session rejection')
    console.log('PASS administrative origin does not serve application contributions')
    const ordinaryContext = await browser.newContext({ignoreHTTPSErrors:true})
    const ordinaryPage = await ordinaryContext.newPage()
    await ordinaryPage.goto(origin)
    await ordinaryPage.getByRole('button',{name:'Use a recovery code'}).click()
    await ordinaryPage.getByLabel('Sign-in name').fill(credentials.ordinary.login)
    await ordinaryPage.getByLabel('Password',{exact:true}).fill(credentials.ordinary.password)
    await ordinaryPage.getByLabel('Recovery code').fill(credentials.ordinary.recovery)
    await ordinaryPage.getByRole('button',{name:'Sign in',exact:true}).click()
    // The Administrative Shell lands every account on Overview; the Groups page reports the denial.
    await ordinaryPage.getByRole('heading',{name:'Overview'}).waitFor()
    await ordinaryPage.getByRole('navigation',{name:'Workspace'}).getByRole('button',{name:'Groups',exact:true}).click()
    await ordinaryPage.getByText('You do not have permission to manage groups in this organization.').waitFor()
    const denied = await ordinaryPage.evaluate(async () => {
      const response = await fetch('/api/v1/admin/groups', {method:'POST',
        headers:{'X-FP-Organization':'org-household','If-Match':'"1"','Idempotency-Key':crypto.randomUUID(),
                 'Content-Type':'application/json'}, body:JSON.stringify({groupId:'unprivileged'})})
      return response.status
    })
    assert.equal(denied,403)
    if (process.env.FP_TEST_GROUP_REMOVAL === '1') {
      assert.equal(await ordinaryPage.evaluate(async () => (await fetch('/api/v1/admin/groups', {
        method:'DELETE',headers:{'X-FP-Organization':'org-household','If-Match':'"1"',
          'Idempotency-Key':crypto.randomUUID(),'Content-Type':'application/json'},
        body:JSON.stringify({groupId:'household-helpers'})
      })).status),403)
    }
    assert.equal(await ordinaryPage.getByRole('button',{name:'Create group'}).count(),0)
    assert.equal(await ordinaryPage.getByRole('button',{name:'Audit',exact:true}).count(),0)
    assert.equal(await ordinaryPage.getByRole('button',{name:'Export records'}).count(),0)
    for (const path of ['/api/v1/admin/audit?action=fixture.verified', '/api/v1/admin/audit/export?action=fixture.verified']) {
      assert.equal(await ordinaryPage.evaluate(async path => (await fetch(path, {
        headers:{'X-FP-Organization':'org-household'}})).status, path), 403, path)
    }
    await ordinaryContext.close()
    console.log('PASS separately authenticated ordinary organization member denied group administration')
    process.exitCode = 0
  } else {
  await organization.waitFor({timeout:6000}).catch(async error => {
    const membershipStatus = await page.evaluate(async () => (await fetch('/api/v1/session/organizations')).status)
    throw new Error(`Organization selection unavailable (HTTP ${membershipStatus}): ${error.message}`)
  })
  assert.deepEqual(await organization.locator('option').allTextContents(), ['Household','Work'])
  assert.equal(await page.evaluate(async () => (await fetch('/api/v1/admin/audit', {
    headers: {'X-FP-Organization':'org-household'}
  })).status), 404)
  assert.equal(await page.evaluate(async () => (await fetch('/api/v1/admin/audit/export', {
    headers: {'X-FP-Organization':'org-household'}
  })).status), 404)
  assert.equal(await page.evaluate(async () => (await fetch('/api/v1/admin/groups', {
    headers: {'X-FP-Organization':'org-household'}
  })).status), 404)
  await organization.selectOption('org-work')
  await page.getByText('No applications are available in this organization.').waitFor()
  const membership = await page.evaluate(async () => (await fetch('/api/v1/session/organizations')).json())
  assert.deepEqual(membership.organizations, ['org-household','org-work'])
  assert.equal('multipleOrganizations' in membership, false)
  await showNavigation(page)
  await organization.selectOption('org-household')
  await writeFile('/fixture-ready/enable','1')
  if (process.env.FP_TEST_SETTINGS_DECLARATIONS === '1') {
    const management = origin + '/api/v1/admin/application-settings/server'
    for (const path of [management,management + '/org.fuzzypeanut.calendar']) {
      assert.equal((await context.request.get(path,{headers:{'X-FP-Organization':'org-household'}})).status(),404)
    }
  }
  await page.evaluate(() => sessionStorage.setItem('fixture.fail-mount', 'yes'))
  const calendar = nav.getByRole('link',{name:'Calendar',exact:true})
  await showNavigation(page)
  await calendar.click()
  await page.getByRole('alert').filter({hasText:'The application could not be loaded.'}).waitFor()
  assert.equal(await page.getByText('Signed fixture module in org-household').count(), 0)
  await showNavigation(page)
  await nav.getByRole('button',{name:'Applications',exact:true}).click()
  await showNavigation(page)
  await calendar.click()
  await page.getByText('Signed fixture module in org-household').waitFor()
  // A plugin receives only the canonical actor and its own routing and transport, never provider data (PRD 0019).
  assert.deepEqual(JSON.parse(await page.evaluate(() => sessionStorage.getItem('fixture.context'))),
    {keys:['actions','content','location','navigate','organization','request','route','services','signal','subscribeOptionalCapabilities','textAssistant','user'],
     user:{actorId:credentials.actor}})
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
  // Following the link closed the narrow-layout menu; reopen it to inspect the current item.
  await showNavigation(page)
  assert.equal(await calendar.getAttribute('aria-current'), 'page')
  await page.getByRole('button',{name:'View fixture agenda'}).click()
  await page.waitForURL('**/apps/org-household/org.fuzzypeanut.calendar/agenda?day=today')
  await page.getByRole('heading',{name:'Fixture agenda'}).waitFor()
  await page.goBack()
  await page.getByRole('heading',{name:'Calendar fixture'}).waitFor()
  await page.goForward()
  await page.getByRole('heading',{name:'Fixture agenda'}).waitFor()
  assert.ok(await page.evaluate(() => Number(sessionStorage.getItem('fixture.unmounts')) >= 3))
  await page.reload()
  await page.getByRole('heading',{name:'Fixture agenda'}).waitFor()
  // Collapsing the sidebar is a desktop control; the narrow layout uses the menu disclosure instead.
  await page.setViewportSize({width:1280,height:820})
  const collapsed = page.waitForResponse(response=>response.url().endsWith('/api/v1/session/personal-appearance') &&
    response.request().method()==='PUT' && response.request().postDataJSON()?.preferences?.navigation?.collapsed===true)
  await page.getByRole('button',{name:'Collapse navigation'}).click()
  assert.equal((await collapsed).status(),200)
  assert.equal(await calendar.getAttribute('aria-current'),'page')
  await page.reload()
  const expandedWrite = page.waitForResponse(response=>response.url().endsWith('/api/v1/session/personal-appearance') &&
    response.request().method()==='PUT' && response.request().postDataJSON()?.preferences?.navigation?.collapsed===false)
  await page.getByRole('button',{name:'Expand navigation'}).click()
  assert.equal((await expandedWrite).status(),200)
  await page.getByRole('heading',{name:'Fixture agenda'}).waitFor()
  await page.goto(origin + '/apps/org-work/org.fuzzypeanut.calendar/agenda?day=today')
  await page.getByText('This application is unavailable.').waitFor()
  assert.equal(await calendar.count(), 0)
  await page.goto(origin + '/apps/org-household/org.fuzzypeanut.calendar/agenda?day=today')
  await page.getByRole('heading',{name:'Fixture agenda'}).waitFor()
  console.log('PASS first-class application navigation, scoped deep links, history, remount and collapsed preference')
  await captureThemes('shell-workspace')
  if (process.env.FP_TEST_PUBLIC_STYLING === '1') {
    const filter = page.getByRole('searchbox', {name:'Filter briefs'})
    await filter.fill('operations')
    assert.equal(await page.getByRole('list', {name:'Briefs'}).getByRole('listitem').count(), 1)
    await page.getByRole('button', {name:'Add brief'}).click()
    await page.getByText('3 briefs', {exact:true}).waitFor()
    const mounted = await page.getByRole('list',{name:'Briefs'}).elementHandle()
    const lightBefore = await page.getByLabel('Theme').inputValue() === 'light'
    const beforeColor = await page.getByRole('button',{name:'Add brief'}).evaluate(button => getComputedStyle(button).backgroundColor)
    await page.getByLabel('Theme').selectOption(lightBefore ? 'dark' : 'light')
    assert.equal(await mounted.evaluate(element => element.isConnected), true)
    assert.notEqual(await page.getByRole('button',{name:'Add brief'}).evaluate(button => getComputedStyle(button).backgroundColor), beforeColor)
    await page.getByText('3 briefs', {exact:true}).waitFor()

    const add = page.getByRole('button', {name:'Add brief'})
    await page.mouse.move(0, 0)
    const fill = await add.evaluate(button => getComputedStyle(button).backgroundColor)
    await add.hover()
    assert.equal(await add.evaluate(button => getComputedStyle(button).backgroundColor), fill)
    await page.mouse.move(0, 0)
    await captureThemes('public-styling-example')
    console.log('PASS signed framework-free library filters and adds briefs through public CSS controls')
  }

  const plugin = 'org.fuzzypeanut.calendar'
  const declarationPath = origin + '/api/v1/registry/settings/' + plugin
  const declarations = (organization, path=declarationPath) =>
    context.request.get(path, {headers:{'X-FP-Organization':organization}})
  const catalogReply = await context.request.get(origin+'/api/v1/registry/contributions',
    {headers:{'X-FP-Organization':'org-household'}})
  assert.equal(catalogReply.status(),200)
  const app = (await catalogReply.json()).applications.find(a=>a.pluginId===plugin)
  assert.ok(app)
  assert.equal((await catalogReply.text()).includes('Public declaration'),false)
  if (process.env.FP_TEST_SETTINGS_DECLARATIONS === '1') {
    assert.equal(app.hasSettings,true)
    const response = await declarations('org-household')
    assert.equal(response.status(),200)
    assert.equal(response.headers()['cache-control'],'no-store')
    assert.ok((await response.body()).length > 16*1024)
    const {path,settings,...other} = await response.json()
    assert.deepEqual(other,{})
    assert.equal(path, '/api/v1/plugins/'+plugin+'/summary/settings')
    assert.equal(settings.length,25)
    assert.deepEqual(settings.at(-1), {id:plugin+'.used',title:'Storage used in bytes',description:'Bytes in use by this member.',
      type:'number',levels:['personal'],readOnly:true})
    assert.deepEqual(settings[0], {id:plugin+'.choice-0',title:'Choice 0',description:'Public declaration '+'a'.repeat(920),
      levels:['personal'],type:'boolean',private:true})
    assert.equal((await declarations('org-work')).status(),403)
    assert.equal((await declarations('org-household',declarationPath+'.absent')).status(),403)
    assert.equal((await declarations('org-household',declarationPath+'?actor=other')).status(),400)
    assert.equal((await context.request.get(declarationPath)).status(),400)
    console.log('PASS signed settings declarations load separately, retain private markers and reject foreign or unknown applications')
    await showNavigation(page)
    await page.getByRole('button',{name:'Account',exact:true}).first().click()
    const launch = page.getByRole('region',{name:'Application settings'}).getByRole('button',{name:'Calendar settings'})
    await launch.focus()
    await page.keyboard.press('Enter')
    const editor = page.getByRole('dialog',{name:'Calendar settings'})
    const setting = editor.getByRole('combobox',{name:'Setting',exact:true})
    const choose = key=>setting.selectOption(plugin+'.'+key)
    await editor.getByText('Manage this setting in Calendar.').waitFor()
    assert.equal(await editor.getByRole('button',{name:'Save personal setting'}).count(),0)
    await choose('used')
    await editor.getByText('Calculated for your account · 128',{exact:true}).waitFor()
    assert.equal(await editor.getByText('Current value from Personal · 128',{exact:true}).count(),0)
    assert.equal(await editor.locator('input, textarea, form:not([method=dialog])').count(),0)
    assert.equal(await editor.getByRole('button',{name:/Clear personal setting|Use inherited setting/}).count(),0)
    assert.equal(await editor.getByRole('button',{name:'Save personal setting'}).count(),0)
    console.log('PASS the signed computed number is visible without a write or reset control')
    await choose('view')
    await editor.getByText('Locked by Organization. Your personal choice is preserved.').waitFor()
    const view = editor.getByRole('combobox',{name:'Start view',exact:true})
    assert.equal(await view.isDisabled(),true)
    assert.equal(await view.inputValue(),'Week')
    await choose('window')
    await editor.getByText('Maximum from Organization · 14').waitFor()
    await editor.getByText('Minimum from Server · 1').waitFor()
    await editor.getByText('Current value from Organization · 14',{exact:true}).waitFor()
    const number = editor.getByLabel('Days shown',{exact:true})
    assert.equal(await number.inputValue(),'25')
    assert.equal(await number.getAttribute('max'),'14')
    const rangeDescription = await number.evaluate(input=>
      document.getElementById(input.getAttribute('aria-describedby')).innerText)
    assert.match(rangeDescription.replace(/\s+/g,' '),
      /Current value from Organization · 14 Minimum from Server · 1 Maximum from Organization · 14 Your saved choice of 25 is outside the current range/)
    assert.equal(await number.evaluate(input=>input.validity.rangeOverflow),true)
    const personal = origin+path+'/personal'
    const headers = {'X-FP-Organization':'org-household'}
    const read = async ()=>(await context.request.get(personal,{headers})).json()
    const before = await read()
    for (const value of [0,null]) {
      const mixed = await context.request.put(personal,{headers:{...headers,Origin:origin},data:{
        revision:before.revision,requestId:randomUUID(),values:{[plugin+'.tags']:['Should not stick'],[plugin+'.used']:value}}})
      assert.equal(mixed.status(),400)
      assert.deepEqual(await read(),before)
    }
    console.log('PASS the application refuses mixed writes and clears of its computed number atomically')
    await choose('tags')
    const list = editor.getByLabel('Hidden tags',{exact:true})
    assert.equal(await list.inputValue(),'Mine')
    await editor.getByText('Server entries (1)').click()
    await editor.getByText('Public',{exact:true}).waitFor()
    await editor.getByText('Organization entries (1)').click()
    await editor.getByText('Shared',{exact:true}).waitFor()
    await list.fill('Mine\nNew')
    const save = editor.getByRole('button',{name:'Save personal setting'})
    let lost
    await page.route(personal,async route=>{
      const result = await route.fetch()
      assert.equal(result.status(),200)
      lost = route.request().postDataJSON()
      await route.abort()
    },{times:1})
    await save.click()
    const retry = editor.getByRole('button',{name:'Retry the same change'})
    await retry.waitFor()
    const repeated = page.waitForRequest(r=>r.url()===personal && r.method()==='PUT')
    await retry.click()
    assert.deepEqual((await repeated).postDataJSON(),lost)
    assert.deepEqual(lost.values,{[plugin+'.tags']:['Mine','New']})
    await editor.getByText('Personal setting saved.').waitFor()
    const after = await read()
    assert.deepEqual(after,{revision:before.revision+1,values:{...before.values,[plugin+'.tags']:['Mine','New']}})
    await choose('alerts')
    const notify = editor.getByRole('combobox',{name:'Notify me',exact:true})
    assert.equal(await notify.inputValue(),'false')
    await editor.getByText('Current value from Server · Off').waitFor()
    // Inject one policy change into the signed fixture's next real response.
    // Check the open editor reacts to both the lock and its removal.
    await page.route(origin+path+'/effective',async route=>{
      const response = await route.fetch()
      const json = await response.json()
      json.values[plugin+'.alerts'] = {value:true,source:'organization',locked:true}
      await route.fulfill({response,json})
    },{times:1})
    await editor.getByText('Locked by Organization. Your personal choice is preserved.').waitFor({timeout:5000})
    assert.equal(await notify.inputValue(),'true')
    assert.equal(await notify.isDisabled(),true)
    assert.equal(await save.isDisabled(),true)
    await editor.getByText('Current value from Server · Off').waitFor({timeout:5000})
    assert.equal(await notify.inputValue(),'false')
    assert.equal(await notify.isEnabled(),true)
    await notify.selectOption('true')
    await save.click()
    await editor.getByText('Current value from Personal · On').waitFor()
    await editor.getByRole('button',{name:'Use inherited setting'}).click()
    await editor.getByText('Current value from Server · Off').waitFor()
    const restored = await read()
    assert.deepEqual(restored.values,after.values)
    const saveElsewhere = async (revision,key,value)=>{
      const result = await context.request.put(personal,{headers:{...headers,Origin:origin},data:{
        revision,requestId:randomUUID(),values:{[plugin+'.'+key]:value}}})
      assert.equal(result.status(),200)
      return (await result.json()).revision
    }
    const changed = await saveElsewhere(restored.revision,'alerts',{value:true,locked:false})
    await editor.getByText('Current value from Personal · On').waitFor({timeout:5000})
    assert.equal(await notify.inputValue(),'true')
    assert.equal(await editor.getByRole('button',{name:'Use inherited setting'}).isEnabled(),true)
    const cleared = await saveElsewhere(changed,'alerts',null)
    await editor.getByText('Current value from Server · Off').waitFor({timeout:5000})
    assert.equal(await notify.inputValue(),'false')
    assert.equal(await editor.getByRole('button',{name:'Use inherited setting'}).isDisabled(),true)
    await choose('tags')
    await list.fill('Stale draft')
    await saveElsewhere(cleared,'tags',['Other device'])
    await editor.getByText('Other device',{exact:true}).waitFor({timeout:5000,state:'attached'})
    assert.equal(await list.inputValue(),'Stale draft')
    await save.click()
    await editor.getByText('The setting or your access may have changed. Reload before saving.').waitFor()
    assert.equal(await save.isDisabled(),true)
    await editor.getByRole('button',{name:'Reload settings'}).click()
    await list.waitFor()
    assert.equal(await list.inputValue(),'Other device')
    // A parent narrows the range after the last read, without changing the member's revision.
    await choose('window')
    await number.fill('12')
    const narrowed = async route=>{
      if (route.request().method() !== 'PUT') return route.continue()
      await route.fulfill({status:409,json:{code:'LIMIT_CONFLICT',min:1,max:10}})
    }
    await page.route(personal,narrowed)
    await save.click()
    await editor.getByText('The allowed range changed. Reload settings to see the current limits.').waitFor()
    assert.equal(await save.isDisabled(),true)
    assert.equal(await number.inputValue(),'12')
    await page.unroute(personal,narrowed)
    await editor.getByRole('button',{name:'Reload settings'}).click()
    await editor.getByText('Maximum from Organization · 14').waitFor()
    assert.equal(await number.inputValue(),'25')
    console.log('PASS a changed parent limit explains the conflict and requires a fresh snapshot before retry')
    await choose('window')
    await number.fill('14')
    await save.click()
    await editor.getByText('Current value from Personal · 14',{exact:true}).waitFor()
    await editor.getByText('Maximum from Organization · 14',{exact:true}).waitFor()
    await editor.getByRole('button',{name:'Use inherited setting'}).click()
    await editor.getByText('Built-in default · 7',{exact:true}).waitFor()
    console.log('PASS a clamped choice, a choice equal to its bound and a built-in default show distinct sources')
    await choose('choice-1')
    assert.equal(await editor.getByRole('combobox',{name:'Choice 1',exact:true}).inputValue(),'false')
    await editor.getByText('Built-in default · Off',{exact:true}).waitFor()
    await save.click()
    await editor.getByText('Current value from Personal · Off',{exact:true}).waitFor()
    await editor.getByRole('button',{name:'Clear personal setting'}).click()
    await editor.getByText('Built-in default · Off',{exact:true}).waitFor()
    console.log('PASS a personal choice equal to the built-in default is distinguishable and can be cleared')
    await page.keyboard.press('Escape')
    await editor.waitFor({state:'hidden'})
    assert.equal(await launch.evaluate(element=>element===document.activeElement),true)
    await showNavigation(page)
    await calendar.click()
    await page.getByText('Signed fixture module in org-household').waitFor()
    console.log('PASS personal settings show locked and bounded values, keep merged sources separate, retry a lost save once, clear to inheritance and reject stale changes')
  } else {
    assert.equal(app.hasSettings,undefined)
    assert.equal((await declarations('org-household')).status(),403)
  }

  const artifacts = await page.evaluate(async () => {
    const catalog = await (await fetch('/api/v1/registry/contributions', {
      headers: {'X-FP-Organization':'org-household'}
    })).json()
    const digest = catalog.applications[0].entryDigest.slice(7)
    const uri = `/api/v1/ui/org-household/org.fuzzypeanut.calendar/${digest}`
    const approved = await fetch(uri)
    const wrong = digest.slice(0, -1) + (digest.endsWith('0') ? '1' : '0')
    const altered = await fetch(uri.slice(0,-64) + wrong)
    const other = await fetch(uri.replace('/org-household/', '/org-work/'))
    return [approved.status, approved.headers.get('cross-origin-resource-policy'),
            approved.headers.get('cache-control'), altered.status, other.status]
  })
  assert.deepEqual(artifacts, [200, 'same-origin', 'no-store', 404, 404])
  console.log('PASS approved module bytes are tenant-scoped and denied for an altered digest')
  await showNavigation(page)
  await nav.getByRole('button',{name:'Applications',exact:true}).click()
  await page.getByText('Signed fixture module in org-household').waitFor({state:'detached'})
  await calendar.click()
  await page.getByText('Signed fixture module in org-household').waitFor()
  // Sign-out reloads the page once the application has stored its last draft, and does not wait for one that hangs.
  // The logout answer is simulated, so the session stays valid and the reloaded page opens the application again.
  const signOutPath = origin + '/api/v1/auth/local/logout'
  await page.route(signOutPath, route => route.fulfill({json:{}}))
  for (const [draft, left] of [['slow', 'stored'], ['hangs', 'hangs']]) {
    await page.evaluate(value => sessionStorage.setItem('fixture.draft', value), draft)
    await showNavigation(page)
    const reloaded = page.waitForEvent('load', {timeout:5000})
    await page.getByRole('button', {name:'Sign out',exact:true}).click()
    await reloaded
    assert.equal(await page.evaluate(() => sessionStorage.getItem('fixture.draft')), left)
    await page.evaluate(() => sessionStorage.removeItem('fixture.draft'))
    await page.getByText('Signed fixture module in org-household').waitFor()
  }
  await page.unroute(signOutPath)
  console.log('PASS sign-out waits for the application to store its last draft, and a draft that hangs does not stop it')
  if (process.env.FP_TEST_OPTIONAL_BINDINGS === '1') {
    const optional = page.getByText('Fixture provider available', {exact:true})
    await optional.waitFor()
    const before = await page.evaluate(() => sessionStorage.getItem('fixture.unmounts'))
    await writeFile('/fixture-ready/disable-optional','1')
    await optional.waitFor({state:'detached',timeout:5000})
    assert.equal(await page.evaluate(() => sessionStorage.getItem('fixture.unmounts')),before)
    assert.equal(await page.getByText('Signed fixture module in org-household').count(),1)
    console.log('PASS authorized optional contribution withdraws without unmounting the consumer')
  }
  const withdrawalRequested = Date.now()
  await writeFile('/fixture-ready/disable','1')
  await page.getByText('Signed fixture module in org-household').waitFor({state:'detached', timeout:5000})
  const withdrawalMs = Date.now() - withdrawalRequested
  assert.ok(withdrawalMs < 5000)
  console.log(`MEASURE approval withdrawal request to visible module teardown ${withdrawalMs}ms`)
  await page.getByText('This application is unavailable.').waitFor()
  await calendar.waitFor({state:'detached'})
  await page.reload()
  await page.getByText('This application is unavailable.').waitFor()
  assert.equal((await declarations('org-household')).status(),403)
  console.log('PASS authorized signed module discovery, teardown and revoked deep-link rejection')
  await page.reload()
  await page.getByRole('button', {name:'Account'}).click()
  await page.getByText('Account details',{exact:true}).click()
  await page.getByText(credentials.actor, {exact:true}).waitFor()
  if (process.env.FP_TEST_APPEARANCE === '1') {
    const path = origin + '/api/v1/session/personal-appearance'
    const tenant = id => ({'X-FP-Organization':id})
    const read = id => context.request.get(path,{headers:tenant(id)})
    const account = async () => (await context.request.get(origin+'/api/v1/session/appearance')).json()
    const legacy = await account()
    assert.equal((await context.request.get(path)).status(),400)
    assert.equal((await read('org-unrelated')).status(),403)
    const otherBefore = await (await read('org-work')).json()
    const before = await (await read('org-household')).json()
    let lost
    await page.route(path, async route => {
      assert.equal(route.request().method(),'PUT')
      lost = route.request()
      assert.equal((await route.fetch()).status(),200)
      await route.abort()
    },{times:1})
    const saved = page.waitForResponse(r => r.url()===path && r.request().method()==='PUT')
    await page.getByRole('heading', {name:'Personal settings',exact:true}).waitFor()
    await page.getByLabel('Workspace palette').selectOption('ocean')
    const replay = await saved
    assert.equal(replay.status(),200)
    assert.deepEqual(replay.request().postDataJSON(),lost.postDataJSON())
    const key = lost.headers()['idempotency-key']
    assert.ok(key)
    assert.equal(replay.request().headers()['idempotency-key'],key)
    assert.equal(lost.headers()['x-fp-organization'],'org-household')
    const current = await (await read('org-household')).json()
    assert.equal(current.revision,before.revision+1)
    assert.equal(current.preferences.selected,'ocean')
    const data = lost.postDataJSON()
    const write = (org, extra={}, fields=data) => context.request.put(path, {
      headers:{...tenant(org),Origin:origin,'Idempotency-Key':key,...extra},data:fields})
    assert.equal((await write('org-unrelated')).status(),403)
    assert.equal((await write('org-household',{Origin:'https://other.invalid'})).status(),403)
    assert.equal((await write('org-household',{}, {...data,organization:'org-work'})).status(),400)
    assert.equal((await write('org-household',{'Idempotency-Key':randomUUID()})).status(),409)
    assert.equal((await write('org-household',{}, {...data,preferences:{...data.preferences,font:'serif'}})).status(),409)
    assert.deepEqual(await (await read('org-work')).json(),otherBefore)
    assert.deepEqual(await account(),legacy)
    const mode = page.getByRole('combobox',{name:'Color mode',exact:true})
    const toolbar = page.getByRole('combobox',{name:'Theme',exact:true})
    const nextMode = (await mode.inputValue()) === 'dark' ? 'light' : 'dark'
    const modeWrite = page.waitForResponse(r => r.url()===path && r.request().method()==='PUT')
    await mode.selectOption(nextMode)
    assert.equal((await modeWrite).status(),200)
    assert.equal(await toolbar.inputValue(),nextMode)
    assert.equal((await (await read('org-household')).json()).preferences.appearance,nextMode)
    assert.deepEqual(await (await read('org-work')).json(),otherBefore)
    const expanded = page.getByRole('checkbox',{name:'Expand workspace navigation'})
    // Opening Account asks for the sign-in choices again. Their answer must not drop a save that is under way.
    const choices = origin + '/api/v1/auth/methods'
    let answer
    const asked = new Promise(resolve => { answer = resolve })
    // Both routes stay until the end: Playwright releases every waiting request when the last route is gone.
    const hold = async route => { await asked; await route.continue() }
    await page.route(choices, hold)
    await page.getByRole('button', {name:'Account'}).click()
    let dropped
    const lose = async route => {
      if (dropped) return route.continue()
      dropped = route.request()
      assert.equal((await route.fetch()).status(),200)
      const answered = page.waitForResponse(choices)
      answer()
      await (await answered).finished()
      await page.waitForTimeout(200)
      // The page has already dropped the request if it gave the save up.
      await route.abort().catch(() => {})
    }
    await page.route(path, lose)
    const changed = page.waitForResponse(r => r.url()===path && r.request().method()==='PUT')
    await expanded.uncheck()
    const repeated = await changed
    assert.equal(repeated.status(),200)
    assert.equal(repeated.request().headers()['idempotency-key'],dropped.headers()['idempotency-key'])
    assert.equal(await expanded.isChecked(),false)
    await page.unroute(path, lose)
    await page.unroute(choices, hold)
    console.log('PASS personal settings survive a lost response once and reject unauthorized, stale or altered writes')
    console.log('PASS a save under way survives new sign-in choices')
    const device = await browser.newContext({ignoreHTTPSErrors:true})
    await device.addCookies((await page.context().cookies()).filter(cookie => cookie.name === '__Host-fp_session'))
    const other = await device.newPage()
    await other.goto(origin)
    await other.getByRole('button',{name:'Account',exact:true}).click()
    await other.waitForFunction(() => [...document.querySelectorAll('select')].some(control => control.value === 'ocean'))
    const otherExpanded = other.getByRole('checkbox',{name:'Expand workspace navigation'})
    assert.equal(await otherExpanded.isChecked(),false)
    assert.equal(await other.getByRole('combobox',{name:'Color mode',exact:true}).inputValue(),nextMode)
    assert.equal(await other.getByRole('combobox',{name:'Theme',exact:true}).inputValue(),nextMode)
    // A collapsed sidebar hides the organization selector. Follow a work deep link
    // without changing the saved navigation preference for the household.
    await other.goto(origin + '/apps/org-work/org.fuzzypeanut.calendar/agenda?day=today')
    await other.getByText('This application is unavailable.').waitFor()
    await other.getByRole('button',{name:'Account',exact:true}).click()
    // The select is visible with the temporary policy option until the
    // organization's appearance policy arrives. Wait for an editable palette.
    const otherPalette = other.getByLabel('Workspace palette').and(other.locator('select:enabled'))
    await otherPalette.waitFor()
    assert.equal(await otherExpanded.isChecked(),true)
    assert.equal(await otherPalette.inputValue(),'default')
    assert.equal(await other.getByRole('combobox',{name:'Color mode',exact:true}).inputValue(),otherBefore.preferences?.appearance ?? 'system')
    await device.close()
    const originalMode = current.preferences.appearance
    const toolbarWrite = page.waitForResponse(r => r.url()===path && r.request().method()==='PUT')
    await toolbar.selectOption(originalMode)
    assert.equal((await toolbarWrite).status(),200)
    assert.equal(await mode.inputValue(),originalMode)
    assert.deepEqual(await account(),legacy)
    console.log('PASS Personal color mode and the toolbar share one preference across devices within one organization')
    const restored = page.waitForResponse(r => r.url()===path && r.request().method()==='PUT')
    await expanded.check()
    assert.equal((await restored).status(),200)
    const cleared = page.waitForResponse(r => r.url()===path && r.request().method()==='PUT')
    await page.getByRole('button',{name:'Reset theme and typography'}).click()
    assert.equal((await cleared).status(),200)
    assert.equal((await (await read('org-household')).json()).preferences.selected,'default')
    assert.deepEqual(await (await write('org-household')).json(),current)
    assert.equal((await (await read('org-household')).json()).preferences.selected,'default')
    assert.deepEqual(await (await read('org-work')).json(),otherBefore)
    console.log('PASS personal palette and navigation persist on another device, stay isolated by organization and reset safely')
  }
  const densityWrite = page.waitForResponse(response=>response.url().endsWith('/api/v1/session/personal-appearance') &&
    response.request().method()==='PUT' && response.request().postDataJSON()?.preferences?.density==='compact')
  await page.getByLabel('Density').selectOption('compact')
  assert.equal((await densityWrite).status(),200)
  await page.reload()
  await page.waitForFunction(() => document.documentElement.dataset.density==='compact')
  await page.getByRole('button', {name:'Account'}).click()
  await page.getByLabel('Density').selectOption('standard')
  await page.getByText('Developer tools', {exact:true}).click()
  await page.getByRole('button', {name:'Component catalog'}).click()
  if (process.env.FP_TEST_PUBLIC_STYLING === '1') {
    const preview = page.locator('.fp-theme-preview')
    await page.getByLabel('Preview appearance').selectOption('light')
    const html = preview.getByRole('button', {name:'Add sample (HTML)'})
    const svelte = preview.getByRole('button', {name:'Add sample (Svelte)'})
    const appearance = button => button.evaluate(element => {
      const style = getComputedStyle(element)
      return [style.backgroundColor, style.color, style.minHeight]
    })
    const light = await appearance(html)
    assert.deepEqual(light, await appearance(svelte))
    const root = await page.locator('html').getAttribute('data-theme')
    await page.getByLabel('Preview appearance').selectOption('dark')
    assert.notDeepEqual(await appearance(html), light)
    assert.equal(await page.locator('html').getAttribute('data-theme'), root)
    await page.getByLabel('Preview density').selectOption('comfortable')
    assert.ok(parseFloat((await appearance(html))[2]) > parseFloat(light[2]))
    await svelte.click()
    await html.click()
    await preview.getByRole('status').getByText('2 samples added.').waitFor()
    const previousViewport = page.viewportSize()
    for (const [width,height] of [[320,844],[390,844],[768,1024],[1440,900],[1920,1080]]) {
      await page.setViewportSize({width,height})
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), `catalog overflow at ${width}px`)
      if (width === 390 || width === 1440) {
        for (const theme of ['light','dark']) {
          await page.getByLabel('Preview appearance').selectOption(theme)
          await page.screenshot({path:`/fixture-ready/public-styling-catalog-${width}-${theme}.png`})
        }
      }
    }
    await page.setViewportSize(previousViewport)
    console.log('PASS native HTML/Svelte parity, local appearance and density, five catalog viewport widths')
  }

  const splitTab = page.getByRole('tab', {name:'Split pane'})
  await splitTab.focus()
  await page.keyboard.press('ArrowRight')
  assert.equal(await page.getByRole('tab',{name:'Menu and status'}).getAttribute('aria-selected'), 'true')
  await page.keyboard.press('Home')
  assert.equal(await splitTab.getAttribute('aria-selected'), 'true')
  await captureThemes('component-catalog')
  await page.getByRole('button', {name:'Open example dialog'}).click()
  await page.getByRole('dialog').waitFor()
  await page.keyboard.press('Escape')
  await page.getByRole('dialog').waitFor({state:'hidden'})
  assert.equal(await page.evaluate(() => document.activeElement?.textContent?.trim()), 'Open example dialog')
  await page.getByLabel('Theme').selectOption('light')
  assert.equal(await page.locator('html').getAttribute('data-theme'), 'light')
  await page.setViewportSize({width:1440,height:900})
  await page.getByLabel('Theme').selectOption('system')
  await page.emulateMedia({colorScheme:'dark'})
  assert.equal(await page.evaluate(() => getComputedStyle(document.documentElement).colorScheme), 'dark')
  await page.emulateMedia({colorScheme:'light'})
  assert.equal(await page.evaluate(() => getComputedStyle(document.documentElement).colorScheme), 'light')
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
  await page.getByRole('button', {name:'Sign out'}).click()
  await page.getByRole('heading', {name:'Sign in',exact:true}).waitFor()
  assert.equal((await context.cookies(origin)).some(cookie => cookie.name === '__Host-fp_session'), false)
  assert.equal(await page.evaluate(async () => (await fetch('/api/v1/session')).status), 401)
  await context.addCookies([{...session, expires:-1}])
  assert.equal(await page.evaluate(async () => (await fetch('/api/v1/session')).status), 401)
  assert.equal((await context.request.post(origin + '/api/v1/auth/local/login', {
    headers: {Origin: 'https://outside.invalid'}, data: {}
  })).status(), 403)
  await page.getByRole('button', {name:'Use a recovery code'}).click()
  async function recover() {
    await page.getByLabel('Sign-in name').fill(credentials.login)
    await page.getByLabel('Password', {exact:true}).fill(credentials.password)
    await page.getByLabel('Recovery code').fill(credentials.recovery)
    const pending = page.waitForResponse(response => response.url().endsWith('/api/v1/auth/local/recover'))
    await page.getByRole('button', {name:'Sign in', exact:true}).click()
    return (await pending).status()
  }
  assert.equal(await recover(), 200)
  await page.getByRole('button', {name:'Sign out'}).click()
  await page.getByRole('button', {name:'Use a recovery code'}).click()
  assert.equal(await recover(), 401)
  console.log('PASS same-origin enforcement, browser recovery and single-use code rejection')
  // Chromium's virtual authenticator performs real WebAuthn registration and assertion.
  const cdp = await context.newCDPSession(page)
  await cdp.send('WebAuthn.enable')
  await cdp.send('WebAuthn.addVirtualAuthenticator', {options:{
    protocol:'ctap2', transport:'internal', hasResidentKey:true,
    hasUserVerification:true, isUserVerified:true, automaticPresenceSimulation:true
  }})
  await page.getByRole('button', {name:'Use a verification code'}).click()
  await new Promise(resolve => setTimeout(resolve, 30_250 - Date.now() % 30_000))
  assert.equal(await signIn(credentials.password), 200)
  await page.getByRole('button', {name:'Account'}).click()
  await page.getByRole('button', {name:'Enroll a passkey'}).click()
  await page.getByLabel('Password', {exact:true}).fill(credentials.password)
  await new Promise(resolve => setTimeout(resolve, 30_250 - Date.now() % 30_000))
  await page.getByLabel('Verification code').fill(totp())
  await page.getByRole('button', {name:'Verify and enroll'}).click()
  await page.getByRole('status').filter({hasText:'Passkey enrolled.'}).waitFor()
  await page.getByRole('button', {name:'Sign out'}).click()
  await page.getByRole('button', {name:'Sign in with a passkey'}).click()
  await page.getByRole('button', {name:'Account'}).click()
  await page.getByText('Account details',{exact:true}).click()
  await page.getByText(credentials.actor, {exact:true}).waitFor()
  console.log('PASS browser WebAuthn passkey enrollment and canonical sign-in with a virtual authenticator')
  await page.getByRole('button', {name:'Sign out'}).click()
  const federatedReturn = origin + '/apps/org-household/org.fuzzypeanut.calendar/agenda?day=today'
  await page.goto(federatedReturn)
  const federated = page.getByRole('button', {name:'Sign in with your identity provider'})
  await federated.waitFor()
  assert.equal((await context.request.get(origin + '/api/v1/auth/oidc/callback?state=invalid')).status(), 403)
  await signInWithDex(page)
  await page.waitForURL(federatedReturn)
  await page.getByText('This application is unavailable.').waitFor()
  await page.getByRole('button', {name:'Account'}).click()
  await page.getByText('Account details',{exact:true}).click()
  await page.getByText(credentials.actor, {exact:true}).waitFor()
  assert.equal((await context.cookies(origin)).some(cookie => cookie.name === '__Host-fp_oidc'), false)
  assert.equal((await context.cookies(origin)).some(cookie => cookie.name === '__Host-fp_oidc_provider'), false)
  // After OIDC sign-in, the browser bootstrap carries no upstream token, issuer or subject (PRD 0019).
  const bootstrap = JSON.stringify(await page.evaluate(async () => Promise.all(['/api/v1/session','/api/v1/auth/methods',
    '/api/v1/session/organizations'].map(async path => (await fetch(path)).json()))))
  for (const forbidden of ['id_token','access_token','fp-client:5556','CiQwOGE4Njg0Yi1kYjg4LTRiNzMtOTBhOS0zY2QxNjYxZjU0NjYSBWxvY2Fs']) {
    assert.equal(bootstrap.includes(forbidden),false,forbidden)
  }
  assert.deepEqual(await page.evaluate(async () =>
    (await (await fetch('/api/v1/session/organizations')).json()).organizations), ['org-household'])
  await page.getByRole('button', {name:'Sign out'}).click()
  await federated.waitFor()
  assert.equal(await page.evaluate(async () => (await fetch('/api/v1/session')).status), 401)
  console.log('PASS live Dex redirect, restored deep-link intent, callback without flow cookie denial, canonical actor and platform logout')
  assert.deepEqual(errors, [])
  console.log('PASS real browser sign-in, canonical session, logout and revoked-cookie rejection')
  console.log('PASS live organization membership filtering, selection and empty application catalog')
  console.log('PASS secure HttpOnly cookie, keyboard skip link, modal focus return, dark/light and 320px reflow')
  }
} catch (error) {
  console.error(['The last failed requests of the first browser context:', ...failedRequests.slice(-20)].join('\n'))
  throw error
} finally {
  // A page may still load something at the end. Without this, a route that is fetching then would fail the finished suite.
  for (const open of browser.contexts().flatMap(context => context.pages())) await open.unrouteAll({behavior:'ignoreErrors'})
  await browser.close()
}
