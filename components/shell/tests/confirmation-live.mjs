// The built Shell with simulated services: how long an application stays open without a confirmation, and what a member
// sees and keeps after the computer slept.
import assert from 'node:assert/strict'
import * as playwright from 'playwright-core'

const plugin = 'org.fuzzypeanut.fixture'
const digest = 'sha256:' + 'a'.repeat(64)
const catalogPath = '/api/v1/registry/contributions'
const membershipPath = '/api/v1/session/organizations'
const application = `
export async function mount(host, {request}) {
  host.innerHTML = '<h1>Private notes</h1><label>Note <input id="note"></label>' +
    '<p id="inline">Inline text</p><div id="shadow"></div>' +
    '<iframe id="letter" title="Letter" srcdoc="&lt;input id=inside&gt;"></iframe>' +
    '<dialog id="edit"><label>Name <input id="name"></label></dialog><button id="open">Edit</button>'
  host.querySelector('#shadow').attachShadow({mode: 'open'}).innerHTML = '<p>Shadow text</p><div id="reader" tabindex="0">Shadow letter</div>'
  for (const element of [host.querySelector('#inline'), host.querySelector('#shadow').shadowRoot.querySelector('p')])
    element.style.setProperty('visibility', 'visible', 'important')
  const portal = document.createElement('div')
  portal.id = 'portal'; portal.textContent = 'Outside the application'; document.body.append(portal)
  window.keys = []
  const key = event => window.keys.push(event.key)
  document.addEventListener('keydown', key)
  host.querySelector('#open').onclick = () => host.querySelector('#edit').showModal()
  return {async unmount() {
    document.removeEventListener('keydown', key)
    if (window.saves) await request('/draft', {method: 'POST', body: '{}'}).catch(() => {})
    if (window.slowClose) await new Promise(resolve => setTimeout(resolve, 600))
    portal.remove()
  }}
}`
const engine = process.env.FP_TEST_ENGINE ?? 'chromium'
const browser = await playwright[engine].launch()

async function open() {
  const page = await (await browser.newContext()).newPage()
  page.setDefaultTimeout(20000)
  // What a sleep looks like for the page: the wall clock is an hour later, and no timer ran.
  await page.addInitScript(() => {
    const now = Date.now.bind(Date)
    let slept = 0
    Date.now = () => now() + slept
    window.sleepOneHour = () => { slept += 3_600_000 }
  })
  const server = {answer: {}, applications: [{pluginId: plugin, label: 'Fixture', entryDigest: digest}], loads: 0, member: 'actor-1', writes: [],
    open: 0, most: 0, asked: [], errors: []}
  page.on('console', message => { if (/Content.Security.Policy/i.test(message.text())) server.errors.push(message.text()) })
  page.on('pageerror', error => server.errors.push(String(error)))
  await page.route('https://shell.invalid/**', async route => {
    const path = new URL(route.request().url()).pathname
    if (path === catalogPath || path === membershipPath) {
      if (path === catalogPath) { server.asked.push(Date.now()); server.most = Math.max(server.most, ++server.open) }
      const answer = server.answer[path]
      // An aborted question has no route any more.
      try {
        if (answer) { if (await answer(route) !== 'pass') return }
        await route.fulfill({json: path === membershipPath ? {organizations: ['household'], multipleOrganizations: true, actorId: server.member}
          : {applications: server.applications, unchecked: server.unchecked}})
      } catch { /* aborted */ } finally { if (path === catalogPath) server.open-- }
      return
    }
    if (path === '/api/v1/auth/methods') return route.fulfill({json: {local: true, federated: false, administration: false}})
    if (path === '/api/v1/session') return route.fulfill({json: {actorId: server.member, displayName: 'Member'}})
    if (path === `/api/v1/ui/household/${plugin}/${digest.slice(7)}`) return route.fulfill({contentType: 'text/javascript', body: application})
    if (path.endsWith('/draft')) { server.writes.push(server.member); return route.fulfill({json: {}}) }
    if (path.startsWith('/api/')) return route.fulfill({status: 404, json: {code: 'NOT_FOUND'}})
    if (path.startsWith('/assets/')) return route.fulfill({path: '/site' + path})
    server.loads++
    // The policy of the Gateway (SHELL_CSP).
    return route.fulfill({path: '/site/index.html', headers: {'content-type': 'text/html', 'content-security-policy':
      "default-src 'self'; media-src 'self' blob:; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'"}})
  })
  await page.goto('https://shell.invalid/')
  await page.getByRole('link', {name: 'Fixture'}).click()
  await page.getByRole('heading', {name: 'Private notes'}).waitFor()
  await page.locator('#note').fill('typed text')
  return {page, server}
}
const after = ms => async () => { await new Promise(resolve => setTimeout(resolve, ms)); return 'pass' }
const message = page => page.locator('.fp-away [role=status]')
const sleepOneHour = page => page.evaluate(() => { window.sleepOneHour(); window.dispatchEvent(new Event('focus')) })
const never = () => new Promise(() => {})
const kept = async (page, server) => {
  assert.equal(server.loads, 1, 'the page was not reloaded')
  assert.equal(await page.locator('#note').inputValue(), 'typed text')
  assert.deepEqual(server.errors, [])
}
async function reloaded(page, server) {
  const started = Date.now()
  await page.locator('#note').waitFor({state: 'detached'})
  const gone = Date.now() - started
  while (server.loads < 2) { assert.ok(Date.now() - started < 10_000, 'no reload'); await page.waitForTimeout(20) }
  return gone
}

try {
  {
    const {page, server} = await open()
    server.answer = {[catalogPath]: after(2400), [membershipPath]: after(2400)}
    await page.waitForTimeout(15_000)
    await kept(page, server)
    assert.ok(server.most <= 2, `${server.most} catalog questions at once`)
    await page.context().close()
    console.log('PASS answers after 2.4 seconds keep the application open, with at most two questions at once')
  }
  for (const path of [catalogPath, membershipPath]) {
    const {page, server} = await open()
    server.answer[path] = never
    const gone = await reloaded(page, server)
    assert.ok(gone > 1500 && gone < 5000, `gone after ${gone} ms`)
    await page.context().close()
  }
  console.log('PASS without any answer the application is gone within 5 seconds')
  {
    const {page, server} = await open()
    let failures = 2
    server.answer[catalogPath] = route => failures-- > 0 ? route.fulfill({status: 503, json: {code: 'UNAVAILABLE'}}) : 'pass'
    await page.waitForTimeout(6000)
    assert.ok(failures < 0)
    await kept(page, server)
    server.applications = []
    server.unchecked = [plugin]
    await page.waitForTimeout(2300)
    Object.assign(server, {applications: [{pluginId: plugin, label: 'Fixture', entryDigest: digest}], unchecked: undefined})
    await page.waitForTimeout(4000)
    await kept(page, server)
    await page.evaluate(() => { window.slowClose = true; document.title = 'Secret plan' })
    server.applications = []
    await page.locator('html[data-fp-away]').waitFor({state: 'attached'})
    assert.deepEqual(await page.evaluate(() => [document.title, document.querySelector('.fp-away').innerText,
      ...[document.getElementById('portal'), document.querySelector('nav')].map(element => element.checkVisibility({visibilityProperty: true}))]),
      ['FuzzyPeanut', '', false, false], 'nothing of the page is in sight while the application closes')
    assert.equal(server.loads, 1)
    const gone = await reloaded(page, server)
    assert.ok(gone < 2700, `gone after ${gone} ms`)
    await page.context().close()
    console.log('PASS a short failure or an unfinished check changes nothing, and a withdrawal acts with the next answer')
  }
  for (const place of ['application', 'overview']) {
    const {page, server} = await open()
    await page.evaluate(() => { window.saves = true })
    if (place === 'overview') {
      await page.goto('https://shell.invalid/')
      await page.getByRole('link', {name: 'Fixture'}).waitFor()
    }
    const loads = server.loads
    const start = Date.now()
    server.member = 'actor-2'
    while (server.loads === loads) { assert.ok(Date.now() - start < 5000, place); await page.waitForTimeout(20) }
    await page.waitForTimeout(5000)
    assert.equal(server.loads, loads + 1, 'loaded again once')
    assert.deepEqual(server.writes, [], 'nothing of the first member is stored with the session of the second')
    await page.context().close()
  }
  console.log('PASS a page is loaded again when somebody else signed in, in another tab')
  for (const where of ['note', 'name', 'reader', 'late', 'letter']) {
    const {page, server} = await open()
    await page.evaluate(() => {
      document.title = 'Secret plan'
      window.hidden = 0
      new MutationObserver(() => { if (document.documentElement.dataset.fpAway !== undefined) window.hidden++ })
        .observe(document.documentElement, {attributes: true, attributeFilter: ['data-fp-away']})
    })
    if (where === 'name') { await page.locator('#open').click(); await page.locator('#name').fill('typed name') }
    const inside = page.frameLocator('#letter').locator('#inside')
    if (where === 'letter') {
      await inside.click()
      await inside.press('a')
      assert.equal(await inside.inputValue(), 'a')
    }
    else if (where === 'reader') await page.locator('#reader').focus()
    else await page.locator(where === 'name' ? '#name' : '#note').evaluate(input => { input.focus(); input.setSelectionRange(2, 5) })
    // The two answers differ, as in life. The page is hidden once all the same.
    server.answer = {[catalogPath]: after(1500), [membershipPath]: after(1100)}
    await sleepOneHour(page)
    assert.equal(await page.title(), 'FuzzyPeanut')
    assert.equal(await message(page).textContent(), '', 'the status is there before its text')
    await message(page).filter({hasText: 'Checking your access after a pause. Your work is still here.'}).waitFor()
    if (where === 'late') await page.evaluate(() => { document.title = 'Secret plan 2'; document.getElementById('edit').showModal() })
    // Not only absent from the page's own list: in what the browser gives to a screen reader.
    if (engine === 'chromium') {
      const {nodes} = await (await page.context().newCDPSession(page)).send('Accessibility.getFullAXTree')
      const read = nodes.filter(node => !node.ignored).map(node => `${node.role?.value}: ${node.name?.value}`)
      assert.ok(read.some(line => line.includes('Checking your access after a pause')), read.join('\n'))
      assert.ok(read.some(line => line.startsWith('status:')), read.join('\n'))
      assert.doesNotMatch(read.join('\n'), /Private|Inline text|Shadow|Outside|Fixture|Name|Secret|Letter/)
    }
    assert.equal(await page.evaluate(() => !!document.elementFromPoint(innerWidth / 2, innerHeight / 2)?.closest('.fp-away') &&
      document.activeElement.matches('.fp-away:modal')), true, 'the message is on top and has the focus')
    assert.equal(await page.evaluate(() => [document.getElementById('note'), document.getElementById('name'), document.getElementById('inline'),
      document.getElementById('portal'), document.querySelector('nav'), document.getElementById('shadow').shadowRoot.querySelector('p')]
      .some(element => element.checkVisibility({visibilityProperty: true, contentVisibilityAuto: true}))), false, 'everything is out of sight')
    if (process.env.FP_TEST_SHOT) await page.screenshot({path: `${process.env.FP_TEST_SHOT}/${engine}-${where}.png`})
    await page.keyboard.type('x')
    await page.keyboard.press('Escape')
    await page.locator('html:not([data-fp-away])').waitFor()
    await kept(page, server)
    assert.equal(await page.title(), where === 'late' ? 'Secret plan 2' : 'Secret plan')
    assert.equal(await page.evaluate(() => window.hidden), 1, 'hidden once')
    assert.deepEqual(await page.evaluate(() => window.keys), [], 'no key reached the application')
    const focus = await page.evaluate(() => {
      const element = document.activeElement.shadowRoot?.activeElement ?? document.activeElement
      return [element.id, element.selectionStart, element.selectionEnd]
    })
    if (where === 'letter') {
      assert.equal(focus[0], 'letter')
      assert.deepEqual(await inside.evaluate(input => [document.activeElement === input, document.hasFocus()]), [true, true],
        'the field in the frame has the focus again')
      // Playwright does not send the keys of the page into a frame in Firefox.
      if (engine === 'chromium') {
        await page.keyboard.type('b')
        assert.equal(await inside.inputValue(), 'ab')
      }
    } else if (where === 'reader') assert.equal(focus[0], 'reader')
    else if (where === 'late') assert.equal(focus[0], 'name', 'the dialog that was opened meanwhile has the focus')
    else assert.deepEqual(focus, [where, 2, 5])
    if (where === 'name') assert.equal(await page.locator('#edit').evaluate(dialog => dialog.matches(':modal')), true)
    await page.context().close()
  }
  console.log('PASS after a sleep the page is hidden once, the message can be read, and text, focus, selection and title return')
  {
    const {page, server} = await open()
    await page.evaluate(() => { const note = document.getElementById('note'); note.focus(); setTimeout(() => note.remove(), 100) })
    server.answer = {[catalogPath]: after(250), [membershipPath]: after(250)}
    await page.evaluate(() => {
      window.texts = []
      new MutationObserver(() => window.texts.push(document.querySelector('.fp-away').textContent))
        .observe(document.querySelector('.fp-away'), {childList: true, subtree: true, characterData: true})
    })
    await sleepOneHour(page)
    await page.locator('html:not([data-fp-away])').waitFor()
    assert.deepEqual((await page.evaluate(() => window.texts)).filter(Boolean), [], 'no text flashes at a fast answer')
    assert.equal(await page.evaluate(() => document.activeElement.id), 'content', 'the focus is not on the body')
    assert.deepEqual(server.errors, [])
    await page.context().close()
    console.log('PASS a fast answer shows no text, and a lost place gives the focus to the content')
  }
  {
    const {page, server} = await open()
    server.answer = {[catalogPath]: never, [membershipPath]: never}
    await sleepOneHour(page)
    await reloaded(page, server)
    server.answer = {}
    const reason = page.getByRole('status').filter({hasText: 'did not confirm your access in time'})
    await reason.waitFor()
    assert.match(await reason.textContent(), /not saved yet may be missing/)
    assert.doesNotMatch(await reason.textContent(), /Private|Fixture/)
    if (process.env.FP_TEST_SHOT) { await page.getByRole('heading', {name: 'Private notes'}).waitFor(); await page.screenshot({path: `${process.env.FP_TEST_SHOT}/${engine}-reason.png`}) }
    await page.getByRole('button', {name: 'Close message'}).click()
    await reason.waitFor({state: 'detached'})
    assert.equal(await page.evaluate(() => document.activeElement.id), 'content')
    await page.reload()
    await page.getByRole('heading', {name: 'Private notes'}).waitFor()
    await page.waitForTimeout(800)
    assert.equal(await reason.count(), 0, 'said once')
    await page.context().close()
    console.log('PASS the page that was loaded again because no answer came says so once')
  }
  {
    const {page, server} = await open()
    server.applications = []
    server.answer[catalogPath] = after(700)
    // Every drawn frame after the sleep is looked at: the withdrawn application must be in none.
    await page.evaluate(() => {
      window.sleepOneHour()
      window.dispatchEvent(new Event('focus'))
      window.seen = 0
      const look = () => {
        const note = document.getElementById('note')
        if (note?.checkVisibility({visibilityProperty: true})) { window.seen++; document.title = 'SEEN' }
        requestAnimationFrame(look)
      }
      look()
    })
    let seen = false
    const watch = setInterval(() => { page.title().then(title => { seen ||= title === 'SEEN' }, () => {}) }, 20)
    await reloaded(page, server)
    clearInterval(watch)
    assert.equal(seen, false, 'the withdrawn application was shown after the sleep')
    await page.waitForTimeout(1500)
    assert.equal(await page.getByText('did not confirm your access').count(), 0, 'a refusal is not called a missing answer')
    await page.context().close()
    console.log('PASS an application that was withdrawn during a sleep is not shown again')
  }
} finally { await browser.close() }
