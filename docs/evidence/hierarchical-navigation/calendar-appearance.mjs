import assert from 'node:assert/strict'
import {stat, writeFile} from 'node:fs/promises'
import {join} from 'node:path'
import {chromium} from 'playwright-core'

const origin = 'http://localhost'
const digest = '08d36077ea921b5dd30a51054a5c16a65b8e2593f5c53e642ff72237558a5b6e'
const deployed = '/deployed'
const browser = await chromium.launch({args:['--no-sandbox']})
const names = ['New event','Working hours','Scheduling assistance','Invitations','New calendar',
  'Import calendar','Export calendar','Subscriptions','Connected devices','Today','Previous period','Next period',
  'Previous month','Next month']
try {
  const context = await browser.newContext()
  await context.route(origin + '/**', async route => {
    const url = new URL(route.request().url())
    const reply = json => route.fulfill({json})
    switch (url.pathname) {
      case '/api/v1/auth/methods': return reply({administration:false,local:true,caldav:true})
      case '/api/v1/session': return reply({actorId:'visual-fixture',expiresAt:'2030-01-01T00:00:00Z'})
      case '/api/v1/session/organizations': return reply({organizations:['owner-contacts']})
      case '/api/v1/session/appearance': return reply({revision:0,preferences:null})
      case '/api/v1/session/organization-appearance': return reply({allowOverrides:true})
      case '/api/v1/registry/contributions':
        return reply({applications:[{pluginId:'org.example.calendar',label:'Calendar',entryDigest:'sha256:'+digest}]})
    }
    if (url.pathname.startsWith('/api/v1/ui/')) {
      assert.equal(url.pathname.split('/').at(-1),digest)
      return route.fulfill({path:deployed+'/calendar.mjs',contentType:'text/javascript'})
    }
    if (url.pathname.startsWith('/api/v1/')) return reply(url.pathname.endsWith('/preferences')?null:[])
    let path = join(deployed,url.pathname)
    if (!(await stat(path).catch(()=>null))?.isFile()) path=join(deployed,'index.html')
    return route.fulfill({path})
  })
  const page = await context.newPage()
  page.setDefaultTimeout(7000)
  page.on('pageerror',error=>console.log(error.message))
  await page.goto(origin+'/apps/owner-contacts/org.example.calendar')
  const evidence=[]
  const calendar = page.locator('.fp-app-host .calendar')
  for(const [width,height] of [[1440,900],[390,844]]) {
    await page.setViewportSize({width,height})
    for(const theme of ['light','dark']) {
      await page.getByRole('combobox',{name:/Theme/}).selectOption(theme)
      await page.waitForFunction(theme=>document.documentElement.dataset.theme===theme,theme)
      const measurements=[]
      for(const name of names) {
        const button = calendar.getByRole('button',{name,exact:true}).first()
        measurements.push({name,...await button.evaluate(el=>{
          const css=getComputedStyle(el)
          const matched=[]
          function walk(rules, layer=null) {
            for (const rule of rules) {
              if (rule.selectorText && el.matches(rule.selectorText)
                  && ['background','background-color','border','border-color','appearance'].some(prop=>rule.style.getPropertyValue(prop))) {
                matched.push([layer,rule.selectorText,rule.style.cssText])
              }
              if (rule.cssRules && (!(rule instanceof CSSMediaRule) || matchMedia(rule.conditionText).matches)) {
                walk(rule.cssRules,rule instanceof CSSLayerBlockRule?rule.name:layer)
              }
            }
          }
          for(const sheet of [...document.styleSheets,...document.adoptedStyleSheets]) walk(sheet.cssRules)
          return {className:el.className,variant:el.dataset.variant??null,
            appearance:css.appearance,background:css.backgroundColor,border:css.borderTop,
            padding:css.padding,height:css.height,accent:css.getPropertyValue('--fp-color-accent').trim(),
            matched}
        })})
      }
      evidence.push({width,height,theme,measurements})
      await page.screenshot({path:'/out/calendar-before-'+width+'-'+theme+'.png',fullPage:true})
    }
  }
  await writeFile('/out/calendar-computed.json',JSON.stringify(evidence,null,2)+'\n')
} finally { await browser.close() }
