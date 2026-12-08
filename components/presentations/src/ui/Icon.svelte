<script lang="ts" module>
  /** Original 24×24 stroke icons drawn for this project. */
  export const ICONS: Record<string, string> = {
    undo: 'M9 14 4 9l5-5M4 9h11a5 5 0 0 1 0 10h-3',
    redo: 'M15 14l5-5-5-5M20 9H9a5 5 0 0 0 0 10h3',
    print: 'M7 9V3h10v6M7 17H4v-7h16v7h-3M7 14h10v7H7z',
    cursor: 'M5 3l14 8-6 1.5L10 19z',
    text: 'M5 6V4h14v2M12 4v16M9 20h6',
    image: 'M3 5h18v14H3zM3 16l5-5 4 4 3-3 6 6M15.5 9.5a1.5 1.5 0 1 0 0-.01',
    shape: 'M3 13h8v8H3zM17 3a4 4 0 1 0 0 8 4 4 0 0 0 0-8zM13 21l4-8 4 8z',
    line: 'M4 20 20 4',
    arrow: 'M4 20 20 4M11 4h9v9',
    connector: 'M4 18h6V6h10M4 18a1 1 0 1 0 0-.1M20 6a1 1 0 1 0 0-.1',
    table: 'M3 4h18v16H3zM3 10h18M3 15h18M9 4v16M15 4v16',
    chart: 'M4 20V10M10 20V4M16 20v-7M21 20H3',
    bold: 'M7 4h6a4 4 0 0 1 0 8H7zM7 12h7a4 4 0 0 1 0 8H7z',
    italic: 'M10 4h8M6 20h8M14 4l-4 16',
    underline: 'M7 4v7a5 5 0 0 0 10 0V4M5 21h14',
    strike: 'M4 12h16M16 7a4 3 0 0 0-8 0c0 4 8 3 8 7a4 3 0 0 1-8 0',
    color: 'M6 18 12 4l6 14M8.5 13h7',
    highlight: 'M14 4l6 6-9 9H5v-6zM3 21h18',
    link: 'M10 14a4 4 0 0 0 5.66 0l3-3a4 4 0 0 0-5.66-5.66l-1 1M14 10a4 4 0 0 0-5.66 0l-3 3a4 4 0 0 0 5.66 5.66l1-1',
    alignLeft: 'M4 5h16M4 10h10M4 15h16M4 20h10',
    alignCenter: 'M4 5h16M7 10h10M4 15h16M7 20h10',
    alignRight: 'M4 5h16M10 10h10M4 15h16M10 20h10',
    alignJustify: 'M4 5h16M4 10h16M4 15h16M4 20h16',
    bullets: 'M9 6h11M9 12h11M9 18h11M4.5 6a.5.5 0 1 0 0-.01M4.5 12a.5.5 0 1 0 0-.01M4.5 18a.5.5 0 1 0 0-.01',
    numbers: 'M10 6h10M10 12h10M10 18h10M4 4h1v4M4 10h2l-2 3h2M4 16h2v4H4M4 18h2',
    indentMore: 'M4 4h16M10 9h10M10 14h10M4 19h16M4 9l3 2.5L4 14',
    indentLess: 'M4 4h16M10 9h10M10 14h10M4 19h16M7 9l-3 2.5L7 14',
    lineSpacing: 'M10 5h10M10 12h10M10 19h10M5 4v16M3 6l2-2 2 2M3 18l2 2 2-2',
    clear: 'M5 5h14M12 5l-4 15M4 20l16-16',
    fill: 'M5 11l7-7 7 7-7 7zM19 15s2 2.5 2 4a2 2 0 0 1-4 0c0-1.5 2-4 2-4z',
    border: 'M4 4h16v16H4z',
    borderWeight: 'M4 6h16M4 11h16M4 17h16',
    dash: 'M3 12h4M10 12h4M17 12h4',
    crop: 'M6 2v16h16M2 6h16v16',
    plus: 'M12 5v14M5 12h14',
    minus: 'M5 12h14',
    close: 'M6 6l12 12M18 6 6 18',
    chevronDown: 'M6 9l6 6 6-6',
    chevronRight: 'M9 6l6 6-6 6',
    check: 'M5 12l5 5 9-10',
    play: 'M7 4v16l13-8z',
    present: 'M3 4h18v12H3zM12 16v4M8 20h8M10 7v6l5-3z',
    presenter: 'M3 4h12v9H3zM17 6h4v5h-4zM17 13h4v3h-4zM3 16h12M6 20h6',
    notes: 'M5 3h14v18H5zM8 8h8M8 12h8M8 16h5',
    panel: 'M3 4h18v16H3zM15 4v16',
    grid: 'M4 4h16v16H4zM4 9.3h16M4 14.6h16M9.3 4v16M14.6 4v16',
    ruler: 'M3 8h18v8H3zM7 8v3M11 8v4M15 8v3M19 8v4',
    sun: 'M12 8a4 4 0 1 0 0 8 4 4 0 0 0 0-8zM12 2v2M12 20v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2 12h2M20 12h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4',
    moon: 'M20 14A8 8 0 0 1 10 4a8 8 0 1 0 10 10z',
    eyeOff: 'M3 3l18 18M10.6 6.1A9 9 0 0 1 12 6c5 0 9 6 9 6a15 15 0 0 1-2.6 3.2M6.3 7.3C4 9 3 12 3 12s4 6 9 6a8.7 8.7 0 0 0 4.2-1.1M9.9 9.9a3 3 0 0 0 4.2 4.2',
    trash: 'M4 7h16M9 7V4h6v3M6 7l1 13h10l1-13',
    copy: 'M8 8h12v12H8zM4 16V4h12',
    duplicate: 'M8 8h12v12H8zM4 16V4h12M14 11v6M11 14h6',
    group: 'M3 3h7v7H3zM14 14h7v7h-7zM10 6h4v8M3 14v7h7',
    ungroup: 'M3 3h7v7H3zM14 14h7v7h-7z',
    front: 'M8 8h12v12H8zM4 4h10v4M4 4v10h4',
    back: 'M4 4h12v12H4zM16 8h4v12H8v-4',
    rotate: 'M20 12a8 8 0 1 1-2.3-5.7M20 4v5h-5',
    flipH: 'M12 3v18M9 6 3 18h6zM15 6l6 12h-6z',
    flipV: 'M3 12h18M6 9 18 3v6zM6 15l12 6v-6z',
    layout: 'M3 4h18v16H3zM3 9h18M10 9v11',
    background: 'M3 4h18v16H3zM3 16l5-5 4 4 3-3 6 6',
    transition: 'M3 5h8v14H3zM13 5h8v14h-8zM9 12h6M13 10l2 2-2 2',
    animate: 'M4 12h3M17 12h3M12 4v3M12 17v3M7 7l2 2M15 15l2 2M17 7l-2 2M9 15l-2 2',
    zoomIn: 'M11 4a7 7 0 1 0 0 14 7 7 0 0 0 0-14zM21 21l-5-5M8 11h6M11 8v6',
    zoomOut: 'M11 4a7 7 0 1 0 0 14 7 7 0 0 0 0-14zM21 21l-5-5M8 11h6',
    more: 'M5 12a1 1 0 1 0 0-.01M12 12a1 1 0 1 0 0-.01M19 12a1 1 0 1 0 0-.01',
    timer: 'M12 7v5l3 3M12 4a9 9 0 1 0 0 18 9 9 0 0 0 0-18zM9 2h6',
    pause: 'M7 4h4v16H7zM13 4h4v16h-4z',
    reset: 'M4 12a8 8 0 1 0 2.3-5.7M4 4v5h5',
    prev: 'M15 6l-6 6 6 6',
    next: 'M9 6l6 6-6 6',
    exit: 'M14 4h6v16h-6M10 8l-4 4 4 4M6 12h10',
    master: 'M3 4h18v16H3zM6 7h12v3H6zM6 13h5v4H6zM13 13h5v4h-5z',
    up: 'M12 19V5M6 11l6-6 6 6',
    down: 'M12 5v14M6 13l6 6 6-6',
    save: 'M5 3h11l3 3v15H5zM8 3v5h7V3M8 21v-7h8v7',
    file: 'M6 2h8l5 5v15H6zM14 2v5h5',
    lock: 'M6 11h12v10H6zM8 11V7a4 4 0 0 1 8 0v4',
    alignObjLeft: 'M4 3v18M8 7h10v4H8zM8 14h6v4H8z',
    alignObjCenter: 'M12 3v18M7 7h10v4H7zM9 14h6v4H9z',
    alignObjRight: 'M20 3v18M6 7h10v4H6zM10 14h6v4h-6z',
    alignObjTop: 'M3 4h18M7 8h4v10H7zM14 8h4v6h-4z',
    alignObjMiddle: 'M3 12h18M7 7h4v10H7zM14 9h4v6h-4z',
    alignObjBottom: 'M3 20h18M7 6h4v10H7zM14 10h4v6h-4z',
    distH: 'M4 4v16M20 4v16M10 8h4v8h-4z',
    distV: 'M4 4h16M4 20h16M8 10h8v4H8z',
    help: 'M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18zM9.5 9a2.5 2.5 0 1 1 3.5 2.3c-.7.3-1 .9-1 1.7M12 17h.01',
  };
</script>

<script lang="ts">
  let { name, size = 18, title = '' }: { name: string; size?: number; title?: string } = $props();
</script>

<svg
  class="icon"
  width={size}
  height={size}
  viewBox="0 0 24 24"
  fill="none"
  stroke="currentColor"
  stroke-width="1.8"
  stroke-linecap="round"
  stroke-linejoin="round"
  aria-hidden={title ? undefined : 'true'}
  role={title ? 'img' : undefined}
>
  {#if title}<title>{title}</title>{/if}
  <path d={ICONS[name] ?? ICONS.help} />
</svg>

<style>
  .icon {
    display: block;
    flex: none;
  }
</style>
