import { expect, test } from '@playwright/test';
import JSZip from 'jszip';
import { readFile, mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { blank, docJSON, menu } from './fixtures';

const word='http://schemas.openxmlformats.org/wordprocessingml/2006/main';
const office='urn:oasis:names:tc:opendocument:xmlns:office:1.0';
const text='urn:oasis:names:tc:opendocument:xmlns:text:1.0';

async function fixture(kind:'docx'|'odt',unsupported=false) {
  const zip=new JSZip();
  if (kind==='docx') {
    const rows=Array.from({length:45},(_,index)=>'<w:tr><w:tc><w:p><w:r><w:t>Line '+(index+1)+'</w:t></w:r></w:p></w:tc></w:tr>').join('');
    zip.file('word/document.xml','<w:document xmlns:w="'+word+'"><w:body><w:p><w:pPr><w:pStyle w:val="Heading1"/></w:pPr><w:r><w:t>Technical report</w:t></w:r></w:p><w:p><w:r><w:rPr><w:b/><w:i/></w:rPr><w:t>Editable contract</w:t></w:r></w:p>'+(unsupported?'<w:p><w:r><w:footnoteReference w:id="1"/></w:r></w:p>':'<w:p><w:r><w:br w:type="page"/></w:r></w:p><w:tbl>'+rows+'</w:tbl>')+'</w:body></w:document>');
  } else {
    zip.file('mimetype','application/vnd.oasis.opendocument.text',{compression:'STORE'});
    zip.file('content.xml','<office:document-content xmlns:office="'+office+'" xmlns:text="'+text+'" xmlns:style="urn:oasis:names:tc:opendocument:xmlns:style:1.0" xmlns:fo="urn:oasis:names:tc:opendocument:xmlns:xsl-fo-compatible:1.0"><office:automatic-styles><style:style style:name="Emphasis" style:family="text"><style:text-properties fo:font-style="italic"/></style:style></office:automatic-styles><office:body><office:text><text:h text:outline-level="1">Business correspondence</text:h><text:p><text:span text:style-name="Emphasis">Editable résumé</text:span></text:p>'+(unsupported?'<text:p><office:annotation><text:p>Review note</text:p></office:annotation></text:p>':'')+'</office:text></office:body></office:document-content>');
  }
  return zip.generateAsync({type:'nodebuffer',compression:'DEFLATE'});
}

for(const kind of ['docx','odt'] as const){
  test(kind+' imports editable content, downloads an Office package and reopens it',async({page})=>{
    const errors=await blank(page);
    page.on('dialog',dialog=>dialog.accept());
    await page.locator('#fp-import-input').setInputFiles({name:'fixture.'+kind,mimeType:'application/octet-stream',buffer:await fixture(kind)});
    const heading=kind==='docx'?'Technical report':'Business correspondence';
    await expect(page.locator('.fp-editor').getByText(heading,{exact:true})).toBeVisible();
    expect((await docJSON(page)).content[0].attrs.style).toBe('h1');
    if(kind==='docx'){
      await expect(page.locator('.fp-table-page-spacer').first()).toBeAttached();
      await expect(page.locator('.fp-editor td').getByText('Line 45',{exact:true})).toBeAttached();
    }
    const editor=page.locator('.fp-editor');
    await editor.getByText(heading,{exact:true}).click();
    await page.keyboard.press('End');
    await page.keyboard.insertText(' browser edit');
    await expect(editor.getByText(/browser edit/)).toBeVisible();
    const download=page.waitForEvent('download');
    await menu(page,'File','Download',kind==='docx'?'Word document (.docx)':'OpenDocument text (.odt)');
    const asset=await download;
    const directory=process.env.OFFICE_OUTPUT;
    if(directory){
      await mkdir(directory,{recursive:true});
      await asset.saveAs(join(directory,'documents.'+kind));
    }
    const buffer=await readFile((await asset.path())!);
    expect(Object.keys((await JSZip.loadAsync(buffer)).files)).toContain(kind==='docx'?'word/document.xml':'content.xml');
    await page.locator('#fp-import-input').setInputFiles({name:'round-trip.'+kind,mimeType:'application/octet-stream',buffer});
    await expect.poll(async()=>JSON.stringify(await docJSON(page))).toContain('browser edit');
    await expect.poll(async()=>JSON.stringify(await docJSON(page))).toContain(heading);
    expect(errors).toEqual([]);
  });

  test(kind+' warns about unsupported content and preserves the open document',async({page})=>{
    await blank(page);
    await page.keyboard.insertText('Keep this document');
    await page.locator('#fp-import-input').setInputFiles({name:'unsupported.'+kind,mimeType:'application/octet-stream',buffer:await fixture(kind,true)});
    await expect(page.getByText(/Conversion stopped to preserve the original content/)).toBeVisible();
    await expect(page.locator('.fp-editor')).toContainText('Keep this document');
  });
}

test('rejects an oversized expanded package and an XML document type',async({page})=>{
  await blank(page);
  const zip=new JSZip();
  zip.file('word/document.xml',' '.repeat(13*1024*1024));
  await page.locator('#fp-import-input').setInputFiles({name:'expanded.docx',mimeType:'application/octet-stream',buffer:await zip.generateAsync({type:'nodebuffer',compression:'DEFLATE'})});
  await expect(page.getByText(/package is invalid or exceeds/)).toBeVisible();
  zip.file('word/document.xml','<!DOCTYPE document><w:document xmlns:w="'+word+'"><w:body/></w:document>');
  await page.locator('#fp-import-input').setInputFiles({name:'doctype.docx',mimeType:'application/octet-stream',buffer:await zip.generateAsync({type:'nodebuffer'})});
  await expect(page.getByText(/XML document types or entities/)).toBeVisible();
});

test('PDF download contains the actual document and does not invoke print',async({page})=>{
  await blank(page);
  await page.keyboard.insertText('Exported PDF proof');
  page.on('dialog',dialog=>dialog.accept());
  await page.evaluate(()=>{window.print=()=>document.body.setAttribute('data-print-requested','yes');});
  const downloading=page.waitForEvent('download');
  await menu(page,'File','Download','PDF document (.pdf)');
  const asset=await downloading;
  const bytes=await readFile((await asset.path())!);
  expect(asset.suggestedFilename()).toMatch(/\.pdf$/);
  expect(bytes.subarray(0,5).toString()).toBe('%PDF-');
  expect(bytes.toString('latin1')).toContain('/MediaBox [0 0 612. 792.]');
  await expect(page.locator('body')).not.toHaveAttribute('data-print-requested','yes');
});

for(const kind of ['docx','odt'] as const){
  test(kind+' imports independent LibreOffice Writer correspondence',async({page})=>{
    await blank(page);
    page.on('dialog',dialog=>dialog.accept());
    await page.locator('#fp-import-input').setInputFiles(join('tests','fixtures','office','letter.'+kind));
    const editor=page.locator('.fp-editor');
    await expect(editor.getByText('Supplier renewal')).toBeVisible();
    await expect(editor.locator('strong').getByText('Procurement team')).toBeVisible();
    await expect(editor.locator('em').getByText('proposed rates')).toBeVisible();
    expect((await docJSON(page)).content[0].attrs.style).toBe('h1');
  });
}

for(const kind of ['docx','odt'] as const){
  test(kind+' preserves inline photos, numbered lists, page settings and simple page fields',async({page})=>{
    await blank(page);
    page.on('dialog',dialog=>dialog.accept());
    const image=await page.evaluate(()=>{
      const canvas=document.createElement('canvas');
      canvas.width=24;
      canvas.height=12;
      const context=canvas.getContext('2d')!;
      context.fillStyle='#125b50';
      context.fillRect(0,0,24,12);
      return canvas.toDataURL('image/png');
    });
    const data={format:'fuzzypeanut-document',formatVersion:1,title:'Image-heavy report',content:{
      type:'doc',
      attrs:{page:{size:'a4',orientation:'landscape',margins:{left:72,right:48,top:64,bottom:56},color:'#ffffff'},
        headerFooter:{header:{center:'Image report'},footer:{right:'Page {page} of {pages}'}}},
      content:[
        {type:'paragraph',content:[{type:'image',attrs:{src:image,alt:'Color swatch',width:120,height:60,wrap:'inline'}}]},
        {type:'ordered_list',attrs:{order:3},content:[{type:'list_item',content:[{type:'paragraph',content:[{type:'text',text:'Read the report',marks:[{type:'link',attrs:{href:'https://example.org/report'}},{type:'bold'}]}]}]}]},
      ],
    }};
    await page.locator('#fp-import-input').setInputFiles({name:'report.fpdoc',mimeType:'application/json',buffer:Buffer.from(JSON.stringify(data))});
    await expect(page.locator('.fp-editor img.fp-img')).toHaveAttribute('alt','Color swatch');
    const downloading=page.waitForEvent('download');
    await menu(page,'File','Download',kind==='docx'?'Word document (.docx)':'OpenDocument text (.odt)');
    const buffer=await readFile((await (await downloading).path())!);
    await page.locator('#fp-import-input').setInputFiles({name:'round-trip-images.'+kind,mimeType:'application/octet-stream',buffer});
    await expect(page.locator('#fp-title-input')).toHaveValue('round-trip-images');
    const actual=await docJSON(page);
    expect(actual.attrs.page).toMatchObject({orientation:'landscape',size:'a4',margins:data.content.attrs.page.margins});
    expect(actual.attrs.headerFooter).toMatchObject(data.content.attrs.headerFooter);
    expect(actual.content[0].content[0].attrs).toMatchObject({alt:'Color swatch',width:120,height:60});
    await expect(page.locator('.fp-editor ol')).toHaveAttribute('start','3');
    await expect(page.locator('.fp-editor a')).toHaveAttribute('href','https://example.org/report');
  });
}

for (const kind of ['docx','odt'] as const) {
  test(kind+' round trips a selected review comment', async ({page})=>{
    await blank(page);
    const content={type:'doc',content:[{type:'paragraph',content:[{type:'text',text:'Review this wording'}]}]};
    const comments=[{id:'c0123456789abcdef',quote:'this',anchor:{from:8,to:12},authorId:'someone',authorName:'A. Example',body:'Check this figure.',createdAt:1733000000000,resolved:false,replies:[]}];
    const bundle={format:'fuzzypeanut-document',formatVersion:1,title:'Review copy',content,comments};
    await page.locator('#fp-import-input').setInputFiles({name:'review.fpdoc',mimeType:'application/json',buffer:Buffer.from(JSON.stringify(bundle))});
    await expect(page.locator('#fp-title-input')).toHaveValue('Review copy');
    page.on('dialog',dialog=>dialog.accept());
    const downloading=page.waitForEvent('download');
    await menu(page,'File','Download',kind==='docx'?'Word document (.docx)':'OpenDocument text (.odt)');
    const bytes=await readFile((await (await downloading).path())!);
    await page.locator('#fp-import-input').setInputFiles({name:'review-output.'+kind,mimeType:'application/octet-stream',buffer:bytes});
    await expect(page.locator('#fp-title-input')).toHaveValue('review-output');
    expect((await docJSON(page)).content[0].content.map((node:{text:string})=>node.text).join('')).toBe('Review this wording');
    const native=page.waitForEvent('download');
    await menu(page,'File','Download','FuzzyPeanut document (.fpdoc)');
    const reopened=JSON.parse(await readFile((await (await native).path())!,'utf8'));
    expect(reopened.comments[0]).toMatchObject({quote:'this',anchor:{from:8,to:12}});
    expect(reopened.comments[0].body).toContain('A. Example');
    expect(reopened.comments[0].body).toContain('Check this figure.');
  });
}

test('Word preserves pending insertions and deletions through editable export',async({page})=>{
  await blank(page);
  const zip=new JSZip();
  zip.file('word/document.xml','<w:document xmlns:w="'+word+'"><w:body><w:p><w:del w:id="1" w:author="Reviewer"><w:r><w:delText>Previous text</w:delText></w:r></w:del><w:ins w:id="2" w:author="Reviewer"><w:r><w:t>Revised text</w:t></w:r></w:ins></w:p></w:body></w:document>');
  const file={name:'tracked.docx',mimeType:'application/octet-stream',buffer:await zip.generateAsync({type:'nodebuffer'})};
  page.on('dialog',async dialog=>{
    expect(dialog.message()).toContain('Pending Word text changes remain editable');
    await dialog.accept();
  });
  await page.locator('#fp-import-input').setInputFiles(file);
  await expect(page.locator('.fp-review-deletion')).toHaveText('Previous text');
  await expect(page.locator('.fp-review-insertion')).toHaveText('Revised text');
  const downloading=page.waitForEvent('download');
  await menu(page,'File','Download','Word document (.docx)');
  const asset=await downloading;
  if(process.env.OFFICE_OUTPUT) await asset.saveAs(join(process.env.OFFICE_OUTPUT,'review.docx'));
  const bytes=await readFile((await asset.path())!);
  const source=await (await JSZip.loadAsync(bytes)).file('word/document.xml')!.async('text');
  expect(source).toContain('<w:delText xml:space="preserve">Previous text</w:delText>');
  await page.locator('#fp-import-input').setInputFiles({...file,name:'tracked-roundtrip.docx',buffer:bytes});
  await expect(page.locator('#fp-title-input')).toHaveValue('tracked-roundtrip');
  await expect(page.locator('.fp-review-insertion')).toHaveText('Revised text');
  await expect(page.locator('.fp-review-deletion')).toHaveText('Previous text');
});

test('OpenDocument tracks changes through export and offers exact source recovery when canceled',async({page})=>{
  await blank(page);
  const zip=new JSZip();
  zip.file('mimetype','application/vnd.oasis.opendocument.text',{compression:'STORE'});
  zip.file('content.xml','<office:document-content xmlns:office="'+office+'" xmlns:text="'+text+'" xmlns:dc="http://purl.org/dc/elements/1.1/"><office:body><office:text><text:tracked-changes text:track-changes="false"><text:changed-region text:id="d1"><text:deletion><office:change-info><dc:creator>Reviewer</dc:creator><dc:date>2025-06-12T12:00:00Z</dc:date></office:change-info><text:p>Previous text</text:p></text:deletion></text:changed-region><text:changed-region text:id="i1"><text:insertion><office:change-info><dc:creator>Reviewer</dc:creator><dc:date>2025-06-12T12:00:00Z</dc:date></office:change-info></text:insertion></text:changed-region></text:tracked-changes><text:p><text:change text:change-id="d1"/><text:change-start text:change-id="i1"/>Revised text<text:change-end text:change-id="i1"/></text:p></office:text></office:body></office:document-content>');
  const buffer=await zip.generateAsync({type:'nodebuffer'});
  const file={name:'tracked.odt',mimeType:'application/octet-stream',buffer};
  let approve=false;
  page.on('dialog',async dialog=>{
    expect(dialog.message()).toContain('Pending OpenDocument text changes remain editable');
    if(approve) await dialog.accept();
    else await dialog.dismiss();
  });
  await page.locator('#fp-import-input').setInputFiles(file);
  const downloading=page.waitForEvent('download');
  await page.getByRole('button',{name:'Download original'}).click();
  expect(await readFile((await (await downloading).path())!)).toEqual(buffer);
  approve=true;
  await page.locator('#fp-import-input').setInputFiles(file);
  await expect(page.locator('.fp-review-insertion')).toHaveText('Revised text');
  await expect(page.locator('.fp-review-deletion')).toHaveText('Previous text');
  const exporting=page.waitForEvent('download');
  await menu(page,'File','Download','OpenDocument text (.odt)');
  const asset=await exporting;
  if(process.env.OFFICE_OUTPUT) await asset.saveAs(join(process.env.OFFICE_OUTPUT,'review.odt'));
  const bytes=await readFile((await asset.path())!);
  await page.locator('#fp-import-input').setInputFiles({...file,name:'tracked-roundtrip.odt',buffer:bytes});
  await expect(page.locator('#fp-title-input')).toHaveValue('tracked-roundtrip');
  await expect(page.locator('.fp-review-insertion')).toHaveText('Revised text');
  await expect(page.locator('.fp-review-deletion')).toHaveText('Previous text');
});

for (const kind of ['docx','odt'] as const) {
  test(kind+' imports pending changes reserialized by independent Writer',async({page})=>{
    await blank(page);
    page.on('dialog',dialog=>dialog.accept());
    await page.locator('#fp-import-input').setInputFiles(join('tests','fixtures','office','tracked-writer.'+kind));
    await expect(page.locator('.fp-review-deletion')).toHaveText('Previous text');
    await expect(page.locator('.fp-review-insertion')).toHaveText('Revised text');
    await expect(page.getByRole('complementary',{name:'Review changes'})).toBeVisible();
  });
}

test('OpenDocument export refuses undated revisions that Writer would flatten',async({page})=>{
  await blank(page);
  const zip=new JSZip();
  zip.file('word/document.xml','<w:document xmlns:w="'+word+'"><w:body><w:p><w:ins w:id="1"><w:r><w:t>Undated change</w:t></w:r></w:ins></w:p></w:body></w:document>');
  page.on('dialog',dialog=>dialog.accept());
  await page.locator('#fp-import-input').setInputFiles({name:'undated.docx',mimeType:'application/octet-stream',buffer:await zip.generateAsync({type:'nodebuffer'})});
  await expect(page.locator('.fp-review-insertion')).toHaveText('Undated change');
  await menu(page,'File','Download','OpenDocument text (.odt)');
  await expect(page.getByText(/OpenDocument export requires dated tracked changes/)).toBeVisible();
  await expect(page.locator('.fp-review-insertion')).toHaveText('Undated change');
});
