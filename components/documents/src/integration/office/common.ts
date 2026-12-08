import type {Node as PMNode} from 'prosemirror-model';
import type JSZip from 'jszip';
import {bitmap} from '../../model/raster';
import {docFromJSON, docToJSON} from '../../model/document';
import {DEFAULT_PAGE, PAPER_SIZES, validateMargins, type PageSetup, type HeaderFooterSetup} from '../../model/page';
import {schema} from '../../model/schema';

export type Package = JSZip;
export const XML = '<?xml version="1.0" encoding="UTF-8"?>';
export const notSupported = (feature:string): never => {
  throw new Error(`This file contains ${feature}. Conversion stopped to preserve the original content.`);
};
export const escape = (value:unknown) => String(value).replace(/[&<>"']/g,ch=>({
  '&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&apos;',
})[ch]!).replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g,'');
export const children = (node:Element|null, name?:string) => Array.from(node?.children??[]).filter(el=>!name || el.localName===name);
export const child = (node:Element|null, name:string) => children(node,name)[0]??null;
export const attribute = (node:Element|null, name:string) => Array.from(node?.attributes??[]).find(attr=>attr.localName===name)?.value;
export const descendants = (node:Element, name:string) => Array.from(node.getElementsByTagNameNS('*',name));
export function map(node:PMNode, fn:(child:PMNode,index:number)=>string):string {
  let output='';
  node.forEach((child,_,index)=>{output+=fn(child,index);});
  return output;
}
export async function xml(zip:Package, name:string, optional=false):Promise<Element|null> {
  const file=zip.file(name);
  if (!file && optional) return null;
  if (!file) throw new Error(`Office package is missing ${name}.`);
  const bytes=await file.async('uint8array');
  const source=new TextDecoder('utf-8',{fatal:true}).decode(bytes);
  if (/<!\s*(DOCTYPE|ENTITY)/i.test(source) || source.includes('\0')) notSupported('XML document types or entities');
  const parsed=new DOMParser().parseFromString(source,'application/xml');
  if (parsed.doctype || parsed.getElementsByTagNameNS('*','parsererror').length) throw new Error('Malformed Office XML.');
  const stack:[Element,number][]=[[parsed.documentElement,0]];
  let count=0;
  while (stack.length) {
    const [element,depth]=stack.pop()!;
    if (++count>100_000 || depth>40 || element.attributes.length>100) throw new Error('Office XML exceeds structural limits.');
    for (const next of children(element)) stack.push([next,depth+1]);
  }
  return parsed.documentElement;
}

export function packagePath(base:string,target:string) {
  if (!/^[a-z\d_./%+ -]+$/i.test(target) || target.includes('%') || target.split('/').includes('..')) notSupported('an unsupported package reference');
  const normalized=(target.startsWith('/')?target.slice(1):base+target).split('/').filter(part=>part && part!=='.').join('/');
  if (!normalized) throw new Error('Invalid Office resource reference.');
  return normalized;
}

export function safeLink(url:string) {
  if (!/^(https?:\/\/|mailto:)/i.test(url) || /[\u0000-\u0020\u007f]/.test(url) || url.length>2048) notSupported('an unsafe or unsupported hyperlink');
  const parsed=new URL(url);
  if (parsed.username || parsed.password) notSupported('a hyperlink containing credentials');
  return url;
}

export function resolvePage(width:number,height:number,margins:PageSetup['margins']):PageSetup {
  const orientation=width>height?'landscape':'portrait';
  const [short,long]=[width,height].sort((a,b)=>a-b);
  const size=(Object.keys(PAPER_SIZES) as PageSetup['size'][]).find(key=>{
    const paper=PAPER_SIZES[key];
    return Math.abs(paper.width-short)<2 && Math.abs(paper.height-long)<2;
  });
  if (!size) return notSupported('a custom page size');
  const page:PageSetup={...DEFAULT_PAGE,size,orientation,margins};
  if (validateMargins(page)) notSupported('page margins outside the editor limits');
  return page;
}

export function documentContent(blocks:PMNode[],page?:PageSetup,headerFooter?:HeaderFooterSetup) {
  const doc=schema.node('doc',{...(page&&{page}),...(headerFooter&&{headerFooter})},blocks.length?blocks:[schema.node('paragraph')]);
  const content=docToJSON(doc);
  docFromJSON(content);
  return content;
}

export type ImageBudget = { count:number; pixels:number; encodedBytes:number };

export async function imageNode(zip:Package,budget:ImageBudget,path:string,attrs:{alt?:string;width?:number;height?:number}={}) {
  if (++budget.count>128) throw new Error('This Office file contains too many images.');
  const file=zip.file(path);
  if (!file) throw new Error('An embedded image is missing from the Office file.');
  const bytes=await file.async('arraybuffer');
  const type=/\.png$/i.test(path)?'image/png':/\.jpe?g$/i.test(path)?'image/jpeg':'';
  if (!type || bytes.byteLength>8*1024*1024) return notSupported('an unsupported or oversized embedded image');
  const raster=await bitmap(new Blob([bytes],{type}));
  if (!raster) throw new Error('An embedded image is malformed or exceeds the supported pixel limits.');
  try {
    budget.pixels+=raster.width*raster.height;
    if (budget.pixels>32_000_000) throw new Error('This Office file exceeds the combined image pixel limit.');
    const canvas=document.createElement('canvas');
    canvas.width=raster.width;
    canvas.height=raster.height;
    const context=canvas.getContext('2d');
    if (!context) throw new Error('Could not prepare an embedded image.');
    context.drawImage(raster,0,0);
    const src=canvas.toDataURL('image/png');
    budget.encodedBytes+=src.length;
    if (budget.encodedBytes>20*1024*1024) throw new Error('The converted images exceed the combined import limit.');
    return schema.node('image',{src,alt:(attrs.alt??'').slice(0,512),
      width:attrs.width??raster.width,height:attrs.height??raster.height,wrap:'inline'});
  } finally {raster.close();}
}

export function exportImage(zip:Package, dir:string, id:number, node:PMNode) {
  if (node.attrs.wrap!=='inline') notSupported('floating or wrapped images');
  const [,type,data]=/^data:image\/(png|jpeg);base64,([A-Za-z0-9+/]+=*)$/.exec(node.attrs.src)??[];
  if (!type) return notSupported('an image that is not embedded PNG or JPEG');
  const path=`${dir}/image${id}.${type==='jpeg'?'jpg':'png'}`;
  zip.file(path,data,{base64:true});
  return {path,type:`image/${type}`};
}

export function guardArchive(zip:Package) {
  if (Object.keys(zip.files).some(name=>/(^|\/)(vbaProject[^/]*|embeddings|activex|scripts|basic|Object ?\d+)(\/|$)/i.test(name))) {
    notSupported('macros, scripts or embedded objects');
  }
}

/** The selected file remains local. Saving a copy never reserializes or opens the package. */
export function downloadOriginal(file: File) {
  const link = document.createElement('a');
  link.href = URL.createObjectURL(file);
  link.download = file.name;
  document.body.appendChild(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(link.href), 10_000);
}
