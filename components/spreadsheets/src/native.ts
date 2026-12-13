import {mount as mountComponent, unmount} from 'svelte';
import App from './ui/App.svelte';
import Library from './native/Library.svelte';
import {hostedServices,type Request} from './native/services';
import './styles/tokens.css';

interface Context {
  user:{actorId:string};
  organization:string;
  location:string;
  navigate(path:string):boolean;
  request:Request;
}
declare const sheetsStyles:string;

export function mount(target:HTMLElement,context:Context) {
  const document=target.ownerDocument;
  const root=document.createElement('div');
  const route=/^\/workbook\/([a-f0-9-]{36})$/i.exec(context.location.split('?')[0]);
  root.className=route?'fp-sheets fp-sheets-editor':'fp-sheets';
  const stylesheet=new CSSStyleSheet();
  const selector=':scope.fp-sheets-editor';
  const css=sheetsStyles
    .replace(/:root\[data-theme=[\"']?dark[\"']?\]/g, selector + '[data-theme=dark]')
    .replaceAll(':root',selector)
    .replace(/\bhtml,\s*body\s*\{/g,selector+' {');
  stylesheet.replaceSync('@scope (.fp-sheets) {'+css+`
    :scope.fp-sheets-editor { height:calc(100dvh - 5rem); min-height:25rem; }
    :scope.fp-sheets-editor { --color-primary:var(--accent); --color-on-primary:var(--on-accent); --color-primary-hover:var(--accent); }
  }`);
  document.adoptedStyleSheets=[...document.adoptedStyleSheets,stylesheet];
  target.append(root);
  const setTheme = () => {root.dataset.theme=document.documentElement.dataset.theme ?? 'light';};
  const theme = new MutationObserver(setTheme);
  setTheme();
  theme.observe(document.documentElement,{attributes:true,attributeFilter:['data-theme']});
  const dispose=()=>{
    document.adoptedStyleSheets=document.adoptedStyleSheets.filter(candidate=>candidate!==stylesheet);
    theme.disconnect();
    root.remove();
  };
  const request:Request=(path,options)=>context.request(path,options);
  const navigate=(path:string)=>context.navigate(path);
  try {
    const base='/apps/'+encodeURIComponent(context.organization)+'/org.fuzzypeanut.spreadsheets';
    const component=route
      ? mountComponent(App,{target:root,props:{initialId:route[1],services:hostedServices(request,context.user.actorId,context.organization,navigate)}})
      : mountComponent(Library,{target:root,props:{request,navigate,base}});
    return {async unmount(){try {await unmount(component);} finally {dispose();}}};
  } catch(error) {
    dispose();
    throw error;
  }
}
