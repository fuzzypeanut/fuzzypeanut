import { chromium } from '/fixture-test/node_modules/playwright-core/index.mjs';
import { readFile, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
const origin='https://styling.test';
const adminOrigin='https://fp-admin.localhost:18444';
const org='visual-audit';
const catalog=JSON.parse(await readFile('/fixtures/catalog.json','utf8'));
const assets=new Map();
for(const app of catalog){
  const digest=app.entryDigest.slice(7);
  const bytes=await readFile('/fixtures/assets/'+digest);
  if(createHash('sha256').update(bytes).digest('hex')!==digest) throw new Error('Module digest mismatch');
  assets.set('/api/v1/ui/'+org+'/'+app.pluginId+'/'+digest,bytes);
}
const stamp=new Date().toISOString(), date=stamp.slice(0,10);
const names=['Avery Stone','Jordan Rivera','Sam Chen','Morgan Ellis','Taylor Reed','Riley Park'];
const owner={id:'visual-audit',name:'Design Team',access:'owner',revision:1};
const headings=['Quarterly planning','Operations review','Project handoff','Research summary','Budget worksheet','Workshop materials'];
const list=(items=[])=>({items,next:null,nextCursor:null});
const item=(title,index)=>({id:'10000000-0000-4000-8000-'+String(index).padStart(12,'0'),title,revision:2,updatedAt:stamp,createdAt:stamp,role:'owner',starred:index===0,preview:null});
const general={id:'team',name:'Studio',color:'#169379',access:'owner',owned:true,revision:1};
const account={id:'audit-mail',revision:1,email:'design@example.invalid',displayName:'Design Team',status:'connected',access:'owner',hasCredential:true,send:true};
const messages=headings.map((subject,index)=>({id:'msg-'+index,subject,accountId:account.id,folderId:'inbox',from:{name:names[index],address:'colleague'+index+'@example.invalid'},recipients:{to:[],cc:[]},sentAt:stamp,seen:index>1,flagged:index===1,answered:false,hasAttachments:false,keywords:[],preview:'Here is the revised agenda and a short set of decisions for the next review.',size:420,threadCount:1,folderRole:'inbox'}));
const methods={local:true,password:true,administration:false};
function payload(app,path,url,mode){
  const none=mode==='empty', choose=items=>list(none?[]:items);
  if(app==='contacts'){
    const people=names.map((name,i)=>({id:'person-'+i,revision:1,name,email:'person'+i+'@example.invalid',telephone:'+1 202 555 01'+String(i).padStart(2,'0'),labels:i%2?[]:['Studio'],groups:[]}));
    if(path==='/books') return list([{...general,access:'private'}]);
    if(path==='/contacts') return url.searchParams.has('id') ? people[0] : choose(people);
    if(path==='/categories') return list(['Studio']);
  }
  if(app==='calendar'){
    if(path==='/calendars') return [general,{...general,id:'planning',name:'Planning',color:'#7e71d6'}];
    if(path==='/preferences') return null;
    if(path==='/events') return none?[]:[0,1,2].map(i=>{
      const dateForEvent=new Date(date+'T00:00:00Z'); dateForEvent.setUTCDate(dateForEvent.getUTCDate()+i);
      const day=dateForEvent.toISOString().slice(0,10), start=day+'T'+(i===1?'14':'10')+':00:00', end=day+'T'+(i===1?'15':'11')+':00:00';
      return {id:'event-'+i,revision:1,editable:true,start:start+'Z',end:end+'Z',details:{title:headings[i],description:'Synthetic agenda',location:'Studio',calendarId:i%2?'planning':'team',availability:'busy',status:'confirmed',when:{kind:'timed',start,end,timezone:'UTC',startFold:'earlier',endFold:'earlier'}}};
    });
  }
  if(app==='mail'){
    if(path==='/accounts') return list([account]);
    if(path==='/folders') return list(['Inbox','Sent','Drafts','Archive'].map((name,i)=>({id:name.toLowerCase(),name,path:name,accountId:account.id,role:name.toLowerCase(),selectable:true,total:i?0:messages.length,unread:i?0:2,cached:i?0:messages.length})));
    if(path==='/messages') return choose(messages);
    if(path==='/message') return {...messages[0],body:{html:null,text:'Here are the agenda and decisions for our next review. Please bring the draft and allow time for questions.',images:[],attachments:[],remoteBlocked:0,replyTo:[],to:[],cc:[],bcc:[],invitation:null},allAttachments:[]};
    if(path==='/preferences') return {revision:1,value:{}};
  }
  if(app==='files'){
    if(path==='/usage') return {used:50000,reserved:0,quota:100000000};
    const entries=headings.map((title,i)=>({...item(title,i),parent:null,name:title+(i?'.pdf':''),kind:i?'file':'folder',size:i*4920,contentType:i?'application/pdf':'',trashedAt:null,favorite:i===0,preview:null,access:'owner',shared:false}));
    if(path==='/node') return entries[0];
    if(['/nodes','/recent','/shared','/favorites','/trash','/search'].includes(path)) return {...choose(entries),folder:{id:null,name:'My files',path:[],access:'owner'}};
  }
  if(path==='/documents'&&url.searchParams.has('id')) return {...item(headings[0],0),collaborationVersion:0,content:{type:'doc',content:[{type:'heading',attrs:{level:1},content:[{type:'text',text:'Quarterly planning'}]},{type:'paragraph',content:[{type:'text',text:'Review team priorities and confirm dates for the next workshop.'}]}]}};
  if(url.searchParams.get('operation')==='sharing'||url.searchParams.has('grants')) return {entries:[]};
  if(path==='/workbooks'&&url.searchParams.has('id')&&!url.searchParams.has('operation')) return {...item(headings[0],0),content:{format:'fuzzypeanut-sheets',version:1,title:headings[0],names:[],activeSheet:'studio',sheets:[{id:'studio',name:'Planning',cells:[[0,0,{v:'Milestone'}],[0,1,{v:'Owner'}],[1,0,{v:'Studio review'}]],meta:{merges:[],condFormats:[],validations:[],charts:[],filter:null,comments:[],frozen:{rows:0,cols:0},tabColor:null,gridlines:true,dims:{rows:1000,cols:100},rowSizes:[],colSizes:[],hiddenRows:[],hiddenCols:[]}}]}};
  if(path==='/decks'&&url.searchParams.has('id')){
    const part=url.searchParams.get('part');
    if(part==='meta') return {title:headings[0],slideIds:['slide1'],assetIds:[],size:{w:960,h:540}};
    if(part==='slide:slide1') return {id:'slide1',elements:[],notes:'Synthetic speaker notes',background:{color:'#ecf6fc'}};
    return {...item(headings[0],0),slideCount:1};
  }
  if(path==='/library'||((path==='/decks'||path==='/workbooks')&&!url.searchParams.has('id'))) return choose(headings.map((name,i)=>({...item(name,i),slideCount:1,...(app==='spreadsheets'?{preview:[['Milestone','Owner'],['Studio review','Avery']]}:{})})));
  if(url.searchParams.has('id')&&url.searchParams.has('part')) return null;
  return list();
}
const mainQuery = ['.fp-topbar','.fp-sidebar','.fp-main','.fp-app-workspace','.fp-app-host','.fp-app-host > *','h1','.fp-app-host [role=toolbar]','.fp-app-host [type=search]','.fp-app-host input[placeholder]','dialog'];
const browser=await chromium.launch({args:['--no-sandbox']});
const output=[];
const sizes=[[1920,1080],[1440,900],[768,1024],[390,844]];
for(const [width,height] of sizes) for(const theme of ['light','dark']){
  const ctx=await browser.newContext({viewport:{width,height},ignoreHTTPSErrors:true,serviceWorkers:'block',timezoneId:'UTC',colorScheme:theme});
  await ctx.addInitScript(t=>localStorage.setItem('fp.theme',t),theme);
  let mode='populated';
  await ctx.route('**/*',async route=>{
    const req=route.request(),u=new URL(req.url()),p=u.pathname;
    if(u.origin!==origin&&u.origin!==adminOrigin) return route.abort();
    if(!p.startsWith('/api/')) {
      if(req.method()!=='GET') return route.abort();
      return route.fulfill({path:'/shell'+(p.startsWith('/assets/')?p:'/index.html')});
    }
    if(!['GET','HEAD'].includes(req.method())) return route.fulfill({status:405,json:{message:'Read-only visual fixture'}});
    if(assets.has(p)) return route.fulfill({contentType:'text/javascript',body:assets.get(p)});
    if(p==='/api/v1/session/appearance') return route.fulfill({json:{preferences:null,revision:0}});
    if(p==='/api/v1/session/organization-appearance') return route.fulfill({json:{branding:null,allowOverrides:true}});
    if(p==='/api/v1/auth/methods') return route.fulfill({json:u.origin===adminOrigin?{...methods,administration:true,localEnrollment:true}:methods});
    if(p==='/api/v1/session') return route.fulfill({json:{actorId:'00000000-0000-4000-8000-000000000001',displayName:'Visual Audit',expiresAt:'2099-01-01T00:00:00Z'}});
    if(p==='/api/v1/session/organizations') return route.fulfill({json:{organizations:[org],organizationLabels:{[org]:'Visual Audit Studio'}}});
    if(p==='/api/v1/admin/groups') return route.fulfill({json:{revision:1,groups:['design','finance','operations'],canRemove:true,removable:['design'],membershipGroups:['design','finance']}});
    if(p==='/api/v1/registry/contributions') return route.fulfill({json:{applications:catalog}});
    const app=p.match(/^\/api\/v1\/plugins\/org\.example\.([a-z-]+)(\/.*)$/);
    if(!app) return route.fulfill({status:403,json:{message:'Public network only'}});
    if(mode==='loading') await new Promise(resolve=>setTimeout(resolve,1800));
    if(mode==='error') return route.fulfill({status:503,json:{message:'Synthetic service unavailable'}});
    return route.fulfill({json:payload(app[1],app[2],u,mode)});
  });
  const pages=catalog.map(async entry=>({entry,page:await ctx.newPage()}));
  const apps=await Promise.all(pages);
  async function shot(page,app,state){
    const name=app+'-'+state+'-'+width+'x'+height+'-'+theme+'.png';
    await page.evaluate(()=>document.fonts.ready);
    await page.screenshot({path:'/evidence/'+name,animations:'disabled'});
    const metrics=await page.evaluate(selectors=>{
      const parts={};
      for(const sel of selectors){
        const el=[...document.querySelectorAll(sel)].find(e=>e.getBoundingClientRect().width);
        if(!el) continue;
        const {x,y,width:w,height:h}=el.getBoundingClientRect(), sty=getComputedStyle(el);
        parts[sel]={x:Math.round(x),y:Math.round(y),w:Math.round(w),h:Math.round(h),font:sty.fontFamily,fontSize:sty.fontSize,radius:sty.borderRadius,color:sty.color,background:sty.backgroundColor};
      }
      return {parts,scrollWidth:document.documentElement.scrollWidth,headings:[...document.querySelectorAll('h1,h2')].slice(0,7).map(e=>e.textContent),status:[...document.querySelectorAll('[role=status],[role=alert]')].map(e=>e.textContent)};
    },mainQuery);
    output.push({name,app,state,width,height,theme,mode:'frontend-synthetic-replay',...metrics});
  }
  async function load(page,entry){
    await page.goto(origin+'/apps/'+org+'/'+entry.pluginId);
    await page.locator('.fp-app-host > *').first().waitFor({timeout:9000});
  }
  for(const fixtureMode of ['populated']){
    mode=fixtureMode;
    await Promise.all(apps.map(async ({entry,page})=>{
      const app=entry.pluginId.split('.').at(-1);
      try{
        await load(page,entry);
        await page.waitForTimeout(mode==='loading'?100:550);
        await shot(page,app,mode);
      }catch(e){ console.log(app,mode,String(e)); }
    }));
  }

  for(const {page,entry} of apps){
    const root=page.locator('.fp-app-host > *').first();
    const mounted=await root.elementHandle();
    const shellStyle=async()=>page.locator('.fp-topbar').evaluate(el=>{
      const style=getComputedStyle(el);
      return [style.backgroundColor,style.color,style.borderBottomColor,style.fontFamily,style.fontSize];
    });

    const current=await root.evaluate(el=>getComputedStyle(el).getPropertyValue('--fp-color-accent').trim());
    await page.getByLabel('Theme').selectOption(theme==='light'?'dark':'light');
    const next=await root.evaluate(el=>getComputedStyle(el).getPropertyValue('--fp-color-accent').trim());
    if(current===next || !await mounted.evaluate(el=>el.isConnected)) throw new Error('Theme propagation failure: '+entry.pluginId);
    await page.getByRole('combobox',{name:/^Palette/}).selectOption('ocean');
    const override=await root.evaluate(el=>getComputedStyle(el).getPropertyValue('--fp-color-accent').trim());
    if(override!==(theme==='light'?'#a8c9ef':'#234e70') || !await mounted.evaluate(el=>el.isConnected)) {
      throw new Error('Custom palette propagation failure: '+entry.pluginId);
    }

    const whileMounted=await shellStyle();
    await page.getByRole('button',{name:'Applications',exact:true}).click();
    if(JSON.stringify(await shellStyle())!==JSON.stringify(whileMounted)) throw new Error('App styles affected the Shell: '+entry.pluginId);

    if(await mounted.evaluate(el=>el.isConnected)) throw new Error('Stale app root: '+entry.pluginId);
  }
  await writeFile('/evidence/replay-metrics.json',JSON.stringify({catalog,output},null,2));
  await ctx.close();
}
await browser.close();
console.log('PASS frontend assets mount, inherit light/dark and custom palette changes without remount, and unmount without changing Shell chrome on navigation across 4 widths and both themes');
