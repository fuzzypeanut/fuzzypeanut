import assert from 'node:assert/strict';
import JSZip from "jszip";
import { readFile, writeFile } from 'node:fs/promises';
import { chromium } from 'playwright-core';

// Use the synthetic accounts and private ingress of a disposable qualification fixture.
const target = process.env.DOCUMENTS_TARGET;
const address = process.env.DOCUMENTS_APP_ADDRESS;
if (!address || !['k3s','compose'].includes(target)) throw new Error('Set the disposable fixture target and browser address.');
const origin = process.env.DOCUMENTS_APP_ORIGIN ?? 'https://fp-app.localhost:38443';
const organization = 'owner-documents';
const api = '/api/v1/plugins/org.fuzzypeanut.documents';
const workspace = origin + '/apps/' + organization + '/org.fuzzypeanut.documents';
const mode = process.argv[2] ?? 'run';
const chromiumOptions = {
  executablePath:process.env.PLAYWRIGHT_CHROMIUM,
  args:['--no-sandbox',`--host-resolver-rules=MAP fp-app.localhost:${new URL(origin).port} ${address}`],
};
const browser = await chromium.launch(chromiumOptions);
const credentials = index => readFile('/state/' + index + '.json','utf8').then(JSON.parse);
async function session(index) {
  const path='/state/session-' + index + '.json';
  const context=await browser.newContext({ignoreHTTPSErrors:true,...(mode==='login'?{}:{storageState:path})});
  const page=await context.newPage();
  await page.goto(origin);
  if (mode==='login') {
    const {login,password,code}=await credentials(index);
    const result=await page.evaluate(async data => (await fetch('/api/v1/auth/local/recover',{
      method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(data),
    })).status,{login,password,code});
    assert.equal(result,200);
    await writeFile(path,JSON.stringify(await context.storageState()),{mode:0o600});
  }
  return page;
}

const call = (page,path,method='GET',body,revision,tenant=organization) => page.evaluate(async request => {
  const headers={'X-FP-Organization':request.organization};
  if (request.method!=='GET') headers['Idempotency-Key']=crypto.randomUUID();
  if (request.body) headers['Content-Type']='application/json';
  if (request.revision) headers['If-Match']='"'+request.revision+'"';
  const response=await fetch(request.path,{method:request.method,headers,body:request.body && JSON.stringify(request.body)});
  return {status:response.status,data:await response.json().catch(()=>null)};
},{path:api+path,method,body,revision,organization:tenant});

function payload(text) {
  return {title:'Collaboration qualification',content:{type:'doc',content:[{type:'paragraph',content:[{type:'text',text}]}]}};
}

const editor = page => page.locator('.fp-documents-host .fp-editor').first();
const opening = async (page,id) => {
  await page.goto(workspace+'/document/'+id);
  await editor(page).waitFor();
  await page.locator('.fp-loading').waitFor({state:'hidden'});
};
const pause = page => page.route('**/collaboration/**', route=>route.abort('internetdisconnected'));
const resume = page => page.unroute('**/collaboration/**');
const type = async (page,value) => {
  await page.bringToFront();
  await editor(page).locator('p').first().click();
  await page.keyboard.press('End');
  await page.keyboard.type(value);
};
async function includes(page,values) {
  await page.waitForFunction(values => {
    const text=document.querySelector('.fp-documents-host .fp-editor')?.textContent ?? '';
    return values.every(value=>text.includes(value));
  },values,{timeout:20_000});
}

const at = id => '/documents?id='+id;
const stream = id => '/collaboration/'+id;
const peerId = async () => (await credentials(1)).actor;
const grant = async (page,id,role) => {
  const response=await call(page,'/sharing/'+id,'PUT',{role,recipient:await peerId()});
  assert.equal(response.status,200);
};

const panel=page=>page.getByRole('complementary',{name:'Review changes'});
const changes=page=>editor(page).locator('[data-review-change]');
const marks=page=>changes(page).evaluateAll(nodes=>nodes.map(n=>[n.className,n.textContent]));
async function menu(page, top, ...labels) {
  await page.getByRole('navigation',{name:'Menu bar'}).getByRole('button',{name:top,exact:true}).dispatchEvent('mousedown');
  for (const [index,label] of labels.entries()) {
    const item=page.locator('.fp-menu').last().getByText(label,{exact:true});
    if (index===labels.length-1) await item.click(); else await item.hover();
  }
}
const modeFor=(page,label)=>menu(page,'View','Mode',label);
async function download(page,label) {
  const downloading=page.waitForEvent('download');
  await menu(page,'File','Download',label);
  return readFile(await (await downloading).path());
}
async function bulk(page,action) {
  await panel(page).getByRole('button',{name:action+' all',exact:true}).click();
  await page.getByRole('dialog',{name:action+' all changes'}).getByRole('button',{name:action+' all changes'}).click();
}
async function artifact(page,file,buffer) {
  await page.locator('#fp-import-input').setInputFiles({name:file,buffer,mimeType:'application/octet-stream'});
}
async function waitChanges(page,count) {
  await page.waitForFunction(count=>document.querySelectorAll('.fp-editor [data-review-change]').length===count,count,{timeout:20_000});
}
async function readReview(page,id) {
  const result=await call(page,at(id)); assert.equal(result.status,200);
  return result.data.content.content.flatMap(p=>(p.content??[]).flatMap(n=>(n.marks??[]).filter(m=>m.type==='reviewChange').map(m=>({...m.attrs,text:n.text}))));
}
async function eventually(read,match) {
  for(let i=0;i<80;i++){const value=await read();if(match(value))return value;await new Promise(r=>setTimeout(r,250));}
  throw new Error('Timed out waiting for the persisted qualification witness');
}
const witnessName='/state/review-'+target+'.json';
try {
  if(mode==='login') {
    for(const index of [0,1]) await session(index);
  } else if(mode==='persisted') {
    const owner=await session(0);
    const {id}=JSON.parse(await readFile(witnessName,'utf8'));
    await opening(owner,id);
    await waitChanges(owner,2);
    const ownerActor=(await credentials(0)).actor;
    const approvals=await readReview(owner,id);
    assert.equal(approvals.length,2);
    assert.ok(approvals.every(change=>change.actor=== ownerActor));
    assert.equal((await call(owner,'/comments/'+id)).data.items[0].thread.body,'Synthetic review discussion');
    assert.ok((await call(owner,at(id)+'&history=true')).data.items.length>=1);
    console.log('PASS restart preserves tracked changes, comment and history');
  } else {
    const [owner,peer]=await Promise.all([session(0),session(1)]);
    const ownerId=(await credentials(0)).actor;
    const other=await peerId();
    for(const page of [owner,peer]) page.on('dialog',dialog=>dialog.accept());
    owner.on('response',response=>{
      if(response.url().includes('/api/v1/') && response.status()>=400)
        console.log('Request denial',new URL(response.url()).pathname,response.status());
    });
    await owner.goto(workspace);
    try { await owner.getByRole('heading',{name:'Documents',exact:true}).waitFor({timeout:8_000}); }
    catch(error) {
      console.log('Browser location',owner.url(),'visible labels',(await owner.locator('body').innerText()).slice(0,400));
      console.log('Documents list',JSON.stringify(await call(owner,'/documents')));
      throw error;
    }
    const created=await call(owner,'/documents','POST',payload('Draft base.'));
    assert.equal(created.status,201,JSON.stringify(created.data));
    const {id}=created.data;
    await grant(owner,id,'editor');
    const forged=await call(owner,stream(id),'POST',{version:0,clientId:crypto.randomUUID(),steps:[{
      stepType:'replace',from:1,to:1,slice:{content:[{type:'text',text:'Forged',marks:[{
        type:'reviewChange',attrs:{id:'s0123456789abcdef',actor:other,time:Date.now(),kind:'insertion',source:null}
      }]}]}
    }]});
    assert.equal(forged.status,400);
    await Promise.all([opening(owner,id),opening(peer,id)]);
    await modeFor(owner,'Editing');
    await type(owner,' Normal');
    await includes(peer,[' Normal']);
    assert.equal(await changes(peer).count(),0);
    await modeFor(owner,'Suggesting');
    await modeFor(peer,'Suggesting');
    await pause(peer);
    await type(peer,' Peer');
    await type(owner,' Owner');
    await resume(peer);
    await Promise.all([waitChanges(owner,2),waitChanges(peer,2)]);
    let pending=await eventually(()=>readReview(owner,id),v=>v.length===2);
    assert.deepEqual(pending.map(v=>v.actor).sort(),[ownerId,other].sort());
    assert.ok(pending.every(v=>v.kind==='insertion'&&v.time>0));
    await panel(owner).getByRole('button',{name:'Previous change'}).click();
    await panel(owner).locator('.review-item').filter({hasText:'Owner'}).getByRole('button',{name:'Accept',exact:true}).click();
    await waitChanges(peer,1);
    await panel(peer).locator('.review-item').filter({hasText:'Peer'}).getByRole('button',{name:'Reject',exact:true}).click();
    await waitChanges(owner,0);
    await includes(owner,['Normal','Owner']);
    assert.ok(!(await editor(owner).textContent()).includes('Peer'));
    await editor(owner).locator('p').first().click();
    await owner.keyboard.press('End');
    await owner.keyboard.press('Backspace');
    await waitChanges(peer,1);
    assert.ok((await marks(peer))[0][0].includes('deletion'));
    if(target==='compose') {
      await type(peer,' Kept');
      await waitChanges(owner,2);
    }
    await bulk(owner,'Accept');
    await waitChanges(peer,0);
    if(target==='compose') await includes(owner,['Kept']);
    await type(owner,' Rejected');
    await waitChanges(peer,1);
    if(target==='compose') {
      await type(peer,' Discarded');
      await waitChanges(owner,2);
    }
    await bulk(owner,'Reject');
    await waitChanges(peer,0);
    assert.ok(!(await editor(peer).textContent()).includes('Rejected'));
    assert.ok(!(await editor(peer).textContent()).includes('Discarded'));
    await grant(owner,id,'viewer');
    await peer.waitForFunction(()=>document.querySelector('.fp-editor')?.getAttribute('contenteditable')==='false');
    await grant(owner,id,'revoked');
    await peer.waitForURL(workspace);
    assert.equal((await call(peer,at(id))).status,404);
    console.log('PASS editing and suggesting, two-session rebase, canonical actor timestamps, review decisions, and live permission withdrawal');

    for(const [extension,label] of [['docx','Word document (.docx)'],['odt','OpenDocument text (.odt)']]){
      let source=await readFile('/review/tests/fixtures/office/tracked-writer.'+extension);
      if(extension==='odt') {
        const dated=await JSZip.loadAsync(source);
        const xml=await dated.file('content.xml').async('string');
        dated.file('content.xml',xml.replaceAll('>1970-01-01</dc:date>','>2025-06-12T12:00:00Z</dc:date>'));
        source=await dated.generateAsync({type:'nodebuffer'});
      }
      let previous=owner.url();
      await artifact(owner,'review-input.'+extension,source);
      await owner.waitForURL(url=>url.href!==previous&&url.pathname.includes('/document/'));
      await waitChanges(owner,2);
      assert.deepEqual((await marks(owner)).map(m=>m[1]).sort(),['Previous text','Revised text']);
      const exported=await download(owner,label);
      previous=owner.url();
      await artifact(owner,'review-roundtrip.'+extension,exported);
      await owner.waitForURL(url=>url.href!==previous&&url.pathname.includes('/document/'));
      await waitChanges(owner,2);
      assert.deepEqual((await marks(owner)).map(m=>m[1]).sort(),['Previous text','Revised text']);
    }
    const zip=new JSZip();
    zip.file('word/document.xml','<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:pPr><w:pPrChange/></w:pPr><w:r><w:t>Keep original</w:t></w:r></w:p></w:body></w:document>');
    const source=await zip.generateAsync({type:'nodebuffer'});
    await artifact(owner,'unsupported.docx',source);
    const recovering=owner.waitForEvent('download');
    await owner.getByRole('button',{name:'Download original',exact:true}).click();
    assert.deepEqual(await readFile(await (await recovering).path()),source);
    const witness=owner.url().split('/').at(-1);
    pending=await readReview(owner,witness);
    assert.equal(pending.length,2);
    assert.ok(pending.every(mark=>mark.actor===ownerId));
    const comment={id:'c1234567890abcdef',quote:'Previous',anchor:{from:1,to:9},authorId:ownerId,body:'Synthetic review discussion',createdAt:Date.now(),resolved:false,replies:[]};
    const response=await owner.evaluate(async ({id,comment})=>fetch('/api/v1/plugins/org.fuzzypeanut.documents/comments/'+id+'/'+comment.id,{
      method:'PUT',headers:{'X-FP-Organization':'owner-documents','If-Match':'"0"','Content-Type':'application/json'},body:JSON.stringify(comment)
    }).then(r=>r.status),{id:witness,comment});
    assert.equal(response,200);
    await writeFile(witnessName,JSON.stringify({id:witness}),{mode:0o600});
    await opening(owner,id);
    const pdf=await download(owner,'PDF document (.pdf)');
    assert.equal(pdf.subarray(0,5).toString(),'%PDF-');
    assert.ok((await call(owner,at(id)+'&history=true')).data.items.length>=3);
    console.log('PASS native DOCX and ODT editable round trips, source recovery, comments, history and PDF');
  }
} finally {await browser.close();}
