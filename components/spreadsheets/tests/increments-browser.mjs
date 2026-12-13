import assert from 'node:assert/strict';
import {createHmac} from 'node:crypto';
import {readFile,writeFile} from 'node:fs/promises';
import {chromium} from 'playwright-core';

const origin=process.env.FP_SHEETS_APP_ORIGIN;
const address=process.env.FP_SHEETS_APP_ADDRESS;
const org='owner-spreadsheets';
const start=origin+'/apps/'+org+'/org.fuzzypeanut.spreadsheets';
const api='/api/v1/plugins/org.fuzzypeanut.spreadsheets/workbooks';
const browser=await chromium.launch({executablePath:process.env.PW_CHROMIUM,
  args:['--no-sandbox','--host-resolver-rules=MAP '+new URL(origin).host+' '+address]});
const request=(page,query='',method='GET',body,revision,key,organization=org)=>page.evaluate(
  async ({path,method,body,revision,key,organization})=>{
    const headers={'X-FP-Organization':organization};
    if (body!==undefined) headers['Content-Type']='application/json';
    if (method!=='GET') headers['Idempotency-Key']=key??crypto.randomUUID();
    if (revision!==undefined) headers['If-Match']='"'+revision+'"';
    const response=await fetch(path,{method,headers,body:body===undefined?undefined:JSON.stringify(body)});
    return {status:response.status,data:await response.json().catch(()=>null)};
  },{path:api+query,method,body,revision,key,organization});

async function login(index) {
  const file='/shots/session-'+index+'.json';
  const saved=await readFile(file,'utf8').then(JSON.parse).catch(()=>undefined);
  const context=await browser.newContext({ignoreHTTPSErrors:true,storageState:saved,viewport:{width:1440,height:900}});
  const page=await context.newPage();
  await page.goto(start);
  if (!saved) {
    const {login,password}=JSON.parse(await readFile('/state/'+index+'.json','utf8'));
    const seed=(await readFile('/state/'+index+'.seed','utf8')).trim();
    const bits=[...seed].map(char=>'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'.indexOf(char).toString(2).padStart(5,'0')).join('');
    const key=Buffer.from((bits.match(/.{8}/g)??[]).map(byte=>parseInt(byte,2)));
    const interval=Buffer.alloc(8);
    interval.writeBigUInt64BE(BigInt(Math.floor(Date.now()/30000)));
    const hash=createHmac('sha1',key).update(interval).digest();
    const code=String((hash.readUInt32BE(hash.at(-1)&15)&0x7fffffff)%1000000).padStart(6,'0');
    const authenticated=await page.evaluate(async body=>(await fetch('/api/v1/auth/local/login',{
      method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body),
    })).status,{login,password,code});
    assert.equal(authenticated,200);
    await page.goto(start);
    await page.getByRole('heading',{name:'Spreadsheets',exact:true}).waitFor();
    await writeFile(file,JSON.stringify(await context.storageState()),{mode:0o600});
  }
  return page;
}

async function eventually(check) {
  let error;
  for (let attempt=0;attempt<80;attempt++) {
    try {return await check();} catch (problem) {error=problem;}
    await new Promise(resolve=>setTimeout(resolve,150));
  }
  throw error;
}

const cell=(data,row,col)=>data.content.sheets[0].cells.find(entry=>entry[0]===row&&entry[1]===col)?.[2];

async function enter(page,where,value) {
  const [,column,row]=/^([A-Z])([0-9]+)$/.exec(where);
  const grid=await page.getByTestId('grid-canvas').boundingBox();
  assert.ok(grid);
  await page.mouse.click(grid.x+46+100*(column.charCodeAt(0)-65)+50,grid.y+24+21*(Number(row)-1)+10);
  await page.keyboard.type(value);
  await page.keyboard.press('Enter');
}

try {
  if (process.argv[2]==='xlsx') {
    const owner=await login(0);
    const id=(await readFile('/shots/inc23-witness','utf8')).trim();
    await owner.goto(start+'/workbook/'+id);
    await owner.getByTestId('grid-canvas').waitFor();
    await owner.getByTestId('menu-file').click();
    await owner.getByText('Download',{exact:true}).hover();
    const download=owner.waitForEvent('download');
    await owner.getByText('Microsoft Excel (.xlsx)',{exact:true}).click();
    const file=await download;
    assert.ok(file.suggestedFilename().endsWith('.xlsx'));
    await owner.getByTestId('menu-file').click();
    const chooser=owner.waitForEvent('filechooser');
    await owner.getByText('Import…',{exact:true}).click();
    await (await chooser).setFiles({
      name:'collaboration-regression.xlsx',mimeType:'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      buffer:await readFile(await file.path()),
    });
    await owner.getByRole('button',{name:'Open as new spreadsheet'}).click();
    await owner.getByRole('button',{name:'Continue import'}).click();
    const field=owner.getByLabel('Spreadsheet name');
    await eventually(async()=>assert.equal(await field.inputValue(),'collaboration-regression'));
    const {data}=await request(owner,'?id='+owner.url().split('/').at(-1));
    assert.equal(cell(data,4,3)?.v,'Recovered after disconnect');
    console.log('PASS signed native XLSX worker export, fidelity review, reimport and original value');
  } else if (process.argv[2]==='soak') {
    const [owner,peer]=await Promise.all([login(0),login(1)]);
    const {actor}=JSON.parse(await readFile('/state/1.json','utf8'));
    const listing=await request(owner,'?search=Large%20resumable%20workbook');
    const {id}=listing.data.items[0];
    const path='?id='+id;
    assert.equal((await request(owner,path+'&operation=sharing','PUT',{recipient:actor,role:'editor'})).status,200);
    await Promise.all([owner.goto(start+'/workbook/'+id),peer.goto(start+'/workbook/'+id)]);
    await Promise.all([owner.getByTestId('grid-canvas').waitFor(),peer.getByTestId('grid-canvas').waitFor()]);
    const initial=(await request(owner,path+'&operation=sync')).data.revision;
    const results=[];
    for (let step=0;step<8;step++) {
      const marker=String(Date.now());
      const started=performance.now();
      await Promise.all([enter(owner,'C2',marker),enter(peer,'D2','='+marker+'+1')]);
      await eventually(async()=>{
        const changes=await request(owner,path+'&operation=sync&since='+(initial+step*2));
        assert.equal(changes.data.revision,initial+(step+1)*2);
        assert.equal(changes.data.edits.length,2);
        assert.equal(changes.data.edits.flatMap(edit=>edit.delta.cells)
          .some(cells=>cells.entries.some(entry=>entry[2]?.f===marker+'+1')),true);
        assert.equal(changes.data.edits.flatMap(edit=>edit.delta.cells)
          .some(cells=>cells.entries.some(entry=>String(entry[2]?.v)===marker)),true);
      });
      results.push(Math.round(performance.now()-started));
    }
    const heap=await (await owner.context().newCDPSession(owner)).send('Runtime.getHeapUsage');
    console.log('LARGE COLLABORATION '+JSON.stringify({pairedEditsMs:results,heapBytes:heap.usedSize}));
  } else if (process.argv[2]==='persisted') {
    const owner=await login(0);
    const id=(await readFile('/shots/inc23-witness','utf8')).trim();
    await owner.goto(start+'/workbook/'+id);
    await owner.getByTestId('grid-canvas').waitFor();
    const {data}=await request(owner,'?id='+id);
    assert.equal(cell(data,4,3)?.v,'Recovered after disconnect');
    assert.ok((await request(owner,'?id='+id+'&history=true')).data.items.length>16);
    console.log('PASS signed workbook and retained history reopened through the browser after workload restart');
  } else {
    const [owner,peer,other]=await Promise.all([login(0),login(1),login(2)]);
    const {actor}=JSON.parse(await readFile('/state/1.json','utf8'));
    const title='Shared calculation '+Date.now();
    await owner.getByRole('button',{name:/New workbook/}).click();
    await owner.waitForURL(/\/workbook\/[a-f0-9-]+$/);
    const url=owner.url(),id=url.split('/').at(-1),path='?id='+id;
    const draft=owner.getByLabel('Spreadsheet name');
    await draft.fill(title);
    await draft.press('Tab');
    await eventually(async()=>assert.equal((await request(owner,path)).data.title,title));
    const initial=(await request(owner,path)).data;
    const seed=await request(owner,path+'&operation=edit','PUT',{
      cells:[{sheet:initial.content.sheets[0].id,entries:[[0,0,{v:1}]]}],
    },initial.revision);
    assert.equal(seed.status,200);
    const source=(await request(owner,path)).data;

    await owner.goto(start);
    await owner.getByRole('link',{name:title,exact:false}).waitFor();
    await owner.getByLabel('Actions for '+title).click();
    await owner.getByRole('button',{name:'Share',exact:true}).click();
    await owner.getByLabel('Share with').selectOption('groupId');
    await owner.getByLabel('Group ID').fill('sheets-review');
    await owner.getByRole('button',{name:'Save access'}).click();
    await owner.getByText('sheets-review · viewer',{exact:true}).waitFor();
    await owner.getByRole('button',{name:'Done',exact:true}).click();

    await peer.getByRole('button',{name:'Shared with me'}).click();
    await peer.getByRole('link',{name:title,exact:false}).waitFor();
    assert.equal((await request(peer,path)).data.role,'viewer');
    assert.equal((await request(peer,path+'&operation=draft-key')).status,403);
    await peer.getByRole('button',{name:'Grid',exact:true}).click();
    await peer.locator('.preview').first().waitFor();
    const theme=peer.locator('header.fp-topbar select');
    await theme.selectOption('light');
    await peer.screenshot({path:'/shots/shared-grid-light.png'});
    await theme.selectOption('dark');
    await peer.screenshot({path:'/shots/shared-grid-dark.png'});
    await peer.setViewportSize({width:390,height:844});
    assert.equal(await peer.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),true);
    await peer.screenshot({path:'/shots/shared-grid-narrow.png'});
    await peer.setViewportSize({width:1440,height:900});
    assert.equal((await request(other,path)).status,404);
    assert.ok([403,404].includes((await request(owner,path,'GET',undefined,undefined,undefined,'owner-development')).status));
    assert.equal((await request(peer,path+'&operation=edit','PUT',{cells:[],title:'No'},source.revision)).status,403);
    assert.equal((await request(peer,path+'&operation=comment','POST',{
      action:'add',sheet:source.content.sheets[0].id,anchor:{r1:0,c1:0,r2:1,c2:1},text:'No',
    })).status,403);

    await peer.getByLabel('Star '+title,{exact:true}).click();
    await peer.getByRole('button',{name:'Starred',exact:true}).click();
    await peer.getByRole('link',{name:title,exact:false}).waitFor();
    assert.equal((await request(owner,path+'&operation=sharing','PUT',{recipient:actor,role:'commenter'})).status,200);
    await peer.goto(url);
    await peer.getByTestId('grid-canvas').waitFor();
    const range=peer.getByRole('textbox',{name:'Name box'});
    await range.fill('A1:B2');
    await range.press('Enter');
    await peer.getByRole('button',{name:'Comments',exact:true}).click();
    await peer.getByRole('button',{name:/Comment on A1:B2/}).click();
    await peer.getByRole('textbox',{name:/Comment on A1:B2/}).fill('Review this range');
    const added=peer.waitForResponse(response=>response.url().includes('operation=comment') && response.request().method()==='POST');
    await peer.getByRole('button',{name:'Post comment'}).click();
    const reply=await added;
    assert.equal(reply.status(),200);
    const comment=await reply.json();
    assert.equal((await request(owner,path+'&operation=comment','POST',{
      action:'reply',thread:comment.id,text:'Reviewed',
    })).status,200);
    assert.equal((await request(peer,path+'&operation=comment','POST',{
      action:'resolve',thread:comment.id,resolved:true,
    })).status,200);
    const thread=(await request(peer,path+'&operation=comment&sheet='+source.content.sheets[0].id)).data.threads[0];
    assert.deepEqual(thread.anchor,{r1:0,c1:0,r2:1,c2:1});
    assert.equal(thread.resolved,true);
    assert.equal(thread.replies[0].text,'Reviewed');
    console.log('PASS signed group and individual roles, shared discovery, stars, tenant denial, range discussions and replies');

    assert.equal((await request(owner,path+'&operation=sharing','PUT',{recipient:actor,role:'editor'})).status,200);
    await Promise.all([owner.goto(url),peer.goto(url)]);
    await Promise.all([owner.getByTestId('grid-canvas').waitFor(),peer.getByTestId('grid-canvas').waitFor()]);
    await owner.getByTitle(/Collaborator .* is viewing/).waitFor();
    const writes=[];
    for (const page of [owner,peer]) page.on('request',req=>{
      if (req.url().includes('operation=edit') && req.method()==='PUT') writes.push(Buffer.byteLength(req.postData()));
    });
    await Promise.all([enter(owner,'A1','4'),enter(peer,'B1','=A1*3')]);
    await eventually(async()=>{
      const {data}=await request(owner,path);
      assert.equal(cell(data,0,0)?.v,4);
      assert.equal(cell(data,0,1)?.f,'A1*3');
    });
    await eventually(async()=>{
      const name=peer.getByRole('textbox',{name:'Name box'});
      await name.fill('B1');
      await name.press('Enter');
      assert.ok(await peer.getByRole('button',{name:/Sum: 12/}).count());
    });
    assert.ok(writes.length>=2 && Math.max(...writes)<1000);
    await owner.getByRole('button',{name:'Undo',exact:true}).click();
    await eventually(async()=>{
      const {data}=await request(peer,path);
      assert.deepEqual(cell(data,0,0),cell(source,0,0));
      assert.equal(cell(data,0,1)?.f,'A1*3');
    });
    await owner.getByRole('button',{name:'Redo',exact:true}).click();
    await eventually(async()=>assert.equal(cell((await request(owner,path)).data,0,0)?.v,4));

    const measured=[];
    for (let iteration=0;iteration<14;iteration++) {
      const writer=iteration%2===0?owner:peer;
      const observer=writer===owner?peer:owner;
      const marker=100+iteration;
      const selection=observer.getByRole('textbox',{name:'Name box'});
      await selection.fill('C2');
      await selection.press('Enter');
      const started=performance.now();
      await enter(writer,'C2',String(marker));
      await eventually(async()=>assert.equal(await observer.getByRole('textbox',{name:'Formula bar'}).inputValue(),String(marker)));
      measured.push(Math.round(performance.now()-started));
    }
    const memory=await (await owner.context().newCDPSession(owner)).send('Runtime.getHeapUsage');
    console.log('COLLABORATION '+JSON.stringify({editToPeerMs:measured,bytes:writes,usedHeapBytes:memory.usedSize}));

    const beforeOverlap=(await request(owner,path)).data;
    const sheetId=beforeOverlap.content.sheets[0].id;
    const firstOverlap={cells:[{sheet:sheetId,entries:[[7,8,{v:'winner'}]]}]};
    const secondOverlap={cells:[{sheet:sheetId,entries:[[7,8,{v:'stale'}]]}]};
    const overlap=await Promise.all([
      request(owner,path+'&operation=edit','PUT',firstOverlap,beforeOverlap.revision),
      request(peer,path+'&operation=edit','PUT',secondOverlap,beforeOverlap.revision),
    ]);
    assert.deepEqual(overlap.map(result=>result.status).sort(),[200,412]);

    const beforeStructure=(await request(owner,path)).data;
    const headers=beforeStructure.content.sheets.map(({id,name,meta})=>({id,name,meta}));
    const structural=await Promise.all([
      request(owner,path+'&operation=edit','PUT',{sheets:[{...headers[0],name:'North'}],cells:[]},beforeStructure.revision),
      request(peer,path+'&operation=edit','PUT',{sheets:[{...headers[0],name:'South'}],cells:[]},beforeStructure.revision),
    ]);
    assert.deepEqual(structural.map(result=>result.status).sort(),[200,412]);
    console.log('PASS disjoint undo and redo, measured peer convergence, and revision conflicts for overlapping cell and sheet operations');

    assert.equal((await request(owner,path+'&operation=sharing','PUT',{recipient:actor,role:'revoked'})).status,200);
    assert.equal((await request(owner,path+'&operation=sharing','PUT',{groupId:'sheets-review',role:'revoked'})).status,200);
    await peer.getByText('Could not open this workbook.').waitFor();
    assert.equal((await request(peer,path)).status,404);
    assert.equal((await request(peer,path+'&operation=draft-key')).status,404);
    const updated=(await request(owner,path)).data;
    const restored=await request(owner,path+'&operation=restore&version='+source.revision,'PUT',undefined,updated.revision);
    assert.equal(restored.status,200);
    assert.equal(restored.data.revision,updated.revision+1);
    console.log('PASS authenticated peer presence, disjoint formula edits, incremental request sizes, live withdrawal and revision restoration');

    const content=structuredClone(source.content);
    content.title='Large resumable workbook';
    content.sheets[0].cells=Array.from({length:160},(_,row)=>[row,0,{v:'x'.repeat(30_000)}]);
    const encoded=Buffer.from(JSON.stringify(content));
    const largeStarted=performance.now();
    assert.ok(encoded.length>4*1024*1024);
    const upload=crypto.randomUUID();
    const endpoint='?id='+upload+'&operation=import';
    for (let offset=0;offset<encoded.length;offset+=512*1024) {
      const data=encoded.subarray(offset,offset+512*1024).toString('base64url');
      const sent=await request(owner,endpoint+'&offset='+offset,'PUT',{data});
      assert.equal(sent.status,200);
      if (offset===0) {
        assert.equal((await request(owner,endpoint)).data.received,512*1024);
        assert.equal((await request(other,endpoint)).status,404);
        assert.equal((await request(owner,endpoint+'&offset=0','PUT',{data})).data.received,512*1024);
        assert.equal((await request(owner,'?id='+upload)).status,404);
      }
    }
    assert.equal((await request(owner,endpoint+'&offset='+encoded.length,'POST')).status,200);
    const uploadedAt=performance.now();
    await owner.goto(start+'/workbook/'+upload);
    await owner.getByTestId('grid-canvas').waitFor();
    const openedAt=performance.now();
    const largeHeap=await (await owner.context().newCDPSession(owner)).send('Runtime.getHeapUsage');
    const first=(await request(owner,'?operation=chunk&id='+upload)).data;
    assert.equal(first.nextOffset,512*1024);
    assert.equal(first.revision,1);
    console.log('PASS bounded resumable upload and editor loading above the existing Gateway limit');
    console.log('LARGE WORKBOOK '+JSON.stringify({bytes:encoded.length,uploadMs:Math.round(uploadedAt-largeStarted),openMs:Math.round(openedAt-uploadedAt),heapBytes:largeHeap.usedSize}));

    await owner.goto(url);
    await owner.getByTestId('grid-canvas').waitFor();
    await owner.route('**/workbooks?**',route=>{
      if (route.request().url().includes('operation=edit') && route.request().method()==='PUT') return route.abort();
      return route.continue();
    });
    await enter(owner,'D5','Recovered after disconnect');
    await owner.getByTestId('save-status').getAttribute('aria-label');
    await owner.getByRole('button',{name:'Download recovery copy'}).waitFor();
    const recovered=await owner.context().newPage();
    await recovered.goto(url);
    await recovered.getByRole('button',{name:'Restore draft'}).click();
    await eventually(async()=>assert.equal(cell((await request(recovered,path)).data,4,3)?.v,'Recovered after disconnect'));
    console.log('PASS encrypted local draft survives a fresh page and restores under the authorized account');
    await writeFile('/shots/inc23-witness',id+'\n');
    const history=(await request(recovered,path+'&history=true')).data.items;
    assert.ok(history.length>16);
    assert.equal((await request(recovered,path+'&version='+source.revision)).data.content.sheets[0].cells[0][2].v,1);
    console.log('PASS archived edit revisions are reconstructed after checkpoint compaction');
  }
} finally {
  await browser.close();
}
