import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { chromium } from 'playwright-core';

const origin = process.env.DOCUMENTS_APP_ORIGIN ?? 'https://fp-app.localhost:30443';
const port = new URL(origin).port;
const address = process.env.DOCUMENTS_APP_ADDRESS ?? '127.0.0.1:' + port;
const org = process.env.DOCUMENTS_ORGANIZATION ?? 'owner-documents';
const route = origin + '/apps/' + org + '/org.fuzzypeanut.documents';
const api = '/api/v1/plugins/org.fuzzypeanut.documents';
const browser = await chromium.launch({executablePath:process.env.PLAYWRIGHT_CHROMIUM,
  args:['--no-sandbox',`--host-resolver-rules=MAP fp-app.localhost:${port} ${address}`]});
const mode = process.argv[2] ?? 'run';
const account = index => readFile('/state/' + index + '.json','utf8').then(JSON.parse);

async function session(index) {
  const state = '/state/session-' + index + '.json';
  const context = await browser.newContext({ignoreHTTPSErrors:true,
    ...(mode==='login' ? {} : {storageState:state})});
  const page = await context.newPage();
  await page.goto(origin);
  if (mode==='login') {
    const {login,password,code} = await account(index);
    const status = await page.evaluate(async data => (await fetch('/api/v1/auth/local/recover',{
      method:'POST', headers:{'Content-Type':'application/json'},body:JSON.stringify(data),
    })).status, {login,password,code});
    assert.equal(status,200);
    await writeFile(state,JSON.stringify(await context.storageState()),{mode:0o600});
  }
  return page;
}

async function fetchRoute(page, path, method='GET', body, revision, organization=org) {
  return page.evaluate(async ({url,method,body,revision,organization}) => {
    const headers = {'X-FP-Organization':organization};
    if (method!=='GET') headers['Idempotency-Key']=crypto.randomUUID();
    if (body!==undefined) headers['Content-Type']='application/json';
    if (revision!==undefined) headers['If-Match']='"'+revision+'"';
    const result = await fetch(url,{method,headers,body:body===undefined ? undefined : JSON.stringify(body)});
    return {status:result.status, data:await result.json().catch(()=>null)};
  },{url:api+path,method,body,revision,organization});
}

async function eventually(read, assertion) {
  for (let attempt=0; attempt<80; attempt++) {
    const value = await read();
    if (assertion(value)) return value;
    await new Promise(resolve=>setTimeout(resolve,125));
  }
  throw new Error('Timed out waiting for persisted result');
}

function payload(title,text='') {
  return {title,content:{type:'doc',content:[{type:'paragraph',...(text ? {content:[{type:'text',text}]} : {})}]}};
}
const at = id=>'/documents?id='+id;
const records = (page,id)=>fetchRoute(page,at(id));

try {
  if (mode==='login') {
    for (let index=0;index<3;index++) await session(index);
  } else if (mode==='persisted') {
    const owner=await session(0);
    const witness=JSON.parse(await readFile('/state/review-witness.json','utf8'));
    await owner.goto(route+'/document/'+witness.id);
    await owner.locator('.fp-editor').getByText('Initial review wording').waitFor();
    const threads = await fetchRoute(owner,'/comments/'+witness.id);
    assert.equal(threads.status,200);
    assert.equal(threads.data.items[0].thread.replies[0].body,'Owner acknowledgment');
    assert.ok(threads.data.items[0].thread.resolved);
    const history=await fetchRoute(owner,at(witness.id)+'&history=true');
    assert.ok(history.data.items.length>=3);
    console.log('PASS restored content, revision history and resolved discussion survive workload replacement');
  } else {
    const owner=await session(0);
    const peer=await session(1);
    const stranger=await session(2);
    const peerAccount=await account(1);
    const heading=owner.getByRole('heading',{name:'Documents',exact:true});
    const retainedId='10000000-0000-4000-8000-000000000001';
    const before = await fetchRoute(owner,'/library?search=Untitled+document');
    assert.equal(before.status,200,'Authenticated document library response');
    const initial = before.data.items.length;
    await owner.goto(route);
    await heading.waitFor();
    assert.equal((await fetchRoute(owner,'/library?search=Untitled+document')).data.items.length,initial,'Opening library does not create a document');
    await owner.getByRole('searchbox').fill('Retained migration document');
    await owner.getByRole('link',{name:/Retained migration document/}).click();
    await owner.locator('.fp-editor').getByText('Earlier saved text').waitFor();
    const retainedHistory=await fetchRoute(owner,at(retainedId)+'&history=true');
    assert.equal(retainedHistory.data.items.length,2);
    await owner.getByRole('button',{name:'Return to Documents'}).click();
    await heading.waitFor();
    const suffix = randomBytes(4).toString('hex');
    const book = 'Pagination ' + suffix;
    const witness = 'Documents review witness ' + suffix;
    const renamed = 'Renamed review witness ' + suffix;
    for (let index=1;index<=26;index++) {
      const response=await fetchRoute(owner,'/documents','POST',payload(book+' witness '+String(index).padStart(2,'0')));
      assert.equal(response.status,201);
    }
    await owner.reload();
    await owner.getByRole('combobox',{name:'Sort by'}).selectOption('name');
    await owner.getByRole('searchbox').fill(book);
    const firstEntry=owner.getByRole('link',{name:new RegExp(book+' witness 01')});
    const finalEntry=owner.getByRole('link',{name:new RegExp(book+' witness 26')});
    await firstEntry.waitFor();
    assert.equal(await finalEntry.count(),0);
    await owner.getByRole('button',{name:'Next',exact:true}).click();
    await owner.getByText('Page 2',{exact:true}).waitFor();
    await finalEntry.waitFor();
    assert.equal(await firstEntry.count(),0);
    await owner.getByRole('button',{name:'Previous',exact:true}).click();
    await firstEntry.waitFor();
    await owner.getByRole('button',{name:'Grid view'}).click();
    assert.equal(await owner.getByRole('button',{name:'Grid view'}).getAttribute('aria-pressed'),'true');
    await owner.getByRole('button',{name:'List view'}).click();
    await owner.getByRole('combobox',{name:'Sort by'}).selectOption('name');
    await owner.getByRole('searchbox').fill(book+' witness 26');
    await owner.getByRole('link',{name:new RegExp(book+' witness 26')}).waitFor();
    assert.equal(await owner.getByRole('link',{name:new RegExp(book+' witness 25')}).count(),0);
    await owner.getByRole('button',{name:'New document'}).click();
    await owner.waitForURL(/\/document\/[a-f0-9-]+$/);
    const id=owner.url().split('/').at(-1);
    await owner.locator('#fp-title-input').waitFor();
    await owner.locator('.fp-loading').waitFor({state:'hidden'});
    await owner.locator('#fp-title-input').fill(witness);
    await owner.locator('#fp-title-input').press('Enter');
    await owner.locator('.fp-editor').click();
    await owner.keyboard.type('Initial review wording');
    await eventually(()=>records(owner,id), value=>value.data?.title===witness &&
      JSON.stringify(value.data.content).includes('Initial review wording'));

    const openShare = () => owner.getByRole('button',{name:'Share',exact:true}).click();
    const closeShare = () => owner.getByRole('button',{name:'Done',exact:true}).click();
    const manageRole = () => owner.getByRole('combobox',{name:'Permission for '+peerAccount.actor});
    await openShare();
    await owner.getByLabel('Platform account ID').fill(peerAccount.actor);
    await owner.getByRole('button',{name:'Grant access'}).click();
    await manageRole().waitFor();
    await closeShare();
    await peer.goto(route);
    await peer.getByRole('tab',{name:'Shared with me',exact:true}).click();
    await peer.getByRole('link',{name:new RegExp(witness)}).click();
    await peer.locator('.fp-editor').getByText('Initial review wording').waitFor();
    assert.equal((await records(peer,id)).data.role,'viewer');
    assert.equal((await fetchRoute(peer,at(id)+'&history=true')).status,403);
    assert.equal((await fetchRoute(peer,'/sharing/'+id)).status,403);
    assert.equal((await fetchRoute(peer,'/sharing/'+id,'PUT',{recipient:(await account(2)).actor,role:'editor'})).status,404);
    assert.equal((await fetchRoute(peer,'/stars/'+id,'PUT')).data.starred,true);
    assert.equal((await fetchRoute(peer,'/library?view=starred&search='+encodeURIComponent(witness))).data.items.length,1);
    assert.equal((await fetchRoute(peer,at(id),'PUT',payload('Denied'),2)).status,403);
    assert.equal((await records(stranger,id)).status,404);
    assert.equal((await fetchRoute(peer,at(id),'GET',undefined,undefined,'owner-development')).status,403);

    await openShare();
    await manageRole().selectOption('commenter');
    await eventually(()=>records(peer,id), value=>value.data?.role==='commenter');
    await closeShare();
    await peer.reload();
    await peer.locator('.fp-editor').getByText('Initial review wording').waitFor();
    await peer.locator('.fp-editor p').filter({hasText:'Initial review wording'}).click();
    await peer.keyboard.press('Home');
    await peer.keyboard.press('Shift+End');
    await peer.getByRole('button',{name:'Add comment',exact:true}).click();
    await peer.getByRole('textbox',{name:'New comment'}).first().fill('Please review this wording');
    await peer.getByRole('button',{name:'Comment',exact:true}).first().click();
    const threadResult=await eventually(()=>fetchRoute(peer,'/comments/'+id), response=>response.data?.items.length===1);
    const thread=threadResult.data.items[0].thread;
    assert.equal(thread.authorId,peerAccount.actor);
    assert.ok(thread.quote && 'Initial review wording'.includes(thread.quote));
    assert.ok(thread.anchor.to > thread.anchor.from);
    await peer.locator('.fp-editor [data-thread]').filter({hasText:thread.quote}).first().waitFor();
    assert.equal((await fetchRoute(peer,at(id),'PUT',payload('Still denied'),2)).status,403);

    await owner.reload();
    await owner.locator('.fp-editor').getByText('Initial review wording').waitFor();
    await owner.getByRole('button',{name:/All comments/}).click();
    const discussion=owner.locator('.fp-side-panel');
    await discussion.getByText('Please review this wording').click();
    await discussion.getByRole('textbox',{name:'Reply'}).fill('Owner acknowledgment');
    await discussion.getByRole('button',{name:'Reply',exact:true}).click();
    await discussion.getByText('Owner acknowledgment').waitFor();
    await discussion.getByRole('button',{name:'Resolve comment'}).click();
    await eventually(()=>fetchRoute(owner,'/comments/'+id), result=>result.data?.items[0]?.thread.resolved===true);

    await openShare();
    await manageRole().selectOption('editor');
    const ready=await eventually(()=>records(peer,id), value=>value.data?.role==='editor');
    await closeShare();
    const edit=await fetchRoute(peer,at(id),'PUT',payload(witness,'Updated by the editor'),ready.data.revision);
    assert.equal(edit.status,200);
    assert.equal((await fetchRoute(peer,at(id),'DELETE',undefined,edit.data.revision)).status,403);
    await owner.reload();
    await owner.locator('.fp-editor').getByText('Updated by the editor').waitFor();
    await owner.getByRole('button',{name:'Version history',exact:true}).click();
    await owner.locator('.fp-side-panel button.rev-main').nth(1).click();
    await owner.getByRole('button',{name:'Restore this version',exact:true}).click();
    const restored=await eventually(()=>records(owner,id), value=>value.data?.revision>edit.data.revision);
    assert.match(JSON.stringify(restored.data.content),/Initial review wording/);

    await openShare();
    await owner.getByRole('button',{name:'Revoke access'}).click();
    await eventually(()=>records(peer,id), value=>value.status===404);
    await closeShare();
    assert.equal((await fetchRoute(peer,'/comments/'+id)).status,404);
    assert.equal((await fetchRoute(peer,at(id)+'&history=true')).status,404);
    assert.equal((await fetchRoute(peer,'/library?view=starred&search='+encodeURIComponent(witness))).data.items.length,0);
    await peer.goto(route);
    await peer.getByRole('tab',{name:'Shared with me',exact:true}).click();
    await peer.getByRole('searchbox').fill(witness);
    await peer.getByRole('heading',{name:'No matching documents'}).waitFor();
    await owner.getByRole('button',{name:'Return to Documents'}).click();
    await owner.getByRole('button',{name:'Star '+witness,exact:true}).click();
    await owner.getByRole('tab',{name:'Starred',exact:true}).click();
    await owner.getByRole('link',{name:new RegExp(witness)}).waitFor();
    await owner.getByRole('button',{name:'Actions for '+witness}).click();
    await owner.getByRole('menuitem',{name:'Rename',exact:true}).click();
    await owner.getByLabel('Document name').fill(renamed);
    await owner.getByRole('button',{name:'Save name',exact:true}).click();
    await owner.getByRole('link',{name:new RegExp(renamed)}).waitFor();
    await owner.getByRole('button',{name:'Actions for '+renamed}).click();
    await owner.getByRole('menuitem',{name:'Duplicate',exact:true}).click();
    await owner.waitForURL(/\/document\/[a-f0-9-]+$/);
    assert.notEqual(owner.url().split('/').at(-1),id);
    await owner.locator('.fp-editor').getByText('Initial review wording').waitFor();
    await owner.getByRole('button',{name:'Return to Documents'}).click();
    await owner.getByRole('searchbox').fill('Copy of '+renamed);
    await owner.getByRole('button',{name:'Actions for Copy of '+renamed}).click();
    await owner.getByRole('menuitem',{name:'Delete',exact:true}).click();
    await owner.getByRole('dialog',{name:'Delete document?'}).getByRole('button',{name:'Delete',exact:true}).click();
    await owner.getByText('Document deleted.',{exact:true}).waitFor();
    await writeFile('/state/review-witness.json',JSON.stringify({id}),{mode:0o600});
    console.log('PASS signed library, retained migration data, keyset browsing, CRUD, stars, sharing roles, anchored discussion, restoration and revocation');
  }
} finally { await browser.close(); }
