import assert from 'node:assert/strict'
import { readFile, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { chromium } from 'playwright-core'

const origin = 'http://localhost'
const prefix = 'org.fuzzypeanut.'
const ids = ['files', 'documents', 'presentations', 'spreadsheets', 'independent', 'satellite']
const manifest = (id, parent) => ({
  pluginId: prefix + id,
  label: id[0].toUpperCase() + id.slice(1),
  entryDigest: 'sha256:' + String(ids.indexOf(id)).padStart(64, '0'),
  ...(parent ? {navigationParent: prefix + parent} : {})
})
const entries = [manifest('files'), manifest('documents','files'), manifest('presentations','files'),
  manifest('spreadsheets','files'), manifest('independent'), manifest('satellite','documents')]
const browser = await chromium.launch({args:['--no-sandbox']})
try {
  let filesAllowed = true
  let personal = {revision:0, preferences:null}
  const context = await browser.newContext({viewport:{width:1440,height:900}})
  await context.route(origin + '/**', async route => {
    const url = new URL(route.request().url())
    const respond = json => route.fulfill({json})
    switch (url.pathname) {
      case '/api/v1/auth/methods': return respond({administration:false})
      case '/api/v1/session': return respond({actorId:'fixture-actor',expiresAt:'2030-01-01T00:00:00Z'})
      case '/api/v1/session/organizations': return respond({organizations:['test','other']})
      case '/api/v1/session/personal-appearance': {
        assert.equal(route.request().headers()['x-fp-organization'], 'test')
        if (route.request().method()==='PUT') {
          const {revision,preferences} = route.request().postDataJSON()
          assert.equal(revision, personal.revision)
          assert.ok(route.request().headers()['idempotency-key'])
          personal = {revision:revision+1, preferences}
        }
        return respond(personal)
      }
      case '/api/v1/session/organization-appearance': return respond({allowOverrides:true})
      case '/api/v1/registry/contributions': {
        const parentVisible = filesAllowed && route.request().headers()['x-fp-organization'] === 'test'
        return respond({applications:parentVisible ? entries : entries.filter(app=>app.pluginId!==prefix+'files').map(app=>
          app.navigationParent===prefix+'files' ? {...app,navigationParent:undefined} : app)})
      }
    }
    if (url.pathname.startsWith('/api/v1/')) {
      if (!url.pathname.startsWith('/api/v1/ui/')) return respond({})
      return route.fulfill({contentType:'text/javascript',body:`
        export function mount(element, context) {
          const h=document.createElement('h1');
          h.textContent='Mounted '+context.location;
          element.append(h);
          return {unmount(){h.remove()}};
        }`})
    }
    let path = join(process.cwd(),'dist',url.pathname)
    if (!(await stat(path).catch(()=>null))?.isFile()) path = join(process.cwd(),'dist','index.html')
    return route.fulfill({path})
  })
  const page = await context.newPage()
  page.setDefaultTimeout(12000)
  const errors=[]
  page.on('pageerror', error=>errors.push(error.message))
  await page.goto(origin)
  const nav=page.getByRole('navigation',{name:'Workspace'})
  const button=label=>nav.getByRole('button',{name:label+' subapplications'})
  const link=label=>nav.getByRole('link',{name:label,exact:true})
  const dest=(plugin,path='')=>origin+'/apps/test/'+prefix+plugin+path
  await link('Files').waitFor()
  assert.equal(await button('Files').getAttribute('aria-expanded'),'false')
  assert.equal(await link('Documents').count(),0)
  await button('Files').focus()
  const persisted = page.waitForResponse(r=>r.url().endsWith('/session/personal-appearance') && r.request().method()==='PUT')
  await page.keyboard.press('Enter')
  assert.equal((await persisted).status(),200)
  assert.deepEqual(personal.preferences.navigation, {collapsed:false,expanded:[prefix+'files']})
  await link('Documents').waitFor()
  const group = page.locator('[id="fp-navigation-children-org.fuzzypeanut.files"]')
  assert.equal(await group.getByRole('link',{name:'Documents'}).count(),1)
  const icons=await group.locator(':scope > li > a [data-icon], :scope > li > div > a [data-icon]').evaluateAll(nodes=>nodes.map(node=>node.dataset.icon))
  assert.deepEqual(icons,['documents','presentations','spreadsheets'])
  assert.equal(await link('Files').locator('[data-icon]').getAttribute('data-icon'),'files')
  // Reload without a device cache so the expansion has to come from the member's saved preferences.
  await page.evaluate(()=>localStorage.clear())
  await page.reload()
  await link('Documents').waitFor()
  await link('Files').click()
  await page.waitForURL(dest('files'))
  assert.equal(await link('Files').getAttribute('aria-current'),'page')
  await link('Presentations').click()
  await page.waitForURL(dest('presentations'))
  await page.goBack()
  await page.waitForURL(dest('files'))
  await page.goForward()
  await page.waitForURL(dest('presentations'))
  await button('Files').click()
  assert.equal(await button('Files').getAttribute('aria-expanded'),'false')
  await page.goto(dest('satellite','/presentation/id?tab=notes'))
  await link('Satellite').waitFor()
  assert.equal(await button('Files').getAttribute('aria-expanded'),'true')
  assert.equal(await button('Documents').getAttribute('aria-expanded'),'true')
  assert.equal(await link('Satellite').getAttribute('aria-current'),'page')
  await page.getByRole('button',{name:'Collapse navigation'}).click()
  await button('Files').focus()
  await page.keyboard.press('Space')
  assert.equal(await group.isVisible(),false)
  await page.keyboard.press('Space')
  await link('Satellite').waitFor()
  await page.setViewportSize({width:390,height:844})
  await page.getByRole('button',{name:'Show workspace navigation'}).click()
  await link('Spreadsheets').waitFor()
  assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth))
  await link('Spreadsheets').click()
  await page.waitForURL(dest('spreadsheets'))
  await page.getByRole('button',{name:'Show workspace navigation'}).click()
  filesAllowed = false
  await link('Files').waitFor({state:'hidden'})
  await link('Spreadsheets').waitFor()
  assert.equal(await button('Files').count(),0)
  assert.equal(await group.count(),0)
  assert.equal(await link('Spreadsheets').getAttribute('aria-current'),'page')
  assert.deepEqual(errors,[])
  console.log('PASS hierarchical Shell browser navigation, native links, history, account preference, nested deep links, desktop keyboard, compact rail, 390 px mobile and live parent withdrawal')
} finally { await browser.close() }
