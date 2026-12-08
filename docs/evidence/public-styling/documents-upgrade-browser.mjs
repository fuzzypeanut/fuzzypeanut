import assert from 'node:assert/strict'
import {readFile,writeFile} from 'node:fs/promises'
import {chromium} from '/fixture-test/node_modules/playwright-core/index.mjs'
const host=process.env.TEST_GATEWAY_ADDRESS
const origin='https://fp-app.localhost:39443'
const org='owner-documents'
const plugin='org.example.documents'
const target=origin+'/apps/'+org+'/'+plugin
const api='/api/v1/plugins/'+plugin+'/documents'
const mode=process.argv[2]
const browser=await chromium.launch({args:['--no-sandbox','--host-resolver-rules=MAP fp-app.localhost:39443 '+host+':8443']})
try {
  const context=await browser.newContext({ignoreHTTPSErrors:true,viewport:{width:1440,height:900}})
  const page=await context.newPage()
  const invoke=(path,options={})=>page.evaluate(async ({path,options})=>{
    const response=await fetch(path,options)
    return {status:response.status,data:await response.json().catch(()=>null)}
  },{path,options})
  if(mode==='baseline'){
    const credentials=JSON.parse(await readFile('/state/login.json'))
    await page.goto(origin)
    assert.equal((await invoke('/api/v1/auth/local/recover',{method:'POST',
      headers:{'Content-Type':'application/json'},body:JSON.stringify(credentials)})).status,200)
    await context.storageState({path:'/state/session.json'})
  } else {
    await context.addCookies(JSON.parse(await readFile('/state/session.json')).cookies)
  }
  await page.goto(target)
  await page.getByRole('heading',{name:'Documents',exact:true}).waitFor({timeout:12000})
  const catalog=await invoke('/api/v1/registry/contributions',{headers:{'X-FP-Organization':org}})
  const expected=JSON.parse(await readFile('/stage/manifest-'+(mode==='baseline'?'14':'15')+'.json')).frontend.assets[0].digest
  assert.equal(catalog.data.applications.find(app=>app.pluginId===plugin).entryDigest,expected)
  if(mode==='baseline'){
    const saved=await invoke(api,{method:'POST',headers:{'Content-Type':'application/json','X-FP-Organization':org,
      'Idempotency-Key':crypto.randomUUID()},body:JSON.stringify({title:'Styling upgrade witness',content:{type:'doc',
        content:[{type:'paragraph',content:[{type:'text',text:'Retain this synthetic styling witness.'}]}]}})})
    assert.ok(saved.status===200||saved.status===201,'Document creation failed: '+saved.status)
    await writeFile('/state/witness.json',JSON.stringify(saved.data),{mode:0o600})
    console.log('PASS real signed baseline mounted and created retained Documents witness')
  } else {
    const {id}=JSON.parse(await readFile('/state/witness.json'))
    await page.getByRole('link',{name:'Styling upgrade witness'}).waitFor({timeout:12000})
    assert.equal(await page.locator('.document-library.fp-library').count(),1)
    await page.getByRole('link',{name:'Styling upgrade witness'}).click()
    assert.ok(page.url().includes(id))
    await page.getByText('Retain this synthetic styling witness.',{exact:true}).waitFor({timeout:12000})
    const witness = await page.getByText('Retain this synthetic styling witness.',{exact:true}).elementHandle()
    await page.getByRole('combobox',{name:/Theme/}).selectOption('light')
    await page.getByRole('combobox',{name:/^Palette/}).selectOption('default')
    await page.waitForFunction(() => getComputedStyle(document.documentElement).getPropertyValue('--accent').trim() === '#125b50')
    const before = await witness.evaluate(element=> {
      const style = getComputedStyle(element);
      return {color:style.color,font:style.fontFamily};
    });
    await page.getByRole('combobox',{name:/Theme/}).selectOption('dark')
    await page.getByRole('combobox',{name:/^Palette/}).selectOption('ocean')
    await page.waitForFunction(() => getComputedStyle(document.documentElement).getPropertyValue('--accent').trim() === '#a8c9ef')
    assert.equal(await witness.evaluate(element => element.isConnected),true)
    assert.deepEqual(await witness.evaluate(element=> {
      const style = getComputedStyle(element);
      return {color:style.color,font:style.fontFamily};
    }), before)
    await page.screenshot({path:'/state/documents-upgrade-dark.png'})
    await page.getByText('Retain this synthetic styling witness.',{exact:true}).waitFor()
    console.log('PASS real signed Documents replacement retained document and editor content through theme switching')
  }
} finally {await browser.close()}
