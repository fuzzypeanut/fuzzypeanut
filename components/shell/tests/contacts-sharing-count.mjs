// Isolated managed editor fixture. Settings responses are simulated, using the
// standalone Contacts manifest's declaration. No live suite or credentials.
import assert from 'node:assert/strict'
import {readFile} from 'node:fs/promises'
import {chromium} from 'playwright-core'

const {settings} = JSON.parse(await readFile('/plugin.json','utf8'))
const plugin = 'org.fuzzypeanut.contacts'
const key = plugin+'.organization-sharing'
const field = settings.find(item=>item.id===key)
assert.ok(field)
const browser = await chromium.launch()
try {
  const page = await browser.newPage()
  page.setDefaultTimeout(5000)
  const writes = []
  const org = []
  const base = '/api/v1/admin/application-settings/organization'
  let count = 2
  let locked = false
  await page.route('https://fixture.invalid/**',async route=>{
    const request = route.request()
    const path = new URL(request.url()).pathname
    if (path==='/') return route.fulfill({path:'/site/index.html'})
    if (/^\/assets\/index-[\w-]+\.(js|css)$/.test(path)) return route.fulfill({path:'/site'+path})
    if (path===base) return route.fulfill({json:{applications:[{id:plugin,label:'Contacts'}],unavailable:false}})
    if (path!==base+'/'+plugin) return route.abort()
    org.push(request.headers()['x-fp-organization'])
    const read = request.method()==='GET'
    if (!read) {
      writes.push(request.postDataJSON())
      count = 1
    }
    const snapshot = {revision:writes.length,values:writes.at(-1)?.values ?? {}}
    const inherited = locked ? {[key]:{value:false,locked:true}} : {}
    await route.fulfill({json:{settings:[field],snapshot,...(read ? {existingSharedBooks:count,inherited} : {})}})
  })
  await page.goto('https://fixture.invalid/')
  const open = page.getByRole('button',{name:'Contacts settings'})
  await open.click()
  const dialog = page.getByRole('dialog')
  await dialog.getByText(/^2 address books are shared/).waitFor()
  const input = dialog.getByRole('combobox',{name:field.title,exact:true})
  await input.selectOption('false')
  await dialog.getByRole('button',{name:'Save application setting'}).click()
  await dialog.getByText(/^1 address book is shared/).waitFor()
  assert.equal(writes.length,1)
  assert.deepEqual(Object.keys(writes[0]).sort(),['requestId','revision','values'])
  assert.equal(writes[0].values[key].value,false)
  for (const [next,notice] of [[0,/^0 address books are shared/],[undefined,/number of address books .* unavailable/]]) {
    await page.keyboard.press('Escape')
    await dialog.waitFor({state:'hidden'})
    count = next
    locked = true
    await open.click()
    await dialog.getByText(notice).waitFor()
    assert.equal(await input.isDisabled(),true)
  }
  assert.deepEqual(org,Array(5).fill('org-fixture'))
  console.log('PASS organization-scoped Contacts count, refreshed after save, omitted and zero under server lock')
} finally { await browser.close() }
