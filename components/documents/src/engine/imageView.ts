import { bitmap } from '../model/raster';
import { imageSourceAllowed } from '../model/input';
/**
 * Image node view: shows the image with eight resize handles when selected.
 * Corner handles keep the aspect ratio (hold Shift to resize freely); edge handles stretch one side.
 */
import { NodeSelection } from 'prosemirror-state';
import { closeHistory } from 'prosemirror-history';
import type { Node as PMNode } from 'prosemirror-model';
import type { EditorView, NodeView } from 'prosemirror-view';

const HANDLES = ['nw', 'n', 'ne', 'e', 'se', 's', 'sw', 'w'] as const;
type Handle = (typeof HANDLES)[number];

export class ImageView implements NodeView {
  dom: HTMLElement;
  private img: HTMLImageElement | HTMLCanvasElement;
  private source: unknown;
  private node: PMNode;

  constructor(
    node: PMNode,
    private view: EditorView,
    private getPos: () => number | undefined,
    nativeImages = false,
  ) {
    this.node = node;
    this.dom = document.createElement('span');
    this.img = nativeImages ? document.createElement('canvas') : document.createElement('img');
    this.img.draggable = false;
    this.dom.appendChild(this.img);
    for (const h of HANDLES) {
      const el = document.createElement('span');
      el.className = `fp-img-handle fp-img-handle-${h}`;
      el.dataset.handle = h;
      el.addEventListener('pointerdown', (e) => this.startResize(e, h));
      this.dom.appendChild(el);
    }
    const size = document.createElement('span');
    size.className = 'fp-img-size';
    this.dom.appendChild(size);
    this.render();
  }

  private render() {
    const { src, alt, title, width, height, wrap } = this.node.attrs;
    this.dom.className = `fp-image fp-image-${wrap}`;
    this.dom.dataset.wrap = wrap;
    if (this.img instanceof HTMLImageElement) {
      if (!imageSourceAllowed(src)) this.img.removeAttribute('src');
      else if (this.img.getAttribute('src') !== src) this.img.src = src;
      this.img.alt = alt || '';
    } else {
      this.img.setAttribute('role', 'img');
      this.img.setAttribute('aria-label', alt || 'Document image');
      if (this.source !== src) {
        this.source = src;
        delete this.img.dataset.ready;
        void this.draw(this.img, src);
      }
    }
    if (title) this.img.title = title;
    else this.img.removeAttribute('title');
    this.img.className = `fp-img fp-img-${wrap}`;
    this.img.style.width = width ? `${width}px` : '';
    this.img.style.height = height ? `${height}px` : '';
  }

  private async draw(canvas: HTMLCanvasElement, src: string) {
    const image = await bitmap(src);
    if (!image) return;
    try {
      if (src !== this.source) return;
      canvas.width = image.width;
      canvas.height = image.height;
      const context = canvas.getContext('2d');
      if (!context) return;
      context.drawImage(image, 0, 0);
      canvas.dataset.ready = 'true';
    } finally {
      image.close();
    }
  }

  update(node: PMNode) {
    if (node.type !== this.node.type) return false;
    this.node = node;
    this.render();
    return true;
  }

  selectNode() {
    this.dom.classList.add('ProseMirror-selectednode');
  }

  deselectNode() {
    this.dom.classList.remove('ProseMirror-selectednode');
  }

  stopEvent(e: Event) {
    return !!(e.target as HTMLElement).dataset?.handle;
  }

  ignoreMutation() {
    return true;
  }

  private startResize(e: PointerEvent, handle: Handle) {
    if (!this.view.editable) return;
    e.preventDefault();
    e.stopPropagation();
    const pos = this.getPos();
    if (pos == null) return;
    const viewRect = this.view.dom.getBoundingClientRect();
    const scale = (this.view.dom as HTMLElement).offsetWidth ? viewRect.width / (this.view.dom as HTMLElement).offsetWidth : 1;
    const maxW = (this.view.dom as HTMLElement).clientWidth;
    const startW = this.img.offsetWidth;
    const startH = this.img.offsetHeight;
    const ratio = startW / Math.max(1, startH);
    const sx = e.clientX;
    const sy = e.clientY;
    const target = e.target as HTMLElement;
    target.setPointerCapture(e.pointerId);
    this.dom.classList.add('fp-resizing');
    const label = this.dom.querySelector('.fp-img-size') as HTMLElement;
    let w = startW;
    let h = startH;

    const move = (ev: PointerEvent) => {
      const dx = (ev.clientX - sx) / scale;
      const dy = (ev.clientY - sy) / scale;
      const xs = handle.includes('w') ? -1 : handle.includes('e') ? 1 : 0;
      const ys = handle.includes('n') ? -1 : handle.includes('s') ? 1 : 0;
      w = Math.max(16, Math.min(maxW, startW + xs * dx));
      h = Math.max(16, startH + ys * dy);
      if (xs && ys && !ev.shiftKey) {
        // Corner: keep proportions, following the larger movement.
        if (Math.abs(xs * dx) >= Math.abs(ys * dy)) h = w / ratio;
        else w = Math.min(maxW, h * ratio);
        h = w / ratio;
      } else if (!xs) w = startW;
      else if (!ys) h = startH;
      this.img.style.width = `${Math.round(w)}px`;
      this.img.style.height = `${Math.round(h)}px`;
      label.textContent = `${Math.round(w)} × ${Math.round(h)} px`;
    };
    const up = () => {
      target.removeEventListener('pointermove', move);
      target.removeEventListener('pointerup', up);
      target.removeEventListener('pointercancel', up);
      this.dom.classList.remove('fp-resizing');
      const p = this.getPos();
      if (p == null) return;
      const tr = this.view.state.tr.setNodeMarkup(p, undefined, { ...this.node.attrs, width: Math.round(w), height: Math.round(h) });
      tr.setSelection(NodeSelection.create(tr.doc, p));
      this.view.dispatch(closeHistory(tr));
    };
    target.addEventListener('pointermove', move);
    target.addEventListener('pointerup', up);
    target.addEventListener('pointercancel', up);
  }
}
