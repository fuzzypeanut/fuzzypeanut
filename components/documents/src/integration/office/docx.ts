import { authorOf, checkReviewExport, dateOf, sourceChange } from './review';
import { docFromJSON } from '../../model/document';
import { commentMarker, marker, markNotes, readNotes, type OfficeNote } from './notes';
import JSZip from 'jszip';
import type {Mark,Node as PMNode} from 'prosemirror-model';
import {schema} from '../../model/schema';
import {DEFAULT_HEADER_FOOTER, DEFAULT_PAGE, pageDimensionsPt, type HeaderFooterContent} from '../../model/page';
import type {DocumentFormat,ExportInput} from '../types';
import {openOfficeArchive} from './archive';
import {XML,attribute,child,children,descendants,documentContent,escape,exportImage,guardArchive,imageNode,map,notSupported,packagePath,resolvePage,safeLink,xml} from './common';

const word='http://schemas.openxmlformats.org/wordprocessingml/2006/main';
const relation='http://schemas.openxmlformats.org/officeDocument/2006/relationships';
const rels='http://schemas.openxmlformats.org/package/2006/relationships';
const mime='application/vnd.openxmlformats-officedocument.wordprocessingml.document';
const namespaces=`xmlns:w="${word}" xmlns:r="${relation}" xmlns:wp="http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:pic="http://schemas.openxmlformats.org/drawingml/2006/picture"`;
const value=(node:Element|null,key:string)=>attribute(child(node,key),'val');
const numeric=(input:string|undefined,divisor=1)=>{
  if (input===undefined) return undefined;
  if (!/^-?\d+$/.test(input)) throw new Error('Invalid DOCX measurement.');
  const result=Number(input)/divisor;
  if (!Number.isFinite(result) || Math.abs(result)>10_000) throw new Error('DOCX measurement is out of range.');
  return result;
};
const wordStyle=(name:string)=>name==='title'?'Title':name==='subtitle'?'Subtitle':/^h[1-6]$/.test(name)?'Heading'+name.slice(1):'Normal';
function editorStyle(id:string) {
  const normalized=id.replace(/[ -]/g,'').toLowerCase();
  return /^heading[1-6]$/.test(normalized)?'h'+normalized.at(-1):['title','subtitle'].includes(normalized)?normalized:'normal';
}

async function readDocx(file:Blob,filename:string) {
  if (file.size>16*1024*1024) throw new Error('DOCX packages must be 16 MiB or smaller.');
  const zip=await openOfficeArchive(await file.arrayBuffer());
  guardArchive(zip);
  const imageBudget={count:0,pixels:0,encodedBytes:0};
  const root=(await xml(zip,'word/document.xml'))!;
  if (root.namespaceURI!==word || root.localName!=='document') return notSupported('an unsupported Word document format');
  for (const [tag,label] of Object.entries({moveFrom:'tracked moves',moveTo:'tracked moves',altChunk:'embedded alternate content',footnoteReference:'footnotes',endnoteReference:'endnotes',object:'embedded objects',pict:'legacy drawings',anchor:'floating illustrations',sdt:'content controls',instrText:'advanced fields',fldSimple:'advanced fields'})) {
    if (descendants(root,tag).length) notSupported(label);
  }
  const changes=[...descendants(root,'ins'),...descendants(root,'del')];
  for (const change of changes) {
    const expected=change.localName==='ins'?'t':'delText';
    if (change.parentElement?.localName!=='p' || !children(change).length ||
      children(change).some(run=>run.localName!=='r'||children(run).some(part=>!['rPr',expected].includes(part.localName))))
      return notSupported('tracked changes outside supported Word paragraph text');
  }
  if (['rPrChange','pPrChange','sectPrChange','tblPrChange','tblGridChange','trPrChange','tcPrChange','numberingChange','cellIns','cellDel','cellMerge','customXmlInsRangeStart','customXmlDelRangeStart'].some(tag=>descendants(root,tag).length))
    return notSupported('tracked formatting or structural changes');
  if (Object.keys(zip.files).some(name=>/\/comments(?:Extended|Extensible|Ids)\.xml$/i.test(name)))
    return notSupported('extended Word comment metadata');
  const body=child(root,'body');
  if (!body) throw new Error('DOCX document body is missing.');
  if (descendants(root,'sectPr').some(section=>section.parentElement!==body)) notSupported('multiple Word sections');
  const relationships=await xml(zip,'word/_rels/document.xml.rels',true);
  if (children(relationships,'Relationship').some(ref=>attribute(ref,'TargetMode')==='External'&&!attribute(ref,'Type')?.endsWith('/hyperlink')))
    return notSupported('an external resource reference');
  const relationshipsById=new Map(children(relationships,'Relationship').map(link=>[attribute(link,'Id'),link]));
  const notes=new Map<string,OfficeNote>();
  const commentRelationship=children(relationships,'Relationship').find(ref=>attribute(ref,'Type')?.endsWith('/comments'));
  if (commentRelationship) {
    const noteXml=await xml(zip,packagePath('word/',attribute(commentRelationship,'Target')??''));
    for (const note of children(noteXml,'comment')) {
      const id=attribute(note,'id');
      if (!id || !/^\d+$/.test(id) || notes.has(id) || notes.size>=100) return notSupported('invalid Word comments');
      if (children(note).some(el=>el.localName!=='p') || children(note,'p').some(p=>children(p).some(el=>!['pPr','r'].includes(el.localName))) ||
          descendants(note,'r').some(run=>children(run).some(el=>!['rPr','t','br','tab','annotationRef'].includes(el.localName))))
        return notSupported('non-text Word comments');
      const body=children(note,'p').map(p=>descendants(p,'r').map(run=>children(run).map(el=>el.localName==='t'?(el.textContent??''):el.localName==='br'?'\n':el.localName==='tab'?'\t':'').join('')).join('')).join('\n');
      notes.set(id,{body,author:attribute(note,'author')??'',date:attribute(note,'date')??''});
    }
  }
  const styleXml=await xml(zip,'word/styles.xml',true);
  const styles=new Map(children(styleXml,'style').map(style=>[attribute(style,'styleId'),style]));
  const numbering=await xml(zip,'word/numbering.xml',true);
  const warnings=new Set<string>();
  if (changes.length) warnings.add('Pending Word text changes remain editable. Imported changes are stored under your account, with source author names and dates retained as supplied by the file.');
  if (notes.size) warnings.add('Word comments will be saved under your account. Original author and date labels are preserved inside the comment text.');
  if (descendants(root,'rPr').some(prop=>children(prop).some(el=>!['rStyle','b','i','u','strike','rFonts','sz','color','shd','vertAlign','highlight','lang','szCs','bCs','iCs','rtl','noProof'].includes(el.localName))))
    warnings.add('Some Word text effects are unavailable in the editor and may look different.');
  const styleChain=(id:string|undefined):Element[]=>{
    const seen=new Set<string>(),chain:Element[]=[];
    while (id && styles.has(id)) {
      if (seen.has(id) || chain.length>=16) return notSupported('cyclic or deeply nested Word styles');
      seen.add(id);
      const style=styles.get(id)!;
      chain.unshift(style);
      id=value(style,'basedOn');
    }
    return chain;
  };

  function runMarks(props:Element[],link?:string) {
    const result=new Map<string,Mark>();
    if (link) result.set('link',schema.mark('link',{href:link}));
    for (const prop of props) {
      for (const [tag,type] of Object.entries({b:'bold',i:'italic',u:'underline',strike:'strike'})) {
        const setting=child(prop,tag);
        if (setting) {
          if (['0','false','none','off'].includes(attribute(setting,'val')??'')) result.delete(type);
          else if (schema.marks[type]) result.set(type,schema.mark(type));
        }
      }
      const family=attribute(child(prop,'rFonts'),'ascii');
      if (family) {
        if (/^[\p{L}\p{N} ._-]{1,100}$/u.test(family)) result.set('fontFamily',schema.mark('fontFamily',{family}));
        else warnings.add('An unrecognized font name was replaced with the editor default.');
      }
      const size=numeric(value(prop,'sz'),2);
      if (size!==undefined && size>0) result.set('fontSize',schema.mark('fontSize',{size}));
      const color=value(prop,'color');
      if (color && /^[\da-f]{6}$/i.test(color)) result.set('color',schema.mark('color',{color:'#'+color}));
      const shading=attribute(child(prop,'shd'),'fill');
      if (shading && /^[\da-f]{6}$/i.test(shading)) result.set('highlight',schema.mark('highlight',{color:'#'+shading}));
      const vertical=value(prop,'vertAlign');
      if (vertical==='superscript'||vertical==='subscript') result.set(vertical,schema.mark(vertical));
      if (child(prop,'highlight')) warnings.add('Word preset highlights may differ from native document colors.');
    }
    return [...result.values()];
  }

  async function paragraph(element:Element):Promise<PMNode[]> {
    const props=child(element,'pPr');
    const styleId=value(props,'pStyle');
    const chain=styleChain(styleId??'Normal');
    const styleName=editorStyle(value(chain.at(-1)??null,'name')??styleId??'Normal');
    if (styleId && styleName==='normal' && !/^normal$|^defaultparagraphfont$/i.test(styleId))
      warnings.add('Custom paragraph styles were imported as editable formatting; their style names are not retained.');
    const attrs:Record<string,unknown>={style:styleName};
    for (const prop of [...chain.map(style=>child(style,'pPr')),props]) {
      const align=value(prop,'jc');
      if (align && ['left','center','right','both'].includes(align)) attrs.align=align==='both'?'justify':align;
      const indentation=child(prop,'ind');
      const left=numeric(attribute(indentation,'left')??attribute(indentation,'start'),20);
      const right=numeric(attribute(indentation,'right')??attribute(indentation,'end'),20);
      const first=numeric(attribute(indentation,'firstLine'),20);
      const hanging=numeric(attribute(indentation,'hanging'),20);
      if (left!==undefined) attrs.indent=left;
      if (right!==undefined) attrs.rightIndent=right;
      if (first!==undefined||hanging!==undefined) attrs.firstIndent=first??-hanging!;
      const spacing=child(prop,'spacing');
      for (const [key,source] of [['spaceBefore','before'],['spaceAfter','after']] as const) {
        const number=numeric(attribute(spacing,source),20);
        if (number!==undefined) attrs[key]=number;
      }
      const line=numeric(attribute(spacing,'line'),240);
      if (line && (!attribute(spacing,'lineRule')||attribute(spacing,'lineRule')==='auto')) attrs.lineHeight=line;
      else if (line) warnings.add('An exact Word line height was converted to the default line height.');
    }
    const result:PMNode[]=[];
    let inline:PMNode[]=[];
    const flush=()=>{result.push(schema.node('paragraph',attrs,inline));inline=[];};
    if (child(props,'pageBreakBefore') && !['0','false','off'].includes(value(props,'pageBreakBefore')??'')) result.push(schema.node('page_break'));
    async function appendRun(run:Element,link?:string,review?:Mark) {
      const prop=child(run,'rPr');
      const characterStyle=value(prop,'rStyle');
      if (characterStyle) warnings.add('Custom character styles were imported as editable formatting; their style names are not retained.');
      const marks=runMarks([...chain.map(style=>child(style,'rPr')), ...styleChain(characterStyle).map(style=>child(style,'rPr')),prop].filter((p):p is Element=>!!p),link);
      for (const part of children(run)) {
        if (review) {
          if (part.localName==='t'||part.localName==='delText') {
            if(part.textContent) inline.push(schema.text(part.textContent,review.addToSet(marks)));
          }
          continue;
        }
        switch (part.localName) {
          case 'rPr': case 'lastRenderedPageBreak': break;
          case 'commentReference': if(!notes.has(attribute(part,'id')??'')) return notSupported('a missing Word comment'); break;
          case 't': if (part.textContent) inline.push(schema.text(part.textContent,marks)); break;
          case 'tab': inline.push(schema.text('\t',marks)); break;
          case 'noBreakHyphen': inline.push(schema.text('\u2011',marks)); break;
          case 'br':
            if (attribute(part,'type')==='page') { if (inline.length) flush(); result.push(schema.node('page_break')); }
            else if (!attribute(part,'type')||attribute(part,'type')==='textWrapping') inline.push(schema.node('hard_break'));
            else notSupported('a column break');
            break;
          case 'cr': inline.push(schema.node('hard_break')); break;
          case 'drawing': {
            const image=descendants(part,'blip')[0];
            const relation=relationshipsById.get(attribute(image,'embed'));
            if (!relation || attribute(image,'link') || attribute(relation,'TargetMode')==='External' || !attribute(relation,'Type')?.endsWith('/image'))
              return notSupported('a linked or unsupported drawing');
            const extent=descendants(part,'extent')[0];
            inline.push(await imageNode(zip,imageBudget,packagePath('word/',attribute(relation,'Target')??''),{
              alt:attribute(descendants(part,'docPr')[0],'descr'),
              width:numeric(attribute(extent,'cx'),9525),height:numeric(attribute(extent,'cy'),9525),
            }));
            break;
          }
          default: return notSupported(`unsupported Word run content (${part.localName})`);
        }
      }
    }
    for (const node of children(element)) {
      if (node.localName==='commentRangeStart'||node.localName==='commentRangeEnd') {
        const id=attribute(node,'id')??'';
        if (!notes.has(id)) return notSupported('a missing Word comment');
        inline.push(commentMarker(node.localName==='commentRangeStart'?'start':'end',id));
      } else if (node.localName==='ins'||node.localName==='del') {
        const review=sourceChange(node.localName==='ins'?'insertion':'deletion',attribute(node,'author'),attribute(node,'date'));
        for(const run of children(node,'r')) await appendRun(run,undefined,review);
      } else if (node.localName==='r') await appendRun(node);
      else if (node.localName==='hyperlink') {
        const link=relationshipsById.get(attribute(node,'id'));
        if (!link || !attribute(link,'Type')?.endsWith('/hyperlink')) return notSupported('an internal bookmark hyperlink');
        for (const run of children(node)) {
          if (run.localName!=='r') return notSupported('unsupported hyperlink content');
          await appendRun(run,safeLink(attribute(link,'Target')??''));
        }
      } else if (!['pPr','bookmarkStart','bookmarkEnd','proofErr'].includes(node.localName)) return notSupported(`unsupported Word paragraph content (${node.localName})`);
    }
    if (inline.length || !result.length) flush();
    return result;
  }

  async function blocks(elements:Element[]):Promise<PMNode[]> {
    const output:PMNode[]=[];
    let list:{id:string;type:string;start:number;items:PMNode[]}|undefined;
    const flush=()=>{
      if (list) output.push(schema.node(list.type,{order:list.start},list.items));
      list=undefined;
    };
    for (const element of elements) {
      if (element.localName==='p') {
        const content=await paragraph(element);
        const num=child(child(element,'pPr'),'numPr');
        const id=value(num,'numId');
        if (id && id!=='0') {
          if (value(num,'ilvl') && value(num,'ilvl')!=='0') return notSupported('nested Word list numbering');
          const instance=children(numbering,'num').find(n=>attribute(n,'numId')===id);
          const abstract=children(numbering,'abstractNum').find(n=>attribute(n,'abstractNumId')===value(instance??null,'abstractNumId'));
          const level=children(abstract??null,'lvl').find(n=>attribute(n,'ilvl')==='0')??null;
          const format=value(level,'numFmt');
          if (!['bullet','decimal'].includes(format??'') || child(instance??null,'lvlOverride')) return notSupported('custom Word list numbering');
          const type=format==='bullet'?'bullet_list':'ordered_list';
          if (!list || list.id!==id) {flush(); list={id,type,start:numeric(value(level,'start'))??1,items:[]};}
          if (content.some(node=>node.type.name!=='paragraph')) return notSupported('page breaks within Word lists');
          list.items.push(schema.node('list_item',null,content));
        } else {flush();output.push(...content);}
      } else if (element.localName==='tbl') {
        flush();
        const rows:PMNode[]=[];
        for (const row of children(element,'tr')) {
          const cells:PMNode[]=[];
          for (const cell of children(row,'tc')) {
            const props=child(cell,'tcPr');
            if (child(props,'vMerge')||child(props,'hMerge')) return notSupported('merged Word table cells');
            const content=await blocks(children(cell).filter(el=>el.localName!=='tcPr'));
            const background=attribute(child(props,'shd'),'fill');
            const colspan=numeric(value(props,'gridSpan'))??1;
            if (colspan<1 || colspan>100) return notSupported('an invalid Word table span');
            cells.push(schema.node(child(child(row,'trPr'),'tblHeader')?'table_header':'table_cell',{
              colspan,background:background&&/^[a-f\d]{6}$/i.test(background)?'#'+background:null,
            },content.length?content:[schema.node('paragraph')]));
          }
          if (!cells.length) return notSupported('an empty Word table row');
          rows.push(schema.node('table_row',null,cells));
        }
        if (!rows.length) return notSupported('an empty Word table');
        output.push(schema.node('table',null,rows));
        warnings.add('Word table widths and pagination may be adjusted to the editor layout.');
      } else if (element.localName!=='sectPr') return notSupported(`unsupported Word body content (${element.localName})`);
    }
    flush();
    return output;
  }

  const section=child(body,'sectPr');
  const size=child(section,'pgSz'),margins=child(section,'pgMar');
  const page=size?resolvePage(numeric(attribute(size,'w'),20)??612,numeric(attribute(size,'h'),20)??792,{
    top:numeric(attribute(margins,'top'),20)??72,right:numeric(attribute(margins,'right'),20)??72,
    bottom:numeric(attribute(margins,'bottom'),20)??72,left:numeric(attribute(margins,'left'),20)??72,
  }):DEFAULT_PAGE;
  const headerFooter=structuredClone(DEFAULT_HEADER_FOOTER);
  headerFooter.differentFirstPage=!!child(section,'titlePg');
  headerFooter.startNumber=numeric(attribute(child(section,'pgNumType'),'start'))??1;
  headerFooter.headerMargin=numeric(attribute(margins,'header'),20)??36;
  headerFooter.footerMargin=numeric(attribute(margins,'footer'),20)??36;
  for (const type of ['header','footer'] as const) {
    for (const reference of children(section,type+'Reference')) {
      const side=attribute(reference,'type');
      if (!['first','default'].includes(side??'')) return notSupported('different even-page headers or footers');
      const ref=relationshipsById.get(attribute(reference,'id'));
      if (!ref || attribute(ref,'TargetMode')==='External' || !attribute(ref,'Type')?.endsWith('/'+type)) return notSupported('an external header or footer');
      const part=(await xml(zip,packagePath('word/',attribute(ref,'Target')??'')))!;
      const slots=(side==='first'?headerFooter[type==='header'?'firstHeader':'firstFooter']:headerFooter[type]);
      for (const paragraph of children(part)) {
        if (paragraph.localName!=='p') return notSupported('a table or object in a Word header or footer');
        const align=value(child(paragraph,'pPr'),'jc');
        const slot=align==='center'||align==='right'?align:'left';
        let text='';
        for (const run of children(paragraph)) {
          if (run.localName==='pPr') continue;
          if (run.localName==='fldSimple') {
            const field=(attribute(run,'instr')??'').trim();
            if (field==='PAGE') text+='{page}';
            else if (field==='NUMPAGES') text+='{pages}';
            else return notSupported('an unsupported Word header or footer field');
          } else if (run.localName==='r' && children(run).every(part=>['rPr','t'].includes(part.localName))) {
            text+=children(run,'t').map(t=>t.textContent).join('');
          } else return notSupported('a complex Word header or footer');
        }
        if (slots[slot] && text) return notSupported('a multi-line Word header or footer');
        slots[slot]+=text;
      }
    }
  }
  const parsed=docFromJSON(documentContent(await blocks(children(body)),page,headerFooter));
  return {title:filename.replace(/\.docx$/i,''),...readNotes(parsed,notes),warnings:[...warnings]};
}

function twips(value:number) {return Math.round(value*20);}
function color(raw:string) {
  if (/^#[\da-f]{6}$/i.test(raw)) return raw.slice(1);
  if (/^#[\da-f]{3}$/i.test(raw)) return [...raw.slice(1)].map(n=>n+n).join('');
  return notSupported('a color outside the DOCX hexadecimal palette');
}

async function writeDocx({doc,comments}:ExportInput) {
  checkReviewExport(doc);
  doc=markNotes(doc,comments);
  const zip=new JSZip();
  const refs:string[]=[];
  const rel=(type:string,target:string,external=false)=>{
    const id='rId'+(refs.length+1);
    refs.push(`<Relationship Id="${id}" Type="${relation}/${type}" Target="${escape(target)}"${external?' TargetMode="External"':''}/>`);
    return id;
  };
  rel('styles','styles.xml');
  rel('numbering','numbering.xml');
  let images=0;
  const lists:string[]=[];
  let changeNumber=0;
  function inline(node:PMNode):string {
    const point=marker(node);
    if (point) return point.edge==='start'?'<w:commentRangeStart w:id="'+point.id+'"/>':
      '<w:commentRangeEnd w:id="'+point.id+'"/><w:r><w:commentReference w:id="'+point.id+'"/></w:r>';
    if (node.type.name==='hard_break') return '<w:r><w:br/></w:r>';
    if (node.type.name==='image') {
      const id=++images;
      const {path}=exportImage(zip,'word/media',id,node);
      const ref=rel('image',path.slice(5));
      const cx=Math.round((node.attrs.width??96)*9525),cy=Math.round((node.attrs.height??96)*9525);
      const label=escape(node.attrs.alt);
      return `<w:r><w:drawing><wp:inline><wp:extent cx="${cx}" cy="${cy}"/><wp:docPr id="${id}" name="Image ${id}" descr="${label}"/><a:graphic><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/picture"><pic:pic><pic:nvPicPr><pic:cNvPr id="${id}" name="Image ${id}"/><pic:cNvPicPr/></pic:nvPicPr><pic:blipFill><a:blip r:embed="${ref}"/><a:stretch><a:fillRect/></a:stretch></pic:blipFill><pic:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="${cx}" cy="${cy}"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></pic:spPr></pic:pic></a:graphicData></a:graphic></wp:inline></w:drawing></w:r>`;
    }
    if (!node.isText) return notSupported(`unsupported editor inline content (${node.type.name})`);
    let props='',link:string|undefined;
    const review=node.marks.find(mark=>mark.type===schema.marks.reviewChange);
    for (const mark of node.marks) {
      const name=mark.type.name;
      if (name==='reviewChange') continue;
      if (name==='link') link=rel('hyperlink',safeLink(mark.attrs.href),true);
      else if (name==='bold') props+='<w:b/>';
      else if (name==='italic') props+='<w:i/>';
      else if (name==='underline') props+='<w:u w:val="single"/>';
      else if (name==='strike') props+='<w:strike/>';
      else if (name==='fontFamily') props+=`<w:rFonts w:ascii="${escape(mark.attrs.family)}" w:hAnsi="${escape(mark.attrs.family)}"/>`;
      else if (name==='fontSize') props+=`<w:sz w:val="${Math.round(mark.attrs.size*2)}"/>`;
      else if (name==='color') props+=`<w:color w:val="${color(mark.attrs.color)}"/>`;
      else if (name==='highlight') props+=`<w:shd w:val="clear" w:fill="${color(mark.attrs.color)}"/>`;
      else if (name==='subscript'||name==='superscript') props+=`<w:vertAlign w:val="${name}"/>`;
      else return notSupported(`unsupported editor marking (${name})`);
    }
    const textTag=review?.attrs.kind==='deletion'?'delText':'t';
    const text=node.text!.split('\t').map(t=>'<w:'+textTag+' xml:space="preserve">'+escape(t)+'</w:'+textTag+'>').join('<w:tab/>');
    const run='<w:r>'+(props?'<w:rPr>'+props+'</w:rPr>':'')+text+'</w:r>';
    if (review) {
      if (link || /[\r\n\t]/.test(node.text!)) return notSupported('tracked hyperlinks or line controls');
      const tag=review.attrs.kind==='deletion'?'del':'ins';
      const date=dateOf(review);
      return '<w:'+tag+' w:id="'+(++changeNumber)+'" w:author="'+escape(authorOf(review))+'"'+(date?' w:date="'+date+'"':'')+'>'+run+'</w:'+tag+'>';
    }
    return link?`<w:hyperlink r:id="${link}">${run}</w:hyperlink>`:run;
  }
  function blocks(node:PMNode,list?:number):string {
    if (node.type.name==='paragraph') {
      const a=node.attrs;
      const align=a.align?`<w:jc w:val="${a.align==='justify'?'both':escape(a.align)}"/>`:'';
      const spacing=`<w:spacing${a.spaceBefore!=null?` w:before="${twips(a.spaceBefore)}"`:''}${a.spaceAfter!=null?` w:after="${twips(a.spaceAfter)}"`:''}${a.lineHeight?` w:line="${Math.round(a.lineHeight*240)}" w:lineRule="auto"`:''}/>`;
      const ind=`<w:ind w:left="${twips(a.indent)}" w:right="${twips(a.rightIndent)}" ${a.firstIndent<0?`w:hanging="${twips(-a.firstIndent)}"`:`w:firstLine="${twips(a.firstIndent)}"`}/>`;
      return `<w:p><w:pPr><w:pStyle w:val="${wordStyle(a.style)}"/>${list?`<w:numPr><w:ilvl w:val="0"/><w:numId w:val="${list}"/></w:numPr>`:''}${spacing}${ind}${align}</w:pPr>${map(node,inline)}</w:p>`;
    }
    if (node.type.name==='page_break') return '<w:p><w:r><w:br w:type="page"/></w:r></w:p>';
    if (node.type.name==='bullet_list'||node.type.name==='ordered_list') {
      const type=node.type.name==='bullet_list'?'bullet':'decimal';
      if (node.attrs.listStyle!==(type==='bullet'?'disc':'decimal')) return notSupported('custom list markers');
      const id=lists.length+1;
      lists.push(`<w:abstractNum w:abstractNumId="${id}"><w:multiLevelType w:val="singleLevel"/><w:lvl w:ilvl="0"><w:start w:val="${node.attrs.order??1}"/><w:numFmt w:val="${type}"/><w:lvlText w:val="${type==='bullet'?'•':'%1.'}"/><w:lvlJc w:val="left"/></w:lvl></w:abstractNum>`);
      return map(node,item=>{
        if (item.childCount!==1) return notSupported('nested lists or multiple paragraphs within a list item');
        return blocks(item.firstChild!,id);
      });
    }
    if (node.type.name==='table') return '<w:tbl><w:tblPr><w:tblW w:w="0" w:type="auto"/></w:tblPr>'+map(node,row=>
      '<w:tr>'+(row.firstChild?.type.name==='table_header'?'<w:trPr><w:tblHeader/></w:trPr>':'')+map(row,cell=>{
        if (cell.attrs.rowspan!==1) return notSupported('vertical table merges');
        return `<w:tc><w:tcPr>${cell.attrs.colspan>1?`<w:gridSpan w:val="${cell.attrs.colspan}"/>`:''}${cell.attrs.background?`<w:shd w:val="clear" w:fill="${color(cell.attrs.background)}"/>`:''}</w:tcPr>${map(cell,node=>blocks(node))}</w:tc>`;
      })+'</w:tr>')+'</w:tbl>';
    return notSupported(`unsupported editor block (${node.type.name})`);
  }
  const rendered=map(doc,node=>blocks(node));
  const {page,headerFooter:hf}=doc.attrs;
  const dimensions=pageDimensionsPt(page);
  if (page.color!=='#ffffff') notSupported('a custom page background');
  const parts:string[]=[];
  const refsTags:string[]=[];
  function headerOrFooter(type:'header'|'footer',side:'default'|'first',slots:HeaderFooterContent) {
    if (!Object.values(slots).some(Boolean) && side!=='first') return;
    const path=`${type}-${side}.xml`;
    const tag=type==='header'?'hdr':'ftr';
    const paras=Object.entries(slots).filter(([,text])=>text).map(([align,text])=>{
      const content=text.split(/(\{pages?\}|\{title\}|\{date\})/).map((part:string)=>{
        if (part==='{page}'||part==='{pages}') return `<w:fldSimple w:instr="${part==='{page}'?'PAGE':'NUMPAGES'}"/>`;
        if (part==='{title}'||part==='{date}') return notSupported('dynamic title or date in a header or footer');
        return `<w:r><w:t xml:space="preserve">${escape(part)}</w:t></w:r>`;
      }).join('');
      return `<w:p><w:pPr><w:jc w:val="${align}"/></w:pPr>${content}</w:p>`;
    }).join('');
    zip.file('word/'+path,`${XML}<w:${tag} ${namespaces}>${paras||'<w:p/>'}</w:${tag}>`);
    parts.push(`<Override PartName="/word/${path}" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.${type}+xml"/>`);
    refsTags.push(`<w:${type}Reference w:type="${side}" r:id="${rel(type,path)}"/>`);
  }
  headerOrFooter('header','default',hf.header);headerOrFooter('footer','default',hf.footer);
  if (hf.differentFirstPage) {
    headerOrFooter('header','first',hf.firstHeader);headerOrFooter('footer','first',hf.firstFooter);
  }
  const m=page.margins;
  const section=`<w:sectPr>${refsTags.join('')}<w:pgSz w:w="${twips(dimensions.width)}" w:h="${twips(dimensions.height)}" w:orient="${page.orientation}"/><w:pgMar w:top="${twips(m.top)}" w:right="${twips(m.right)}" w:bottom="${twips(m.bottom)}" w:left="${twips(m.left)}" w:header="${twips(hf.headerMargin)}" w:footer="${twips(hf.footerMargin)}" w:gutter="0"/><w:pgNumType w:start="${hf.startNumber}"/>${hf.differentFirstPage?'<w:titlePg/>':''}</w:sectPr>`;
  if (comments.length) {
    rel('comments','comments.xml');
    parts.push('<Override PartName="/word/comments.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.comments+xml"/>');
    const entries=comments.map((comment,id)=>'<w:comment w:id="'+id+'" w:author="'+escape(comment.authorName)+'" w:date="'+new Date(comment.createdAt).toISOString()+'">'+
      comment.body.split('\n').map(line=>'<w:p><w:r><w:t xml:space="preserve">'+escape(line)+'</w:t></w:r></w:p>').join('')+'</w:comment>');
    zip.file('word/comments.xml',XML+'<w:comments xmlns:w="'+word+'">'+entries.join('')+'</w:comments>');
  }
  zip.file('word/document.xml',`${XML}<w:document ${namespaces}><w:body>${rendered}${section}</w:body></w:document>`);
  zip.file('word/_rels/document.xml.rels',`${XML}<Relationships xmlns="${rels}">${refs.join('')}</Relationships>`);
  zip.file('_rels/.rels',`${XML}<Relationships xmlns="${rels}"><Relationship Id="rId1" Type="${relation}/officeDocument" Target="word/document.xml"/></Relationships>`);
  zip.file('word/numbering.xml',`${XML}<w:numbering xmlns:w="${word}">${lists.join('')}${lists.map((_,i)=>`<w:num w:numId="${i+1}"><w:abstractNumId w:val="${i+1}"/></w:num>`).join('')}</w:numbering>`);
  const styles=['normal','title','subtitle','h1','h2','h3','h4','h5','h6'];
  zip.file('word/styles.xml',`${XML}<w:styles xmlns:w="${word}">${styles.map((name,i)=>`<w:style w:type="paragraph" w:styleId="${wordStyle(name)}"${i===0?' w:default="1"':''}><w:name w:val="${wordStyle(name)}"/>${i===0?'':'<w:basedOn w:val="Normal"/>'}${i>=3?`<w:pPr><w:outlineLvl w:val="${i-3}"/></w:pPr>`:''}${i>0?`<w:rPr><w:b/><w:sz w:val="${[22,48,30,36,30,26,24,22,22][i]}"/></w:rPr>`:''}</w:style>`).join('')}</w:styles>`);
  zip.file('[Content_Types].xml',`${XML}<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Default Extension="png" ContentType="image/png"/><Default Extension="jpg" ContentType="image/jpeg"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/><Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/><Override PartName="/word/numbering.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.numbering+xml"/>${parts.join('')}</Types>`);
  const bytes=await zip.generateAsync({type:'arraybuffer',compression:'DEFLATE'});
  return new Blob([bytes],{type:mime});
}

export const docxFormat:DocumentFormat={id:'docx',label:'Word document (.docx)',extension:'docx',mimeType:mime,import:readDocx,export:writeDocx};
