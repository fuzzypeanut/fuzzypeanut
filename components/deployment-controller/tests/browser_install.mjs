import assert from 'node:assert/strict'
import {readFile,writeFile} from 'node:fs/promises'
import {randomUUID} from 'node:crypto'
import {chromium} from 'playwright-core'

const admin = 'https://gateway:8446'
const workspace = 'https://workspace:8446'
const plugin = 'org.fuzzypeanut.calendar'
const organization = 'org-live3'
const {handle} = JSON.parse(await readFile('/browser/session.json','utf8'))
const browser = await chromium.launch({args:['--no-sandbox']})
try {
  const context = await browser.newContext({ignoreHTTPSErrors:true,viewport:{width:1440,height:1000}})
  const mode = process.argv[2]
  const origin = mode==='workspace' ? workspace : admin
  await context.addCookies([{name:'__Host-fp_session',value:handle,url:origin,httpOnly:true,secure:true,sameSite:'Lax'}])
  const page = await context.newPage()
  async function capture(name) {
    if (process.env.FP_CAPTURE_LIFECYCLE!=='1') return
    for (const theme of ['light','dark']) {
      await page.emulateMedia({colorScheme:theme,reducedMotion:'reduce'})
      await page.screenshot({path:`/screenshots/${name}-${theme}.png`,animations:'disabled'})
    }
  }
  for (let attempt=0;attempt<10;attempt++) {
    try { await page.goto(origin); break }
    catch (failure) {
      if (attempt===9) throw failure
      await new Promise(resolve=>setTimeout(resolve,250))
    }
  }
  if (mode==='disable') {
    await page.getByRole('navigation',{name:'Workspace'}).getByRole('button',{name:'Manage plugins',exact:true}).click()
    await page.getByRole('button',{name:'Disable Calendar fixture',exact:true}).click()
    await capture('08-plugin-lifecycle-management')
    await page.getByRole('button',{name:'Confirm plugin disablement',exact:true}).click()
    await page.getByText('Disabled Calendar fixture.',{exact:true}).waitFor()
    console.log('PASS browser withdrew approval from the installed application')
  } else if (['install','upgrade','rollback','enable'].includes(mode)) {
    await page.getByRole('navigation',{name:'Workspace'}).getByRole('button',{name:'Manage plugins',exact:true}).click()
    if (mode==='install' || mode==='upgrade') {
      await page.getByLabel('Signed plugin manifest').setInputFiles(mode==='install' ? '/browser/manifest.json' : '/browser/upgrade.json')
      if (mode==='install') await capture('01-signed-plugin-admission')
      await page.getByRole('button',{name:'Verify and admit package',exact:true}).click()
      await page.getByText('Admitted Calendar fixture',{exact:false}).waitFor()
      await page.getByText('Publisher',{exact:false}).filter({hasText:'org.fuzzypeanut'}).waitFor()
      if (mode==='install') await capture('02-plugin-details-and-publisher')
    }
    const path = admin+'/api/v1/admin/plugins/'+mode
    const headers = {'X-FP-Organization':organization,Origin:admin}
    const listing = await context.request.get(path,{headers})
    assert.equal(listing.status(),200)
    const {generation,packages:[candidate]} = await listing.json()
    const selection = {candidate:candidate.candidate,architecture:candidate.architecture,
      grants:candidate.permissions.filter(permission=>!permission.optional).map(permission=>permission.id),frontend:true}
    const attempt = (data,patch={}) => context.request.put(path,{
      headers:{...headers,'If-Match':`"${generation}"`,'Idempotency-Key':randomUUID(),...patch},data
    })
    assert.equal((await attempt({...selection,frontend:false})).status(),409)
    assert.equal((await attempt({...selection,grants:[]})).status(),409)
    assert.equal((await attempt(selection,{'If-Match':'"99"'})).status(),409)
    assert.equal((await attempt(selection,{Origin:workspace})).status(),403)
    if (mode==='upgrade') {
      assert.equal((await context.request.put(admin+'/api/v1/admin/plugins/rollback',{
        headers:{...headers,'If-Match':`"${generation}"`,'Idempotency-Key':randomUUID()},data:selection
      })).status(),409)
    }
    const action = {install:'Install',upgrade:'Upgrade',rollback:'Roll back',enable:'Re-enable'}[mode]
    const confirmation = {install:'Confirm installation',upgrade:'Confirm upgrade',rollback:'Confirm rollback',
      enable:'Confirm re-enablement'}[mode]
    await page.getByRole('button',{name:`${action} Calendar fixture ${candidate.version}`,exact:true}).click()
    await page.getByText('Read calendars',{exact:false}).waitFor()
    await page.getByText('The frontend runs without a sandbox',{exact:false}).waitFor()
    if (mode==='install') await capture('03-permission-review-and-frontend-trust')
    await page.getByRole('checkbox',{name:'Allow the signed frontend to run in the application Shell'}).check()
    if (mode==='install') await capture('04-installation-confirmation')
    const accepted = page.waitForResponse(response=>response.url()===path
      && response.request().method()==='PUT')
    await page.getByRole('button',{name:confirmation,exact:true}).click()
    const response = await accepted
    assert.equal(response.status(),200,await response.text())
    const result = await response.json()
    await writeFile('/browser/install.json',JSON.stringify(result),{mode:0o600})
    const replay = await attempt(selection,{'Idempotency-Key':response.request().headers()['idempotency-key']})
    assert.deepEqual(await replay.json(),result)
    await page.getByText(/^(Waiting for deployment and readiness|Deployment submitted|Workload running, awaiting readiness verification)$/).first().waitFor()
    await page.getByRole('button',{name:'Disable Calendar fixture',exact:true}).waitFor()
    if (mode==='install') await capture('05-installation-progress')
    console.log('PASS browser confirmed a fenced '+mode+' for '+candidate.version)
  } else if (mode==='activation') {
    await page.getByRole('navigation',{name:'Workspace'}).getByRole('button',{name:'Manage plugins',exact:true}).click()
    await page.getByText('Active',{exact:true}).waitFor()
    await capture('06-successful-activation')
  } else {
    assert.equal(mode,'workspace')
    const application = page.getByRole('navigation',{name:'Workspace'}).getByRole('link',{name:'Calendar fixture'})
    await application.click()
    await page.getByText('Calendar reached the controller-deployed workload.',{exact:true}).waitFor()
    await capture('07-application-in-workspace')
    assert.ok(page.url().startsWith(workspace+'/apps/'+organization+'/'+plugin))
    await context.addCookies([{name:'__Host-fp_session',value:handle,url:admin,httpOnly:true,secure:true,sameSite:'Lax'}])
    const status = await context.request.get(admin+'/api/v1/admin/plugins/install',{headers:{'X-FP-Organization':organization}})
    assert.equal(status.status(),200)
    assert.equal((await status.json()).installations[0].state,'active')
    console.log('PASS browser navigated to the signed application after live controller readiness and activation')
  }
} finally {
  await browser.close()
}
