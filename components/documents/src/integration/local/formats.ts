import {odtFormat} from '../office/odt';
import {docxFormat} from '../office/docx';
/**
 * Built-in import/export formats: native bundle (.fpdoc), HTML, plain text and Markdown (export).
 * DOCX/ODT/PDF converters can be added by the host by implementing DocumentFormat.
 */
import { DOMParser as PMDOMParser, DOMSerializer, type Node as PMNode } from 'prosemirror-model';
import { colorAllowed, inertMarkup, MAX_IMPORT_BYTES } from '../../model/input';
import { schema } from '../../model/schema';
import { docFromJSON, docToJSON, emptyDoc, type DocumentBundle, FORMAT_VERSION } from '../../model/document';
import { pageDimensionsPt, type PageSetup } from '../../model/page';
import { styleDef, paragraphStyleRules } from '../../model/styles';
import type { DocumentFormat, ExportInput, ImportResult } from '../types';

const readText = (file: Blob) => {
  if (file.size > MAX_IMPORT_BYTES) throw new Error('Imported content is too large.');
  return file.text();
};

function baseName(fileName: string) {
  return fileName.replace(/\.[^.]+$/, '') || 'Untitled document';
}

export function escapeHtml(s: string) {
  return s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);
}

/* ------------------------------------------------------------------ native */

export const nativeFormat: DocumentFormat = {
  id: 'fpdoc',
  label: 'FuzzyPeanut document (.fpdoc)',
  extension: 'fpdoc',
  mimeType: 'application/vnd.fuzzypeanut.document+json',
  accept: ['application/json', '.json'],
  async import(file, fileName) {
    const data = JSON.parse(await readText(file)) as DocumentBundle;
    if (data.format !== 'fuzzypeanut-document' || data.formatVersion !== FORMAT_VERSION) throw new Error('This file is not a FuzzyPeanut document.');
    const doc = docFromJSON(data.content);
    return { title: data.title || baseName(fileName), content: docToJSON(doc), comments: data.comments ?? [] };
  },
  async export({ title, doc, comments }) {
    const bundle: DocumentBundle = { format: 'fuzzypeanut-document', formatVersion: FORMAT_VERSION, title, content: docToJSON(doc), comments };
    return new Blob([JSON.stringify(bundle, null, 2)], { type: this.mimeType });
  },
};

/* -------------------------------------------------------------------- HTML */

export function docToHtmlFragment(doc: PMNode): string {
  const container = document.createElement('div');
  container.appendChild(DOMSerializer.fromSchema(schema).serializeFragment(doc.content));
  // Comment anchors are editor-only.
  container.querySelectorAll('span[data-comment-id]').forEach((el) => el.replaceWith(...Array.from(el.childNodes)));
  return container.innerHTML;
}

export function documentCss(page: PageSetup): string {
  const { width, height } = pageDimensionsPt(page);
  const m = page.margins;
  const styleRules = paragraphStyleRules('body');
  return `@page{size:${width}pt ${height}pt;margin:${m.top}pt ${m.right}pt ${m.bottom}pt ${m.left}pt}
body{font-family:Arial,"Liberation Sans",sans-serif;font-size:11pt;line-height:1.15;color:#000;max-width:${width - m.left - m.right}pt;margin:24pt auto;background:${colorAllowed(page.color) ? page.color : '#ffffff'}}
${styleRules}
ul,ol{margin:0;padding-left:24pt}
table{border-collapse:collapse;width:100%}td,th{border:1px solid #777;padding:5pt;vertical-align:top}
.fp-page-break{break-after:page;page-break-after:always}
img{max-width:100%}`;
}

export const htmlFormat: DocumentFormat = {
  id: 'html',
  label: 'Web page (.html)',
  extension: 'html',
  mimeType: 'text/html',
  accept: ['.htm'],
  async import(file, fileName): Promise<ImportResult> {
    const html = await readText(file);
    const parsed = inertMarkup(html);
    const title = parsed.querySelector('title')?.textContent || baseName(fileName);
    parsed.querySelector('title')?.remove();
    const doc = PMDOMParser.fromSchema(schema).parse(parsed);
    const fixed = schema.node('doc', emptyDoc().attrs, doc.content.size ? doc.content : emptyDoc().content);
    return { title, content: docToJSON(fixed) };
  },
  async export({ title, doc }: ExportInput) {
    const html = `<!doctype html>
<html><head><meta charset="utf-8"><title>${escapeHtml(title)}</title>
<style>${documentCss(doc.attrs.page)}</style></head>
<body>${docToHtmlFragment(doc)}</body></html>`;
    return new Blob([html], { type: 'text/html' });
  },
};

/* -------------------------------------------------------------- plain text */

export function docToPlainText(doc: PMNode): string {
  const lines: string[] = [];
  const walk = (node: PMNode, prefix: string) => {
    node.forEach((child, _o, i) => {
      const name = child.type.name;
      if (name === 'paragraph') lines.push(prefix + child.textBetween(0, child.content.size, '', (l) => (l.type.name === 'hard_break' ? '\n' : '')));
      else if (name === 'bullet_list' || name === 'ordered_list') {
        child.forEach((item, _o2, j) => {
          const marker = name === 'ordered_list' ? `${child.attrs.order + j}. ` : child.attrs.listStyle === 'check' ? (item.attrs.checked ? '[x] ' : '[ ] ') : '• ';
          const start = lines.length;
          walk(item, prefix + '    ');
          if (lines[start] !== undefined) lines[start] = prefix + marker + lines[start].slice(prefix.length + 4);
        });
      } else if (name === 'table') {
        child.forEach((row) => {
          const cells: string[] = [];
          row.forEach((cell) => cells.push(cell.textContent));
          lines.push(prefix + cells.join('\t'));
        });
      } else if (name === 'horizontal_rule') lines.push(prefix + '────────');
      else if (name === 'page_break') lines.push('\f');
      else walk(child, prefix);
      void i;
    });
  };
  walk(doc, '');
  return lines.join('\n');
}

export const textFormat: DocumentFormat = {
  id: 'txt',
  label: 'Plain text (.txt)',
  extension: 'txt',
  mimeType: 'text/plain',
  async import(file, fileName) {
    const text = (await readText(file)).replace(/\r\n?/g, '\n');
    const paras = text.split('\n').map((line) => schema.node('paragraph', null, line ? [schema.text(line)] : []));
    const doc = schema.node('doc', emptyDoc().attrs, paras.length ? paras : [schema.node('paragraph')]);
    return { title: baseName(fileName), content: docToJSON(doc) };
  },
  async export({ doc }) {
    return new Blob([docToPlainText(doc)], { type: 'text/plain' });
  },
};

/* ---------------------------------------------------------------- Markdown */

function inlineMarkdown(node: PMNode): string {
  let out = '';
  node.forEach((child) => {
    if (child.isText) {
      let t = child.text!.replace(/([\\`*_[\]#])/g, '\\$1');
      const has = (n: string) => child.marks.some((m) => m.type.name === n);
      if (has('bold')) t = `**${t}**`;
      if (has('italic')) t = `*${t}*`;
      if (has('strike')) t = `~~${t}~~`;
      const link = child.marks.find((m) => m.type.name === 'link');
      if (link) t = `[${t}](${link.attrs.href})`;
      out += t;
    } else if (child.type.name === 'hard_break') out += '  \n';
    else if (child.type.name === 'image') out += `![${child.attrs.alt || ''}](${child.attrs.src.startsWith('data:') ? 'embedded-image' : child.attrs.src})`;
  });
  return out;
}

export function docToMarkdown(doc: PMNode): string {
  const out: string[] = [];
  const walk = (node: PMNode, indent: string) => {
    node.forEach((child) => {
      const name = child.type.name;
      if (name === 'paragraph') {
        const def = styleDef(child.attrs.style);
        const hashes = def.id === 'title' ? '#' : def.outlineLevel ? '#'.repeat(Math.min(6, def.outlineLevel + 1)) : '';
        out.push(indent + (hashes ? hashes + ' ' : '') + inlineMarkdown(child), '');
      } else if (name === 'bullet_list' || name === 'ordered_list') {
        child.forEach((item, _o, j) => {
          const marker = name === 'ordered_list' ? `${child.attrs.order + j}.` : child.attrs.listStyle === 'check' ? (item.attrs.checked ? '- [x]' : '- [ ]') : '-';
          const first = item.firstChild;
          out.push(indent + marker + ' ' + (first ? inlineMarkdown(first) : ''));
          item.forEach((sub, _o2, k) => {
            if (k > 0) walk(sub.type.name === 'paragraph' ? schema.node('doc', null, [sub]) : schema.node('doc', null, [sub]), indent + '   ');
          });
        });
        out.push('');
      } else if (name === 'table') {
        child.forEach((row, _o, r) => {
          const cells: string[] = [];
          row.forEach((cell) => cells.push(cell.textContent.replace(/\|/g, '\\|').replace(/\n/g, ' ')));
          out.push('| ' + cells.join(' | ') + ' |');
          if (r === 0) out.push('|' + cells.map(() => ' --- ').join('|') + '|');
        });
        out.push('');
      } else if (name === 'horizontal_rule') out.push('---', '');
      else if (name === 'page_break') out.push('<div style="page-break-after: always"></div>', '');
    });
  };
  walk(doc, '');
  return out.join('\n').replace(/\n{3,}/g, '\n\n').trim() + '\n';
}

export const markdownFormat: DocumentFormat = {
  id: 'md',
  label: 'Markdown (.md)',
  extension: 'md',
  mimeType: 'text/markdown',
  async export({ doc }) {
    return new Blob([docToMarkdown(doc)], { type: 'text/markdown' });
  },
};

export function builtInFormats(): DocumentFormat[] {
  return [docxFormat, odtFormat, nativeFormat, htmlFormat, textFormat, markdownFormat];
}
