import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { access, readFile, writeFile } from 'node:fs/promises'
import { chromium } from '/tools/playwright-core/index.mjs'

const origin = 'https://fp-app.localhost:41443'
const org = 'owner-documents'
const resource = app => '/api/v1/plugins/org.example.' + app
const workspace = app => origin + '/apps/' + org + '/org.example.' + app
const chunkSize = 4_128_768
const native = 'application/json'
const checksum = value => createHash('sha256').update(value).digest('hex')
const browser = await chromium.launch({args:['--no-sandbox',
  '--host-resolver-rules=MAP fp-app.localhost:41443 '+process.env.GATEWAY+':8443']})

async function login(index) {
  const storageFile='/state/session-'+index+'.json'
  let storageState
  try { storageState=JSON.parse(await readFile(storageFile,'utf8')) } catch {}
  const context = await browser.newContext({ignoreHTTPSErrors:true,viewport:{width:1450,height:950},storageState})
  const page = await context.newPage()
  const account = JSON.parse(await readFile('/state/'+index+'.json','utf8'))
  await page.goto(origin)
  if(!storageState){
    const login = await call(page,'/api/v1/auth/local/recover',{
    method:'POST', body:{login:account.login,password:account.password,code:account.code},
  })
    assert.equal(login.status,200)
    await writeFile(storageFile,JSON.stringify(await context.storageState()),{mode:0o600})
  }
  return {page,actor:account.actor}
}

async function call(page,path,{method='GET',body,headers={},organization=org,binary}={}) {
  return page.evaluate(async ({path,method,body,headers,organization,binary})=>{
    const options = {method,headers:{'X-FP-Organization':organization,...headers}}
    if (body !== undefined) {
      options.headers['Content-Type']='application/json'
      options.body=JSON.stringify(body)
    }
    if (binary !== undefined) {
      options.headers['Content-Type']='application/octet-stream'
      options.body=Uint8Array.from(atob(binary),value=>value.charCodeAt(0))
    }
    const reply=await fetch(path,options)
    return {status:reply.status,data:await reply.json().catch(()=>null)}
  },{path,method,body,headers,organization,binary})
}

async function requireStatus(request, status) {
  const result=await request
  assert.equal(result.status,status,JSON.stringify(result).slice(0,750))
  return result.data
}

async function filesView(page, name) {
  await page.getByRole('navigation',{name:'File views'}).getByRole('button',{name,exact:true}).click()
}

async function createFromFiles(page,noun,title) {
  await page.goto(workspace('files'))
  await page.getByRole('button',{name:'New',exact:true}).click()
  await page.getByRole('menuitem',{name:'New '+noun,exact:true}).click()
  const dialog=page.getByRole('dialog',{name:'New '+noun})
  await dialog.getByLabel('Name').fill(title)
  await dialog.getByRole('button',{name:'Create',exact:true}).click()
  const pattern=/\/org\.example\.presentations\/presentation\/[a-f0-9-]{36}$/
  await page.waitForURL(pattern,{timeout:9000}).catch(async error=>{
    console.log(await page.locator('body').innerText())
    throw error
  })
  return page.url().split('/').at(-1)
}

async function exportAndImport(page, item, extension, noun) {
  await page.goto(workspace('files'))
  await filesView(page,'Office')
  const button=page.getByRole('button',{name:'Save a copy of '+item+' as '+extension,exact:true})
  await button.click()
  await page.getByText('Saved “'+item+extension+'” to My files.',{exact:true}).waitFor()
  await filesView(page,'My files')
  const menu=page.getByRole('button',{name:'Actions for '+item+extension,exact:true})
  await menu.click()
  const begin=page.waitForResponse(response=>new URL(response.url()).pathname.endsWith('/imports') && response.request().method()==='POST')
  await page.getByRole('menuitem',{name:'Open as '+noun,exact:true}).click()
  assert.equal((await begin).status(),201)
  const pattern=/\/org\.example\.presentations\/presentation\/[a-f0-9-]{36}$/
  await page.waitForURL(pattern,{timeout:9000}).catch(async error=>{
    console.log(await page.locator('body').innerText())
    throw error
  })
  return page.url().split('/').at(-1)
}

async function signal(name) {
  await writeFile('/state/'+name+'-ready','1',{mode:0o600})
  for (let attempt=0;attempt<160;attempt++) {
    try { await access('/state/'+name+'-done'); return } catch {}
    await new Promise(resolve=>setTimeout(resolve,250))
  }
  throw new Error('operator did not finish '+name)
}

try {
  const owner = await login(0)
  const peer = await login(1)
  const foreign = await login(2)
  const a=owner.page, b=peer.page, c=foreign.page
  a.on('response', async res=>{
    const url=new URL(res.url())
    if(url.pathname.includes('/plugins/') && res.status()>=400)
      console.log('DIAG',res.request().method(),url.pathname,res.status(),(await res.text().catch(()=>'' )).slice(0,260))
  })
  a.on('pageerror', e=>console.log('DIAG', e.message))
  const decks=resource('presentations'), files=resource('files')
  const title='Editable Files presentation'+(process.env.RUN_SUFFIX ?? '')
  await a.goto(workspace('files'))
  const registry=await requireStatus(call(a,'/api/v1/registry/contributions'),200)
  const bound=registry.applications.find(app=>app.pluginId==='org.example.files').optionalCapabilities
  assert.ok(bound['org.example.presentations.resources'])
  const id=await createFromFiles(a,'presentation',title)
  await a.getByTestId('slide-host').waitFor()
  let head=await requireStatus(call(a,decks+'/decks?id='+id),200)
  assert.equal(head.revision,1)
  const formats=await requireStatus(call(a,decks+'/resources/formats'),200)
  assert.deepEqual(formats.import,formats.export)
  assert.match(formats.import[0].extension,/^\.[a-z0-9]{1,10}$/)
  assert.deepEqual(formats.import[0],{contentType:native,extension:'.fpslides',maxBytes:8388608})
  const meta=await requireStatus(call(a,decks+'/resources/resolve?id='+id),200)
  assert.deepEqual(meta.reference,{provider:'org.example.presentations',organization:org,id,revision:null})
  assert.equal(meta.open,'/presentation/'+id)
  assert.equal(meta.access,'owner')
  const desc=await requireStatus(call(a,decks+'/decks?id='+id+'&part=meta'),200)
  const slidePath=deck=>decks+'/decks?id='+deck+'&part='+encodeURIComponent('slide:'+desc.slideIds[0])
  const slide=await requireStatus(call(a,slidePath(id)),200)
  const imageData='data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2xsAAAAASUVORK5CYII='
  const asset={id:'picture',mime:'image/png',w:1,h:1}
  const content={
    ...slide,notes:'Synthetic speaker notes',background:{color:'#123456'},
    elements:[{id:'object_a',type:'shape',shape:'rect',x:35,y:49,w:280,h:88,rotation:4,opacity:1,fill:'#cf0092',
      stroke:{color:'#120012',width:2,dash:'solid'},text:{paragraphs:[{runs:[{text:'Editable purple text',bold:true,color:'#22aa44'}]}],
        vAlign:'middle',insets:[5,5,5,5],autofit:'none',wrap:true,defaults:{size:25,font:'Georgia'}}},
      {id:'object_image',type:'image',assetId:'picture',x:340,y:30,w:40,h:40,rotation:0,opacity:1,
        crop:{l:0,t:0,r:0,b:0},lockAspect:true,stroke:{color:null,width:0,dash:'solid'}}],
  }
  const writeDeck=(operation, body, revision) => call(a,decks+'/decks',{method:'POST',
    headers:revision?{'If-Match':'"'+revision+'"'}:{},body:{operation,id,requestId:randomUUID(),...body}})
  await requireStatus(writeDeck('save',{parts:[{key:'slide:'+slide.id,body:content},
    {key:'meta',body:{...desc,assetIds:['picture']}},
    {key:'asset:picture',body:{...asset,chunks:1}},
    {key:'chunk:picture:0',body:imageData}]},1),200)
  head=await requireStatus(call(a,decks+'/decks?id='+id),200)
  await requireStatus(writeDeck('comment',{comment:{id:randomUUID(),slideId:slide.id,objectId:'object_a',body:'Original discussion remains in Presentations'}}),200)
  assert.equal(head.revision,2)
  assert.equal((await requireStatus(call(a,decks+'/decks?id='+id+'&history=true'),200)).items[0].revision,2)
  await a.goto(workspace('files'))
  await filesView(a,'Office')
  const office=a.getByRole('region',{name:'Presentations',exact:true})
  await office.getByText(title,{exact:true}).waitFor()
  await office.getByTitle('Open '+title+' in Presentations',{exact:true}).click()
  await a.waitForURL(workspace('presentations')+'/presentation/'+id)
  await a.getByText('Editable purple text',{exact:true}).first().waitFor()
  console.log('PASS signed Files binds Presentations, creates, discovers and opens the actual native editor with an incremental revision')

  const copied=await exportAndImport(a,title,'.fpslides','presentation')
  assert.notEqual(copied,id)
  assert.equal((await requireStatus(call(a,decks+'/decks?id='+id+'&comments='+slide.id),200)).items[0].body,'Original discussion remains in Presentations')
  assert.deepEqual((await requireStatus(call(a,decks+'/decks?id='+copied+'&comments='+slide.id),200)).items,[])
  await a.getByTestId('slide-host').waitFor()
  assert.deepEqual(await requireStatus(call(a,slidePath(copied)),200),content)
  assert.equal(await requireStatus(call(a,decks+'/decks?id='+copied+'&part=chunk%3Apicture%3A0'),200),imageData)
  assert.equal((await requireStatus(call(a,decks+'/decks?id='+copied+'&history=true'),200)).items[0].operation,'import')
  await a.getByText('Editable purple text',{exact:true}).first().waitFor()
  console.log('PASS actual Files editable export/reimport preserves formatted slide styling, editable text object, speaker notes and exact embedded image bytes')

  const options={method:'POST',body:{title:'Retry witness '+title},headers:{'Idempotency-Key':randomUUID()}}
  const created=await requireStatus(call(a,decks+'/resources',options),201)
  assert.equal((await requireStatus(call(a,decks+'/resources',options),201)).reference.id,created.reference.id)
  assert.equal((await call(a,decks+'/resources',{...options,body:{title:'Different title'}})).status,409)
  const first=await requireStatus(call(a,decks+'/resources?q=Editable&limit=1'),200)
  assert.ok(first.nextCursor)
  const next=await requireStatus(call(a,decks+'/resources?q=Editable&limit=1&after='+first.nextCursor),200)
  assert.notEqual(next.items[0].reference.id,first.items[0].reference.id)
  assert.equal((await call(b,decks+'/resources/resolve?id='+id)).status,404)
  assert.ok([401,403,404].includes((await call(c,decks+'/resources/resolve?id='+id,{organization:'owner-development'})).status))
  assert.ok([401,403,404].includes((await call(a,decks+'/resources/resolve?id='+id,{organization:'owner-development'})).status))
  console.log('PASS member and cross-organization denial, idempotent create and bounded pagination')

  const {slideIds,assetIds,...descriptor}=desc
  const largeSlides=Array.from({length:5},(_,i)=>({...content,id:'large_'+i,notes:'x'.repeat(900_000)}))
  const source={format:'fuzzypeanut-presentation',version:1,presentation:{...descriptor,slides:largeSlides,assets:{picture:{...asset,data:imageData}}}}
  const bytes=Buffer.from(JSON.stringify(source))
  assert.ok(bytes.length>chunkSize)
  const start={method:'POST',headers:{'Idempotency-Key':randomUUID()},
    body:{name:'Chunked.fpslides',contentType:'text/plain',title:'Multi-chunk presentation',size:bytes.length}}
  const oversize=await call(a,decks+'/imports',{...start,body:{...start.body,size:8_388_609}})
  assert.equal(oversize.status,413)
  const upload=await requireStatus(call(a,decks+'/imports',start),201)
  assert.equal(upload.chunkSize,chunkSize)
  assert.equal((await call(b,decks+'/import?id='+upload.id)).status,404)
  const putPart=async(offset,part,sha)=>call(a,decks+'/import?id='+upload.id+'&offset='+offset+'&sha256='+sha,
    {method:'PUT',binary:part.toString('base64')})
  const part=bytes.subarray(0,chunkSize)
  assert.equal((await putPart(0,part,'0'.repeat(64))).status,400)
  assert.equal((await requireStatus(putPart(0,part,checksum(part)),200)).received,part.length)
  await signal('resume-after-restart')
  let resumed
  for(let i=0;i<20;i++){
    resumed=await call(a,decks+'/import?id='+upload.id)
    if (resumed.status===200) break
    await new Promise(resolve=>setTimeout(resolve,350))
  }
  assert.equal(resumed.data.received,part.length)
  assert.equal((await requireStatus(putPart(0,part,checksum(part)),200)).received,part.length)
  const end=bytes.subarray(chunkSize)
  assert.equal((await requireStatus(putPart(chunkSize,end,checksum(end)),200)).received,bytes.length)
  const complete=()=>call(a,decks+'/import/complete?id='+upload.id,{method:'POST'})
  const imported=await requireStatus(complete(),201)
  const large=imported.reference.id
  assert.equal((await requireStatus(complete(),201)).reference.id,large)
  console.log('PASS SHA-256 enforcement, bounded two-chunk import, restart, identical replay and per-member transfer ownership')

  await requireStatus(call(a,decks+'/decks',{method:'POST',body:{operation:'share',id:large,
    requestId:randomUUID(),grant:{groupId:'documents-review',role:'viewer'}}}),200)
  assert.equal((await requireStatus(call(b,decks+'/resources/resolve?id='+large),200)).access,'viewer')
  const exportRequest=()=>call(b,decks+'/exports',{method:'POST',body:{id:large,contentType:native}})
  const exported=await requireStatus(exportRequest(),201)
  assert.equal(exported.chunks,2)
  const fetchChunk=seq=>call(b,decks+'/export/chunk?id='+exported.id+'&seq='+seq)
  const parts=[]
  for(let i=0;i<exported.chunks;i++){
    parts.push(Buffer.from((await requireStatus(fetchChunk(i),200)).data,'base64'))
  }
  assert.equal(checksum(Buffer.concat(parts)),exported.sha256)
  const pending=await requireStatus(exportRequest(),201)
  await requireStatus(call(b,decks+'/export/chunk?id='+pending.id+'&seq=0'),200)
  await signal('withdraw-office-group')
  assert.equal((await call(b,decks+'/export/chunk?id='+pending.id+'&seq=1')).status,404)
  assert.equal((await call(b,decks+'/resources/resolve?id='+large)).status,404)
  assert.ok(!(await requireStatus(call(b,decks+'/resources?q=Multi-chunk'),200)).items.some(row=>row.reference.id===large))

  const folder=await requireStatus(call(a,files+'/folders',{method:'POST',body:{parent:'root',name:'Organized presentations'+(process.env.RUN_SUFFIX ?? '')}}),201)
  const link=await requireStatus(call(a,files+'/links',{method:'POST',
    body:{parent:folder.id,name:'Private reference',target:meta.reference}}),201)
  await a.goto(workspace('files')+'/folder/'+folder.id)
  await a.getByRole('button',{name:title,exact:true}).waitFor()
  await requireStatus(call(a,files+'/shares?id='+folder.id,{method:'POST',body:{granteeId:peer.actor,role:'viewer'}}),200)
  await b.goto(workspace('files')+'/folder/'+folder.id)
  await b.getByRole('button').filter({hasText:'Private reference'}).getByText('Not available',{exact:true}).waitFor()
  assert.equal((await call(b,decks+'/resources/resolve?id='+id)).status,404)
  const linkContent=await call(b,files+'/content/chunk?id='+link.id+'&seq=0')
  assert.ok([400,404].includes(linkContent.status))
  assert.equal(linkContent.data?.data,undefined)
  console.log('PASS group withdrawal blocks next export chunk and shared Files references confer no editable resource access')
  await writeFile('/out/witness.json',JSON.stringify({created:id,imported:copied,exported:id,owner:owner.actor}))
  await a.goto(workspace('files'))
  await filesView(a,'Office')
  await a.getByRole('region',{name:'Presentations',exact:true}).getByText(title,{exact:true}).first().waitFor()
  await a.screenshot({path:'/out/signed-presentations-files.png'})
} finally {
  await browser.close()
}
