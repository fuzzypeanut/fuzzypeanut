import { mount as mountComponent, unmount } from 'svelte';
import './editor-styles';
import App from './App.svelte';
import Library from './integration/native/Library.svelte';
import { NativeComments } from './integration/native/comments';
import { LocalDraftJournal } from './integration/native/drafts';
import { NativeCollaboration } from './integration/native/collaboration';
import { NativeDocumentRepository, NativeRevisionService } from './integration/native/documents';
import type { Role } from './integration/types';
import { builtInFormats } from './integration/local/formats';

declare const documentsStyles: string;

interface Context {
  user: { actorId: string };
  organization: string;
  location: string;
  navigate(path: string): boolean;
  request<T>(path: string, options?: RequestInit): Promise<T>;
}

export function mount(target: HTMLElement, context: Context) {
  const document = target.ownerDocument;
  const root = document.createElement('div');
  const route = /^\/document\/([a-f0-9-]{36})$/i.exec(context.location.split('?')[0]);
  root.className = route ? 'fp-documents-host' : 'fp-documents-host fp-documents-library-host';
  const sheet = new CSSStyleSheet();
  // Keep editor selectors and document theme tokens out of Shell chrome.
  sheet.replaceSync('@scope (.fp-documents-host) {' + documentsStyles.replaceAll(':root', ':scope:not(.fp-documents-library-host)') + ` }
    @media print {
      body:has(.fp-documents-host) :not(:has(.fp-documents-host), .fp-documents-host, .fp-documents-host *) {
        display: none !important;
      }
      body:has(.fp-documents-host),
      body :has(.fp-documents-host),
      .fp-documents-host {
        display: block !important;
        width: auto !important;
        height: auto !important;
        min-height: 0 !important;
        overflow: visible !important;
        margin: 0 !important;
        padding: 0 !important;
      }
    }`);
  document.adoptedStyleSheets = [...document.adoptedStyleSheets, sheet];
  target.append(root);
  const detach = () => {
    document.adoptedStyleSheets = document.adoptedStyleSheets.filter(candidate => candidate !== sheet);
    root.remove();
  };
  const user = { id: context.user.actorId, name: 'You' };
  try {
    const base = '/apps/' + encodeURIComponent(context.organization) + '/org.fuzzypeanut.documents';
    const legacy = context.location.split('?')[0] === '/' && new URLSearchParams(location.hash.slice(1)).get('doc');
    if (!route && legacy && /^[a-f0-9-]{36}$/i.test(legacy)) {
      context.navigate('/document/' + legacy);
    }
    const instance = route
      ? mountComponent(App, { target: root, props: { services: {
        native: true, user, documents: new NativeDocumentRepository(context.request),
        comments: new NativeComments(context.request, user.id),
        collaboration: new NativeCollaboration(context.request),
        localDraft: (id,onError) => new LocalDraftJournal(context.request,context.organization,user.id,id,onError),
        revisions: new NativeRevisionService(context.request, user), formats: builtInFormats(),
        initialDocument: route[1],
        nativeSharing: {
          search(id, query, cursor, signal) {
            return context.request('/sharing/' + id + '/recipients', {
              method:'POST', headers:{'Content-Type':'application/json'}, signal,
              body:JSON.stringify({query,cursor}),
            });
          },
          async list(id) {
            const result = await context.request<{entries:(({recipient:string;groupId?:never}|{groupId:string;recipient?:never}) & {role:Exclude<Role,'owner'>;displayName?:string;disambiguator?:string})[]}>('/sharing/' + id);
            return result.entries;
          },
          change(id, subject, role) {
            return context.request<void>('/sharing/' + id, {
              method:'PUT', headers:{'Content-Type':'application/json','Idempotency-Key':crypto.randomUUID()},
              body:JSON.stringify({...subject,role:role ?? 'revoked'}),
            });
          },
        },
        documentLocation: id => context.navigate('/document/' + id),
        libraryLocation: () => context.navigate('/'),
      } } })
      : mountComponent(Library, { target: root, props: { request: context.request, navigate: context.navigate, base, actor: user.id } });
    return { async unmount() { try { await unmount(instance); } finally { detach(); } } };
  } catch (error) {
    detach();
    throw error;
  }
}
