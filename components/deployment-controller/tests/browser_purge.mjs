import assert from 'node:assert/strict'
import {readFile} from 'node:fs/promises'
import {chromium} from 'playwright-core'

const origin = 'https://gateway:8446'
const route = origin+'/api/v1/admin/plugins/purge'
const {handle} = JSON.parse(await readFile('/browser/session.json','utf8'))
const browser = await chromium.launch({args:['--no-sandbox']})
try {
  const context = await browser.newContext({ignoreHTTPSErrors:true})
  await context.addCookies([{name:'__Host-fp_session',value:handle,url:origin,httpOnly:true,secure:true,sameSite:'Lax'}])
  const page = await context.newPage()
  await page.goto(origin)
  await page.getByRole('navigation',{name:'Workspace'}).getByRole('button',{name:'Manage plugins',exact:true}).click()
  if (process.argv[2]==='deny') {
    const headers = {'X-FP-Organization':'org-live3'}
    assert.equal((await context.request.get(origin+'/api/v1/admin/plugins/uninstall',{headers})).status(),200)
    assert.equal((await context.request.get(route,{headers})).status(),403)
    console.log('PASS current uninstall grant did not authorize retained data purge')
  } else if (process.argv[2]==='confirm') {
    assert.equal((await context.request.get(route,{headers:{'X-FP-Organization':'foreign'}})).status(),403)
    assert.equal((await context.request.put(route,{headers:{'X-FP-Organization':'org-live3',Origin:'https://workspace.invalid'}})).status(),403)
    await page.getByRole('button',{name:'Review purge'}).click()
    const confirm = page.getByRole('button',{name:'Confirm permanent deletion'})
    await confirm.waitFor()
    assert.equal(await confirm.isEnabled(),false)
    await page.getByRole('button',{name:'Cancel',exact:true}).click()
    const retained = await context.request.get(route,{headers:{'X-FP-Organization':'org-live3'}})
    const catalog = await retained.json()
    assert.deepEqual(catalog.requests,[])
    assert.equal((await context.request.put(route,{
      headers:{'X-FP-Organization':'org-live3',Origin:origin,
        'If-Match':`"${catalog.generation + 1}"`,'Idempotency-Key':crypto.randomUUID()},
      data:{operation:'prepare',...catalog.scopes[0]}
    })).status(),409)
    await page.getByRole('button',{name:'Review purge'}).click()
    await page.getByRole('checkbox',{name:'I confirm deletion of the displayed retained data scope.'}).check()
    const submitted = page.waitForRequest(request => request.url()===route && request.method()==='PUT')
    await confirm.click()
    const request = await submitted
    const headers = request.headers()
    const data = request.postDataJSON()
    await page.getByText('Confirmed, awaiting signed data owner receipt',{exact:true}).waitFor()
    assert.equal((await context.request.put(route,{headers:{...headers,Origin:origin},data})).status(),409)
    console.log('PASS Chromium required explicit scope consent, denied foreign access and rejected confirmation replay')
  } else {
    await page.getByText('Data owner verified deletion',{exact:true}).waitFor()
    assert.equal(await page.getByRole('button',{name:'Review purge'}).count(),0)
    console.log('PASS Chromium reported purge only after verifying the independent data owner receipt')
  }
} finally {
  await browser.close()
}
