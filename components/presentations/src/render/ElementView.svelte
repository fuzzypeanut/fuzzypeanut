<script lang="ts">
  import { isEmbeddedRaster } from '../model/util';

  import type { Asset, Paragraph, SlideElement, Theme } from '../model/types';
  import { arrowHead, arrowInset, elbowPoints, lineEnds, pathToSvg, shapePath, type Pt } from '../model/geometry';
  import { chartPrims } from '../model/chart';
  import { placeholderPrompt } from '../model/defaults';
  import { resolveColor } from '../model/util';
  import { isEmptyBody } from '../model/text';
  import TextBlock from './TextBlock.svelte';
  import type { EditingState } from './types';

  let {
    el,
    theme,
    assets,
    editing = null,
    prompts = false,
    hidden = false,
    onready,
    oninput,
  }: {
    el: SlideElement;
    theme: Theme;
    assets: Record<string, Asset>;
    editing?: EditingState | null;
    prompts?: boolean;
    hidden?: boolean;
    onready?: (root: HTMLElement) => void;
    oninput?: (p: Paragraph[]) => void;
  } = $props();

  const dash = (d: string, w: number) => (d === 'dash' ? `${w * 4} ${w * 3}` : d === 'dot' ? `${w} ${w * 2}` : d === 'dashDot' ? `${w * 4} ${w * 2} ${w} ${w * 2}` : 'none');

  const wrapStyle = $derived(
    `left:${el.x}px;top:${el.y}px;width:${el.w}px;height:${el.h}px;` +
      `transform:rotate(${el.rotation || 0}deg);opacity:${el.opacity ?? 1};` +
      (hidden ? 'visibility:hidden;' : ''),
  );
  const flip = $derived(`transform:scale(${el.flipH ? -1 : 1},${el.flipV ? -1 : 1});transform-origin:50% 50%`);
  const isEditing = $derived(!!editing && editing.id === el.id);

  const lineGeom = $derived.by(() => {
    if (el.type !== 'line') return null;
    const [a, b] = lineEnds(el);
    const local = (p: Pt) => ({ x: p.x - el.x, y: p.y - el.y });
    let pts = el.connector?.kind === 'elbow' ? elbowPoints(local(a), local(b)) : [local(a), local(b)];
    const w = el.stroke.width;
    const heads = [arrowHead(el.startArrow, pts[0], pts[1], w), arrowHead(el.endArrow, pts[pts.length - 1], pts[pts.length - 2], w)];
    // pull the line back under filled heads
    const pull = (p: Pt, toward: Pt, d: number) => {
      const len = Math.hypot(toward.x - p.x, toward.y - p.y) || 1;
      return { x: p.x + ((toward.x - p.x) / len) * Math.min(d, len / 2), y: p.y + ((toward.y - p.y) / len) * Math.min(d, len / 2) };
    };
    const drawn = [...pts];
    drawn[0] = pull(pts[0], pts[1], arrowInset(el.startArrow, w));
    drawn[drawn.length - 1] = pull(pts[pts.length - 1], pts[pts.length - 2], arrowInset(el.endArrow, w));
    const d = drawn.map((p, i) => `${i ? 'L' : 'M'}${p.x} ${p.y}`).join(' ');
    const hit = pts.map((p, i) => `${i ? 'L' : 'M'}${p.x} ${p.y}`).join(' ');
    return { d, hit, heads };
  });
</script>

<div
  class="fp-el"
  class:fp-line={el.type === 'line'}
  data-eid={el.id}
  data-type={el.type}
  style={wrapStyle}
>
  {#if el.type === 'shape'}
    {@const stroke = resolveColor(el.stroke.color, theme, 'none')}
    {#if el.fill || el.stroke.color}
      <svg class="fp-geom" width={el.w} height={el.h} style={flip} aria-hidden="true">
        <path
          d={pathToSvg(shapePath(el.shape, el.w, el.h))}
          fill={resolveColor(el.fill, theme, 'none')}
          stroke={el.stroke.color ? stroke : 'none'}
          stroke-width={el.stroke.color ? el.stroke.width : 0}
          stroke-dasharray={dash(el.stroke.dash, el.stroke.width)}
          stroke-linejoin="round"
        />
      </svg>
    {/if}
    {#if prompts && el.placeholder && !isEditing && isEmptyBody(el.text)}
      <div class="fp-ph-outline"></div>
    {/if}
    <TextBlock
      body={el.text}
      {theme}
      prompt={prompts && el.placeholder ? placeholderPrompt(el.placeholder) : ''}
      editing={isEditing && !editing?.cell}
      selectAll={editing?.selectAll}
      {onready}
      {oninput}
    />
  {:else if el.type === 'image'}
    {@const asset = assets[el.assetId]}
    {@const fw = el.w / Math.max(0.01, 1 - el.crop.l - el.crop.r)}
    {@const fh = el.h / Math.max(0.01, 1 - el.crop.t - el.crop.b)}
    <div class="fp-img" style={flip}>
      {#if asset}
        <img
          src={isEmbeddedRaster(asset.data) ? asset.data : undefined}
          alt={asset.name ?? ''}
          draggable="false"
          style="left:{-el.crop.l * fw}px;top:{-el.crop.t * fh}px;width:{fw}px;height:{fh}px"
        />
      {:else}
        <div class="fp-img-missing"></div>
      {/if}
    </div>
    {#if el.stroke.color}
      <div
        style="position:absolute;inset:0;border:{el.stroke.width}px {el.stroke.dash === 'solid' ? 'solid' : el.stroke.dash === 'dot' ? 'dotted' : 'dashed'} {resolveColor(el.stroke.color, theme)};pointer-events:none"
      ></div>
    {/if}
  {:else if el.type === 'line' && lineGeom}
    {@const col = resolveColor(el.stroke.color, theme, '#000')}
    <svg class="fp-geom" width={Math.max(1, el.w)} height={Math.max(1, el.h)} aria-hidden="true">
      <path
        d={lineGeom.d}
        fill="none"
        stroke={col}
        stroke-width={el.stroke.width}
        stroke-dasharray={dash(el.stroke.dash, el.stroke.width)}
        stroke-linecap={el.stroke.dash === 'dot' ? 'round' : 'butt'}
        stroke-linejoin="round"
      />
      {#each lineGeom.heads as head}
        {#if head}
          <path
            d={pathToSvg(head.cmds)}
            fill={head.filled ? col : 'none'}
            stroke={col}
            stroke-width={head.filled ? 0.5 : el.stroke.width}
            stroke-linejoin="round"
            stroke-linecap="round"
          />
        {/if}
      {/each}
      <path class="fp-hit" d={lineGeom.hit} fill="none" stroke="transparent" stroke-width={Math.max(12, el.stroke.width + 8)} />
    </svg>
  {:else if el.type === 'table'}
    {@const tw = el.colWidths.reduce((a, b) => a + b, 0) || 1}
    {@const border = `${el.borderWidth}px solid ${resolveColor(el.borderColor, theme, 'transparent')}`}
    <table class="fp-table">
      <colgroup>
        {#each el.colWidths as cw}
          <col style="width:{(cw / tw) * 100}%" />
        {/each}
      </colgroup>
      <tbody>
        {#each el.rows as row, r}
          <tr style="height:{row.h}px">
            {#each row.cells as cell, c}
              <td data-cell="{r},{c}" style="background:{resolveColor(cell.fill, theme, 'transparent')};border:{el.borderWidth ? border : 'none'}">
                <TextBlock
                  body={cell.text}
                  {theme}
                  editing={isEditing && editing?.cell?.[0] === r && editing?.cell?.[1] === c}
                  selectAll={editing?.selectAll}
                  {onready}
                  {oninput}
                />
              </td>
            {/each}
          </tr>
        {/each}
      </tbody>
    </table>
  {:else if el.type === 'chart'}
    <svg class="fp-chart" width={el.w} height={el.h} aria-label={el.title || 'Chart'} role="img">
      {#each chartPrims(el, theme) as p}
        {#if p.t === 'rect'}
          <rect x={p.x} y={p.y} width={Math.max(0, p.w)} height={Math.max(0, p.h)} fill={p.fill} />
        {:else if p.t === 'line'}
          <line x1={p.x1} y1={p.y1} x2={p.x2} y2={p.y2} stroke={p.stroke} stroke-width={p.width} />
        {:else if p.t === 'path'}
          <path d={pathToSvg(p.cmds)} fill={p.fill ?? 'none'} stroke={p.stroke ?? 'none'} stroke-width={p.width} />
        {:else}
          <text
            x={p.x}
            y={p.y}
            font-size={p.size}
            fill={p.color}
            text-anchor={p.anchor}
            font-weight={p.bold ? 700 : 400}
            font-family="Roboto, Arial, sans-serif">{p.text}</text
          >
        {/if}
      {/each}
    </svg>
  {/if}
</div>
