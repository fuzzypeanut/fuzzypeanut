import type { Animation, AnimationEffect, Slide, TransitionKind } from './types';

/** One click-step of a slide's build: the animations it starts, with start offsets in ms. */
export interface BuildStep {
  items: { anim: Animation; start: number }[];
  /** Total length of the step. */
  duration: number;
}

export const ENTRANCE: AnimationEffect[] = ['appear', 'fade', 'flyIn', 'zoom', 'wipe', 'spin'];

export function isEntrance(e: AnimationEffect): boolean {
  return ENTRANCE.includes(e);
}

/**
 * Group a slide's animations into click steps (PowerPoint semantics):
 * 'click' starts a new step, 'with' starts together with the previous item,
 * 'after' starts when the previous item ends. Leading with/after items form an
 * automatic step 0 that plays as soon as the slide appears (`auto` = true).
 */
export function buildSteps(slide: Pick<Slide, 'animations' | 'elements'>): { steps: BuildStep[]; auto: boolean } {
  const ids = new Set(slide.elements.map((e) => e.id));
  const anims = slide.animations.filter((a) => ids.has(a.elementId));
  const steps: BuildStep[] = [];
  let auto = false;
  let cur: BuildStep | null = null;
  let prevStart = 0;
  let prevEnd = 0;
  anims.forEach((a, i) => {
    if (a.trigger === 'click' || !cur) {
      if (!cur && a.trigger !== 'click' && i === 0) auto = true;
      cur = { items: [], duration: 0 };
      steps.push(cur);
      prevStart = 0;
      prevEnd = 0;
    }
    const start = (a.trigger === 'after' ? prevEnd : prevStart) + (a.delay || 0);
    cur.items.push({ anim: a, start });
    prevStart = start;
    prevEnd = start + (a.effect === 'appear' ? 0 : a.duration);
    cur.duration = Math.max(cur.duration, prevEnd);
  });
  return { steps, auto };
}

/** Elements hidden before `stepsDone` steps have played (entrances not yet run, exits already run). */
export function hiddenAfter(slide: Pick<Slide, 'animations' | 'elements'>, stepsDone: number): Set<string> {
  const { steps } = buildSteps(slide);
  const hidden = new Set<string>();
  // Initially: every element with an entrance animation is hidden.
  const firstEffect = new Map<string, AnimationEffect>();
  for (const st of steps) for (const it of st.items) if (!firstEffect.has(it.anim.elementId)) firstEffect.set(it.anim.elementId, it.anim.effect);
  for (const [id, eff] of firstEffect) if (isEntrance(eff)) hidden.add(id);
  steps.slice(0, stepsDone).forEach((st) => st.items.forEach((it) => {
    if (isEntrance(it.anim.effect)) hidden.delete(it.anim.elementId);
    else hidden.add(it.anim.elementId);
  }));
  return hidden;
}

/** Web Animations keyframes for an effect. */
export function effectKeyframes(a: Pick<Animation, 'effect' | 'direction'>): Keyframe[] {
  const dir = a.direction ?? 'left';
  const off = { left: 'translateX(-120%)', right: 'translateX(120%)', up: 'translateY(-120%)', down: 'translateY(120%)' }[dir];
  switch (a.effect) {
    case 'appear':
      return [{ opacity: 1 }, { opacity: 1 }];
    case 'fade':
      return [{ opacity: 0 }, { opacity: 1 }];
    case 'flyIn':
      return [{ transform: off, opacity: 0 }, { transform: 'none', opacity: 1 }];
    case 'zoom':
      return [{ transform: 'scale(0.2)', opacity: 0 }, { transform: 'scale(1)', opacity: 1 }];
    case 'wipe': {
      const from = { left: 'inset(0 100% 0 0)', right: 'inset(0 0 0 100%)', up: 'inset(0 0 100% 0)', down: 'inset(100% 0 0 0)' }[dir];
      return [{ clipPath: from }, { clipPath: 'inset(0 0 0 0)' }];
    }
    case 'spin':
      return [{ transform: 'rotate(-360deg) scale(0.3)', opacity: 0 }, { transform: 'none', opacity: 1 }];
    case 'fadeOut':
      return [{ opacity: 1 }, { opacity: 0 }];
  }
}

/** Keyframes for the incoming (and optionally outgoing) slide of a transition. */
export function transitionKeyframes(t: TransitionKind): { incoming: Keyframe[]; outgoing?: Keyframe[] } {
  switch (t) {
    case 'fade':
      return { incoming: [{ opacity: 0 }, { opacity: 1 }] };
    case 'slide':
      return { incoming: [{ transform: 'translateX(100%)' }, { transform: 'translateX(0)' }] };
    case 'push':
      return {
        incoming: [{ transform: 'translateX(100%)' }, { transform: 'translateX(0)' }],
        outgoing: [{ transform: 'translateX(0)' }, { transform: 'translateX(-100%)' }],
      };
    case 'wipe':
      return { incoming: [{ clipPath: 'inset(0 100% 0 0)' }, { clipPath: 'inset(0 0 0 0)' }] };
    case 'zoom':
      return { incoming: [{ transform: 'scale(0.6)', opacity: 0 }, { transform: 'scale(1)', opacity: 1 }] };
    case 'cover':
      return { incoming: [{ transform: 'translateY(100%)' }, { transform: 'translateY(0)' }] };
    default:
      return { incoming: [] };
  }
}

export const TRANSITION_LABELS: Record<TransitionKind, string> = {
  none: 'None', fade: 'Fade', slide: 'Slide from right', push: 'Push', wipe: 'Wipe', zoom: 'Zoom', cover: 'Cover from bottom',
};

export const EFFECT_LABELS: Record<AnimationEffect, string> = {
  appear: 'Appear', fade: 'Fade in', flyIn: 'Fly in', zoom: 'Zoom in', wipe: 'Wipe', spin: 'Spin in', fadeOut: 'Fade out',
};
