// Dialog and TagPicker in a browser. Run by run-components.sh.
import assert from 'node:assert/strict'
import {createServer} from 'node:http'
import {readFile, writeFile} from 'node:fs/promises'
import {build} from 'vite'
import {svelte, vitePreprocess} from '@sveltejs/vite-plugin-svelte'
import * as browsers from 'playwright-core'

const root = new URL('.', import.meta.url).pathname
await writeFile(root + 'main.js', "import {mount} from 'svelte'\nimport Page from './Components.svelte'\nmount(Page, {target: document.body})\n")
await build({root, configFile: false, logLevel: 'warn', plugins: [svelte({configFile: false, preprocess: vitePreprocess({script: true})})],
  build: {outDir: '/tmp/site', emptyOutDir: true, lib: {entry: root + 'main.js', formats: ['es'], fileName: 'main', cssFileName: 'main'}}})
const files = {'/main.js': 'text/javascript', '/main.css': 'text/css'}
const server = createServer(async (request, response) => {
  const type = files[request.url]
  response.writeHead(200, {'Content-Type': type ?? 'text/html'})
    .end(type ? await readFile('/tmp/site' + request.url) : '<!doctype html><html lang="en"><title>Components</title><link rel="stylesheet" href="/main.css"><body><script type="module" src="/main.js"></script>')
})
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
const engine = process.env.FP_TEST_ENGINE ?? 'chromium'
const browser = await browsers[engine].launch(engine === 'chromium' ? {args: ['--no-sandbox']} : {})
const failures = []

async function show(delay = 0) {
  const page = await browser.newPage()
  page.setDefaultTimeout(8000)
  page.on('pageerror', error => failures.push(error.message))
  // The browser sends the close event some milliseconds after a dialog is hidden, on a busy computer later.
  if (delay) await page.addInitScript(delay => window.addEventListener('close', event => {
    if (!event.isTrusted) return
    const dialog = event.target
    event.stopImmediatePropagation()
    setTimeout(() => dialog.dispatchEvent(new Event('close')), delay)
  }, true), delay)
  await page.goto('http://127.0.0.1:' + server.address().port)
  return page
}

async function dialogs() {
  const page = await show(300)
  const first = page.getByRole('button', {name: 'First', exact: true}), second = page.getByRole('button', {name: 'Second', exact: true})
  const text = page.getByLabel('Text')
  for (const close of [() => page.keyboard.press('Escape'), () => page.getByRole('button', {name: 'Close'}).click()]) {
    await first.press('Enter')
    await text.waitFor()
    await close()
    await text.waitFor({state: 'hidden'})
    await second.press('Enter')
    await text.fill('kept')
    await page.waitForTimeout(500)
    assert.equal(await page.getByRole('dialog', {name: 'Second'}).isVisible(), true, 'a late close event closed the reopened dialog')
    assert.equal(await text.inputValue(), 'kept')
    await page.keyboard.press('Escape')
    await text.waitFor({state: 'hidden'})
    await page.waitForTimeout(400)
    assert.equal(await second.evaluate(button => button === document.activeElement), true, 'the focus returns to the button that opened the dialog')
  }
  // A view that disappears with its open dialog: only the stored target can bring the focus back.
  await first.press('Enter')
  await text.waitFor()
  await page.keyboard.press('Escape')
  await text.waitFor({state: 'hidden'})
  await second.press('Enter')
  await text.waitFor()
  await page.waitForTimeout(500)
  await page.getByRole('button', {name: 'Leave'}).click()
  await text.waitFor({state: 'detached'})
  assert.equal(await second.evaluate(button => button === document.activeElement), true, 'the late close event keeps the stored focus target')
  await page.close()
  // A view that disappears after its dialog closed and before the close event: the event must not fail.
  const left = await show(300)
  await left.getByRole('button', {name: 'First', exact: true}).press('Enter')
  await left.getByLabel('Text').waitFor()
  await left.keyboard.press('Escape')
  await left.getByLabel('Text').waitFor({state: 'hidden'})
  await left.getByRole('button', {name: 'Hide'}).click()
  await left.waitForTimeout(500)
  await left.close()
}

async function tags() {
  const cases = {
    'a new name': async ({type, save}) => { await type('Family'); await page.getByRole('list').getByRole('button', {name: 'Family friends'}).waitFor(); await save('Stopped') },
    'a new name without a match': async ({type, save}) => { await type('Neighbors'); await save('Saved: Neighbors') },
    'Enter in another field': async ({type}) => { await type('Neighbors'); await page.getByLabel('Notes').press('Enter'); await output('Saved: Neighbors') },
    'the exact name of a listed value': async ({type, save}) => { await type('Volunteers'); await save('Saved: Volunteers') },
    'other capitals': async ({type, save}) => { await type('choir'); await save('Saved: Choir') },
    'a selected name': async ({type, field, save}) => { await type('Neighbors'); await field.press('Enter'); await chip('Neighbors'); await type('neighbors'); await save('Saved: Neighbors') },
    'Enter before the search ends': async ({type, field}) => { await type('Neighbors'); await field.press('Enter'); await chip('Neighbors'); assert.equal(await field.inputValue(), '') },
    'Enter before the search ends, then another field': async ({type, field}) => {
      await type('Neighbors'); await field.press('Enter'); await page.getByLabel('Notes').focus(); await chip('Neighbors')
      assert.equal(await page.getByLabel('Notes').evaluate(node => node === document.activeElement), true, 'the focus stays')
    },
    'Enter, then Save at once': async ({type, field, save}) => { await type('Neighbors'); await field.press('Enter'); await save('Saved: Neighbors') },
    'Enter with an exact name among several matches': async ({type, field}) => { await type('Volunteers'); await page.getByRole('button', {name: 'Volunteers of 2026'}).waitFor(); await field.press('Enter'); await chip('Volunteers') },
    'a closed field': async ({type, field, save}) => {
      await type('Family'); await page.getByText('Labels', {exact: true}).click(); await field.waitFor({state: 'hidden'}); await save('Stopped'); await stopped('Family', /Other names contain this text/)
      await page.getByRole('button', {name: 'Create “Family”'}).click(); await save('Saved: Family')
    },
    'a comma': async ({type, field, save}) => {
      await type('Choir, Family'); await save('Stopped'); await stopped('Choir, Family', /comma/)
      await field.fill(''); await page.getByRole('alert').waitFor({state: 'hidden'}); await save('Saved: ')
    },
    'a failed search': async ({type, save}) => {
      await type('broken'); await save('Stopped'); const alert = await stopped('broken', /could not be checked/), before = await alert.elementHandle()
      await page.getByRole('button', {name: 'Save', exact: true}).click(); await page.waitForFunction(node => !node.isConnected, before); await stopped('broken', /could not be checked/)
    },
    'the limit': async ({type, field, save}) => {
      for (const name of ['One', 'Two', 'Three']) { await type(name); await field.press('Enter'); await chip(name) }
      await type('Four'); await save('Stopped'); await stopped('Four', /No more than 3/)
      await page.getByRole('button', {name: 'Remove Two from Labels'}).click(); await page.getByRole('alert').waitFor({state: 'hidden'}); await save('Saved: One | Three | Four')
    },
  }
  let page
  const output = text => page.waitForFunction(text => document.querySelector('output').textContent === text, text)
  const chip = name => page.getByRole('button', {name: 'Remove ' + name + ' from Labels', exact: true}).waitFor()
  const stopped = async (text, reason) => {
    const field = page.getByLabel('Find labels'), alert = page.getByRole('alert')
    await alert.waitFor()
    assert.equal(await field.inputValue(), text)
    assert.equal(await field.evaluate(node => node === document.activeElement), true, 'the field has the focus')
    assert.equal(await field.getAttribute('aria-invalid'), 'true')
    assert.equal(await field.evaluate(node => document.getElementById(node.getAttribute('aria-describedby')).textContent), await alert.textContent())
    assert.match(await alert.textContent(), reason)
    assert.equal(await alert.evaluate(node => node.getBoundingClientRect().bottom <= innerHeight), true, 'the message is in view')
    return alert
  }
  for (const [name, run] of Object.entries(cases)) {
    page = await show()
    await page.getByText('Labels', {exact: true}).click()
    const field = page.getByLabel('Find labels')
    const save = async text => { await page.getByRole('button', {name: 'Save', exact: true}).click(); await output(text) }
    try { await run({field, save, type: text => field.fill(text)}) } catch (error) { failures.push('TagPicker, ' + name + ': ' + error.message.slice(0, 300)) }
    await page.close()
  }
  // Without create, as in a filter, no name is invented.
  page = await show()
  await page.getByText('Filters', {exact: true}).click()
  const field = page.getByLabel('Find filters'), check = page.getByRole('button', {name: 'Check filter'})
  await field.fill('Nobody')
  await check.click()
  await output('Stopped')
  assert.match(await page.getByRole('alert').textContent(), /There is no such name/)
  await field.fill('priority')
  await check.click()
  await output('Saved: Priority')
  await page.close()
}

try {
  for (const part of [dialogs, tags]) try { await part() } catch (error) { failures.push(part.name + ': ' + error.message.slice(0, 400)) }
  assert.deepEqual(failures, [])
  console.log('PASS Dialog and TagPicker in ' + engine)
} finally {
  await browser.close()
  server.close()
}
