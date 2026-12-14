import assert from 'node:assert/strict';
import {createHmac} from 'node:crypto';
import {readFile,writeFile} from 'node:fs/promises';
import {chromium} from 'playwright-core';
const origin=process.env.FP_SHEETS_APP_ORIGIN ?? 'https://fp-app.localhost:35443';
const address=new URL(origin).host;
const org='owner-spreadsheets';
const title='Budget witness '+Date.now();
const revised=title+' revised';
const start=origin+'/apps/'+org+'/org.fuzzypeanut.spreadsheets';
const api='/api/v1/plugins/org.fuzzypeanut.spreadsheets/workbooks';
const browser=await chromium.launch({executablePath:process.env.PW_CHROMIUM,args:['--no-sandbox','--host-resolver-rules=MAP '+address+' '+process.env.FP_SHEETS_APP_ADDRESS]});
const request=(page,path='',method='GET',body,revision,key,organization=org)=>page.evaluate(async ({uri,method,body,revision,key,organization})=>{
  const headers={'X-FP-Organization':organization};
  if (body!==undefined) headers['Content-Type']='application/json';
  if (method!=='GET') headers['Idempotency-Key']=key??crypto.randomUUID();
  if (revision!==undefined) headers['If-Match']=`"${revision}"`;
  const resp=await fetch(uri,{method,headers,body:body===undefined?undefined:JSON.stringify(body)});
  return {status:resp.status,data:await resp.json().catch(()=>null)};
},{uri:api+path,method,body,revision,key,organization});
async function session(index){
  const context=await browser.newContext({ignoreHTTPSErrors:true,viewport:{width:1440,height:900},acceptDownloads:true});
  const page=await context.newPage();
  page.setDefaultTimeout(12000);
  page.on('pageerror',e=>console.log('PAGE ERROR',e.message));
  page.on('console',entry=>{if (entry.type()==='warning'||entry.type()==='error') console.log('BROWSER',entry.text());});
  page.on('response',r=>{if(r.url().includes('workbooks') || r.url().includes('/api/v1/ui/')) if(r.request().method()!=='GET' || r.url().includes('/api/v1/ui/')) console.log(r.request().method(),r.status(),new URL(r.url()).pathname);});
  await page.goto(origin);
  const {login,password}=JSON.parse(await readFile('/state/'+index+'.json','utf8'));
  const encoded=(await readFile('/state/'+index+'.seed','utf8')).trim();
  const bits=[...encoded].map(char=>'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'.indexOf(char).toString(2).padStart(5,'0')).join('');
  const key=Buffer.from((bits.match(/.{8}/g)??[]).map(byte=>parseInt(byte,2)));
  const interval=Buffer.alloc(8);
  interval.writeBigUInt64BE(BigInt(Math.floor(Date.now()/30000)));
  const hash=createHmac('sha1',key).update(interval).digest();
  const code=String((hash.readUInt32BE(hash.at(-1)&15)&0x7fffffff)%1000000).padStart(6,'0');
  assert.equal(await page.evaluate(async body=>(await fetch('/api/v1/auth/local/login',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)})).status,{login,password,code}),200);
  return page;
}
async function create(page,title) {
  await page.getByRole('button',{name:/New workbook/}).click();
  await page.waitForURL(/\/workbook\/[a-f0-9-]+$/);
  await page.getByTestId('grid-canvas').waitFor();
  const titleField=page.getByLabel('Spreadsheet name');
  await titleField.fill(title);
  await titleField.press('Enter');
  const id=page.url().split('/').at(-1);
  await eventually(async ()=>(await request(page,'?id='+id)).data?.title,title);
  return id;
}
async function eventually(read,expected) {
  for(let attempt=0;attempt<100;attempt++) {
    try { if(await read()===expected) return; } catch { /* Browser or Gateway may be changing routes. */ }
    await new Promise(resolve=>setTimeout(resolve,120));
  }
  throw new Error('Timed out waiting for '+expected);
}
try {
  if (process.argv[2]==='persisted') {
    const context=await browser.newContext({ignoreHTTPSErrors:true,storageState:'/shots/persisted-session.json'});
    const page=await context.newPage();
    const id=(await readFile('/shots/workbook-witness','utf8')).trim();
    await page.goto(start+'/workbook/'+id);
    await page.getByTestId('grid-canvas').waitFor();
    const workbook=await request(page,'?id='+id);
    assert.equal(workbook.status,200);
    assert.equal(workbook.data.content.sheets[0].cells[0][2].f,'ROUNDUP(1.0000000001,0)');
    assert.ok((await request(page,'?id='+id+'&history=true')).data.items.length>=4);
    console.log('PASS canonical workbook and durable revision history survived workload restart');
  } else if (process.argv[2]==='pagination') {
    const context=await browser.newContext({ignoreHTTPSErrors:true,storageState:'/shots/persisted-session.json'});
    const page=await context.newPage();
    await page.goto(start);
    const id=(await readFile('/shots/workbook-witness','utf8')).trim();
    const content=(await request(page,'?id='+id)).data.content;
    const prefix='Pagination '+Date.now()+' item ';
    for(let index=1;index<=26;index++){
      const add=await request(page,'','POST',{title:prefix+String(index).padStart(2,'0'),content});
      assert.equal(add.status,201);
    }
    // Hold the debounce while sorting and traversing to page two.
    await page.clock.install();
    await page.clock.pauseAt(new Date(Date.now()+1000));
    await page.getByLabel('Search workbooks').fill(prefix);
    await page.getByLabel('Sort by').selectOption('name');
    await page.getByRole('link',{name:new RegExp(prefix+'01')}).waitFor();
    assert.equal(await page.getByRole('link',{name:new RegExp(prefix+'26')}).count(),0);
    await page.getByRole('button',{name:'Next',exact:true}).click();
    await page.getByRole('link',{name:new RegExp(prefix+'26')}).waitFor();
    assert.equal(await page.getByRole('link',{name:new RegExp(prefix+'01')}).count(),0);
    await page.clock.runFor(200);
    assert.equal(await page.getByText('Page 2',{exact:true}).count(),1);
    await page.clock.resume();
    await page.getByRole('button',{name:'Previous',exact:true}).click();
    await page.getByRole('link',{name:new RegExp(prefix+'01')}).waitFor();
    await page.setViewportSize({width:390,height:844});
    assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),true);
    await page.screenshot({path:'/shots/library-narrow.png'});
    console.log('PASS server-side search, name sorting, cursor pagination and narrow library');
  } else if (process.argv[2]==='performance' || process.argv[2]==='save-limit') {
    const context=await browser.newContext({
      ignoreHTTPSErrors:true,storageState:'/shots/persisted-session.json',
      viewport:{width:1440,height:900},acceptDownloads:true
    });
    const page=await context.newPage();
    await page.goto(start);
    const id=(await readFile('/shots/workbook-witness','utf8')).trim();
    const {data:stored}=await request(page,'?id='+id);
    const content=structuredClone(stored.content);
    const sheet=content.sheets[0];
    sheet.cells=[];
    const limit=4*1024*1024;
    if (process.argv[2]==='save-limit') {
      content.title='Snapshot limit fixture';
      // Fill to just below the actual wire limit, in individually valid cells.
      while (Buffer.byteLength(JSON.stringify({title:content.title,content})) < limit-28_000) {
        sheet.cells.push([sheet.cells.length,0,{v:'a'.repeat(27_000)}]);
      }
      sheet.meta.dims.rows=sheet.cells.length+100;
      const originalBytes=Buffer.byteLength(JSON.stringify({title:content.title,content}));
      assert.ok(originalBytes<limit && limit-originalBytes<28_000);
      const opened=await request(page,'','POST',{title:content.title,content});
      assert.equal(opened.status,201);
      const largeId=opened.data.id;
      await page.goto(start+'/workbook/'+largeId);
      const nameBox=page.getByRole('textbox',{name:'Name box'});
      await nameBox.fill('B1');
      await nameBox.press('Enter');
      const formula=page.getByRole('textbox',{name:'Formula bar'});
      const added='b'.repeat(31_000);
      await formula.fill(added);
      await formula.press('Enter');
      await page.getByText('This workbook exceeds the current 4 MiB save limit. Download a recovery copy.',{exact:true}).waitFor();
      assert.equal(await page.getByTestId('save-status').getAttribute('aria-label'),'Could not save');
      const download=page.waitForEvent('download');
      await page.getByRole('button',{name:'Download recovery copy'}).click();
      const recovery=JSON.parse(await readFile(await (await download).path(),'utf8'));
      assert.equal(recovery.sheets[0].cells.find(([r,c])=>r===0 && c===1)[2].v,added);
      assert.ok(Buffer.byteLength(JSON.stringify({title:content.title,content:recovery}))>limit);
      const before=(await request(page,'?id='+largeId)).data;
      assert.equal(before.revision,1);
      assert.deepEqual(before.content,content);
      const oversized=await request(page,'?id='+largeId,'PUT',{title:content.title,content:recovery},1);
      assert.equal(oversized.status,413);
      assert.deepEqual((await request(page,'?id='+largeId)).data,before);
      assert.equal((await request(page,'?id='+largeId+'&history=true')).data.items.length,1);
      console.log('PASS UI reports the 4 MiB limit, recovery preserves whole local edit, Gateway rejects oversize, stored revision stays intact');
    } else {
      content.title='Representative calculated ledger';
      const rows=12_000;
      for(let r=0;r<rows;r++){
        const line=r+1;
        sheet.cells.push([r,0,{v:r+1}],[r,1,{v:12.5}],[r,2,{f:`A${line}*B${line}`}],
          [r,3,{f:`ROUND(C${line}*0.2,2)`}],[r,4,{v:'Entry '+line}]);
      }
      sheet.cells.push([0,5,{f:`SUM(C1:C${rows})`}]);
      sheet.meta.dims.rows=rows+100;
      const payloadBytes=Buffer.byteLength(JSON.stringify({title:content.title,content}));
      const createStart=performance.now();
      const result=await request(page,'','POST',{title:content.title,content});
      const createMs=Math.round(performance.now()-createStart);
      assert.equal(result.status,201);
      const largeId=result.data.id;
      const editor=start+'/workbook/'+largeId;
      const opens=[];
      for(let sample=0;sample<5;sample++){
        const started=performance.now();
        await page.goto(editor);
        await page.getByTestId('grid-canvas').waitFor();
        await page.waitForFunction(()=>{
          const canvas=document.querySelector('[data-testid=grid-canvas]');
          return canvas?.getContext('2d').getImageData(10,35,1,1).data[3]===255;
        });
        opens.push(Math.round(performance.now()-started));
      }

      const edits=[];
      for(let sample=0;sample<5;sample++){
        const nameBox=page.getByRole('textbox',{name:'Name box'});
        await nameBox.fill('A1');
        await nameBox.press('Enter');
        const formula=page.getByRole('textbox',{name:'Formula bar'});
        await formula.fill(String(25+sample));
        const started=performance.now();
        const saved=page.waitForResponse(response=>response.url().includes('/workbooks?id='+largeId) && response.request().method()==='PUT');
        await formula.press('Enter');
        assert.equal((await saved).status(),200);
        edits.push(Math.round(performance.now()-started));
      }
      const final=(await request(page,'?id='+largeId)).data;
      assert.equal(final.revision,6);
      assert.equal(final.content.sheets[0].cells.find(([r,c])=>r===0 && c===0)[2].v,29);
      const nameBox=page.getByRole('textbox',{name:'Name box'});
      await nameBox.fill('F1');
      await nameBox.press('Enter');
      const formulaBar=page.getByRole('textbox',{name:'Formula bar'});
      assert.equal(await formulaBar.inputValue(),`=SUM(C1:C${rows})`);
      await page.getByRole('button',{name:/Sum: 900,?075,?350/}).waitFor();
      const session=await context.newCDPSession(page);
      const heap=await session.send('Runtime.getHeapUsage');
      console.log('PERFORMANCE '+JSON.stringify({rows,cells:sheet.cells.length,formulas:rows*2+1,payloadBytes,createMs,
        openToPaintMs:opens,editToSavedResponseMs:edits,chromiumUsedHeapBytes:heap.usedSize}));
      await page.screenshot({path:'/shots/populated-editor-light.png'});
    }
  } else {
    const owner=await session(0);
    await owner.goto(start);
    await owner.getByRole('heading',{name:'Spreadsheets',exact:true}).waitFor({timeout:30000});
    assert.equal(await owner.evaluate(()=>window.__fpSheets),undefined);
    const id=await create(owner,title);
    const canvas=owner.getByTestId('grid-canvas');
    const bounds=await canvas.boundingBox();
    assert.ok(bounds && bounds.width>400 && bounds.height>200,'editor canvas is visibly sized');
    await eventually(async()=>canvas.evaluate(el=>{const d=el.getContext('2d').getImageData(0,0,8,8).data; return [...d].some((x,i)=>i%4!==3&&x!==0);}),true);
    const formula=owner.getByRole('textbox',{name:'Formula bar'});
    await formula.fill('=ROUNDUP(1.0000000001,0)');
    await formula.press('Enter');
    await eventually(async ()=>(await request(owner,'?id='+id)).data?.content.sheets[0].cells[0]?.[2]?.f,'ROUNDUP(1.0000000001,0)');
    await owner.reload();
    await owner.getByLabel('Spreadsheet name').waitFor();
    assert.equal(await owner.getByLabel('Spreadsheet name').inputValue(),title);
    await owner.getByRole('button',{name:'Version history'}).click();
    await owner.getByText(/Revision 3/).first().waitFor();
    const stored=(await request(owner,'?id='+id)).data;
    assert.equal(stored.title,title);
    assert.equal((await request(owner,'?id='+id+'&history=true')).data.items.length>=3,true);
    assert.equal((await request(owner,'?id='+id,'PUT',{title:stored.title,content:stored.content},stored.revision-1)).status,412);
    assert.equal((await request(owner,'?id='+id,'PUT',{title:stored.title,content:stored.content})).status,428);
    const invalid=structuredClone(stored.content);
    invalid.sheets[0].cells[0][2].s={fill:'url(https://example.invalid/)'};
    assert.equal((await request(owner,'?id='+id,'PUT',{title:stored.title,content:invalid},stored.revision)).status,400);
    const key=crypto.randomUUID();
    const saved=await request(owner,'?id='+id,'PUT',{title:stored.title,content:stored.content},stored.revision,key);
    assert.equal(saved.status,200);
    const replay=await request(owner,'?id='+id,'PUT',{title:stored.title,content:stored.content},stored.revision,key);
    assert.deepEqual(saved,replay);
    assert.equal((await request(owner,'?id='+id,'PUT',{title:'Different',content:stored.content},stored.revision,key)).status,409);
    // The signed entry also serves the XLSX worker, under the same origin and authorization.
    await owner.getByTestId('menu-file').click();
    await owner.getByText('Download',{exact:true}).hover();
    const exported=owner.waitForEvent('download',{timeout:15000});
    await owner.getByText('Microsoft Excel (.xlsx)',{exact:true}).click();
    const excel=await exported;
    assert.ok(excel.suggestedFilename().endsWith('.xlsx'));
    await excel.saveAs('/shots/browser-export.xlsx');

    // The previous successful replay advanced the server revision while the editor retained its old precondition.
    await owner.getByLabel('Spreadsheet name').fill(title+' local conflict');
    await owner.getByLabel('Spreadsheet name').press('Enter');
    const recovery=owner.getByRole('button',{name:'Download recovery copy'});
    await recovery.waitFor();
    const pending=owner.waitForEvent('download');
    await recovery.click();
    const savedCopy=await pending;
    const recoveryDoc=JSON.parse(await readFile(await savedCopy.path(),'utf8'));
    assert.equal(recoveryDoc.title,title+' local conflict');
    await owner.reload();
    await owner.getByLabel('Spreadsheet name').waitFor();
    assert.equal(await owner.getByLabel('Spreadsheet name').inputValue(),title);
    console.log('PASS signed XLSX worker and stale editor recovery');
    const peer=await session(1);
    await peer.goto(start);
    await peer.getByRole('heading',{name:'No workbooks yet'}).waitFor();
    assert.equal((await request(peer,'?id='+id)).status,404);
    assert.ok([403,404].includes((await request(owner,'?id='+id,'GET',undefined,undefined,undefined,'owner-development')).status));
    await owner.getByRole('button',{name:'Return to Spreadsheets'}).click();
    await owner.getByRole('link',{name:new RegExp(title)}).waitFor();
    await owner.getByRole('button',{name:'Grid',exact:true}).click();
    await owner.locator('header.fp-topbar select').selectOption('light');
    await owner.screenshot({path:'/shots/library-light.png'});
    await owner.locator('header.fp-topbar select').selectOption('dark');
    await owner.getByRole('link',{name:new RegExp(title)}).waitFor();
    await owner.screenshot({path:'/shots/library-dark.png'});
    const menu=()=>owner.getByLabel('Actions for '+title,{exact:true});
    await menu().click();
    await owner.getByRole('button',{name:'Rename',exact:true}).click();
    await owner.getByLabel('Workbook name').fill(revised);
    await owner.getByRole('button',{name:'Save name'}).click();
    await owner.getByRole('link',{name:new RegExp('^'+revised)}).waitFor();
    await owner.getByLabel('Actions for '+revised,{exact:true}).click();
    await owner.getByRole('button',{name:'Duplicate',exact:true}).click();
    await owner.waitForURL(/\/workbook\/[a-f0-9-]+$/);
    await owner.getByLabel('Spreadsheet name').waitFor();
    assert.equal(await owner.getByLabel('Spreadsheet name').inputValue(),'Copy of '+revised);
    await owner.getByRole('button',{name:/Sum: 2/}).waitFor();
    await owner.screenshot({path:'/shots/editor-dark.png'});
    await owner.locator('header.fp-topbar select').selectOption('light');
    await eventually(async()=>await owner.locator('html').getAttribute('data-theme'),'light');
    await eventually(()=>canvas.evaluate(el=>el.getContext('2d').getImageData(65,80,1,1).data[0]>150),true);
    await owner.screenshot({path:'/shots/editor-light.png'});
    await owner.getByRole('button',{name:'Return to Spreadsheets'}).click();
    await owner.getByLabel('Actions for Copy of '+revised,{exact:true}).click();
    await owner.getByRole('button',{name:'Delete',exact:true}).click();
    await owner.getByRole('dialog').getByRole('button',{name:'Delete',exact:true}).click();
    await owner.getByRole('link',{name:new RegExp('^'+revised)}).waitFor();
    await owner.getByRole('link',{name:new RegExp('Copy of '+revised)}).waitFor({state:'hidden'});
    await owner.getByRole('link',{name:new RegExp('^'+revised)}).click();
    await owner.getByTestId('menu-file').click();
    const chooser=owner.waitForEvent('filechooser');
    await owner.getByText('Import…',{exact:true}).click();
    await (await chooser).setFiles('/shots/browser-export.xlsx');
    await owner.getByRole('button',{name:'Open as new spreadsheet'}).click();
    try { await owner.getByRole('button',{name:'Continue import'}).click(); } catch(error) { console.log('IMPORT DIALOG',await owner.getByRole('dialog').allTextContents()); throw error; }
    await owner.getByLabel('Spreadsheet name').waitFor();
    await eventually(async () => await owner.getByLabel('Spreadsheet name').inputValue(),'browser-export');
    const imported=owner.url().split('/').at(-1);
    assert.equal((await request(owner,'?id='+imported)).data.content.sheets[0].cells[0][2].f,'ROUNDUP(1.0000000001,0)');
    console.log('PASS signed XLSX download and reimport, including prior fidelity review');
    await writeFile('/shots/workbook-witness',id+'\n');
    await writeFile('/shots/persisted-session.json',JSON.stringify(await owner.context().storageState()),{mode:0o600});
    console.log('PASS signed native library, CRUD, autosave, durable revisions, replay, preconditions and current-scope isolation');
  }
} finally { await browser.close(); }
