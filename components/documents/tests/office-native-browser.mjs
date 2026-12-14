import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { chromium } from 'playwright-core';
import JSZip from 'jszip';

// Run only against a disposable signed Documents deployment.
const origin = process.env.DOCUMENTS_APP_ORIGIN ?? 'https://fp-app.localhost:36443';
const address = process.env.DOCUMENTS_APP_ADDRESS;
if (!address) throw new Error('A disposable fixture address is required.');
const route = origin + '/apps/owner-documents/org.fuzzypeanut.documents';
const browser = await chromium.launch({ executablePath: process.env.PLAYWRIGHT_CHROMIUM,
  args: ['--no-sandbox', '--host-resolver-rules=MAP fp-app.localhost:' + new URL(origin).port + ' ' + address] });
const context = await browser.newContext({ignoreHTTPSErrors:true});
const page = await context.newPage();
const {login,password,code}=JSON.parse(await readFile('/state/0.json','utf8'));
const artifacts = process.env.DOCUMENTS_OUTPUT;
try {
  await page.goto(origin);
  assert.equal(await page.evaluate(async data => (await fetch('/api/v1/auth/local/recover',{
    method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(data),
  })).status,{login,password,code}),200);
  await page.goto(route);
  await page.getByRole('heading',{name:'Documents',exact:true}).waitFor();
  const zip=new JSZip();
  zip.file('word/document.xml','<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:commentRangeStart w:id="0"/><w:r><w:t>Imported review anchor</w:t></w:r><w:commentRangeEnd w:id="0"/><w:r><w:commentReference w:id="0"/></w:r></w:p></w:body></w:document>');
  zip.file('word/_rels/document.xml.rels','<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/comments" Target="comments.xml"/></Relationships>');
  zip.file('word/comments.xml','<w:comments xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:comment w:id="0" w:author="Synthetic reviewer"><w:p><w:r><w:t>Imported review comment</w:t></w:r></w:p></w:comment></w:comments>');
  page.on('dialog',dialog=>dialog.accept());
  await page.locator('input[type=file][accept=".docx,.odt"]').setInputFiles({
    name:'Signed Office review.docx',mimeType:'application/vnd.openxmlformats-officedocument.wordprocessingml.document',buffer:await zip.generateAsync({type:'nodebuffer'}),
  });
  await page.locator('.fp-editor').getByText('Imported review anchor').waitFor();
  await page.reload();
  await page.locator('.fp-editor').getByText('Imported review anchor').waitFor();
  const resource=page.url().split('/').at(-1);
  const threads=await page.evaluate(async id=>{
    const result=await fetch('/api/v1/plugins/org.fuzzypeanut.documents/comments/'+id,{headers:{'X-FP-Organization':'owner-documents'}});
    if (!result.ok) throw new Error('Authorized comment retrieval failed');
    return result.json();
  },resource);
  assert.equal(threads.items[0].thread.quote,'Imported review anchor');
  assert.match(threads.items[0].thread.body,/Synthetic reviewer.*Imported review comment/s);
  await page.getByRole('navigation',{name:'Menu bar'}).getByRole('button',{name:'File',exact:true}).dispatchEvent('mousedown');
  await page.locator('.fp-menu').last().getByText('Download',{exact:true}).hover();
  const downloading=page.waitForEvent('download');
  await page.locator('.fp-menu').last().getByText('PDF document (.pdf)',{exact:true}).click();
  const download=await downloading;
  assert.equal((await readFile(await download.path())).subarray(0,5).toString(),'%PDF-');
  if (artifacts) await download.saveAs(artifacts+'/qualified.pdf');
  console.log('PASS signed Shell library DOCX import, persisted anchored comment, authorized reload, and direct PDF download');
} finally {
  await browser.close();
}
