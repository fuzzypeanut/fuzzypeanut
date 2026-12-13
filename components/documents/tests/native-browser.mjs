import assert from 'node:assert/strict';
import { createHmac, randomBytes } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { chromium } from 'playwright-core';

const origin = process.env.DOCUMENTS_APP_ORIGIN ?? 'https://fp-app.localhost:28443';
const admin = process.env.DOCUMENTS_ADMIN_ORIGIN ?? 'https://fp-admin.localhost:28444';
const org = 'owner-documents';
const route = origin + '/apps/' + org + '/org.fuzzypeanut.documents';
const api = origin + '/api/v1/plugins/org.fuzzypeanut.documents/documents';
const documentRoute = id => route + '/document/' + id;
const appPort = new URL(origin).port;
const adminPort = new URL(admin).port;
const appAddress = process.env.DOCUMENTS_APP_ADDRESS ?? '127.0.0.1:' + appPort;
const adminAddress = process.env.DOCUMENTS_ADMIN_ADDRESS ?? '127.0.0.1:' + adminPort;
const browser = await chromium.launch({
  executablePath: process.env.PLAYWRIGHT_CHROMIUM,
  args: ['--no-sandbox', `--host-resolver-rules=MAP fp-app.localhost:${appPort} ${appAddress}, MAP fp-admin.localhost:${adminPort} ${adminAddress}`],
});
function totp(value) {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  const bits = value.split('').map(char => alphabet.indexOf(char).toString(2).padStart(5, '0')).join('');
  const key = Buffer.from(bits.match(/.{8}/g).map(part => parseInt(part, 2)));
  const data = Buffer.alloc(8);
  data.writeBigUInt64BE(BigInt(Math.floor(Date.now() / 30000)));
  const h = createHmac('sha1', key).update(data).digest();
  return String((h.readUInt32BE(h.at(-1) & 15) & 0x7fffffff) % 1000000).padStart(6, '0');
}
try {
  const context = await browser.newContext({ ignoreHTTPSErrors: true });
  const page = await context.newPage();
  const request = (page, url, options = {}) => page.evaluate(async ({ url, options }) => {
    const response = await fetch(url, options);
    return { status: response.status, data: await response.json().catch(() => null) };
  }, { url, options });
  const post = data => request(page, '/api/v1/auth/local/recover', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(data),
  });
  if (['resume', 'persisted', 'measure'].includes(process.argv.at(-1))) {
    await context.addCookies(JSON.parse(await readFile('/state/documents-browser.json','utf8')).cookies);
  } else if (process.argv.at(-1) === 'operator-seed') {
    const data = JSON.parse(await readFile(process.env.DOCUMENTS_LOGIN_FILE ?? '/fixture/documents-browser.json','utf8'));
    await page.goto(origin);
    const response = await post(data);
    assert.equal(response.status, 200);
    await context.storageState({path:'/state/documents-browser.json'});
  } else {
    await page.goto(admin);
    await page.getByRole('button', { name:'Use an enrollment invitation' }).click();
    await page.getByLabel('Invitation code', { exact:true }).fill((await readFile('/fixture/enrollment-invitation','utf8')).trim());
    await page.getByRole('button', { name:'Open invitation' }).click();
    await page.getByRole('img', { name:'Scan to set up your authenticator' }).waitFor();
    await page.getByText('Enter the setup key manually', { exact:true }).click();
    const seed = await page.getByLabel('Authenticator setup key').inputValue();
    const recovery = await page.getByRole('list', { name:'Enrollment recovery codes' }).locator('code').first().textContent();
    const login = 'documents-review';
    const password = randomBytes(24).toString('base64url');
    await page.getByLabel('Choose a sign-in name').fill(login);
    await page.getByLabel('Choose a password').fill(password);
    await page.getByLabel('Authenticator verification code').fill(totp(seed));
    await page.getByRole('checkbox', { name:'I saved the recovery codes' }).check();
    await page.getByRole('button', { name:'Finish enrollment' }).click();
    await page.getByText('Enrollment complete.', { exact:false }).waitFor();
    await writeFile('/state/documents-enrollment.json', JSON.stringify({login,password,code:recovery}), { mode: 0o600 });
    await page.goto(origin);
    const response = await post({ login, password, code:recovery });
    assert.equal(response.status, 200);
    await context.storageState({path:'/state/documents-browser.json'});
  }

  const mode = process.argv.at(-1);
  if (mode === 'persisted') {
    const evidence = JSON.parse(await readFile('/state/documents-revision.json', 'utf8'));
    await page.goto(documentRoute(evidence.id));
    await page.locator('.fp-editor').getByText(evidence.winner, { exact: false }).waitFor();
    await page.locator('.fp-editor').getByRole('img', { name: evidence.imageName, exact: true }).waitFor();
    console.log('PASS persisted editor content and private raster asset after workload replacement');
    process.exitCode = 0;
  } else if (mode === 'measure') {
    await page.goto(route);
    const fixture = JSON.parse(await readFile('/state/documents-revision.json', 'utf8'));
    const results = await page.evaluate(async ({ api, org, id }) => {
      const headers = { 'X-FP-Organization': org };
      const document = (await (await fetch(api + '?id=' + id, { headers })).json()).content;
      document.content.push(...Array.from({ length: 180 }, (_, index) => ({
        type: 'paragraph', content: [{ type: 'text', text: `Section ${index} ` + 'Representative text with punctuation. '.repeat(12) }],
      })));
      const edit = async (url, method, revision, data) => {
        const options = { method, headers: { ...headers, 'Idempotency-Key': crypto.randomUUID() } };
        if (revision) options.headers['If-Match'] = `"${revision}"`;
        if (data) {
          options.headers['Content-Type'] = 'application/json';
          options.body = JSON.stringify(data);
        }
        const response = await fetch(url, options);
        if (!response.ok) throw new Error('Timed mutation returned ' + response.status);
        return response.json();
      };
      const body = { title: 'Disposable Documents performance fixture', content: document };
      const target = await edit(api, 'POST', null, body);
      const url = api + '?id=' + target.id;
      const latencies = { read: [], write: [] };
      let revision = target.revision;
      const until = performance.now() + 15000;
      try {
        await Promise.all([
          ...Array.from({ length: 4 }, async () => {
            while (performance.now() < until) {
              const start = performance.now();
              const response = await fetch(url, { headers });
              if (!response.ok || (await response.json()).content.content.length !== document.content.length) {
                throw new Error('Timed read failed its content check');
              }
              latencies.read.push(performance.now() - start);
            }
          }),
          (async () => {
            while (performance.now() < until) {
              const start = performance.now();
              revision = (await edit(url, 'PUT', revision, body)).revision;
              latencies.write.push(performance.now() - start);
              await new Promise(resolve => setTimeout(resolve, 250));
            }
          })(),
        ]);
      } finally {
        await edit(url, 'DELETE', revision);
      }
      return { bytes: new TextEncoder().encode(JSON.stringify(body)).length, latencies };
    }, { api, org, id: fixture.id });
    for (const [operation, values] of Object.entries(results.latencies)) {
      values.sort((a, b) => a - b);
      const percentile = fraction => values[Math.ceil(fraction * values.length) - 1].toFixed(1);
      console.log(`${operation}: ${values.length} successful operations, ${results.bytes} byte document, p50/p95/p99 ${percentile(.5)}/${percentile(.95)}/${percentile(.99)} ms`);
    }
  } else {
  await page.goto(route);
  const editor=page.locator('.fp-documents-host .fp-editor');
  await page.getByRole('button',{name:'New document',exact:true}).click();
  await page.waitForURL(url => /\/document\/[a-f0-9-]+$/.test(url.pathname));
  await editor.waitFor();
  await page.locator('.fp-loading').waitFor({state:'hidden'});
  const options={headers:{'X-FP-Organization':org}};
  const id = new URL(page.url()).pathname.split('/').at(-1);
  assert.match(id,/^[a-f0-9-]{36}$/);
  const stored = async () => {
    const response = await request(page,api+'?id='+id,options);
    assert.equal(response.status,200);
    return response.data;
  };
  async function waitUntilText(text) {
    for (let attempt=0; attempt<70; attempt++) {
      if (JSON.stringify((await stored()).content).includes(text)) return;
      await new Promise(resolve=>setTimeout(resolve, 100));
    }
    throw new Error('Documents autosave did not persist the expected editor text');
  }
  const title=page.locator('#fp-title-input');
  const reviewTitle='Signed Documents review '+randomBytes(3).toString('hex');
  await title.fill(reviewTitle);
  await title.press('Enter');
  const imageName='qualification-'+randomBytes(3).toString('hex');
  const image=await page.evaluate(() => {
    const canvas=document.createElement('canvas');
    canvas.width=40; canvas.height=20;
    const context=canvas.getContext('2d');
    context.fillStyle='#336699'; context.fillRect(0,0,40,20);
    return canvas.toDataURL('image/png').split(',')[1];
  });
  await page.locator('#fp-image-input').setInputFiles({
    name:imageName+'.png', mimeType:'image/png', buffer:Buffer.from(image,'base64'),
  });
  await editor.getByRole('img',{name:imageName,exact:true}).waitFor();
  await waitUntilText(imageName);
  assert.equal((await stored()).title,reviewTitle);
  assert.match(JSON.stringify((await stored()).content),/data:image\/png;base64,/);
  await editor.click();
  await page.keyboard.press('Control+End');
  await page.keyboard.type('Qualified native document');
  await waitUntilText('Qualified native document');
  await page.reload();
  await page.getByText('Qualified native document',{exact:false}).last().waitFor();
  await editor.getByRole('img',{name:imageName,exact:true}).waitFor();
  const second=await context.newPage();
  await second.goto(documentRoute(id));
  await second.locator('.fp-editor').getByText('Qualified native document',{exact:false}).waitFor();
  await editor.click();
  await page.keyboard.press('Control+End');
  const winner='Final accepted '+randomBytes(3).toString('hex');
  await page.keyboard.type(' '+winner);
  await waitUntilText(winner);
  await second.locator('.fp-editor').click();
  await second.keyboard.press('Control+End');
  await second.keyboard.type(' final draft conflict');
  await second.getByText('Someone saved a newer revision.',{exact:false}).waitFor();
  assert.ok(!JSON.stringify((await stored()).content).includes('final draft conflict'));
  await second.getByRole('button',{name:'Changed in another tab · Reload',exact:true}).click();
  await second.getByRole('button',{name:'Open saved revision',exact:true}).click();
  await second.locator('.fp-editor').getByText(winner,{exact:false}).waitFor();
  const history=await request(page,api+'?id='+id+'&history=true',options);
  assert.equal(history.status,200);
  assert.ok(history.data.items.length>=3);
  assert.equal((await request(page,api+'?id='+id,{headers:{'X-FP-Organization':'owner-development'}})).status,403);
  const anonymous = await browser.newContext({ ignoreHTTPSErrors: true });
  const anonymousPage = await anonymous.newPage();
  await anonymousPage.goto(origin);
  const anonymousResponse = await request(anonymousPage,api+'?id='+id,options);
  assert.equal(anonymousResponse.status,401);
  await anonymous.close();
  await writeFile('/state/documents-revision.json', JSON.stringify({id, winner, imageName}));
  await page.emulateMedia({media:'print'});
  assert.equal(await page.locator('.fp-topbar').isVisible(),false);
  const pdf=await page.pdf({preferCSSPageSize:true,printBackground:true});
  assert.ok(pdf.subarray(0,5).equals(Buffer.from('%PDF-')));
  assert.ok((pdf.toString('latin1').match(/\/Type\s*\/Page\b/g) || []).length>=1);
  await page.emulateMedia({media:'screen'});
  const fileMenu = async name => {
    await page.getByRole('navigation',{name:'Menu bar'}).getByRole('button',{name:'File',exact:true}).click();
    await page.getByRole('menu',{name:'File'}).getByText(name,{exact:true}).click();
  };
  await fileMenu('New document');
  await page.waitForURL(url => url.pathname.includes('/document/') && !url.pathname.endsWith(id));
  const disposable = new URL(page.url()).pathname.split('/').at(-1);
  assert.ok(disposable && disposable !== id);
  await fileMenu('Open…');
  await page.getByRole('dialog',{name:'Open a document'}).getByRole('button',{name:new RegExp(reviewTitle)}).click();
  await page.waitForURL(documentRoute(id));
  await page.goto(documentRoute(disposable));
  await page.waitForFunction(() => document.querySelector('#fp-title-input')?.value === 'Untitled document');
  await fileMenu('Delete document…');
  const deletedResponse = page.waitForResponse(response => response.request().method() === 'DELETE' && response.url().startsWith(api));
  await page.getByRole('dialog',{name:'Delete this document?'}).getByRole('button',{name:'Delete',exact:true}).click();
  const deleted = await deletedResponse;
  assert.equal(deleted.status(),200,'Native deletion response');
  assert.equal(new URL(deleted.url()).searchParams.get('id'),disposable);
  assert.equal((await request(page,api+'?id='+disposable,options)).status,404);
  console.log('PASS signed Documents create, list, open, rename, delete, asset persistence, autosave, conflicts, history and Chromium PDF');
  }
} finally { await browser.close(); }
