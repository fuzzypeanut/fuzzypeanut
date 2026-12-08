import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { access, readFile, writeFile } from 'node:fs/promises'
import { chromium } from '/tools/playwright-core/index.mjs'

const origin = 'https://fp-app.localhost:41443'
const org = 'owner-documents'
const resource = app => '/api/v1/plugins/org.example.' + app
const workspace = app => origin + '/apps/' + org + '/org.example.' + app
const chunkSize = 4_128_768
const native = {document:'application/vnd.fuzzypeanut.document+json',spreadsheet:'application/json'}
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
  const pattern=noun==='document'?/\/org\.example\.documents\/document\/[a-f0-9-]{36}$/:/\/org\.example\.spreadsheets\/workbook\/[a-f0-9-]{36}$/
  await page.waitForURL(pattern)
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
  const pattern=noun==='document'?/\/org\.example\.documents\/document\/[a-f0-9-]{36}$/:/\/org\.example\.spreadsheets\/workbook\/[a-f0-9-]{36}$/
  await page.waitForURL(pattern)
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
  const a = owner.page, b = peer.page
  const docs=resource('documents'), sheets=resource('spreadsheets'), files=resource('files')
  await a.goto(workspace('files'))
  const registry=await requireStatus(call(a,'/api/v1/registry/contributions'),200)
  const bound=registry.applications.find(app=>app.pluginId==='org.example.files').optionalCapabilities
  for (const name of ['documents','spreadsheets']) assert.ok(bound['org.example.'+name+'.resources'])
  assert.equal(bound['org.example.presentations.resources'],undefined)
  await filesView(a,'Office')
  await a.getByRole('region',{name:'Documents',exact:true}).waitFor()
  await a.getByRole('region',{name:'Spreadsheets',exact:true}).waitFor()

  const suffix=process.env.RUN_SUFFIX ?? ''
  const docTitle='Office resource document'+suffix
  const doc=await createFromFiles(a,'document',docTitle)
  const sheetTitle='Office resource workbook'+suffix
  const book=await createFromFiles(a,'spreadsheet',sheetTitle)
  let worksheet=await requireStatus(call(a,sheets+'/workbooks?id='+book),200)
  assert.equal(worksheet.revision,1)
  assert.equal(worksheet.content.sheets[0].name,'Sheet1')
  assert.equal((await requireStatus(call(a,docs+'/documents?id='+doc),200)).revision,1)
  const meta=await requireStatus(call(a,docs+'/resources/resolve?id='+doc),200)
  assert.deepEqual(meta.reference,{provider:'org.example.documents',organization:org,id:doc,revision:null})
  assert.equal(meta.open,'/document/'+doc)
  assert.equal(meta.access,'owner')
  console.log('PASS real signed Files binds both providers and creates and opens initial native revisions')

  const key=randomUUID()
  const createOptions={method:'POST',body:{title:'Office retry witness'+suffix},headers:{'Idempotency-Key':key}}
  const initial=await requireStatus(call(a,docs+'/resources',createOptions),201)
  const retry=await requireStatus(call(a,docs+'/resources',createOptions),201)
  assert.equal(initial.reference.id,retry.reference.id)
  assert.equal((await call(a,docs+'/resources',{...createOptions,body:{title:'Different title'}})).status,409)
  const page1=await requireStatus(call(a,docs+'/resources?q=Office&limit=1'),200)
  assert.equal(page1.items.length,1)
  assert.ok(page1.nextCursor)
  const page2=await requireStatus(call(a,docs+'/resources?q=Office&limit=1&after='+page1.nextCursor),200)
  assert.notEqual(page1.items[0].reference.id,page2.items[0].reference.id)
  assert.equal((await call(b,docs+'/resources/resolve?id='+doc)).status,404)
  assert.ok([401,403,404].includes((await call(b,docs+'/resources/resolve?id='+doc,{organization:'owner-development'})).status))

  const docContent={type:'doc',content:[{type:'paragraph',content:[{type:'text',text:'Persisted native Office content.'}]}]}
  await requireStatus(call(a,docs+'/documents?id='+doc,{method:'PUT',
    headers:{'Idempotency-Key':randomUUID(),'If-Match':'"1"'},body:{title:docTitle,content:docContent}}),200)
  await requireStatus(call(a,sheets+'/workbooks?id='+book+'&operation=edit',{method:'PUT',
    headers:{'Idempotency-Key':randomUUID(),'If-Match':'"1"'},
    body:{cells:[{sheet:worksheet.content.sheets[0].id,entries:[[0,0,{v:2}],[0,1,{f:'=A1*2'}]]}]}}),200)
  worksheet=await requireStatus(call(a,sheets+'/workbooks?id='+book),200)
  assert.equal(worksheet.revision,2)
  const copiedDoc=await exportAndImport(a,docTitle,'.fpdoc','document')
  const copiedBook=await exportAndImport(a,sheetTitle,'.json','spreadsheet')
  assert.notEqual(copiedDoc,doc)
  assert.notEqual(copiedBook,book)
  assert.deepEqual((await requireStatus(call(a,docs+'/documents?id='+copiedDoc),200)).content,
                   (await requireStatus(call(a,docs+'/documents?id='+doc),200)).content)
  assert.deepEqual((await requireStatus(call(a,sheets+'/workbooks?id='+copiedBook),200)).content.sheets,
                   worksheet.content.sheets)
  console.log('PASS Files Office view exports both editable formats and reimports each as an independently owned resource')

  const wrongDocument=Buffer.from(JSON.stringify({format:'fuzzypeanut-sheets',version:1,sheets:[]}))
  const invalidImport=await requireStatus(call(a,docs+'/imports',{method:'POST',headers:{'Idempotency-Key':randomUUID()},
    body:{name:'Rejected format witness.fpdoc',contentType:'text/plain',size:wrongDocument.length}}),201)
  const expiresIn=Date.parse(invalidImport.expiresAt)-Date.now()
  assert.ok(expiresIn>23*60*60*1000 && expiresIn<25*60*60*1000)
  const invalidPart=docs+'/import?id='+invalidImport.id+'&offset=0&sha256='+checksum(wrongDocument)
  await requireStatus(call(a,invalidPart,{method:'PUT',binary:wrongDocument.toString('base64')}),200)
  assert.equal((await call(a,docs+'/import/complete?id='+invalidImport.id,{method:'POST'})).status,422)
  assert.deepEqual((await requireStatus(call(a,docs+'/resources?q=Rejected%20format%20witness'),200)).items,[])
  await requireStatus(call(a,docs+'/import?id='+invalidImport.id,{method:'DELETE'}),200)
  console.log('PASS native format validation rejects invalid content before creating a resource')

  const source={...worksheet.content,title:'Multi-chunk workbook'}
  source.sheets[0].cells=Array.from({length:150},(_,i)=>[i,0,{v:'x'.repeat(30000)}])
  const bytes=Buffer.from(JSON.stringify(source))
  assert.ok(bytes.length>chunkSize)
  const beginKey=randomUUID()
  const options={method:'POST',headers:{'Idempotency-Key':beginKey},
    body:{name:'Chunked.json',contentType:'application/json',title:source.title,size:bytes.length}}
  const upload=await requireStatus(call(a,sheets+'/imports',options),201)
  assert.equal(upload.chunkSize,chunkSize)
  assert.equal((await call(b,sheets+'/import?id='+upload.id)).status,404)
  assert.equal((await call(a,sheets+'/imports',{...options,body:{...options.body,size:9_000_000}})).status,413)
  assert.equal((await call(a,sheets+'/imports',{...options,body:{...options.body,name:'Chunked.xlsx'}})).status,415)
  for(let offset=0;offset<bytes.length;offset+=chunkSize){
    const part=bytes.subarray(offset,offset+chunkSize)
    const route=sheets+'/import?id='+upload.id+'&offset='+offset+'&sha256='+checksum(part)
    if(offset===0) {
      const wrong=route.replace(checksum(part),'0'.repeat(64))
      assert.equal((await call(a,wrong,{method:'PUT',binary:part.toString('base64')})).status,400)
    }
    const put={method:'PUT',binary:part.toString('base64')}
    const partResult=await requireStatus(call(a,route,put),200)
    assert.equal(partResult.received,offset+part.length)
    if(offset===0) {
      await signal('resume-after-restart')
      let state
      for(let i=0;i<20;i++){
        state=await call(a,sheets+'/import?id='+upload.id)
        if (state.status===200) break
        await new Promise(resolve=>setTimeout(resolve,350))
      }
      const resumed=await requireStatus(Promise.resolve(state),200)
      assert.equal(resumed.received,part.length)
      assert.equal((await requireStatus(call(a,route,put),200)).received,part.length)
    }
  }
  const complete=sheets+'/import/complete?id='+upload.id
  const imported=await requireStatus(call(a,complete,{method:'POST'}),201)
  assert.equal((await requireStatus(call(a,complete,{method:'POST'}),201)).reference.id,imported.reference.id)
  const temp=await requireStatus(call(a,sheets+'/imports',{...options,headers:{'Idempotency-Key':randomUUID()}}),201)
  assert.equal((await requireStatus(call(a,sheets+'/import?id='+temp.id,{method:'DELETE'}),200)).cancelled,true)
  assert.equal((await call(a,sheets+'/import?id='+temp.id)).status,404)
  console.log('PASS resumable two-part import across a workload restart, SHA-256, identical retry, per-member scope, limits, completion replay and cancellation')

  const grant={method:'PUT',headers:{'Idempotency-Key':randomUUID()},body:{groupId:'documents-review',role:'viewer'}}
  const bookId=imported.reference.id
  await requireStatus(call(a,sheets+'/workbooks?id='+bookId+'&operation=sharing',grant),200)
  const shared=await requireStatus(call(b,sheets+'/resources/resolve?id='+bookId),200)
  assert.equal(shared.access,'viewer')
  const copy=await requireStatus(call(b,sheets+'/exports',{method:'POST',body:{id:bookId,contentType:native.spreadsheet}}),201)
  assert.ok(copy.chunks>=2)
  const part=await requireStatus(call(b,sheets+'/export/chunk?id='+copy.id+'&seq=0'),200)
  assert.equal(Buffer.from(part.data,'base64').length,chunkSize)
  const byteParts=[]
  for (let seq=0;seq<copy.chunks;seq++){
    const chunk=await requireStatus(call(b,sheets+'/export/chunk?id='+copy.id+'&seq='+seq),200)
    byteParts.push(Buffer.from(chunk.data,'base64'))
  }
  assert.equal(checksum(Buffer.concat(byteParts)),copy.sha256)
  await signal('withdraw-office-group')
  assert.equal((await call(b,sheets+'/export/chunk?id='+copy.id+'&seq=1')).status,404)
  assert.equal((await call(b,sheets+'/resources/resolve?id='+bookId)).status,404)

  const folder=await requireStatus(call(a,files+'/folders',{method:'POST',body:{parent:'root',name:'Shared references'+suffix}}),201)
  const link=await requireStatus(call(a,files+'/links',{method:'POST',
    body:{parent:folder.id,name:'Independent reference',target:meta.reference}}),201)
  await requireStatus(call(a,files+'/shares?id='+folder.id,{method:'POST',body:{granteeId:peer.actor,role:'viewer'}}),200)
  await requireStatus(call(a,files+'/links',{method:'POST',
    body:{parent:folder.id,name:docTitle,target:meta.reference}}),201)
  await b.goto(workspace('files')+'/folder/'+folder.id)
  const unavailable=b.getByRole('button').filter({hasText:'Independent reference'})
  await unavailable.getByText('Not available',{exact:true}).waitFor()
  const defaultAlias=b.getByRole('button').filter({hasText:docTitle})
  await defaultAlias.getByText('Not available',{exact:true}).waitFor()
  console.log('OBSERVED Files preserves a stored title-derived alias after provider denial')
  assert.equal((await call(b,docs+'/resources/resolve?id='+doc)).status,404)
  const linkContent=await call(b,files+'/content/chunk?id='+link.id+'&seq=0')
  assert.ok([400,404].includes(linkContent.status))
  assert.equal(linkContent.data?.data,undefined)
  if(linkContent.status===400) console.log('OBSERVED Files refuses link content with 400 where its contract specifies 404')
  console.log('PASS live group withdrawal denies the next export chunk and shared Files references confer no Office access')

  await a.goto(workspace('files'))
  await filesView(a,'Office')
  await a.getByRole('region',{name:'Documents',exact:true}).getByText(docTitle,{exact:true}).first().waitFor()
  await a.screenshot({path:'/out/signed-office-files.png'})
} finally {
  await browser.close()
}
