import assert from 'node:assert/strict'
import {readFile} from 'node:fs/promises'
import {chromium} from 'playwright-core'

const origin = 'https://gateway:8446'
const plugin = 'org.fuzzypeanut.calendar'
const header = {'X-FP-Organization':'org-live3'}
const {handle} = JSON.parse(await readFile('/browser/session.json','utf8'))
const browser = await chromium.launch({args:['--no-sandbox']})
try {
  const context = await browser.newContext({ignoreHTTPSErrors:true})
  await context.addCookies([{name:'__Host-fp_session',value:handle,url:origin,httpOnly:true,secure:true,sameSite:'Lax'}])
  const page = await context.newPage()
  await page.goto(origin)
  await page.getByRole('navigation',{name:'Workspace'}).getByRole('button',{name:'Manage plugins',exact:true}).click()
  if (process.argv[2]==='pending') {
    await page.getByRole('button',{name:'Uninstall '+plugin,exact:true}).click()
    await page.getByRole('button',{name:'Confirm uninstall',exact:true}).click()
    await page.getByText('Uninstall requested. Workload cleanup is pending.',{exact:true}).waitFor()
  } else {
    assert.equal(process.argv[2],'complete')
    await page.getByRole('button',{name:'Check uninstall for '+plugin}).click()
    await page.getByText('Uninstalled '+plugin+'. Its data was retained.',{exact:true}).waitFor()
  }
  const response = await context.request.get(origin+'/api/v1/admin/plugins/uninstall',{headers:header})
  assert.equal(response.status(),200)
  const result = (await response.json()).plugins.find(entry=>entry.pluginId===plugin)
  assert.equal(result.state,process.argv[2]==='pending' ? 'cleanupPending' : 'uninstalled')
  console.log('PASS native retained uninstall against the live controller deployment reached '+result.state)
} finally {
  await browser.close()
}
