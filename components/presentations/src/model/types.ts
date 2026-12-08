/**
 * The presentation model. Plain, JSON-serialisable data with stable ids.
 * It knows nothing about rendering: the DOM renderer, the canvas/PDF renderer
 * and the PPTX/ODP writers all read this same structure.
 *
 * Units: positions and sizes are CSS pixels at 96 dpi (1 px = 9525 EMU),
 * font sizes and paragraph spacing are points, angles are degrees clockwise.
 */

/** '#rrggbb' or a theme reference such as 'theme:accent1'. */
export type ColorRef = string;
/** A family name or 'theme:heading' / 'theme:body'. */
export type FontRef = string;

export interface RunStyle {
  bold?: boolean;
  italic?: boolean;
  underline?: boolean;
  strike?: boolean;
  color?: ColorRef;
  highlight?: ColorRef;
  size?: number;
  font?: FontRef;
  baseline?: 'super' | 'sub';
  link?: string;
}

export interface Run extends RunStyle {
  text: string;
}

export type ListKind = 'bullet' | 'number';
export type HAlign = 'left' | 'center' | 'right' | 'justify';

export interface Paragraph {
  runs: Run[];
  align?: HAlign;
  list?: ListKind | null;
  level?: number;
  spaceBefore?: number;
  spaceAfter?: number;
  /** Line spacing as a multiple of single spacing (1 = single, rendered as 1.2 x font size). */
  lineHeight?: number;
}

export type AutoFit = 'none' | 'shrink' | 'resize';

export interface TextBody {
  paragraphs: Paragraph[];
  vAlign: 'top' | 'middle' | 'bottom';
  /** top, right, bottom, left in px */
  insets: [number, number, number, number];
  autofit: AutoFit;
  wrap: boolean;
  /** Font scale applied by 'shrink' autofit (1 = none). Computed by the editor. */
  fitScale?: number;
  /** Default run style for the whole body. */
  defaults: RunStyle;
}

export type DashKind = 'solid' | 'dash' | 'dot' | 'dashDot';

export interface Stroke {
  color: ColorRef | null;
  width: number;
  dash: DashKind;
}

export type PlaceholderKind = 'title' | 'subtitle' | 'body';

export const SHAPE_KINDS = [
  'rect',
  'roundRect',
  'ellipse',
  'triangle',
  'rtTriangle',
  'diamond',
  'parallelogram',
  'trapezoid',
  'pentagon',
  'hexagon',
  'octagon',
  'star5',
  'plus',
  'rightArrow',
  'leftArrow',
  'upArrow',
  'downArrow',
  'chevron',
  'homePlate',
  'wedgeRectCallout',
  'heart',
] as const;
export type ShapeKind = (typeof SHAPE_KINDS)[number];

export type ArrowKind = 'none' | 'arrow' | 'triangle' | 'oval' | 'diamond';

interface ElementBase {
  id: string;
  name?: string;
  x: number;
  y: number;
  w: number;
  h: number;
  rotation: number;
  opacity: number;
  flipH?: boolean;
  flipV?: boolean;
  /** Elements sharing a groupId move and select together. One level only. */
  groupId?: string | null;
  /** Element-level hyperlink, followed when clicked during a slideshow. */
  link?: string | null;
  locked?: boolean;
  placeholder?: PlaceholderKind | null;
}

export interface ShapeElement extends ElementBase {
  type: 'shape';
  shape: ShapeKind;
  fill: ColorRef | null;
  stroke: Stroke;
  text: TextBody;
  /** A text box: a rectangle that is usually unfilled and grows with its text. */
  textBox?: boolean;
}

export interface Crop {
  l: number;
  t: number;
  r: number;
  b: number;
}

export interface ImageElement extends ElementBase {
  type: 'image';
  assetId: string;
  /** Fractions (0..1) cut from each side of the source image. */
  crop: Crop;
  lockAspect: boolean;
  stroke: Stroke;
}

export interface ConnectorEnd {
  elementId: string;
  /** 0 top, 1 right, 2 bottom, 3 left (centre of each side). */
  site: number;
}

export interface LineElement extends ElementBase {
  type: 'line';
  stroke: Stroke;
  startArrow: ArrowKind;
  endArrow: ArrowKind;
  connector?: { kind: 'straight' | 'elbow'; start?: ConnectorEnd | null; end?: ConnectorEnd | null } | null;
}

export interface TableCell {
  text: TextBody;
  fill: ColorRef | null;
}

export interface TableRow {
  h: number;
  cells: TableCell[];
}

export interface TableElement extends ElementBase {
  type: 'table';
  colWidths: number[];
  rows: TableRow[];
  borderColor: ColorRef;
  borderWidth: number;
}

export type ChartKind = 'column' | 'bar' | 'line' | 'pie';

export interface ChartSeries {
  name: string;
  color: ColorRef;
  values: number[];
}

export interface ChartElement extends ElementBase {
  type: 'chart';
  chartType: ChartKind;
  title: string;
  categories: string[];
  series: ChartSeries[];
  legend: boolean;
  dataLabels: boolean;
  textColor: ColorRef;
  fontSize: number;
}

export type SlideElement = ShapeElement | ImageElement | LineElement | TableElement | ChartElement;
export type ElementType = SlideElement['type'];

export interface Background {
  color: ColorRef;
  image?: string | null;
  fit?: 'cover' | 'contain' | 'stretch';
}

export type TransitionKind = 'none' | 'fade' | 'slide' | 'push' | 'wipe' | 'zoom' | 'cover';

export interface Transition {
  type: TransitionKind;
  duration: number;
}

export type AnimationEffect = 'appear' | 'fade' | 'flyIn' | 'zoom' | 'wipe' | 'fadeOut' | 'spin';
export type AnimationTrigger = 'click' | 'with' | 'after';

export interface Animation {
  id: string;
  elementId: string;
  effect: AnimationEffect;
  trigger: AnimationTrigger;
  duration: number;
  delay: number;
  direction?: 'left' | 'right' | 'up' | 'down';
}

export interface Slide {
  id: string;
  layoutId: string;
  elements: SlideElement[];
  /** Overrides the layout/master background when set. */
  background?: Background | null;
  notes: string;
  hidden: boolean;
  transition: Transition;
  animations: Animation[];
}

export interface Layout {
  id: string;
  name: string;
  masterId: string;
  background?: Background | null;
  /** Placeholders (copied onto new slides) and decorations (drawn behind slides). */
  elements: SlideElement[];
}

export interface Master {
  id: string;
  name: string;
  background: Background;
  /** Decorations drawn behind every slide using this master. */
  elements: SlideElement[];
}

export interface ThemeColors {
  dk1: string;
  lt1: string;
  dk2: string;
  lt2: string;
  accent1: string;
  accent2: string;
  accent3: string;
  accent4: string;
  accent5: string;
  accent6: string;
  hlink: string;
}

export interface Theme {
  id: string;
  name: string;
  colors: ThemeColors;
  fonts: { heading: string; body: string };
}

export interface Asset {
  id: string;
  mime: string;
  /** data: URL in standalone mode; an AssetStore may swap this for a remote URL. */
  data: string;
  w: number;
  h: number;
  name?: string;
}

export interface Presentation {
  schema: 1;
  id: string;
  title: string;
  size: { w: number; h: number };
  theme: Theme;
  masters: Master[];
  layouts: Layout[];
  slides: Slide[];
  assets: Record<string, Asset>;
  guides: { x: number[]; y: number[] };
  meta: { created: string; modified: string };
}

/** Where elements live: a slide, a layout or a master. */
export interface ContainerRef {
  kind: 'slide' | 'layout' | 'master';
  id: string;
}
