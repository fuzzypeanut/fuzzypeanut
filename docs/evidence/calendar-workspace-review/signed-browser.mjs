import assert from 'node:assert/strict'
import {readFile} from 'node:fs/promises'
import {chromium} from '/fixture-test/node_modules/playwright-core/index.mjs'

const origin = 'https://fp-app.localhost:39543'
const calendar = origin + '/apps/owner-contacts/org.example.calendar'
const browser = await chromium.launch({args:['--no-sandbox','--host-resolver-rules=MAP fp-app.localhost:39543 '+process.env.GATEWAY+':8443']})
const themes = ['light', 'dark']
const dimensions = [[1920,1080], [1440,900], [768,1024], [390,844]]
try {
  const storageState = await readFile('/state/review-session.json','utf8').then(JSON.parse).catch(()=>undefined)
  const context = await browser.newContext({ignoreHTTPSErrors:true,viewport:{width:1440,height:900},storageState})
  const page = await context.newPage()
  const button = name => page.getByRole('button', {name, exact:true})
  const screenshot = name => page.screenshot({path:'/out/'+name+'.png', animations:'disabled'})
  const setTheme = async theme => {
    await page.getByRole('combobox', {name:/Theme/}).selectOption(theme)
    await page.waitForFunction(theme=>document.documentElement.dataset.theme===theme,theme)
  }
  if (!storageState) {
    const login = await readFile('/state/login.json','utf8')
    await page.goto(origin)
    assert.equal(await page.evaluate(async body => (await fetch('/api/v1/auth/local/recover',{
      method:'POST',headers:{'Content-Type':'application/json'},body})).status,login),200)
    await context.storageState({path:'/state/review-session.json'})
  }
  await page.goto(calendar)
  await page.getByRole('group',{name:'Date navigation'}).waitFor()
  const result = await page.evaluate(async () => {
    const headers = {'X-FP-Organization':'owner-contacts'}
    const catalog = await (await fetch('/api/v1/registry/contributions',{headers})).json()
    const entry = catalog.applications.find(item => item.pluginId === 'org.example.calendar')
    return {digest:entry.entryDigest,status:(await fetch('/api/v1/plugins/org.example.calendar/calendars',{headers})).status}
  })
  const inventory = JSON.parse(await readFile('/releases/inventory.json','utf8'))
  assert.equal(result.digest, inventory.find(item=>item.app==='calendar').frontend)
  assert.equal(result.status,200)
  console.log('PASS signed Calendar entry digest and authenticated Calendar API')

  if (!await page.getByRole('checkbox',{name:'Product team'}).count()) {
    await button('New calendar').click()
    await page.getByLabel('Calendar name').fill('Product team')
    await button('Save').click()
    await page.getByRole('checkbox',{name:'Product team'}).waitFor()
  }
  await button('Today').click()
  await page.getByRole('status',{name:'Loading events…'}).waitFor({state:'hidden'})
  await page.waitForFunction(() => !document.querySelector('.calendar .loading'))
  const day = await page.evaluate(() => {
    const date = new Date()
    return [date.getFullYear(), date.getMonth()+1, date.getDate()].map(value=>String(value).padStart(2,'0')).join('-')
  })
  if (!await page.getByRole('button',{name:/^Design review,/}).count()) {
    await button('New event').click()
    await page.getByLabel('Title').fill('Planning week')
    await page.getByLabel('All day',{exact:true}).check()
    await button('More options').click()
    await page.locator('select').filter({has: page.locator('option[value=free]')}).selectOption('free')
    await button('Save').click()
    await page.getByRole('button',{name:/^Planning week,/}).waitFor()
    await button('New event').click()
    await page.getByLabel('Title').fill('Design review')
    const start = page.getByLabel('Start',{exact:true})
    const hour = await page.evaluate(() => Math.min(22,new Date().getHours()))
    const pad = value => String(value).padStart(2,'0')
    await start.fill(day+'T'+pad(hour)+':30')
    await page.getByLabel('End',{exact:true}).fill(day+'T'+pad(hour+1)+':30')
    await button('Save').click()
    await page.getByRole('button',{name:/^Design review,/}).waitFor()

  }

  await button('Search events').press('Enter')
  const search = page.getByRole('searchbox',{name:'Find in date range'})
  assert.ok(await search.evaluate(el=>el===document.activeElement))
  await search.fill('Planning week')
  await page.getByRole('button',{name:/^Design review,/}).waitFor({state:'hidden'})
  await search.press('Escape')
  assert.ok(await button('Search events').evaluate(el=>el===document.activeElement))
  await page.getByRole('button',{name:/^Design review,/}).waitFor()
  await page.getByLabel('Calendar settings',{exact:true}).press('Enter')
  for (const item of ['Working hours','Import calendar','Export calendar','Subscriptions','Connected devices']) await button(item).waitFor()
  await page.getByLabel('Calendar settings',{exact:true}).press('Escape')
  await button('Invitations').click()
  await page.getByText('No invitations.',{exact:true}).waitFor()
  await page.getByRole('dialog',{name:'Invitations'}).press('Escape')
  await button('Find a meeting time').click()
  await page.getByRole('dialog',{name:'Scheduling assistance'}).getByLabel('Meeting date').waitFor()
  const meetingSlot = page.getByRole('dialog',{name:'Scheduling assistance'}).getByRole('button',{name:/^\d\d:\d\d$/}).first()
  const meetingTime = await meetingSlot.innerText()
  await meetingSlot.click()
  const editor = page.getByRole('dialog',{name:'New event'})
  await editor.waitFor()
  assert.equal(await editor.getByLabel('Start',{exact:true}).inputValue(),day+'T'+meetingTime)
  await editor.getByLabel('Title').waitFor()
  await button('Cancel').click()
  console.log('PASS persisted calendar and events, search and keyboard focus, settings, invitations and meeting-to-editor workflow')

  for (const [width,height] of dimensions) {
    await page.setViewportSize({width,height})
    await page.reload()
    const compact = width <= 820
    assert.equal(await page.getByLabel('View',{exact:true}).inputValue(),compact?'day':'week')
    await page.getByRole('button',{name:/^Planning week,/}).waitFor()
    const first = await page.locator('.schedule .day-heading').first().boundingBox()
    assert.ok(first && first.y < height * .45, 'calendar starts below first 45% at '+width)
    assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth))
    assert.equal(await page.getByRole('searchbox',{name:'Find in date range'}).count(),0)
    assert.equal(await button('New event').count(),1)
    assert.equal(await button('Browse calendars').count(),compact?1:0)
    for (const theme of themes) {
      await setTheme(theme)
      await screenshot('workspace-'+width+'-'+theme)
      if (width===390) {
        await button('Browse calendars').press('Enter')
        const drawer = page.getByRole('dialog',{name:'Browse calendars'})
        await drawer.getByRole('navigation',{name:'Calendar navigation'}).waitFor()
        await drawer.getByRole('checkbox',{name:'Product team'}).waitFor()
        await screenshot('calendars-'+width+'-'+theme)
        await drawer.press('Escape')
        assert.ok(await button('Browse calendars').evaluate(el=>el===document.activeElement))
        await button('New event').click()
        await page.getByRole('dialog',{name:'Quick event'}).waitFor()
        await screenshot('create-'+width+'-'+theme)
        await button('Cancel').click()
      }
      if (width===1440) {
        await button('Search events').click()
        await screenshot('search-'+width+'-'+theme)
        await search.press('Escape')
        await page.getByLabel('Calendar settings',{exact:true}).press('Enter')
        await screenshot('settings-'+width+'-'+theme)
        await page.getByLabel('Calendar settings',{exact:true}).press('Escape')
        await button('Find a meeting time').click()
        await page.getByRole('dialog',{name:'Scheduling assistance'}).getByRole('button',{name:/^\d\d:\d\d$/}).first().waitFor()
        await screenshot('meeting-'+width+'-'+theme)
        await page.getByRole('dialog',{name:'Scheduling assistance'}).press('Escape')
      }
    }
    console.log('PASS populated signed workspace '+width+'×'+height+' in light and dark')
  }
} finally { await browser.close() }
