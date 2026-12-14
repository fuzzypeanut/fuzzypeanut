import { mount as mountComponent, unmount } from 'svelte';
import App from './App.svelte';
import Library from './native/Library.svelte';
import { configureAdapters, createLocalAdapters } from './adapters/local';
import { createPresentation } from './model/defaults';
import { ed } from './editor/store.svelte';
import { configureFileHost } from './editor/actions';
import { HostedPresentations, type Request } from './native/services';
import '@fontsource/roboto/latin-400.css';
import '@fontsource/roboto/latin-500.css';
import '@fontsource/roboto/latin-700.css';
import '@fontsource/roboto/latin-400-italic.css';
import '@fontsource/open-sans/latin-400.css';
import '@fontsource/open-sans/latin-700.css';
import '@fontsource/lato/latin-400.css';
import '@fontsource/lato/latin-700.css';
import '@fontsource/montserrat/latin-400.css';
import '@fontsource/montserrat/latin-700.css';
import '@fontsource/merriweather/latin-400.css';
import '@fontsource/merriweather/latin-700.css';
import '@fontsource/playfair-display/latin-400.css';
import '@fontsource/playfair-display/latin-700.css';
import '@fontsource/source-code-pro/latin-400.css';
import '@fontsource/source-code-pro/latin-700.css';
import './styles/app.css';

declare const presentationsStyles: string;

interface Context {
  organization: string;
  location: string;
  user: {actorId: string};
  navigate(path: string): boolean;
  request: Request;
}

export function mount(target: HTMLElement, context: Context) {
  const document = target.ownerDocument;
  const base = '/apps/' + encodeURIComponent(context.organization) + '/org.fuzzypeanut.presentations';
  const route = /^\/presentation\/([0-9a-f-]{36})$/i.exec(context.location.split('?')[0]);
  const params = new URLSearchParams(document.defaultView?.location.search);
  const root = document.createElement('div');
  root.className = 'fp-presentations' + (route ? ' fp-presentations-editor' : '');
  const styles = new CSSStyleSheet();
  // Defaults must have lower specificity than the workspace's dark tokens.
  const css = presentationsStyles
    .replaceAll(':root', ':where(:scope)')
    .replace(/\[data-theme=["']?(dark|light)["']?\]/g, ':scope[data-theme=$1]')
    .replace(/\bhtml\s*,\s*body\s*\{|\bbody\s*\{/g, ':scope {')
    .replaceAll('#app', ':scope');
  styles.replaceSync('@scope (.fp-presentations) {' + css + `
    :scope { display:flex; flex-direction:column; min-inline-size:0; }
    :scope:not(.fp-presentations-editor) { background:var(--canvas); }
    :scope.fp-presentations-editor {
      flex:1; min-block-size: min(30rem, calc(100dvh - 4rem));
      block-size:calc(100dvh - 4rem); overflow:visible;
    }
  `);
  document.adoptedStyleSheets = [...document.adoptedStyleSheets, styles];
  const syncTheme = () => { root.dataset.theme = document.documentElement.dataset.theme ?? 'light'; };
  const observer = new MutationObserver(syncTheme);
  syncTheme();
  observer.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });
  target.append(root);

  const navigate = (next: string) => context.navigate(next);
  const service = new HostedPresentations((path, options) => context.request(path, options), context.organization, context.user.actorId);
  configureAdapters({ persistence: service, revisions: service });
  configureFileHost({
    create: async (doc) => { const created = await service.create(doc); navigate('/presentation/' + created.id); },
    open: id => navigate('/presentation/' + id),
    library: () => navigate('/'),
  });
  function dispose() {
    configureFileHost(undefined);
    if (route) ed.replaceDoc(createPresentation());
    configureAdapters(createLocalAdapters());
    observer.disconnect();
    document.adoptedStyleSheets = document.adoptedStyleSheets.filter(sheet => sheet !== styles);
    root.remove();
  }
  try {
    const component = route
      ? mountComponent(App, { target: root, props: { hostedId: route[1], service, audienceMode: params.get('mode') === 'audience' } })
      : mountComponent(Library, { target: root, props: { service, navigate, base } });
    return { async unmount() { try { await unmount(component); } finally { dispose(); } } };
  } catch (error) {
    dispose();
    throw error;
  }
}
