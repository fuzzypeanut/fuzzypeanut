import { authorOf, checkReviewExport, dateOf, sourceChange } from './review';
import { docFromJSON } from '../../model/document';
import { commentMarker, marker, markNotes, readNotes, type OfficeNote } from './notes';
import JSZip from 'jszip';
import type {Mark,Node as PMNode} from 'prosemirror-model';
import {schema} from '../../model/schema';
import {DEFAULT_HEADER_FOOTER, DEFAULT_PAGE, pageDimensionsPt, type HeaderFooterContent} from '../../model/page';
import type {DocumentFormat} from '../types';
import {openOfficeArchive} from './archive';
import {XML,attribute,child,children,descendants,documentContent,escape,exportImage,guardArchive,imageNode,map,notSupported,packagePath,resolvePage,safeLink,xml} from './common';

const mime='application/vnd.oasis.opendocument.text';
const ns={dc:'http://purl.org/dc/elements/1.1/',office:'urn:oasis:names:tc:opendocument:xmlns:office:1.0',text:'urn:oasis:names:tc:opendocument:xmlns:text:1.0',style:'urn:oasis:names:tc:opendocument:xmlns:style:1.0',table:'urn:oasis:names:tc:opendocument:xmlns:table:1.0',draw:'urn:oasis:names:tc:opendocument:xmlns:drawing:1.0',fo:'urn:oasis:names:tc:opendocument:xmlns:xsl-fo-compatible:1.0',svg:'urn:oasis:names:tc:opendocument:xmlns:svg-compatible:1.0',xlink:'http://www.w3.org/1999/xlink'};
const namespaces=Object.entries(ns).map(([prefix,uri])=>'xmlns:'+prefix+'="'+uri+'"').join(' ')+' office:version="1.3"';
function length(value:string|undefined) {
  if (!value) return undefined;
  const [,number,unit]=/^(-?\d+(?:\.\d+)?)(pt|in|cm|mm|pc|px)$/.exec(value)??[];
  if (!number) return notSupported('an unsupported measurement');
  const points=Number(number)*({pt:1,in:72,cm:72/2.54,mm:72/25.4,pc:12,px:.75}[unit]!);
  if (!Number.isFinite(points)||Math.abs(points)>10_000) return notSupported('a measurement outside the editor limits');
  return points;
}
function count(value:string|undefined,limit:number) {
  const n=Number(value??1);
  if (!Number.isSafeInteger(n)||n<1||n>limit) return notSupported('an excessive repetition or span');
  return n;
}
const alignments:Record<string,string>={start:'left',end:'right',left:'left',right:'right',center:'center',justify:'justify'};
const color=(value:string|undefined)=>value&&/^#[0-9a-f]{6}$/i.test(value)?value:undefined;
const nodeName=(node:Element)=>Object.entries(ns).find(([,uri])=>uri===node.namespaceURI)?.[0]+':'+node.localName;

export const odtFormat:DocumentFormat={
  id:'odt',label:'OpenDocument text (.odt)',extension:'odt',mimeType:mime,
  async import(file,filename) {
    if(file.size>16*1024*1024) throw new Error('ODT packages must be 16 MiB or smaller.');
    const zip=await openOfficeArchive(await file.arrayBuffer());
    guardArchive(zip);
  const imageBudget={count:0,pixels:0,encodedBytes:0};
    if(await zip.file('mimetype')?.async('string')!==mime) return notSupported('an unsupported OpenDocument format');
    const content=(await xml(zip,'content.xml'))!;
    const manifest=await xml(zip,'META-INF/manifest.xml',true);
    if(manifest&&descendants(manifest,'encryption-data').length) return notSupported('encrypted files');
    const styles=await xml(zip,'styles.xml',true);
    if(nodeName(content)!=='office:document-content') return notSupported('an unsupported OpenDocument content part');
    for(const root of [content,styles]) {
      if(!root) continue;
      for(const [tag,label] of Object.entries({script:'scripts','event-listeners':'event handlers',section:'sections',note:'footnotes or endnotes',object:'embedded objects',plugin:'embedded plugins','text-box':'floating text boxes'})) {
        if(descendants(root,tag).length) notSupported(label);
      }
    }
    const body=child(child(content,'body'),'text');
    if(!body) throw new Error('ODT document body is missing.');
    const changes=new Map<string,{ mark:Mark; text:Element[] }>();
    const registry=child(body,'tracked-changes');
    if(attribute(registry,'protection-key')) return notSupported('protected tracked changes');
    for(const region of children(registry)){
      const id=attribute(region,'id');
      const revision=children(region)[0];
      const type=revision?.localName;
      if(region.localName!=='changed-region'||!id||changes.has(id)||changes.size>=1024||
        (type!=='insertion'&&type!=='deletion')||children(region).length!==1)
        return notSupported('unsupported OpenDocument tracked changes');
      const text=children(revision,'p');
      const meta=child(revision,'change-info');
      if(children(revision).some(el=>!['change-info','p'].includes(el.localName))||
        (type==='insertion'&&text.length)||(type==='deletion'&&(text.length!==1||
          children(text[0]).some(el=>!['span','s'].includes(el.localName)))))
        return notSupported('tracked structural or non-text OpenDocument changes');
      changes.set(id,{ mark:sourceChange(type,child(meta,'creator')?.textContent??'',child(meta,'date')?.textContent??''),text });
    }
    const occurrences=new Map<string,Element[]>();
    for(const tag of ['change-start','change-end','change']) {
      for(const element of descendants(body,tag)) {
        const id=attribute(element,'change-id');
        if(!id||!changes.has(id)||element.parentElement?.localName!=='p')
          return notSupported('tracked changes outside paragraph text');
        const spans=occurrences.get(id)??[];
        spans.push(element);
        occurrences.set(id,spans);
      }
    }
    for(const [id,{mark}] of changes) {
      const spans=occurrences.get(id)??[];
      if(mark.attrs.kind==='deletion' ? spans.length!==1||spans[0].localName!=='change' :
        spans.length!==2||spans[0].localName!=='change-start'||spans[1].localName!=='change-end'||
        spans[0].parentElement!==spans[1].parentElement||!(spans[0].compareDocumentPosition(spans[1])&Node.DOCUMENT_POSITION_FOLLOWING))
        return notSupported('unpaired or complex OpenDocument tracked changes');
    }
    registry?.remove();
    const roots=[styles,content].filter((root):root is Element=>!!root);
    const collect=(tag:string)=>new Map(roots.flatMap(root=>descendants(root,tag)).map(el=>[attribute(el,'name'),el]));
    const definitions=collect('style');
    const lists=collect('list-style');
    const warnings=new Set<string>();
    if(changes.size) warnings.add('Pending OpenDocument text changes remain editable. Imported changes are stored under your account, with source author names and dates retained as supplied by the file.');
    const notes=new Map<string,OfficeNote>();
    const usedMasters=new Set<string>();
    const styleChain=(name:string|undefined,family:string)=>{
      const chain:Element[]=[];
      const seen=new Set<string>();
      while(name&&definitions.has(name)){
        if(seen.has(name)||chain.length>=12) return notSupported('cyclic or deeply nested OpenDocument styles');
        seen.add(name);
        const style=definitions.get(name)!;
        chain.unshift(style);
        name=attribute(style,'parent-style-name');
      }
      const defaults=roots.flatMap(root=>descendants(root,'default-style')).find(el=>attribute(el,'family')===family);
      if(defaults) chain.unshift(defaults);
      return chain;
    };
    function marks(styles:Element[], inherited:Mark[]):Mark[] {
      const result=new Map(inherited.map(mark=>[mark.type.name,mark]));
      for(const definition of styles){
        const p=child(definition,'text-properties');
        for(const [type,key,off] of [['bold','font-weight','normal'],['italic','font-style','normal'],['underline','text-underline-style','none'],['strike','text-line-through-style','none']]){
          const setting=attribute(p,key);
          if(setting===off) result.delete(type);
          else if(setting) result.set(type,schema.mark(type));
        }
        const font=attribute(p,'font-family')??attribute(p,'font-name');
        if(font&&/^[\p{L}\p{N} _.-]{1,100}$/u.test(font)) result.set('fontFamily',schema.mark('fontFamily',{family:font}));
        else if(font) warnings.add('Some font names require substitution.');
        const fontSize=attribute(p,'font-size');
        if(fontSize?.endsWith('%')) warnings.add('Relative font sizes may differ.');
        else if(fontSize) result.set('fontSize',schema.mark('fontSize',{size:length(fontSize)}));
        for(const [type,key] of [['color','color'],['highlight','background-color']]){
          const value=color(attribute(p,key));
          if(value) result.set(type,schema.mark(type,{color:value}));
        }
        const position=attribute(p,'text-position');
        if(position?.startsWith('super')) result.set('superscript',schema.mark('superscript'));
        if(position?.startsWith('sub')) result.set('subscript',schema.mark('subscript'));
      }
      return [...result.values()];
    }
    async function inline(parent:Element,active:Mark[]):Promise<PMNode[]> {
      const result:PMNode[]=[];
      let insertion: string | undefined;
      for(const item of Array.from(parent.childNodes)){
        const marksHere=insertion?[...active,changes.get(insertion)!.mark]:active;
        if(item.nodeType===3&&item.textContent){result.push(schema.text(item.textContent,marksHere));continue;}
        if(item.nodeType!==1) continue;
        const element=item as Element;
        const tag=nodeName(element);
        if(marksHere.some(mark=>mark.type===schema.marks.reviewChange)&&!['text:span','text:s','text:change-end'].includes(tag))
          return notSupported('non-text content inside a tracked change');
        switch(tag){
          case 'text:change-start':
            insertion=attribute(element,'change-id');
            break;
          case 'text:change-end':
            if(insertion!==attribute(element,'change-id')) return notSupported('overlapping tracked text changes');
            insertion=undefined;
            break;
          case 'text:change':{
            const change=changes.get(attribute(element,'change-id')??'');
            if(!change) return notSupported('an unknown tracked change');
            result.push(...await inline(change.text[0],[...active,change.mark]));
            break;
          }
          case 'text:span':result.push(...await inline(element,marks(styleChain(attribute(element,'style-name'),'text'),marksHere)));break;
          case 'text:a':result.push(...await inline(element,[...marksHere,schema.mark('link',{href:safeLink(attribute(element,'href')??'')})]));break;
          case 'text:s':result.push(schema.text(' '.repeat(count(attribute(element,'c'),4096)),marksHere));break;
          case 'text:tab':result.push(schema.text('\t',active));break;
          case 'text:line-break':result.push(schema.node('hard_break'));break;
          case 'text:soft-page-break':break;
          case 'office:annotation':{
            const name=attribute(element,'name')??'';
            if(!/^[\w.-]{1,100}$/.test(name)||notes.has(name)||notes.size>=100) return notSupported('invalid OpenDocument comments');
            const paragraphs=children(element,'p');
            if(children(element).some(el=>!['creator','date','p'].includes(el.localName))||paragraphs.some(p=>children(p).length))
              return notSupported('formatted or threaded OpenDocument comments');
            notes.set(name,{body:paragraphs.map(p=>p.textContent??'').join('\n'),author:child(element,'creator')?.textContent??'',date:child(element,'date')?.textContent??''});
            result.push(commentMarker('start',name));
            break;
          }
          case 'office:annotation-end':{
            const name=attribute(element,'name')??'';
            if(!notes.has(name)) return notSupported('an OpenDocument comment without its opening anchor');
            result.push(commentMarker('end',name));break;
          }
          case 'draw:frame':{
            if(attribute(element,'anchor-type')!=='as-char') return notSupported('a floating image');
            const image=child(element,'image');
            if(!image||children(element,'image').length!==1) return notSupported('a non-image frame or alternate image');
            result.push(await imageNode(zip,imageBudget,packagePath('',attribute(image,'href')??''),{
              alt:child(element,'title')?.textContent??attribute(element,'name'),width:(length(attribute(element,'width'))||0)/.75||undefined,height:(length(attribute(element,'height'))||0)/.75||undefined,
            }));break;
          }
          default:return notSupported('unsupported inline content ('+element.localName+')');
        }
      }
      if(insertion) return notSupported('an unclosed tracked text change');
      return result;
    }
    async function blocks(parent:Element):Promise<PMNode[]> {
      const result:PMNode[]=[];
      for(const el of children(parent)){
        switch(nodeName(el)){
          case 'text:p':case 'text:h':{
            const name=attribute(el,'style-name');
            const chain=styleChain(name,'paragraph');
            const master=chain.map(definition=>attribute(definition,'master-page-name')).filter(Boolean).at(-1);
            if(master) usedMasters.add(master);
            const defs=Object.assign({},...chain.map(style=>Object.fromEntries(Array.from(child(style,'paragraph-properties')?.attributes??[]).map(attr=>[attr.localName,attr.value]))));
            const attrs={align:alignments[defs['text-align']]??'left',rightIndent:length(defs['margin-right'])??0,
              indent:length(defs['margin-left'])??0,firstIndent:length(defs['text-indent'])??0,
              spaceBefore:length(defs['margin-top'])??0,spaceAfter:length(defs['margin-bottom'])??0,
              lineHeight:/^\d+(?:\.\d+)?%$/.test(defs['line-height']??'')?Number(defs['line-height'].slice(0,-1))/100:null};
            if(defs['line-height']&&!attrs.lineHeight) warnings.add('An exact line height was replaced with the editor default.');
            if(name&&!/^([PT]\d+|FP\d+|Standard|Text_20_body|Title|Subtitle|Heading_20_[1-6])$/.test(name))
              warnings.add('Custom style definitions are converted to editable formatting. Their original names are not retained.');
            if(defs['break-before']==='page') result.push(schema.node('page_break'));
            const nativeName=chain.map(definition=>attribute(definition,'name')).reverse().find(id=>/^(Title|Subtitle|Heading_20_[1-6])$/.test(id??''));
            const level=el.localName==='h'?count(attribute(el,'outline-level'),6):Number(nativeName?.match(/Heading_20_([1-6])/)?.[1]??0);
            const id=level?'h'+level:nativeName==='Title'?'title':nativeName==='Subtitle'?'subtitle':'normal';
            const content=await inline(el,marks(chain,[]));
            if(content.length||defs['break-before']!=='page') result.push(schema.node('paragraph',{...attrs,style:id},content));
            if(defs['break-after']==='page') result.push(schema.node('page_break'));
            break;
          }
          case 'text:list':{
            const style=lists.get(attribute(el,'style-name'));
            const definition=children(style??null)[0];
            if(!definition||!['list-level-style-bullet','list-level-style-number'].includes(definition.localName)) return notSupported('a nested or custom list numbering style');
            const ordered=definition.localName==='list-level-style-number';
            if(ordered&&!['1',undefined].includes(attribute(definition,'num-format'))) return notSupported('nondecimal list numbering');
            if(attribute(el,'continue-list')||attribute(el,'continue-numbering')==='true') return notSupported('continued numbering across separate lists');
            const items:PMNode[]=[];
            for(const item of children(el)){
              if(item.localName!=='list-item'||attribute(item,'start-value')) return notSupported('a custom list item');
              const inside=await blocks(item);
              if(inside[0]?.type.name!=='paragraph') inside.unshift(schema.node('paragraph'));
              items.push(schema.node('list_item',null,inside));
            }
            result.push(schema.node(ordered?'ordered_list':'bullet_list',ordered?{order:count(attribute(definition,'start-value'),100_000)}:null,items));
            break;
          }
          case 'table:table':{
            const rows:PMNode[]=[];
            const readRow=async(row:Element,header:boolean)=>{
              if(count(attribute(row,'number-rows-repeated'),1)!==1) return;
              const cells:PMNode[]=[];
              for(const cell of children(row)){
                if(cell.localName==='covered-table-cell') continue;
                if(cell.localName!=='table-cell'||count(attribute(cell,'number-columns-repeated'),1)!==1) return notSupported('a repeated or unsupported table cell');
                const colspan=count(attribute(cell,'number-columns-spanned'),40);
                const rowspan=count(attribute(cell,'number-rows-spanned'),50);
                const content=await blocks(cell);
                cells.push(schema.node(header?'table_header':'table_cell',{colspan,rowspan},content.length?content:[schema.node('paragraph')]));
              }
              rows.push(schema.node('table_row',null,cells));
            };
            for(const row of children(el)){
              if(row.localName==='table-row') await readRow(row,false);
              else if(row.localName==='table-header-rows') for(const head of children(row,'table-row')) await readRow(head,true);
              else if(!['table-column','table-columns'].includes(row.localName)) return notSupported('an unsupported table structure');
            }
            warnings.add('Table widths, borders and cell styling may differ.');
            result.push(schema.node('table',null,rows));break;
          }
          case 'text:sequence-decls':break;
          default:return notSupported('unsupported document content ('+el.localName+')');
        }
      }
      return result;
    }
    const blocksInOrder=await blocks(body);
    const masters=roots.flatMap(root=>descendants(root,'master-page'));
    if(usedMasters.size>1) return notSupported('multiple page layouts or sections');
    const masterName=[...usedMasters][0]??'Standard';
    const master=masters.find(el=>attribute(el,'name')===masterName)??masters[0];
    const hf=structuredClone(DEFAULT_HEADER_FOOTER);
    for(const part of children(master??null)){
      if(!['header','header-first','footer','footer-first'].includes(part.localName)) return notSupported('a different left-page header or footer');
      const first=part.localName.endsWith('-first');
      const footer=part.localName.startsWith('footer');
      const slots=first?(footer?hf.firstFooter:hf.firstHeader):(footer?hf.footer:hf.header);
      hf.differentFirstPage ||= first;
      for(const paragraph of children(part)){
        if(nodeName(paragraph)!=='text:p') return notSupported('non-paragraph content in a header or footer');
        const properties=styleChain(attribute(paragraph,'style-name'),'paragraph').map(style=>attribute(child(style,'paragraph-properties'),'text-align')).filter(Boolean);
        const align=(alignments[properties.at(-1)??'start']??'left');
        if(align==='justify') return notSupported('a justified header or footer');
        const slot=align as keyof HeaderFooterContent;
        let value='';
        for(const item of Array.from(paragraph.childNodes)){
          if(item.nodeType===3){value+=item.textContent;continue;}
          if(item.nodeType!==1) continue;
          const el=item as Element;
          if(nodeName(el)==='text:page-number') value+='{page}';
          else if(nodeName(el)==='text:page-count') value+='{pages}';
          else if(nodeName(el)==='text:s') value+=' '.repeat(count(attribute(el,'c'),1024));
          else return notSupported('formatted or dynamic content in a header or footer');
        }
        if(slots[slot]&&value) return notSupported('a multi-line header or footer');
        slots[slot]=value;
      }
    }
    const layout=roots.flatMap(root=>descendants(root,'page-layout')).find(el=>attribute(el,'name')===attribute(master??null,'page-layout-name'));
    const p=child(layout??null,'page-layout-properties');
    const normal=pageDimensionsPt(DEFAULT_PAGE);
    const page=p?resolvePage(length(attribute(p,'page-width'))??normal.width,length(attribute(p,'page-height'))??normal.height,{
      top:length(attribute(p,'margin-top'))??DEFAULT_PAGE.margins.top,right:length(attribute(p,'margin-right'))??DEFAULT_PAGE.margins.right,
      bottom:length(attribute(p,'margin-bottom'))??DEFAULT_PAGE.margins.bottom,left:length(attribute(p,'margin-left'))??DEFAULT_PAGE.margins.left,
    }):undefined;
    if(notes.size) warnings.add('OpenDocument comments will be saved under your account. Original author and date labels are preserved inside the comment text.');
    return {title:filename.replace(/\.odt$/i,''),...readNotes(docFromJSON(documentContent(blocksInOrder,page,hf)),notes),warnings:[...warnings]};
  },
  async export({doc,comments}){
    checkReviewExport(doc);
    doc=markNotes(doc,comments);
    const hf=doc.attrs.headerFooter;
    if((hf.headerMargin!==36||hf.footerMargin!==36)&&[hf.header,hf.footer,hf.firstHeader,hf.firstFooter].some(slots=>Object.values(slots).some(Boolean))) return notSupported('custom header or footer offsets');
    if(hf.startNumber!==1) return notSupported('custom starting page numbers');
    if(doc.attrs.page.color!=='#ffffff') return notSupported('a custom page background');
    const zip=new JSZip();
    zip.file('mimetype',mime,{compression:'STORE'});
    const styles=new Map<string,string>();
    const listStyles=new Map<string,string>();
    const images:string[]=[];
    const revisions:string[]=[];
    function style(family:string,properties:string){
      const key=family+'|'+properties;
      if(!styles.has(key)) styles.set(key,'FP'+(styles.size+1));
      return styles.get(key)!;
    }
    function inline(node:PMNode):string{
      const point=marker(node);
      if(point){
        const name='office-note-'+point.id;
        if(point.edge==='end') return '<office:annotation-end office:name="'+name+'"/>';
        const note=comments[Number(point.id)];
        return '<office:annotation office:name="'+name+'"><dc:creator>'+escape(note.authorName)+'</dc:creator><dc:date>'+new Date(note.createdAt).toISOString()+'</dc:date>'+
          note.body.split('\n').map(line=>'<text:p>'+escape(line)+'</text:p>').join('')+'</office:annotation>';
      }
      if(node.type.name==='hard_break') return '<text:line-break/>';
      if(node.type.name==='image'){
        const image=exportImage(zip,'Pictures',images.length+1,node);
        images.push('<manifest:file-entry manifest:full-path="'+image.path+'" manifest:media-type="'+image.type+'"/>');
        return '<draw:frame text:anchor-type="as-char" svg:width="'+(node.attrs.width??96)*.75+'pt" svg:height="'+(node.attrs.height??96)*.75+'pt"><svg:title>'+escape(node.attrs.alt??'')+'</svg:title><draw:image xlink:href="'+image.path+'" xlink:type="simple" xlink:show="embed" xlink:actuate="onLoad"/></draw:frame>';
      }
      if(!node.isText) return notSupported('an unsupported inline element');
      let body=escape(node.text??'').replace(/ +/g,text=>'<text:s text:c="'+text.length+'"/>').replace(/\t/g,'<text:tab/>');
      const props:string[]=[];
      const review=node.marks.find(mark=>mark.type===schema.marks.reviewChange);
      for(const mark of node.marks){
        const attr=(name:string,value:unknown)=>props.push(name+'="'+escape(value)+'"');
        switch(mark.type.name){
          case 'reviewChange':break;
          case 'bold':attr('fo:font-weight','bold');break;
          case 'italic':attr('fo:font-style','italic');break;
          case 'underline':attr('style:text-underline-style','solid');break;
          case 'strike':attr('style:text-line-through-style','solid');break;
          case 'fontFamily':attr('fo:font-family',mark.attrs.family);break;
          case 'fontSize':attr('fo:font-size',mark.attrs.size+'pt');break;
          case 'color':attr('fo:color',mark.attrs.color);break;
          case 'highlight':attr('fo:background-color',mark.attrs.color);break;
          case 'subscript':attr('style:text-position','sub 58%');break;
          case 'superscript':attr('style:text-position','super 58%');break;
          case 'link':body='<text:a xlink:href="'+escape(safeLink(mark.attrs.href))+'" xlink:type="simple">'+body+'</text:a>';break;
          default:return notSupported('an unsupported text style');
        }
      }
      body=props.length?'<text:span text:style-name="'+style('text','<style:text-properties '+props.join(' ')+'/>')+'">'+body+'</text:span>':body;
      if(!review) return body;
      if(node.marks.some(mark=>mark.type===schema.marks.link)||/[\r\n\t]/.test(node.text!))
        return notSupported('tracked hyperlinks or line controls');
      const id='change-'+(revisions.length+1);
      const kind=review.attrs.kind;
      const date=dateOf(review);
      if(!date) throw new Error('OpenDocument export requires dated tracked changes. Use DOCX or FuzzyPeanut document to keep these changes editable.');
      const meta='<office:change-info><dc:creator>'+escape(authorOf(review))+'</dc:creator>'+
        '<dc:date>'+date+'</dc:date></office:change-info>';
      revisions.push('<text:changed-region xml:id="'+id+'" text:id="'+id+'"><text:'+kind+'>'+meta+
        (kind==='deletion'?'<text:p>'+body+'</text:p>':'')+'</text:'+kind+'></text:changed-region>');
      return kind==='deletion'?'<text:change text:change-id="'+id+'"/>':
        '<text:change-start text:change-id="'+id+'"/>'+body+'<text:change-end text:change-id="'+id+'"/>';
    }
    function block(node:PMNode):string{
      const attrs=node.attrs;
      switch(node.type.name){
        case 'paragraph':case 'heading':{
          const heading=/^h[1-6]$/.test(attrs.style);
          const name=style('paragraph','<style:paragraph-properties fo:text-align="'+escape(attrs.align??'start')+'" fo:margin-left="'+attrs.indent+'pt" fo:text-indent="'+attrs.firstIndent+'pt" fo:margin-top="'+(attrs.spaceBefore??0)+'pt" fo:margin-bottom="'+(attrs.spaceAfter??0)+'pt" fo:margin-right="'+attrs.rightIndent+'pt"'+(attrs.lineHeight?' fo:line-height="'+(attrs.lineHeight*100)+'%"':'')+'/>');
          const tag=heading?'h':'p';
          return '<text:'+tag+' text:style-name="'+name+'"'+(heading?' text:outline-level="'+attrs.style.slice(1)+'"':'')+'>'+map(node,inline)+'</text:'+tag+'>';
        }
        case 'page_break':return '<text:p text:style-name="'+style('paragraph','<style:paragraph-properties fo:break-before="page"/>')+'"/>';
        case 'ordered_list':case 'bullet_list':{
          const ordered=node.type.name==='ordered_list';
          if(attrs.listStyle!==(ordered?'decimal':'disc')) return notSupported('custom list markers');
          const key=ordered?'number-'+attrs.order:'bullet';
          if(!listStyles.has(key)) listStyles.set(key,'List'+(listStyles.size+1));
          return '<text:list text:style-name="'+listStyles.get(key)+'">'+map(node,item=>'<text:list-item>'+map(item,block)+'</text:list-item>')+'</text:list>';
        }
        case 'table':return '<table:table>'+map(node,block)+'</table:table>';
        case 'table_row':return '<table:table-row>'+map(node,block)+'</table:table-row>';
        case 'table_cell':case 'table_header':
          if(attrs.rowspan!==1) return notSupported('vertically merged table cells');
          return '<table:table-cell'+(attrs.colspan>1?' table:number-columns-spanned="'+attrs.colspan+'"':'')+'>'+map(node,block)+'</table:table-cell>'+'<table:covered-table-cell/>'.repeat(attrs.colspan-1);
        default:return notSupported('an unsupported document structure ('+node.type.name+')');
      }
    }
    function headerOrFooter(tag:string,slots:HeaderFooterContent,first=false){
      const paragraphs=Object.entries(slots).filter(([,value])=>value).map(([align,value])=>{
        const name=style('paragraph','<style:paragraph-properties fo:text-align="'+align+'"/>');
        const content=value.split(/(\{pages?\}|\{title\}|\{date\})/).map((part:string)=>{
          if(part==='{page}') return '<text:page-number text:select-page="current"/>';
          if(part==='{pages}') return '<text:page-count/>';
          if(part==='{title}'||part==='{date}') return notSupported('dynamic title or date in a header or footer');
          return escape(part);
        }).join('');
        return '<text:p text:style-name="'+name+'">'+content+'</text:p>';
      }).join('');
      return paragraphs||first?'<style:'+tag+'>'+(paragraphs||'<text:p/>')+'</style:'+tag+'>':'';
    }
    const body=map(doc,block);
    const parts=headerOrFooter('header',hf.header)+headerOrFooter('footer',hf.footer)
      +(hf.differentFirstPage?headerOrFooter('header-first',hf.firstHeader,true)+headerOrFooter('footer-first',hf.firstFooter,true):'');
    const automatic=[...styles].map(([key,name])=>'<style:style style:name="'+name+'" style:family="'+key.slice(0,key.indexOf('|'))+'">'+key.slice(key.indexOf('|')+1)+'</style:style>').join('')
      +[...listStyles].map(([key,name])=>'<text:list-style style:name="'+name+'">'+(key==='bullet'?'<text:list-level-style-bullet text:level="1" text:bullet-char="•"/>':'<text:list-level-style-number text:level="1" style:num-format="1" text:start-value="'+key.slice(7)+'" style:num-suffix="."/>')+'</text:list-style>').join('');
    const page=doc.attrs.page??DEFAULT_PAGE;
    const {width,height}=pageDimensionsPt(page);
    const {top,right,bottom,left}=page.margins;
    zip.file('content.xml',XML+'<office:document-content '+namespaces+'><office:automatic-styles>'+automatic+'</office:automatic-styles><office:body><office:text>'+(revisions.length?'<text:tracked-changes text:track-changes="false">'+revisions.join('')+'</text:tracked-changes>':'')+body+'</office:text></office:body></office:document-content>');
    zip.file('styles.xml',XML+'<office:document-styles '+namespaces+'><office:automatic-styles>'+automatic+'<style:page-layout style:name="Layout"><style:page-layout-properties fo:page-width="'+width+'pt" fo:page-height="'+height+'pt" style:print-orientation="'+page.orientation+'" fo:margin-top="'+top+'pt" fo:margin-right="'+right+'pt" fo:margin-bottom="'+bottom+'pt" fo:margin-left="'+left+'pt"/></style:page-layout></office:automatic-styles><office:master-styles><style:master-page style:name="Standard" style:page-layout-name="Layout">'+parts+'</style:master-page></office:master-styles></office:document-styles>');
    zip.file('META-INF/manifest.xml',XML+'<manifest:manifest xmlns:manifest="urn:oasis:names:tc:opendocument:xmlns:manifest:1.0" manifest:version="1.3"><manifest:file-entry manifest:full-path="/" manifest:media-type="'+mime+'" manifest:version="1.3"/><manifest:file-entry manifest:full-path="content.xml" manifest:media-type="text/xml"/><manifest:file-entry manifest:full-path="styles.xml" manifest:media-type="text/xml"/>'+images.join('')+'</manifest:manifest>');
    return new Blob([await zip.generateAsync({type:'arraybuffer',compression:'DEFLATE'})],{type:mime});
  },
};
