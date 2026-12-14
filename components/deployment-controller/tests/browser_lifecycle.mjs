import assert from 'node:assert/strict'
import {readFile} from 'node:fs/promises'
import {chromium} from 'playwright-core'

const origin = 'https://gateway:8446'
const plugin = 'org.fuzzypeanut.calendar'
const org = 'org-live3'
const route = '/api/v1/plugins/' + plugin
const workspace = '/apps/' + org + '/' + plugin
const {handle} = JSON.parse(await readFile('/browser/session.json', 'utf8'))

const browser = await chromium.launch({args:['--no-sandbox']})
try {
  const context = await browser.newContext({ignoreHTTPSErrors:true})
  const guest = await context.request.get(origin + route, {headers:{'X-FP-Organization':org}})
  assert.equal(guest.status(), 401)
  await context.addCookies([{name:'__Host-fp_session', value:handle, url:origin,
    httpOnly:true, secure:true, sameSite:'Lax'}])
  const page = await context.newPage()
  page.on('response', response => {
    const path = new URL(response.url()).pathname
    if (path.startsWith('/api/')) console.log(`Browser ${response.request().method()} ${response.status()} ${path}`)
    if (path === route && response.status() >= 500) {
      void response.text().then(body => {
        const reason = body.match(/<p>Message: ([^<]{1,120})<\/p>/)?.[1]
        if (reason) console.log(`Fixture upstream reason: ${reason}`)
      }).catch(() => {})
    }
  })
  await page.goto(origin + workspace)
  const mounted = page.getByText('Calendar reached the controller-deployed workload.', {exact:true})
  await mounted.waitFor({timeout:15_000})
  assert.equal(await page.getByRole('navigation',{name:'Workspace'}).getByRole('link',{name:'Calendar fixture'}).count(), 1)
  assert.equal(await page.evaluate(() => document.cookie.includes('__Host-fp_session')), false)
  console.log('PASS signed browser module reached the controller-deployed and activated workload')
  await mounted.waitFor({state:'detached',timeout:30_000})
  await page.getByText('This application is unavailable.').waitFor({timeout:5_000})
  await page.reload()
  await page.getByText('This application is unavailable.').waitFor({timeout:5_000})
  assert.equal((await context.request.get(origin + route,{headers:{'X-FP-Organization':org}})).status(),403)
  console.log('PASS active browser module withdrawn and stale workspace address denied after policy change')
} finally { await browser.close() }
