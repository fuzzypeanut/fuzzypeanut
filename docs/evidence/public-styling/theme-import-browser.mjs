import assert from 'node:assert/strict'
import {readFile} from 'node:fs/promises'
import {chromium} from '/fixture-test/node_modules/playwright-core/index.mjs'
const origin='https://style.test'
const browser=await chromium.launch({args:['--no-sandbox']})
try {
  const page=await browser.newPage({acceptDownloads:true})
  const external=[]
  await page.route('**/*',async route=>{
    const url=new URL(route.request().url())
    if (url.origin!==origin) {external.push(url.origin); return route.abort()}
    const path=url.pathname
    if (!path.startsWith('/api/')) return route.fulfill({path:'/shell'+(path.startsWith('/assets/')?path:'/index.html')})
    if(path==='/api/v1/auth/methods')return route.fulfill({json:{local:true}})
    if(path==='/api/v1/session')return route.fulfill({json:{actorId:'00000000-0000-4000-8000-000000000001',expiresAt:'2099-01-01T00:00:00Z'}})
    if(path==='/api/v1/session/organizations')return route.fulfill({json:{organizations:['visual-audit']}})
    if(path==='/api/v1/session/organization-appearance')return route.fulfill({json:{branding:null,allowOverrides:true}})
    if(path==='/api/v1/registry/contributions')return route.fulfill({json:{applications:[]}})
    if(path==='/api/v1/session/appearance')return route.fulfill({json:{preferences:null,revision:0}})
    return route.fulfill({status:404,json:{}})
  })
  await page.goto(origin)
  await page.getByRole('button',{name:'Account',exact:true}).click()
  await page.getByText('Custom palette',{exact:true}).click()
  const importField=page.getByLabel('Import theme JSON')
  const valid={schemaVersion:1,name:'Harbor fixture',light:{accent:'#234e70',onAccent:'#ffffff'},dark:{accent:'#a8c9ef',onAccent:'#132c46'}}
  const input=(document)=>importField.setInputFiles({name:'theme.json',mimeType:'application/json',buffer:Buffer.from(JSON.stringify(document))})
  await input({...valid,font:'url(https://unapproved.invalid/font)'})
  await page.getByText('Invalid theme version, name or typography preset.',{exact:true}).waitFor()
  assert.ok(await page.getByRole('button',{name:'Apply palette'}).isDisabled())
  await input(valid)
  await page.getByRole('button',{name:'Apply palette'}).click()
  await page.waitForFunction(()=>['#234e70','#a8c9ef'].includes(getComputedStyle(document.documentElement).getPropertyValue('--accent').trim()))
  const exported=page.waitForEvent('download')
  await page.getByRole('button',{name:'Export palette'}).click()
  const filepath=await (await exported).path()
  assert.deepEqual(JSON.parse(await readFile(filepath,'utf8')),valid)
  await page.getByRole('button',{name:'Reset theme and typography'}).click()
  await page.waitForFunction(()=>['#125b50','#94ddd0'].includes(getComputedStyle(document.documentElement).getPropertyValue('--accent').trim()))
  assert.deepEqual(external,[])
  console.log('PASS browser palette import, rejected external font, live application, exact JSON export, safe reset and no outbound requests')
} finally {await browser.close()}
