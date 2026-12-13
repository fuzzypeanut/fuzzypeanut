import assert from 'node:assert/strict';
import { createHash, createHmac, randomUUID } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { chromium } from 'playwright-core';

const origin = process.env.FP_PRESENTATIONS_ORIGIN ?? 'https://fp-app.localhost:36443';
const org = process.env.FP_PRESENTATIONS_ORG ?? 'owner-presentations';
const base = origin + '/apps/' + org + '/org.fuzzypeanut.presentations';
const api = origin + '/api/v1/plugins/org.fuzzypeanut.presentations/decks';
const host = process.env.FP_PRESENTATIONS_TARGET;
const browser = await chromium.launch({args: ['--no-sandbox', ...(host ? ['--host-resolver-rules=MAP fp-app.localhost '+host] : [])]});
const context = await browser.newContext({ignoreHTTPSErrors: true});
const page = await context.newPage();
page.on('pageerror', error => console.log('Browser error:', error.message));
page.on('response', response => {if (response.status()>=400) console.log('HTTP',response.status(),new URL(response.url()).pathname);});
const headers = {Origin:origin, 'X-FP-Organization':org};

async function signIn(context, page, index) {
  const actor = JSON.parse(await readFile('/state/' + index + '.json', 'utf8'));
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  const bits = [...actor.seed].filter(char=>alphabet.includes(char)).map(char=>alphabet.indexOf(char).toString(2).padStart(5,'0')).join('');
  const clock = Buffer.alloc(8);
  clock.writeBigUInt64BE(BigInt(Math.floor(Date.now()/30000)));
  const hmac=createHmac('sha1',Buffer.from(bits.match(/.{8}/g).map(part=>parseInt(part,2)))).update(clock).digest();
  const code=String((hmac.readUInt32BE(hmac[19]&15)&0x7fffffff)%1_000_000).padStart(6,'0');
  const reply = await context.request.post(origin+'/api/v1/auth/local/login', {
    headers: {Origin:origin}, data: {login:actor.login,password:actor.password,code},
  });
  assert.equal(reply.status(), 200, await reply.text());
  await context.storageState({path:'/state/session-'+index+'.json'});
  await page.goto(base);
}
function get(query = '', options = {}) {
  return context.request.get(api + query, {headers: {...headers, ...options}});
}
function write(body, revision) {
  return context.request.post(api, {headers: {...headers, ...(revision ? {'If-Match':'"'+revision+'"'} : {})}, data:body});
}
async function json(response) {
  assert.ok(response.ok(), response.status() + ' ' + await response.text());
  return response.json();
}
try {
  if (process.argv[2] === 'formats') {
    const expected = process.env.FP_PRESENTATIONS_ENTRY_SHA256;
    assert.match(expected ?? '', /^[0-9a-f]{64}$/);
    const module = page.waitForResponse(response => new URL(response.url()).origin === origin
      && response.url().endsWith('/' + expected) && response.ok());
    await context.addCookies(JSON.parse(await readFile('/state/session-0.json', 'utf8')).cookies);
    const witness = JSON.parse(await readFile('/state/presentation.json', 'utf8'));
    const entry = await page.goto(base + '/presentation/' + witness.id).then(() => module);
    assert.equal(createHash('sha256').update(await entry.body()).digest('hex'), expected);
    await page.getByLabel('Presentation title').waitFor();
    const importFile = async (name) => {
      const before = page.url();
      const chooser = page.waitForEvent('filechooser');
      await page.getByTestId('menu-file').click();
      await page.getByTestId('menu-open-file').click();
      await (await chooser).setFiles('/state/office/' + name);
      await page.waitForURL(url => url.href !== before && /\/presentation\/[a-f0-9-]{36}$/.test(url.pathname));
      await page.getByLabel('Presentation title').waitFor();
      assert.equal(await page.locator('#workspace-navigation').isVisible(), true);
      return page.url().split('/').at(-1);
    };
    const download = async (format, filename) => {
      const result = page.waitForEvent('download');
      await page.getByTestId('menu-file').click();
      await page.getByTestId('menu-download').hover();
      await page.getByTestId('download-' + format).click();
      const file = await result;
      assert.ok(file.suggestedFilename().endsWith('.' + format));
      await file.saveAs('/state/office/' + filename);
      const report = page.getByTestId('dialog-report');
      if (await report.isVisible()) await report.getByRole('button', { name:'Close' }).last().click();
    };
    for (const format of ['odp','pptx']) {
      const id = await importFile('business-' + format + '-impress.' + format);
      const heading = page.getByTestId('slide-host').getByText('Quarterly Business Review', { exact:true });
      await heading.dblclick();
      await page.locator('[contenteditable="true"]').waitFor();
      await page.keyboard.press('Control+A');
      await page.keyboard.insertText('Edited in the Presentations browser');
      await page.keyboard.press('Escape');
      await page.getByTestId('save-state').getByText('Saved', {exact:true}).waitFor();
      const meta = await json(await get('?id=' + id + '&part=meta'));
      const first = await json(await get('?id=' + id + '&part=' + encodeURIComponent('slide:' + meta.slideIds[0])));
      assert.match(JSON.stringify(first), /Edited in the Presentations browser/);
      await page.reload();
      await page.getByTestId('slide-host').getByText('Edited in the Presentations browser', {exact:true}).waitFor();
      await download(format, 'business-' + format + '-browser.' + format);
      if (format === 'pptx') await download('pdf', 'business-native.pdf');

      const chartId = await importFile('charts-' + format + '-impress.' + format);
      const chartMeta = await json(await get('?id=' + chartId + '&part=meta'));
      const slides = await Promise.all(chartMeta.slideIds.map(slide =>
        get('?id=' + chartId + '&part=' + encodeURIComponent('slide:' + slide)).then(json)));
      const objects = slides.flatMap(slide => slide.elements);
      const charts = objects.filter(object => object.type === 'chart');
      assert.equal(charts.length, 4);
      assert.ok(objects.some(object => object.type === 'table'));
      assert.deepEqual(charts[0].categories, ['Q1','Q2','Q3','Q4']);
      assert.deepEqual(charts[0].series[0].values, [12,19,15,24]);
      await download(format, 'charts-' + format + '-signed.' + format);
    }
    console.log('PASS signed format module hash, Impress-authored PPTX and ODP import, editable structures, browser edits, persistence and PDF/PPTX/ODP downloads');
  } else if (['extended', 'group'].includes(process.argv[2])) {
    const witness=JSON.parse(await readFile('/state/presentation.json','utf8'));
    await context.addCookies(JSON.parse(await readFile('/state/session-0.json','utf8')).cookies);
    const peer = await browser.newContext({ignoreHTTPSErrors:true});
    const peerPage=await peer.newPage();
    await peer.addCookies(JSON.parse(await readFile('/state/session-1.json','utf8')).cookies);
    const peerGet=query=>peer.request.get(api+query,{headers});
    const id=witness.id;
    const grant=async (role)=>json(await write({id,operation:'share',requestId:randomUUID(),grant:{groupId:'presentations-reviewers',role}}));
    const destination=base+'/presentation/'+id;
    if (process.argv[2] === 'group') {
      await grant('viewer');
      assert.equal((await json(await peerGet('?id='+id))).role,'viewer');
      assert.equal((await peerGet('?id='+id+'&draftKey=true')).status(),403);
      await peerPage.goto(destination);
      await peerPage.getByText('View only',{exact:true}).waitFor();
      await writeFile('/state/group-observed','ready');
      await peerPage.getByText('Access to this presentation has ended.',{exact:true}).waitFor({timeout:30000});
      assert.equal((await peerGet('?id='+id)).status(),404);
      console.log('PASS scoped organization group admission, viewer access, key denial and live membership withdrawal');
    } else {
      await page.goto(destination);
      const title=page.getByLabel('Presentation title');
      await title.waitFor();
      const actor=JSON.parse(await readFile('/state/1.json','utf8')).actor;
      const direct = role => write({id,operation:'share',requestId:randomUUID(),grant:{recipient:actor,role}}).then(json);
      await direct('editor');
      await peerPage.goto(destination);
      await peerPage.getByTestId('slide-host').locator('[data-eid=concurrent-object]').click();
      await page.locator('.peer-selection').first().waitFor();
      await direct('revoked');
      await peerPage.getByText('Access to this presentation has ended.',{exact:true}).waitFor();
      await page.locator('.peer-selection').first().waitFor({state:'hidden'});
      console.log('PASS another editor’s selection appears on the canvas and disappears on withdrawal');
      await page.getByRole('button',{name:'New slide',exact:true}).click();
      await page.getByTestId('save-state').getByText('Saved',{exact:true}).waitFor();
      await page.getByRole('button',{name:'More presentation options',exact:true}).click();
      await page.getByTestId('presenter-view').click();
      await page.getByTestId('open-audience').waitFor();
      const [audience]=await Promise.all([page.waitForEvent('popup'),page.getByTestId('open-audience').click()]);
      await audience.getByTestId('slideshow').waitFor();
      assert.equal(await audience.evaluate(()=>window.opener), null);
      const first=await audience.getByTestId('show-slide').getAttribute('data-slide-id');
      await page.getByTestId('presenter-prev').click();
      await audience.waitForFunction(id=>document.querySelector('[data-testid=show-slide]')?.getAttribute('data-slide-id')!==id,first);
      const closed=audience.waitForEvent('close');
      await page.getByTestId('show-exit').click();
      await closed;
      console.log('PASS authenticated cross-window presenter and audience navigation and close');
      await page.route('**/api/v1/plugins/org.fuzzypeanut.presentations/decks',async route=>{
        if (route.request().method()==='POST' && route.request().postDataJSON()?.operation==='save') await route.abort('internetdisconnected');
        else await route.continue();
      });
      const pendingTitle=(await title.inputValue()) === 'Pending browser draft' ? 'Recovered browser draft' : 'Pending browser draft';
      await title.fill(pendingTitle);
      await title.press('Enter');
      await page.getByTestId('save-state').getByText('Could not save',{exact:true}).waitFor();
      await page.unrouteAll();
      await page.reload();
      await page.getByRole('button',{name:'Restore local draft',exact:true}).click();
      assert.equal(await title.inputValue(),pendingTitle);
      await page.getByTestId('save-state').getByText('Saved',{exact:true}).waitFor();
      assert.equal((await json(await get('?id='+id))).title,pendingTitle);
      console.log('PASS offline write failure, encrypted local recovery after reload, resumed incremental save');
    }
  } else if (process.argv[2] === 'large') {
    const cookies = JSON.parse(await readFile('/state/session.json', 'utf8'));
    await context.addCookies(cookies.cookies);
    const witness = JSON.parse(await readFile('/state/presentation.json', 'utf8'));
    const source = await json(await get('?id='+witness.id+'&part=meta'));
    const example = await json(await get('?id='+witness.id+'&part=slide:'+source.slideIds[0]));
    const id = randomUUID();
    const asset = 'performance-image';
    const bytes = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAEElEQVR4nGOQqzgBRAwQCgAjrgV5XtGN4QAAAABJRU5ErkJggg==';
    const slideIds = Array.from({length:300},(_,i)=>'perf-'+i);
    const parts = [
      {key:'asset:'+asset,body:{id:asset,mime:'image/png',w:2,h:2,chunks:1}},
      {key:'chunk:'+asset+':0',body:bytes},
      ...slideIds.map(slideId=>({key:'slide:'+slideId,body:{...example,id:slideId}})),
    ];
    const first = await json(await write({id, title:'Large synthetic deck', slideCount:300, operation:'create', requestId:randomUUID(),
      parts:[{key:'meta',body:{...source,id,slideIds,assetIds:[asset]}},...parts.slice(0,90)]}));
    let revision = first.revision;
    for(let cursor=90;cursor<parts.length;cursor+=90){
      const result = await json(await write({id,operation:'save',requestId:randomUUID(),parts:parts.slice(cursor,cursor+90)},revision));
      revision=result.revision;
    }
    await page.goto(base,{waitUntil:'domcontentloaded'});
    await page.getByRole('navigation',{name:'Presentation library views',exact:true}).waitFor();
    const began=performance.now();
    await page.goto(base+'/presentation/'+id);
    await page.getByLabel('Presentation title').waitFor({timeout:30000}).catch(async error=>{ console.log((await page.locator('body').innerText()).slice(0,700)); throw error; });
    const open=Math.round(performance.now()-began);
    assert.equal(await page.getByLabel('Presentation title').inputValue(),'Large synthetic deck');
    const old=await json(await get('?id='+id+'&part=chunk:'+asset+':0&at='+revision));
    assert.equal(old,bytes);
    const changed={id,operation:'save',requestId:randomUUID(),parts:[{key:'slide:perf-0',body:{...example,id:'perf-0',notes:'saved after measuring'}}]};
    const saving=performance.now();
    const newer=await json(await write(changed,revision));
    const saved=Math.round(performance.now()-saving);
    assert.equal((await json(await get('?id='+id+'&part=slide:perf-0&at='+newer.revision))).notes,'saved after measuring');
    assert.notEqual((await json(await get('?id='+id+'&part=slide:perf-0&at='+revision))).notes,'saved after measuring');
    console.log(JSON.stringify({slides:300,openMs:open,editRequestBytes:Buffer.byteLength(JSON.stringify(changed)),commitMs:saved}));
  } else if (process.argv[2] === 'persisted') {
    const cookies = JSON.parse(await readFile('/state/session.json', 'utf8'));
    await context.addCookies(cookies.cookies);
    const previous = JSON.parse(await readFile('/state/presentation.json', 'utf8'));
    await page.goto(base + '/presentation/' + previous.id);
    await page.getByLabel('Presentation title').waitFor();
    assert.equal(await page.getByLabel('Presentation title').inputValue(), previous.title);
    for (const theme of ['dark','light']) {
      await page.locator('select').filter({has:page.locator('option[value=system]')}).selectOption(theme);
      await page.locator('.fp-presentations[data-theme="'+theme+'"]').waitFor({state:'attached'});
      await page.getByLabel('Presentation title').waitFor();
      assert.equal(await page.getByLabel('Presentation title').inputValue(), previous.title);
    }
    const history = await json(await get('?id='+previous.id+'&history=true'));
    assert.ok(history.items.length >= 3);
    console.log('PASS presentation and revisions survived workload restart');
  } else {
    if (process.env.FP_PRESENTATIONS_REUSE_SESSION) { await context.addCookies(JSON.parse(await readFile('/state/session-0.json','utf8')).cookies); await page.goto(base); } else await signIn(context, page, 0);
    if (process.env.FP_PRESENTATIONS_REUSE_SESSION) {
      const previous = (await json(await get())).items;
      for (const row of previous) {
        assert.match(row.title,/^(Signed presentation fixture( \(copy\))?|Duplicate fixture|Signed revision fixture|Large synthetic deck|Pending browser draft|Recovered browser draft)$/);
        await json(await write({id:row.id,operation:'delete',requestId:randomUUID()},row.revision));
      }
      if (previous.length) await page.reload();
    }
    await page.getByRole('heading',{name:'No presentations yet'}).waitFor({timeout:8000}).catch(async error=>{ console.log((await page.locator('body').innerText()).slice(0,1100)); throw error; });
    assert.deepEqual((await json(await get())).items, []);
    await page.getByRole('button',{name:'New presentation',exact:true}).click();
    await page.getByLabel('Presentation title').waitFor();
    const id = page.url().split('/').at(-1);
    assert.match(id, /^[0-9a-f-]{36}$/);
    await page.getByLabel('Presentation title').fill('Signed presentation fixture');
    await page.getByLabel('Presentation title').press('Enter');
    await page.getByTestId('save-state').getByText('Saved',{exact:true}).waitFor();
    const host=await page.getByTestId('slide-host').boundingBox();
    assert.ok(host);
    await page.getByTestId('tool-text').click();
    await page.mouse.move(host.x+70,host.y+75);
    await page.mouse.down();
    await page.mouse.move(host.x+250,host.y+135,{steps:5});
    await page.mouse.up();
    await page.locator('[contenteditable="true"]').first().waitFor();
    await page.keyboard.type('Signed slide content');
    await page.keyboard.press('Escape');
    await page.getByTestId('save-state').getByText('Saved',{exact:true}).waitFor();
    const content=await json(await get('?id='+id+'&part=meta'));
    const slide=await json(await get('?id='+id+'&part=slide:'+content.slideIds[0]));
    assert.match(JSON.stringify(slide),/Signed slide content/);
    await page.getByTestId('present').click();
    await page.keyboard.press('Escape');
    await page.getByRole('button',{name:'Return to Presentations',exact:true}).click();
    await page.getByRole('link',{name:/Signed presentation fixture/}).waitFor();
    await page.getByRole('button',{name:'Personal',exact:true}).click();
    await page.getByLabel('Actions for Signed presentation fixture',{exact:true}).click();
    await page.getByRole('button',{name:'Star',exact:true}).click();
    await page.getByRole('button',{name:'Starred',exact:true}).click();
    await page.getByRole('link',{name:/Signed presentation fixture/}).waitFor();
    await page.getByRole('button',{name:'Shared',exact:true}).click();
    await page.getByRole('heading',{name:'No presentations yet'}).waitFor();
    await page.getByRole('button',{name:'Recent',exact:true}).click();
    await page.getByRole('link',{name:/Signed presentation fixture/}).waitFor();
    await page.getByRole('button',{name:'Grid view',exact:true}).click();
    await page.locator('.thumbnail .fp-slide-inner').waitFor();
    await page.getByLabel('Actions for Signed presentation fixture',{exact:true}).click();
    await page.getByRole('button',{name:'Duplicate',exact:true}).click();
    await page.getByRole('link',{name:/Signed presentation fixture \(copy\)/}).waitFor();
    const searchCopy=page.waitForResponse(r=>new URL(r.url()).searchParams.get('q')==='copy'&&r.ok());
    await page.getByRole('searchbox',{name:'Search presentations'}).fill('copy');
    await searchCopy;
    await page.getByRole('link',{name:/Signed presentation fixture \(copy\)/}).waitFor();
    await page.getByLabel('Actions for Signed presentation fixture (copy)',{exact:true}).click();
    await page.getByRole('button',{name:'Rename',exact:true}).click();
    await page.getByLabel('Presentation name').fill('Duplicate fixture');
    await page.getByRole('button',{name:'Save name',exact:true}).click();
    await page.getByRole('dialog',{name:'Rename presentation'}).waitFor({state:'hidden'});
    const filtered = page.waitForResponse(r=>new URL(r.url()).searchParams.get('q')==='Duplicate'&&r.ok());
    await page.getByRole('searchbox',{name:'Search presentations'}).fill('Duplicate');
    await filtered;
    await page.getByRole('link',{name:/Duplicate fixture/}).waitFor();
    await page.getByLabel('Actions for Duplicate fixture',{exact:true}).click();
    await page.getByRole('button',{name:'Delete',exact:true}).click();
    await page.getByRole('button',{name:'Delete presentation',exact:true}).click();
    await page.getByRole('heading',{name:'No matching presentations'}).waitFor();
    const summary = await json(await get('?id='+id));
    const mutation = {id, operation:'rename', requestId:randomUUID(),title:'Signed revision fixture'};
    const first = await json(await write(mutation,summary.revision));
    assert.deepEqual(await json(await write(mutation,summary.revision)),first);
    assert.equal((await write({...mutation,requestId:randomUUID()},summary.revision)).status(),412);
    assert.equal((await write({...mutation,requestId:randomUUID()})).status(),428);
    assert.equal((await write({...mutation,title:'Conflicting replay'},summary.revision)).status(),409);
    const peer = await browser.newContext({ignoreHTTPSErrors:true});
    const collaboratorPage = await peer.newPage();
    if (process.env.FP_PRESENTATIONS_REUSE_SESSION) {
      await peer.addCookies(JSON.parse(await readFile('/state/session-1.json','utf8')).cookies);
      await collaboratorPage.goto(base);
    } else await signIn(peer,collaboratorPage,1);
    const peerGet = query => peer.request.get(api+query,{headers});
    const peerPost = (data, revision) => peer.request.post(api, {headers: {...headers,
      ...(revision ? {'If-Match':'"'+revision+'"'} : {})}, data});
    assert.equal((await peerGet('?id='+id)).status(),404);
    assert.ok([403,404].includes((await get('?id='+id,{'X-FP-Organization':'unrelated-organization'})).status()));
    const peerActor = JSON.parse(await readFile('/state/1.json','utf8')).actor;
    const request = (operation, fields) => ({ id, operation, requestId: randomUUID(), ...fields });
    const grant = role => write(request('share',{grant:{recipient:peerActor,role}}));
    const target = '?id='+id+'&part=slide:'+slide.id;
    await json(await grant('viewer'));
    assert.equal((await json(await peerGet('?id='+id))).role,'viewer');
    const viewerAttempt = request('comment',{comment:{id:randomUUID(),slideId:slide.id,body:'not authorized'}});
    assert.equal((await peerPost(viewerAttempt)).status(),403);
    await json(await grant('commenter'));
    const thread=randomUUID();
    await json(await peerPost(request('comment',{comment:{id:thread,slideId:slide.id,objectId:slide.elements[0].id,body:'Object review'}})));
    await json(await write(request('comment',{comment:{id:randomUUID(),parent:thread,body:'Owner reply'}})));
    await json(await write(request('comment',{comment:{id:thread,resolved:true}})));
    const comments=await json(await peerGet('?id='+id+'&comments='+slide.id));
    assert.equal(comments.items[0].objectId,slide.elements[0].id);
    assert.equal(comments.items[0].resolved,true);
    assert.equal(comments.items[1].parent,thread);
    const deck = await json(await get('?id='+id));
    assert.equal((await peerPost(request('save',{parts:[]}),deck.revision)).status(),403);
    await json(await grant('editor'));
    const [object] = slide.elements;
    const second = {...object,id:'concurrent-object',x:object.x+50};
    const seed = await json(await write(request('save',{parts:[{key:'slide:'+slide.id,body:{...slide,elements:[object,second]}}]}),deck.revision));
    const edit = element => request('save',{parts:[{key:'slide:'+slide.id,objects:[{id:element.id,value:element}]}]});
    const ownerChange = edit({...object,x:object.x+25});
    const peerChange = edit({...second,y:second.y+45});
    await Promise.all([write(ownerChange,seed.revision).then(json),peerPost(peerChange,seed.revision).then(json)]);
    const merged=await json(await get(target));
    assert.equal(merged.elements[0].x,object.x+25);
    assert.equal(merged.elements[1].y,second.y+45);
    assert.equal((await peerPost(edit({...object,x:0}),seed.revision)).status(),412);
    await page.goto(base+'/presentation/'+id);
    const peerPage = peer.pages()[0];
    await peerPage.goto(base+'/presentation/'+id);
    await peerPage.getByLabel('Presentation title').waitFor();
    await page.getByText('1 collaborator active',{exact:false}).waitFor();
    // Use ordinary UI edits to verify remote application and user-scoped undo.
    await page.getByTestId('add-slide').click();
    await page.getByTestId('save-state').getByText('Saved',{exact:true}).waitFor();
    await page.getByRole('option',{name:'Slide 1',exact:true}).click();
    await peerPage.getByRole('option',{name:'Slide 2',exact:true}).click();
    await Promise.all([page.getByTestId('notes').fill('Owner notes'),peerPage.getByTestId('notes').fill('Collaborator notes')]);
    await Promise.all([page.getByTestId('notes').blur(),peerPage.getByTestId('notes').blur()]);
    await Promise.all([page,peerPage].map(client=>client.getByTestId('save-state').getByText('Saved',{exact:true}).waitFor()));
    await page.getByRole('option',{name:'Slide 2',exact:true}).click();
    await page.waitForFunction(()=>document.querySelector('[data-testid=notes]')?.value==='Collaborator notes');
    await page.getByTestId('undo').click();
    await page.getByTestId('save-state').getByText('Saved',{exact:true}).waitFor();
    await peerPage.getByRole('option',{name:'Slide 1',exact:true}).click();
    await peerPage.waitForFunction(()=>document.querySelector('[data-testid=notes]')?.value!=='Owner notes');
    await peerPage.getByRole('option',{name:'Slide 2',exact:true}).click();
    assert.equal(await peerPage.getByTestId('notes').inputValue(),'Collaborator notes');
    await page.getByTestId('redo').click();
    await page.getByTestId('save-state').getByText('Saved',{exact:true}).waitFor();
    console.log('PASS simultaneous browser edits on different slides and user-scoped undo/redo');
    await page.getByRole('option',{name:'Slide 1',exact:true}).click();
    await peerPage.getByRole('option',{name:'Slide 1',exact:true}).click();
    // Keep Shell authorization reachable while simulating a disconnected
    // Presentations route. The Shell fails closed if discovery itself is offline.
    const syncRoute = url => url.pathname.endsWith('/decks') && url.searchParams.get('sync') === 'true';
    await peerPage.route(syncRoute, route => route.abort('internetdisconnected'));
    await peerPage.getByText('Reconnecting…',{exact:true}).waitFor();
    await page.getByTestId('notes').fill('Changed while collaborator was disconnected');
    await page.getByTestId('notes').blur();
    await page.getByTestId('save-state').getByText('Saved',{exact:true}).waitFor();
    await peerPage.unroute(syncRoute);
    await peerPage.waitForFunction(()=>document.querySelector('[data-testid=notes]')?.value==='Changed while collaborator was disconnected');
    await peerPage.getByText('Reconnecting…',{exact:true}).waitFor({state:'hidden'});
    console.log('PASS a disconnected collaborator caught up through revision synchronization');
    const priorColor = await page.getByTestId('slide-host').locator('.fp-slide-inner').evaluate(node=>getComputedStyle(node).backgroundColor);
    const workspaceTheme=page.locator('select').filter({has:page.locator('option[value=system]')});
    for (const [theme, color] of [['dark','rgb(31, 31, 31)'],['light','rgb(248, 249, 250)']]) {
      await workspaceTheme.selectOption(theme);
      await page.locator('.fp-presentations[data-theme="'+theme+'"]').waitFor();
      await page.getByRole('button',{name:'Account',exact:true}).waitFor();
      await page.locator('#workspace-navigation .fp-nav-context select').waitFor();
      const geometry = await page.evaluate(() => {
        const content=document.querySelector('[data-testid=app]');
        const sidebar=document.getElementById('workspace-navigation');
        return {left:content.getBoundingClientRect().left,sidebar:sidebar.getBoundingClientRect().right,
          width:document.documentElement.scrollWidth, viewport:innerWidth, color:getComputedStyle(content).backgroundColor};
      });
      assert.ok(geometry.left>=geometry.sidebar-1,JSON.stringify(geometry));
      assert.ok(geometry.width<=geometry.viewport,JSON.stringify(geometry));
      assert.equal(geometry.color,color);
      assert.equal(await page.getByTestId('slide-host').locator('.fp-slide-inner').evaluate(node=>getComputedStyle(node).backgroundColor),priorColor);
      await page.screenshot({path:'/state/editor-'+theme+'.png'});
    }
    await page.setViewportSize({width:430,height:820});
    await page.waitForFunction(() => {
      const menu=document.querySelector('[aria-label="Main menu"]');
      const canvas=document.querySelector('[data-testid=canvas]');
      return document.documentElement.scrollWidth===innerWidth && canvas.getBoundingClientRect().width>120
        && menu.scrollWidth===menu.clientWidth && getComputedStyle(menu).flexWrap==='wrap';
    });
    await page.screenshot({path:'/state/editor-narrow.png'});
    await page.setViewportSize({width:1280,height:720});
    await page.getByRole('button',{name:'Applications',exact:true}).click();
    await page.getByRole('link',{name:'Presentations',exact:true}).click();
    await page.getByRole('link',{name:'Signed revision fixture',exact:false}).click();
    await page.getByLabel('Presentation title').waitFor();
    await json(await grant('revoked'));
    assert.equal((await peerGet('?id='+id)).status(),404);
    assert.equal((await peerPost(peerChange,seed.revision)).status(),404);
    await peerPage.getByText('Access to this presentation has ended.',{exact:true}).waitFor();
    const latest=await json(await get('?id='+id));
    await json(await write(request('restore',{restore:seed.revision}),latest.revision));
    assert.equal((await json(await get(target))).elements[1].y,second.y);
    console.log('PASS two live authenticated editors, disjoint and overlapping writes, comments, withdrawal and restoration');
    const revisions = await json(await get('?id='+id+'&history=true'));
    assert.ok(revisions.items.length >= 3);
    await writeFile('/state/presentation.json',JSON.stringify({id,title:'Signed revision fixture'}),{mode:0o600});
    await context.storageState({path:'/state/session.json'});
    console.log('PASS signed library/editor, stable links, thumbnails, autosave, two layout views, search, duplicate, rename, delete, histories, safe replay and actor/tenant denial');
  }
} finally {
  await browser.close();
}
