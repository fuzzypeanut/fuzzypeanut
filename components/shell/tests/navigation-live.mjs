import assert from 'node:assert/strict'
import {readFile, writeFile} from 'node:fs/promises'
import {chromium} from 'playwright-core'

const origin = 'https://localhost:8446'
const state = '/fixture-ready/'
const {login,password,recovery} = JSON.parse(await readFile(state+'credentials.json','utf8'))
const browser = await chromium.launch({args:['--no-sandbox']})
try {
  const context = await browser.newContext({ignoreHTTPSErrors:true,viewport:{width:1440,height:900}})
  const response = await context.request.post(origin+'/api/v1/auth/local/recover',{
    headers:{Origin:origin},data:{login,password,code:recovery}
  })
  assert.equal(response.status(),200)
  const page = await context.newPage()
  const nav = page.getByRole('navigation',{name:'Workspace'})
  const parent = nav.getByRole('link',{name:'Fixture parent',exact:true})
  const child = nav.getByRole('link',{name:'Calendar',exact:true})
  const disclosure = nav.getByRole('button',{name:'Fixture parent subapplications'})
  const applicationCatalog = organization => page.evaluate(async organization => {
    const response = await fetch('/api/v1/registry/contributions',{headers:{'X-FP-Organization':organization}})
    return {status:response.status,applications:(await response.json()).applications}
  },organization)

  await page.goto(origin)
  await nav.getByRole('combobox',{name:'Organization'}).selectOption('org-household')
  await writeFile(state+'enable','1')
  await disclosure.waitFor()
  await parent.waitFor()
  assert.equal(await disclosure.getAttribute('aria-expanded'),'false')
  assert.equal(await child.count(),0)
  const catalog = await applicationCatalog('org-household')
  const projected = catalog.applications.find(app=>app.pluginId==='org.fuzzypeanut.calendar')
  assert.equal(projected.navigationParent,'org.fuzzypeanut.provider')
  assert.deepEqual(projected.optionalCapabilities,{})
  assert.deepEqual(await applicationCatalog('org-work'),{status:200,applications:[]})

  await disclosure.focus()
  await page.keyboard.press('Enter')
  await child.waitFor()
  await page.reload()
  await child.waitFor()
  await child.click()
  await page.getByText('Signed fixture module in org-household').waitFor()
  await page.getByRole('button',{name:'View fixture agenda'}).click()
  await page.waitForURL('**/agenda?day=today')
  await disclosure.click()
  assert.equal(await disclosure.getAttribute('aria-expanded'),'false')
  await page.reload()
  await page.getByRole('heading',{name:'Fixture agenda'}).waitFor()
  assert.equal(await disclosure.getAttribute('aria-expanded'),'true')
  assert.equal(await child.getAttribute('aria-current'),'page')

  await page.setViewportSize({width:390,height:844})
  await page.getByRole('button',{name:'Show workspace navigation'}).click()
  await child.waitFor()
  assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth))
  await writeFile(state+'disable-optional','1')
  await parent.waitFor({state:'detached'})
  assert.equal(await disclosure.count(),0)
  assert.equal(await child.getAttribute('aria-current'),'page')
  await page.getByRole('heading',{name:'Fixture agenda'}).waitFor()
  const after = await applicationCatalog('org-household')
  assert.equal(after.applications.find(app=>app.pluginId==='org.fuzzypeanut.calendar').navigationParent,undefined)
  assert.ok(!after.applications.some(app=>app.pluginId==='org.fuzzypeanut.provider'))
  console.log('PASS authenticated signed catalog hierarchy, tenant isolation, independent routing, expansion preference, active deep links, mobile and parent withdrawal')
} finally { await browser.close() }
