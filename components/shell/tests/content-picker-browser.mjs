// PRD 0101 and 0103: the built Shell mounts the picker of one application, or the assistant, for another one. The Gateway is simulated; the policy is
// the one that components/gateway/src/browser.rs sends. FP_SHELL_DIST is the built Shell.
// FP_CONTENT_MODULE can name the native module of a real provider, for the last test.
import assert from 'node:assert/strict'
import {readFile} from 'node:fs/promises'
import {chromium, firefox} from 'playwright-core'

const dist = process.env.FP_SHELL_DIST ?? '/dist'
const policy = "default-src 'self'; media-src 'self' blob:; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'"
const host = 'org.example.documents', provider = 'org.example.sheets', hostDigest = 'a'.repeat(64), providerDigest = 'b'.repeat(64)
const reference = '6f1c2b9e-0c55-4e0e-9a5e-2f0b8d6c4a11'
const modules = {
  [hostDigest]: `export async function mount(root, context) {
    const show = (text) => { root.querySelector('output').textContent = text }
    root.innerHTML = '<h1>Document</h1><button>Insert</button><button>Open</button><button>Open other</button><button>Later</button><output></output>'
    const [insert, open, other, later] = root.querySelectorAll('button')
    const pick = (id) => context.content.pick(id).then((value) => show(JSON.stringify(value)), (error) => show(error.name))
    if (!window.started) context.content.pick('${provider}').catch((error) => console.log('refused: ' + error.name))
    window.started = true
    insert.onclick = () => { void pick(window.target ?? '${provider}'); if (window.twice) context.content.pick('${provider}').catch((error) => { window.second = error.name }) }
    open.onclick = () => context.content.open('${provider}', '${reference}')
    other.onclick = async () => show(String(await context.content.open('org.example.other', '${reference}')))
    later.onclick = () => { context.navigate('/next') }
    window.hostKeys = Object.keys(context)
    return {unmount() { window.hostClosed = true }}
  }`,
  [providerDigest]: `export async function mount(root, context) {
    window.provider = {keys: Object.keys(context), location: context.location, source: context.contentSource, moved: Boolean(context.contentPicker && context.navigate('/'))}
    const choice = {reference: '${reference}', name: 'Costs, A1:B2', live: true}
    root.innerHTML = '<h1>Sheets</h1><label>Search <input></label><button>Choose</button><button>Choose badly</button><button>Cancel</button><button>Slow</button>'
    root.querySelector('input').onkeydown = (event) => { event.preventDefault(); event.stopPropagation() }
    const [choose, badly, cancel, slow] = root.querySelectorAll('button')
    const picker = context.contentPicker
    // An application that decides without the member.
    picker?.choose(choice)
    choose.click = choose.click
    choose.dispatchEvent(new MouseEvent('click', {bubbles: true}))
    choose.onclick = () => { picker.choose(choice); picker.choose({...choice, name: 'Second'}) }
    if (picker) choose.click()
    badly.onclick = () => picker.choose({...choice, link: 'https://example.invalid'})
    cancel.onclick = () => picker.cancel()
    slow.onclick = () => setTimeout(() => picker.choose(choice), 6000)
    context.signal.addEventListener('abort', () => { window.provider.aborted = true })
    return {unmount() { window.provider.unmounted = true }}
  }`,
}

const engine = process.env.FP_BROWSER === 'firefox' ? firefox : chromium
const browser = await engine.launch(engine === chromium ? {args: ['--no-sandbox']} : {})
async function open(state = {}) {
  const context = await browser.newContext({viewport: {width: 1280, height: 800}, ...state.context})
  const page = await context.newPage()
  const problems = []
  page.on('pageerror', error => problems.push(error.message))
  const server = {offered: true, applications: [
    {pluginId: host, label: 'Documents', entryDigest: 'sha256:' + hostDigest}, {pluginId: provider, label: 'Sheets', entryDigest: 'sha256:' + providerDigest}],
    asked: [], loads: 0, silent: false, modules: {...modules, ...state.modules}, calls: state.calls}
  await page.route('https://workspace.test/**', async route => {
    const url = new URL(route.request().url()), path = url.pathname
    const json = (value, status = 200) => route.fulfill({status, contentType: 'application/json', body: JSON.stringify(value)})
    const loaded = /^\/api\/v1\/ui\/household\/[^/]+\/([a-f0-9]{64})$/.exec(path)
    if (loaded && server.silentModule === loaded[1]) return
    if (loaded) return route.fulfill({contentType: 'text/javascript', body: server.modules[loaded[1]]})
    if (path === '/api/v1/session') return json({actorId: 'member', expiresAt: '2099-01-01T00:00:00Z'})
    if (path === '/api/v1/auth/methods') return json({local: true, federated: false, administration: false})
    if (path === '/api/v1/session/organizations') return json({organizations: ['household']})
    if (path === '/api/v1/registry/contributions') return json({applications: server.applications, waiting: server.waiting})
    if (path === '/api/v1/services/providers') {
      server.asked.push([url.searchParams.get('consumer'), url.searchParams.get('interface'), url.searchParams.get('major'), route.request().headers()['x-fp-organization']])
      if (server.silent) return
      return json({providers: server.offered ? [{pluginId: provider, name: 'Sheets of the house', version: '1.0.0'}] : []})
    }
    if (path.startsWith('/api/v1/plugins/') && server.calls) return server.calls(route, url, json)
    if (path.startsWith('/api/')) return json({code: 'NOT_FOUND'}, 404)
    const file = path.startsWith('/assets/') || /\.\w+$/.test(path) ? path : '/index.html'
    if (file === '/index.html') server.loads++
    const type = {js: 'text/javascript', css: 'text/css', html: 'text/html', svg: 'image/svg+xml'}[file.split('.').at(-1)] ?? 'application/octet-stream'
    return route.fulfill({contentType: type, headers: {'content-security-policy': policy}, body: await readFile(dist + file)})
  })
  // Nobody has done anything on this page yet, so its picker is refused. A test that reads the page counts as an action of
  // the member, so this waits for the message first.
  const refused = page.waitForEvent('console', message => message.text().startsWith('refused'))
  await page.goto('https://workspace.test/apps/household/' + host + '/')
  assert.equal((await refused).text(), 'refused: NotAllowedError')
  await page.getByRole('heading', {name: 'Document'}).waitFor()
  return {page, server, problems, output: page.locator('output'), dialog: page.getByRole('dialog'), close: () => context.close()}
}
const until = async (read, text) => {
  for (let count = 0; count < 200; count++) {
    if (await read()) return
    await new Promise(resolve => setTimeout(resolve, 50))
  }
  throw new Error('Timed out: ' + text)
}
const button = (scope, name) => scope.getByRole('button', {name, exact: true})

try {
  {
    const {page, server, problems, output, dialog, close} = await open()
    assert.equal(await dialog.count(), 0)
    await page.evaluate(() => { window.twice = true })
    await button(page, 'Insert').click()
    await page.getByRole('dialog', {name: 'Choose content from Sheets of the house'}).waitFor()
    await button(dialog, 'Choose').waitFor()
    await until(() => page.evaluate(() => window.second === 'NotAllowedError'), 'the second picker was refused')
    assert.deepEqual(server.asked[0], [host, 'fp.content.provider', '1', 'household'])
    // The provider chose by itself while it started, also with a click that no person made. That counts for nothing.
    assert.equal(await dialog.count(), 1)
    const seen = await page.evaluate(() => window.provider)
    assert.deepEqual([seen.location, seen.moved], ['/content-picker', false])
    for (const absent of ['actions', 'action', 'content', 'services', 'contentSource']) assert.ok(!seen.keys.includes(absent), absent)
    // The page behind it is out of reach, and the focus is in the dialog.
    assert.ok(await page.evaluate(() => document.querySelector('dialog[open]').contains(document.activeElement)))
    for (let count = 0; count < 12; count++) {
      await page.keyboard.press('Tab')
      assert.ok(await page.evaluate(() => document.activeElement === document.body || document.querySelector('dialog[open]').contains(document.activeElement)))
    }
    await button(dialog, 'Choose').click()
    await until(async () => await output.textContent() === JSON.stringify({reference, name: 'Costs, A1:B2', live: true}), 'the first choice')
    assert.equal(await dialog.count(), 0)
    assert.deepEqual(await page.evaluate(() => [window.provider.aborted, window.provider.unmounted, document.activeElement.textContent]), [true, true, 'Insert'])
    assert.ok(new URL(page.url()).pathname.endsWith(host + '/'))
    assert.ok(!(await page.evaluate(() => JSON.stringify([{...localStorage}, {...sessionStorage}, history.state, location.href]))).includes(reference))
    assert.deepEqual(problems, [])
    await close()
    console.log('PASS the picker opens and chooses only by an action of the member, and gives back only the first choice')
  }
  {
    const {page, output, dialog, close} = await open()
    for (const end of [
      async () => { await dialog.getByRole('textbox').focus(); await page.keyboard.press('Escape') },
      () => button(dialog, 'Close').click(),
      () => button(dialog, 'Cancel').click(),
    ]) {
      await button(page, 'Insert').click()
      await button(dialog, 'Choose').waitFor()
      await end()
      await until(async () => await output.textContent() === 'null', 'closed without a choice')
      assert.equal(await page.evaluate(() => document.activeElement.textContent), 'Insert')
      await page.evaluate(() => { document.querySelector('output').textContent = '' })
    }
    await button(page, 'Insert').click()
    await button(dialog, 'Choose badly').click()
    await dialog.getByText('The application could not offer its content.').waitFor()
    assert.equal(await button(dialog, 'Choose').count(), 0)
    assert.equal(await page.evaluate(() => document.activeElement.textContent), 'Close')
    await button(dialog, 'Close').click()
    await until(async () => await output.textContent() === 'null', 'an unusable choice is no choice')
    // Storing a result can take longer than the browser remembers the click.
    await button(page, 'Insert').click()
    await button(dialog, 'Slow').click()
    await until(async () => (await output.textContent()).includes(reference), 'a slow choice')
    await close()
    console.log('PASS Escape, Close and Cancel always end the picker and return the focus, and an unusable choice counts as none')
  }
  {
    const {page, server, output, dialog, close} = await open()
    server.offered = false
    await button(page, 'Insert').click()
    await dialog.getByText('This application is no longer available.').waitFor()
    assert.equal(await page.evaluate(() => window.provider), undefined)
    await button(dialog, 'Close').click()
    await button(page, 'Open').click()
    await button(page, 'Open other').click()
    await until(async () => await output.textContent() === 'false', 'no source of another application')
    assert.ok(new URL(page.url()).pathname.endsWith(host + '/'))
    server.offered = true
    // The host goes away while the picker is open.
    await button(page, 'Insert').click()
    await button(dialog, 'Choose').waitFor()
    await page.evaluate(() => { history.pushState(null, '', '/apps/household/org.example.sheets/'); dispatchEvent(new PopStateEvent('popstate')) })
    await until(async () => await dialog.count() === 0, 'the dialog ends with its host')
    await close()
    console.log('PASS a provider that is not offered now is neither loaded nor opened, and the dialog ends with its host')
  }
  {
    const {page, close} = await open()
    await button(page, 'Open').click()
    await page.getByRole('heading', {name: 'Sheets'}).waitFor()
    assert.deepEqual(await page.evaluate(() => [window.provider.location, window.provider.source, window.hostClosed]), ['/content-source', {reference}, true])
    assert.ok(new URL(page.url()).pathname.endsWith(provider + '/content-source'))
    assert.ok(!page.url().includes(reference))
    // Going there again, or by a link, brings no reference.
    await page.goBack()
    await page.getByRole('heading', {name: 'Document'}).waitFor()
    await page.goForward()
    await until(async () => await page.evaluate(() => window.provider.location === '/content-source' && window.provider.source === undefined), 'the reference counts once')
    await close()
    console.log('PASS the reference of a source reaches its application once and stands in no address')
  }
  {
    const text = 'A passage\nwith <b>two</b> lines', ask = 'fp.ai.text-generation'
    const {page, server, problems, output, dialog, close} = await open({modules: {
      [hostDigest]: `export async function mount(root, context) {
        root.innerHTML = '<h1>Document</h1><button>Rewrite</button><button>Rewrite badly</button><output></output>'
        const [rewrite, badly] = root.querySelectorAll('button'), show = (value) => { root.querySelector('output').textContent = value }
        const open = (request) => context.textAssistant.open('${provider}', request).then((value) => show(JSON.stringify(value)), (error) => show(error.name))
        context.textAssistant.open('${provider}', {text: 'a', use: 'replace'}).catch((error) => console.log('refused: ' + error.name))
        rewrite.onclick = () => { void open({text: ${JSON.stringify(text)}, use: 'replace'}); context.content.pick('${provider}').catch((error) => { window.second = error.name }) }
        badly.onclick = () => open({text: 'a' + String.fromCharCode(0), use: 'replace'})
        return {unmount() {}}
      }`,
      [providerDigest]: `export async function mount(root, context) {
        const asked = context.textRequest
        window.provider = {keys: Object.keys(context), location: context.location, asked: JSON.parse(JSON.stringify(asked)), moved: context.navigate('/')}
        root.innerHTML = '<h1>Assistant</h1><button>Send</button><button>Replace</button><button>Replace badly</button><button>Cancel</button>'
        const [send, replace, badly, cancel] = root.querySelectorAll('button')
        asked.finish({text: 'by itself'})
        // A faulty module that gives its result as soon as it has one.
        send.onclick = () => setInterval(() => { asked.finish({text: 'by itself'}); window.provider.tried = (window.provider.tried ?? 0) + 1 }, 50)
        replace.onclick = () => { asked.finish({text: 'Better'}); asked.finish({text: 'Second'}) }
        badly.onclick = () => asked.finish({text: 'Better', html: '<b>'})
        cancel.onclick = () => asked.cancel()
        context.signal.addEventListener('abort', () => { window.provider.aborted = true })
        return {unmount() { window.provider.unmounted = true }}
      }`}})
    await button(page, 'Rewrite badly').click()
    await until(async () => await output.textContent() === 'TypeError', 'a text that the contract does not allow')
    assert.equal(await dialog.count(), 0)
    await button(page, 'Rewrite').click()
    await page.getByRole('dialog', {name: 'Assistant: Sheets of the house', description: 'Opened by Documents.'}).waitFor()
    await button(dialog, 'Send').waitFor()
    await dialog.getByText('Opened by Documents.').waitFor()
    await until(() => page.evaluate(() => window.second === 'NotAllowedError'), 'only one dialog of both kinds')
    assert.deepEqual(server.asked.at(-1), [host, ask, '1', 'household'])
    const seen = await page.evaluate(() => window.provider)
    assert.deepEqual([seen.location, seen.moved, seen.asked], ['/text-assistant', false,
      {interface: ask, major: 1, application: {pluginId: host, name: 'Documents'}, text, use: 'replace'}])
    for (const absent of ['actions', 'action', 'content', 'services', 'textAssistant', 'contentPicker']) assert.ok(!seen.keys.includes(absent), absent)
    assert.equal(await dialog.count(), 1)
    await button(dialog, 'Send').click()
    // Neither the click on Send nor a key that only moves the focus lets such a result through.
    await new Promise(resolve => setTimeout(resolve, 1000))
    await page.keyboard.press('Shift+Tab')
    await page.keyboard.press('Tab')
    await new Promise(resolve => setTimeout(resolve, 500))
    assert.equal(await dialog.count(), 1)
    assert.ok(await page.evaluate(() => window.provider.tried) > 5)
    await button(dialog, 'Replace').focus()
    await page.keyboard.press('Enter')
    await until(async () => await output.textContent() === JSON.stringify({text: 'Better'}), 'the first result')
    assert.equal(await dialog.count(), 0)
    assert.deepEqual(await page.evaluate(() => [window.provider.aborted, window.provider.unmounted, document.activeElement.textContent]), [true, true, 'Rewrite'])
    assert.ok(!(await page.evaluate(() => JSON.stringify([{...localStorage}, {...sessionStorage}, history.state, location.href]))).includes('passage'))
    await button(page, 'Rewrite').click()
    await button(dialog, 'Replace badly').click()
    await dialog.getByText('The application gave no usable text.').waitFor()
    await button(dialog, 'Close').click()
    await until(async () => await output.textContent() === 'null', 'an unusable result is none')
    assert.deepEqual(problems, [])
    await close()
    console.log('PASS the assistant gets the text and the name of the application, and gives back one text by an action of the member')
  }
  // A provider that hangs. The Gateway keeps it in the list for up to five seconds and then leaves it out.
  for (const [kind, start, failure] of [
    ['picker', `context.content.pick('${provider}')`, 'The application could not offer its content.'],
    ['assistant', `context.textAssistant.open('${provider}', {text: 'a', use: 'replace'})`, 'The application gave no usable text.'],
  ]) {
    const hanging = {[hostDigest]: `export async function mount(root, context) {
        root.innerHTML = '<h1>Document</h1><label>Note <input></label><button>Start</button><output></output>'
        const note = root.querySelector('input')
        note.value = sessionStorage.getItem('note') ?? ''
        const start = () => ${start}
        // For open(). Reading the page after it was loaded again would count as an action of the member.
        if (sessionStorage.getItem('note') === null) start().catch((error) => console.log('refused: ' + error.name))
        root.querySelector('button').onclick = () => start().then((value) => { root.querySelector('output').textContent = String(value) })
        return {async unmount() { const text = note.value; await new Promise(done => setTimeout(done, 200)); sessionStorage.setItem('note', text) }}
      }`,
      [providerDigest]: `export async function mount(root, context) {
        root.innerHTML = '<h1>Provider</h1><button>Ask</button><p></p>'
        root.querySelector('button').onclick = () => context.request('/hangs').catch((error) => { window.request = error.name })
        root.querySelector('p').textContent = 'ready'
        if (window.never) await new Promise(() => {})
        return {unmount() {}}
      }`}
    const {page, server, problems, output, dialog, close} = await open({modules: hanging, calls: () => {}})
    const note = page.getByLabel('Note')
    await note.fill('typed text')
    // The question for the provider gets no answer.
    server.silent = true
    await button(page, 'Start').click()
    await dialog.getByText(failure).waitFor({timeout: 8000})
    await button(dialog, 'Close').click()
    await until(async () => await output.textContent() === 'null', 'closed without a provider')
    server.silent = false
    // Its page never finishes starting.
    const leave = async (page, dialog, output) => {
      await page.evaluate(() => { document.querySelector('output').textContent = '' })
      await button(dialog, 'Close').click()
      await until(async () => await output.textContent() === 'null' && await dialog.count() === 0, 'closed while the provider starts')
    }
    await page.evaluate(() => { window.never = true })
    await button(page, 'Start').click()
    await dialog.getByText('ready').waitFor()
    await leave(page, dialog, output)
    await page.evaluate(() => { window.never = false })
    // It hangs while its page is open: the member can leave, and the request ends.
    await button(page, 'Start').click()
    await button(dialog, 'Ask').click()
    await page.waitForTimeout(4000)
    assert.equal(await dialog.count(), 1)
    await button(dialog, 'Close').click()
    await until(() => page.evaluate(() => window.request === 'AbortError'), 'the request to the provider ended')
    assert.deepEqual([server.loads, await note.inputValue(), problems], [1, 'typed text', []])
    // The Gateway names it as waiting while its page is open: only the dialog ends, also if the member opened one before.
    const all = server.applications, sheets = all.find(one => one.pluginId === provider), documents = all.find(one => one.pluginId === host)
    const waits = one => ({pluginId: one.pluginId, entryDigest: one.entryDigest})
    await button(page, 'Start').click()
    await dialog.getByText('ready').waitFor()
    await page.evaluate(() => { document.querySelector('output').textContent = '' })
    Object.assign(server, {applications: [documents], waiting: [waits(sheets)]})
    await until(async () => await dialog.count() === 0 && await output.textContent() === 'null', 'the dialog ends')
    await page.waitForTimeout(4000)
    assert.deepEqual([server.loads, await note.inputValue(), await page.getByRole('link', {name: 'Sheets'}).count()], [1, 'typed text', 0])
    // It must be found in the catalog to open again.
    await button(page, 'Start').click()
    await dialog.getByText('This application is no longer available.').waitFor()
    await page.waitForTimeout(2500)
    assert.equal(await dialog.count(), 1)
    await button(dialog, 'Close').click()
    // The host itself hangs: it is closed, and comes back with what it stored, in the same page.
    Object.assign(server, {applications: [sheets], waiting: [waits(documents)]})
    await page.getByText('This application is unavailable.').waitFor()
    Object.assign(server, {applications: all, waiting: []})
    await page.getByRole('heading', {name: 'Document'}).waitFor()
    assert.deepEqual([server.loads, await note.inputValue()], [1, 'typed text'])
    // The Gateway leaves it out while its page is open: the dialog ends, and the host can store before the page is loaded again.
    await button(page, 'Start').click()
    await dialog.getByText('ready').waitFor()
    server.applications = server.applications.filter(one => one.pluginId !== provider)
    await until(() => server.loads === 2, 'the page is loaded again')
    await page.getByRole('heading', {name: 'Document'}).waitFor()
    assert.equal(await dialog.count(), 0)
    assert.equal(await note.inputValue(), 'typed text')
    await page.waitForTimeout(4000)
    assert.deepEqual([server.loads, problems], [2, []])
    await close()
    // The module never arrives. The browser remembers the open request, so this has a page of its own.
    const second = await open({modules: hanging})
    second.server.silentModule = providerDigest
    await button(second.page, 'Start').click()
    await second.page.getByRole('dialog', {name: /Sheets of the house/}).waitFor()
    await leave(second.page, second.dialog, second.output)
    assert.deepEqual([second.server.loads, second.problems], [1, []])
    await second.close()
    console.log(`PASS a provider that hangs does not hold the ${kind} open, and a hang that the Gateway names does not load the page again, and before any other reload the host can store its text`)
  }
} finally {
  await browser.close()
}
