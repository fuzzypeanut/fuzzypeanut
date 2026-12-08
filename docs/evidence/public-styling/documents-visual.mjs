import { chromium } from '/fixture-test/node_modules/playwright-core/index.mjs'
import { readFile, readdir } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import assert from 'node:assert/strict'
const native = (await readdir('/docs')).find(file => file.endsWith('.js'))
const documentBundle = await readFile('/docs/' + native)
const key = createHash('sha256').update(documentBundle).digest('hex')
const base = 'https://styling.test'
const plugin = 'org.example.documents'
const account = '12345678-1234-4321-a123-123456789012'
const catalog = [{pluginId:plugin,label:'Documents',entryDigest:'sha256:' + key}]
const entries = ['Quarterly planning','Operations review','Project handoff'].map((title, index) => ({
  id:'12345678-1234-4321-a123-12345678901' + index, title, revision:2,updatedAt:'2026-12-08T00:00:00Z',
  role:'owner',starred:index===0,preview:null
}))
const browser = await chromium.launch({args:['--no-sandbox']})
for (const [width,height] of [[320,844],[390,844],[768,1024],[1440,900],[1920,1080]]) {
  const page = await browser.newPage({viewport:{width,height}})
  await page.route('**/*', async route => {
    const url = new URL(route.request().url())
    const path = url.pathname
    if (url.origin !== base || route.request().method() !== 'GET') return route.abort()
    if (path.startsWith('/assets/') || !path.startsWith('/api/')) {
      return route.fulfill({path:'/shell' + (path.startsWith('/assets/') ? path : '/index.html')})
    }
    if (path === '/api/v1/auth/methods') return route.fulfill({json:{local:true}})
    if (path === '/api/v1/session') return route.fulfill({json:{actorId:account,expiresAt:'2099-01-01T00:00:00Z',displayName:'Styling pilot'}})
    if (path === '/api/v1/session/organizations') return route.fulfill({json:{organizations:['styling-pilot'],organizationLabels:{'styling-pilot':'Styling pilot'}}})
    if (path === '/api/v1/registry/contributions') return route.fulfill({json:{applications:catalog}})
    if (path === '/api/v1/ui/styling-pilot/' + plugin + '/' + key) return route.fulfill({contentType:'text/javascript',body:documentBundle})
    if (path === '/api/v1/plugins/' + plugin + '/library') {
      const q = url.searchParams.get('search') ?? ''
      return route.fulfill({json:{items:entries.filter(row => row.title.toLowerCase().includes(q.toLowerCase())),nextCursor:null}})
    }
    return route.fulfill({status:404,json:{message:'Fixture route unavailable'}})
  })
  await page.goto(base + '/apps/styling-pilot/' + plugin)
  await page.getByRole('heading',{name:'Documents',exact:true}).waitFor()
  const find = page.getByRole('searchbox',{name:'Search documents'})
  await find.fill('operations')
  await page.getByRole('link',{name:'Operations review'}).waitFor()
  await page.getByRole('link',{name:'Quarterly planning'}).waitFor({state:'hidden'})
  await find.fill('')
  await page.getByRole('link',{name:'Quarterly planning'}).waitFor()
  await page.getByRole('button',{name:'Grid view'}).click()
  assert.equal(await page.getByRole('button',{name:'Grid view'}).getAttribute('aria-pressed'),'true')
  for (const theme of ['light','dark']) {
    await page.getByLabel('Theme').selectOption(theme)
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), 'Document library overflow at ' + width)
    const root = page.locator('.document-library')
    assert.ok(await root.evaluate(el => getComputedStyle(el).getPropertyValue('--fp-color-text').trim()))
    if (width === 390 || width === 1440) await page.screenshot({path:'/evidence/documents-' + width + '-' + theme + '.png'})
  }
  await page.close()
}
await browser.close()
console.log('PASS Documents synthetic read-only library fixture: view, filter, both themes and five widths')
