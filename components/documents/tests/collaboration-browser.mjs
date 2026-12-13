import assert from 'node:assert/strict';
import { access, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { chromium } from 'playwright-core';

const origin = process.env.DOCUMENTS_APP_ORIGIN ?? 'https://fp-app.localhost:31443';
const organization = 'owner-documents';
const api = '/api/v1/plugins/org.fuzzypeanut.documents';
const workspace = origin + '/apps/' + organization + '/org.fuzzypeanut.documents';
const mode = process.argv[2] ?? 'run';
const chromiumOptions = {
  executablePath:process.env.PLAYWRIGHT_CHROMIUM,
  args:['--no-sandbox',`--host-resolver-rules=MAP fp-app.localhost:${new URL(origin).port} ${process.env.DOCUMENTS_APP_ADDRESS ?? '127.0.0.1:'+new URL(origin).port}`],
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

async function text(page,expected) {
  await page.waitForFunction(expected => document.querySelector('.fp-documents-host .fp-editor')?.textContent === expected,
    expected,{timeout:20_000});
}
const at = id => '/documents?id='+id;
const stream = id => '/collaboration/'+id;
const peerId = async () => (await credentials(1)).actor;
const grant = async (page,id,role) => {
  const response=await call(page,'/sharing/'+id,'PUT',{role,recipient:await peerId()});
  assert.equal(response.status,200);
};
try {
  if (mode==='login') {
    for (const index of [0,1,2]) {
      const existing=await readFile('/state/session-'+index+'.json','utf8').catch(()=>null);
      if (!existing) await session(index);
    }
  } else if (mode==='draft') {
    const authenticated=await session(0);
    const peer=await session(1);
    const profile=await mkdtemp('/tmp/documents-draft-browser.');
    let context=await chromium.launchPersistentContext(profile,{...chromiumOptions,ignoreHTTPSErrors:true});
    await context.addCookies(await authenticated.context().cookies());
    const owner=context.pages()[0] ?? await context.newPage();
    await owner.goto(origin);
    const created=await call(owner,'/documents','POST',payload('Server edition'));
    assert.equal(created.status,201);
    const {id}=created.data;
    await grant(owner,id,'editor');
    await opening(owner,id);
    const first=await call(owner,'/draft-key/'+id);
    const second=await call(peer,'/draft-key/'+id);
    assert.equal(first.status,200);
    assert.equal(second.status,200);
    assert.notEqual(first.data.key,second.data.key);
    assert.ok([403,404].includes((await call(owner,'/draft-key/'+id,'GET',undefined,undefined,'owner-development')).status));
    await pause(owner);
    await type(owner,' private unsent witness');
    await includes(owner,['private unsent witness']);
    const cookies=await context.cookies();
    const readRecords=()=>owner.evaluate(async () => {
      const db=await new Promise((resolve,reject)=>{
        const request=indexedDB.open('fp.documents.encrypted-drafts',1);
        request.onsuccess=()=>resolve(request.result);
        request.onerror=()=>reject(request.error);
      });
      const records=await new Promise((resolve,reject)=>{
        const request=db.transaction('drafts').objectStore('drafts').getAll();
        request.onsuccess=()=>resolve(request.result);
        request.onerror=()=>reject(request.error);
      });
      db.close();
      return records.map(row=>({
        ciphertext:Array.from(new Uint8Array(row.cipher)),iv:Array.from(row.iv),
        plain:JSON.stringify(row).includes('private unsent witness'),
      }));
    });
    let rows=[];
    for (let attempt=0;attempt<30 && !rows.length;attempt++) {
      rows=await readRecords();
      if (!rows.length) await new Promise(resolve=>setTimeout(resolve,100));
    }
    assert.equal(rows.length,1);
    assert.ok(!rows[0].plain);
    const ownerIdentity=(await credentials(0)).actor;
    const keyIsolation=await owner.evaluate(async ({key,wrongKey,row,actor,id})=>{
      const cryptoKey=encoded=>crypto.subtle.importKey('raw',
        Uint8Array.from(atob(encoded.replaceAll('-','+').replaceAll('_','/')),value=>value.charCodeAt(0)),
        'AES-GCM',false,['decrypt']);
      const read=async (encoded,organization)=>{
        const aad=new TextEncoder().encode(JSON.stringify(['documents-draft-v1',organization,actor,id]));
        try {
          const clear=await crypto.subtle.decrypt({name:'AES-GCM',iv:Uint8Array.from(row.iv),additionalData:aad},
            await cryptoKey(encoded),Uint8Array.from(row.ciphertext));
          return new TextDecoder().decode(clear).includes('private unsent witness');
        } catch { return false; }
      };
      return await read(key,'owner-documents') && !await read(wrongKey,'owner-documents') && !await read(key,'owner-development');
    },{key:first.data.key,wrongKey:second.data.key,row:rows[0],actor:ownerIdentity,id});
    assert.ok(keyIsolation);
    await owner.reload();
    await owner.getByRole('dialog',{name:'Recover unsent edits?'}).waitFor();
    await owner.getByRole('button',{name:'Cancel',exact:true}).click();
    await context.close();
    context=await chromium.launchPersistentContext(profile,{...chromiumOptions,ignoreHTTPSErrors:true});
    await context.clearCookies();
    await context.addCookies(await peer.context().cookies());
    const inSameBrowser=await context.newPage();
    await opening(inSameBrowser,id);
    await text(inSameBrowser,'Server edition');
    assert.equal(await inSameBrowser.getByRole('button',{name:'Recover local draft'}).count(),0);
    await inSameBrowser.close();
    await context.clearCookies();
    await context.addCookies(cookies);
    const reopened=await context.newPage();
    await opening(reopened,id);
    await reopened.getByRole('dialog',{name:'Recover unsent edits?'}).waitFor();
    await reopened.getByRole('button',{name:'Open recovered copy'}).click();
    await reopened.waitForURL(url=>url.pathname.includes('/document/')&&!url.pathname.endsWith(id));
    await includes(reopened,['private unsent witness']);
    const original=await call(reopened,at(id));
    assert.match(JSON.stringify(original.data.content),/Server edition/);
    assert.ok(!JSON.stringify(original.data.content).includes('private unsent witness'));
    await context.close();
    await rm(profile,{recursive:true,force:true});
    console.log('PASS encrypted draft survives reload and Chromium restart, stays isolated, and recovers to a private document');
  } else if (mode==='group') {
    const owner=await session(0);
    const peer=await session(1);
    const created=await call(owner,'/documents','POST',payload('Group witness'));
    assert.equal(created.status,201);
    const {id}=created.data;
    assert.equal((await call(owner,'/sharing/'+id,'PUT',{groupId:'unapproved',role:'editor'})).status,403);
    await opening(owner,id);
    await owner.getByRole('button',{name:'Share',exact:true}).click();
    await owner.getByLabel('Share with').selectOption('group');
    await owner.getByLabel('Approved group ID').fill('documents-review');
    await owner.getByRole('button',{name:'Grant access'}).click();
    const role=owner.getByRole('combobox',{name:'Permission for documents-review'});
    await role.waitFor();
    await peer.goto(workspace);
    await peer.getByRole('tab',{name:'Shared with me'}).click();
    await peer.locator('a[href$="/document/'+id+'"]').click();
    await text(peer,'Group witness');
    assert.equal((await call(peer,at(id))).data.role,'viewer');
    assert.equal((await call(peer,'/draft-key/'+id)).status,403);
    assert.equal((await call(peer,at(id),'PUT',payload('Denied'),1)).status,403);
    await role.selectOption('commenter');
    let commenter;
    for (let attempt=0;attempt<20;attempt++) {
      commenter=await call(peer,at(id));
      if (commenter.data?.role==='commenter') break;
      await new Promise(resolve=>setTimeout(resolve,100));
    }
    assert.equal(commenter.data.role,'commenter');
    assert.equal((await call(peer,at(id),'PUT',payload('Denied'),1)).status,403);
    const commentId='c1234567890123456';
    const comment=await peer.evaluate(async ({id,commentId,actor})=>{
      return (await fetch('/api/v1/plugins/org.fuzzypeanut.documents/comments/'+id+'/'+commentId,{
        method:'PUT',headers:{'Content-Type':'application/json','If-Match':'"0"','X-FP-Organization':'owner-documents'},
        body:JSON.stringify({id:commentId,quote:'Group',anchor:{from:1,to:6},authorId:actor,
          body:'Group commenter witness',createdAt:Date.now(),resolved:false,replies:[]}),
      })).status;
    },{id,commentId,actor:await peerId()});
    assert.equal(comment,200);
    await role.selectOption('editor');
    for (let attempt=0;attempt<20;attempt++) {
      if ((await call(peer,at(id))).data?.role==='editor') break;
      await new Promise(resolve=>setTimeout(resolve,100));
    }
    await opening(peer,id);
    await type(peer,' group editor');
    await includes(owner,['group editor']);
    await writeFile('/state/withdraw-ready',id,{mode:0o600});
    for (let attempt=0;attempt<200;attempt++) {
      if (await access('/state/withdraw-done').then(()=>true,()=>false)) break;
      await new Promise(resolve=>setTimeout(resolve,100));
    }
    assert.equal((await call(peer,at(id))).status,404);
    await peer.waitForURL(workspace,{timeout:15_000});
    assert.equal((await call(peer,'/draft-key/'+id)).status,404);
    assert.equal((await call(peer,'/comments/'+id)).status,404);
    assert.equal((await call(peer,stream(id)+'?version=0')).status,404);
    assert.equal((await call(owner,at(id))).status,200);
    console.log('PASS real group viewer, commenter and editor roles and removal of live group access by Authorization');
  } else if (mode==='measure') {
    const editors=await Promise.all([session(0),session(1),session(2)]);
    const [owner]=editors;
    const initial=payload('Sustained collaboration qualification');
    initial.content.content=Array.from({length:180},(_,index)=>({type:'paragraph',content:[{
      type:'text',text:'Section '+String(index).padStart(3,'0')+' '+('Representative collaborative document text. '.repeat(18)).trim(),
    }]}));
    const created=await call(owner,'/documents','POST',initial);
    assert.equal(created.status,201);
    const {id}=created.data;
    for (const index of [1,2]) {
      const result=await call(owner,'/sharing/'+id,'PUT',{recipient:(await credentials(index)).actor,role:'editor'});
      assert.equal(result.status,200);
    }
    assert.equal((await call(owner,'/sharing/'+id,'PUT',{groupId:'documents-review',role:'viewer'})).status,200);
    await Promise.all(editors.map(page=>opening(page,id)));
    const records=[];
    const until=Date.now()+30_000;
    const measuredAt=Date.now();
    await Promise.all(editors.map(async (page,index)=>{
      const peer=editors[(index+1)%editors.length];
      for (let edit=0;Date.now()<until && edit<60;edit++) {
        const paragraph=editor(page).locator('p').filter({hasText:'Section '+String(index*60+edit).padStart(3,'0')});
        const marker=' edit-'+index+'-'+String(edit).padStart(4,'0')+' ';
        await paragraph.click({position:{x:18,y:10}});
        await page.keyboard.press('End');
        const started=performance.now();
        await page.keyboard.insertText(marker);
        await peer.locator('.fp-editor').getByText(marker.trim(),{exact:false}).first().waitFor({timeout:10_000});
        records.push({marker:marker.trim(),latency:performance.now()-started});
        await new Promise(resolve=>setTimeout(resolve,250));
      }
    }));
    const stored=await call(owner,at(id));
    assert.equal(stored.status,200);
    const persisted=JSON.stringify(stored.data.content);
    assert.ok(records.length>=30);
    assert.ok(records.every(record=>persisted.includes(record.marker)));
    const times=records.map(record=>record.latency).sort((a,b)=>a-b);
    const percentile=fraction=>times[Math.ceil(fraction*times.length)-1].toFixed(1);
    console.log(JSON.stringify({durationMs:Date.now()-measuredAt,browsers:editors.length,edits:records.length,
      initialBytes:new TextEncoder().encode(JSON.stringify(initial.content)).length,p50Ms:percentile(.5),p95Ms:percentile(.95),p99Ms:percentile(.99),
      savedRevision:stored.data.revision,missingEdits:0}));
  } else if (mode==='persisted') {
    const owner=await session(0);
    const {id,expected,base}=JSON.parse(await readFile('/state/collaboration-witness.json','utf8'));
    await opening(owner,id);
    await text(owner,expected);
    const history=await call(owner,at(id)+'&history=true');
    const replay=await call(owner,stream(id)+'?version='+base);
    assert.equal(replay.status,200);
    assert.ok(replay.data.steps.length>0);
    assert.equal(replay.data.steps.length,replay.data.clientIDs.length);
    assert.equal(history.status,200);
    assert.ok(history.data.items.length>=7);
    assert.equal(new Set(history.data.items.map(item=>item.actorId)).size,2);
    console.log('PASS collaborative document and actor-attributed history survive workload restart');
  } else {
    const owner=await session(0);
    const peer=await session(1);
    const created=await call(owner,'/documents','POST',payload('middle'));
    assert.equal(created.status,201);
    const {id}=created.data;
    await grant(owner,id,'editor');
    await opening(owner,id);
    await opening(peer,id);
    await text(owner,'middle');
    await text(peer,'middle');

    await pause(owner);
    await pause(peer);
    await type(owner,' Alice');
    await type(peer,' Bob');
    await text(owner,'middle Alice');
    await text(peer,'middle Bob');
    await resume(owner);
    await resume(peer);
    await includes(owner,['middle','Alice','Bob']);
    await text(peer,await editor(owner).textContent());
    console.log('PASS concurrent ProseMirror steps converge from the same base');

    await peer.bringToFront();
    await editor(peer).click();
    await peer.keyboard.press('End');
    await peer.keyboard.press('Control+Shift+ArrowLeft');
    await owner.locator('.fp-peer-cursor').waitFor();
    await owner.locator('.fp-peer-selection').first().waitFor();
    console.log('PASS separate browser renders live remote cursor and range');

    await owner.bringToFront();
    await editor(owner).focus();
    await owner.keyboard.press('Control+z');
    await text(owner,'middle Bob');
    await text(peer,'middle Bob');
    await owner.keyboard.press('Control+Shift+z');
    await includes(owner,['middle','Alice','Bob']);
    await text(peer,await editor(owner).textContent());
    console.log('PASS undo and redo preserve the other editor’s edits');

    await pause(peer);
    await type(peer,' offline');
    await type(owner,' online');
    await includes(owner,['middle','Alice','Bob','online']);
    await resume(peer);
    await includes(owner,['middle','Alice','Bob','online','offline']);
    const converged=await editor(owner).textContent();
    await text(peer,converged);
    console.log('PASS reconnect rebases pending transactions onto committed online edits');

    await pause(peer);
    await peer.locator('#fp-title-input').fill('Title saved after reconnect');
    await peer.locator('#fp-title-input').press('Enter');
    await peer.getByText('Offline',{exact:true}).waitFor();
    await resume(peer);
    await owner.waitForFunction(() => document.querySelector('#fp-title-input')?.value==='Title saved after reconnect',
      undefined,{timeout:20_000});
    console.log('PASS title autosave resumes after reconnect');

    const pixels=await owner.evaluate(() => {
      const canvas=document.createElement('canvas');
      canvas.width=32; canvas.height=24;
      const context=canvas.getContext('2d');
      context.fillStyle='#125b50'; context.fillRect(0,0,32,24);
      return canvas.toDataURL('image/png').split(',')[1];
    });
    await owner.locator('#fp-image-input').setInputFiles({
      name:'Shared image.png',mimeType:'image/png',buffer:Buffer.from(pixels,'base64'),
    });
    await editor(peer).getByRole('img',{name:'Shared image'}).waitFor();
    const imageState=await call(owner,at(id));
    assert.match(JSON.stringify(imageState.data.content),/data:image\/png;base64,/);
    const invalid=await call(owner,stream(id),'POST',{
      clientId:'10000000-0000-4000-8000-000000000024',version:imageState.data.collaborationVersion,
      steps:[{stepType:'unknown'}],
    });
    assert.equal(invalid.status,400);
    assert.equal((await call(owner,at(id))).data.revision,imageState.data.revision);
    console.log('PASS shared native raster and authoritative invalid-step rejection');

    await grant(owner,id,'viewer');
    await peer.waitForFunction(() => document.querySelector('.fp-editor')?.getAttribute('contenteditable')==='false');
    const current=await call(owner,at(id));
    assert.equal(current.status,200);
    const denied=await call(peer,stream(id),'POST',{
      clientId:'10000000-0000-4000-8000-000000000023',version:current.data.collaborationVersion,
      steps:[{stepType:'replace',from:1,to:1,slice:{content:[{type:'text',text:'Denied'}]}}],
    });
    assert.equal(denied.status,403);
    assert.equal((await call(peer,stream(id),'PUT',{
      clientId:'10000000-0000-4000-8000-000000000023',version:current.data.collaborationVersion,anchor:1,head:1,
    })).status,403);
    await grant(owner,id,'revoked');
    await peer.waitForURL(workspace,{timeout:15_000});
    assert.equal((await call(peer,stream(id)+'?version='+current.data.collaborationVersion)).status,404);
    console.log('PASS role downgrade and revocation block steps, presence and subsequent reads');

    // A compatibility save invalidates the previous operation stream. Keep the unsent draft recoverable.
    await pause(owner);
    await type(owner,' draft');
    const alternate=await session(0);
    const before=await call(alternate,at(id));
    const reset=await call(alternate,at(id),'PUT',payload('Saved replacement'),before.data.revision);
    assert.equal(reset.status,200);
    await resume(owner);
    await owner.getByRole('button',{name:'Download a copy',exact:true}).waitFor({timeout:20_000});
    await includes(owner,['middle','Alice','Bob','online','offline','draft']);
    const download=owner.waitForEvent('download');
    await owner.getByRole('button',{name:'Download a copy',exact:true}).click();
    assert.match((await download).suggestedFilename(),/\.fpdoc$/);
    await owner.getByRole('button',{name:'Changed in another tab · Reload'}).click();
    await owner.getByRole('button',{name:'Open saved revision',exact:true}).click();
    await text(owner,'Saved replacement');
    const recovered=await call(owner,at(id));
    const base=recovered.data.collaborationVersion;
    await type(owner,' resumed');
    await text(owner,'Saved replacement resumed');
    let durable=false;
    for (let attempt=0;attempt<40 && !durable;attempt++) {
      const saved=await call(alternate,at(id));
      durable=saved.data?.collaborationVersion>base &&
        JSON.stringify(saved.data.content).includes('Saved replacement resumed');
      if (!durable) await new Promise(resolve=>setTimeout(resolve,150));
    }
    assert.ok(durable);
    await writeFile('/state/collaboration-witness.json',JSON.stringify({id,expected:'Saved replacement resumed',base}),{mode:0o600});
    console.log('PASS stale stream recovery preserves a downloadable draft and reopens the saved revision');
  }
} finally { await browser.close(); }
