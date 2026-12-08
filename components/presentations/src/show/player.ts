/**
 * Plays transitions and build steps with the Web Animations API on rendered
 * SlideView DOM. Element wrappers carry their own rotation and opacity, so
 * effect keyframes are composed with them.
 */
import type { Slide, SlideElement, Transition } from '../model/types';
import { buildSteps, effectKeyframes, transitionKeyframes } from '../model/animation';

const reduceMotion = () => typeof matchMedia !== 'undefined' && matchMedia('(prefers-reduced-motion: reduce)').matches;

function composeFrames(frames: Keyframe[], el: SlideElement): Keyframe[] {
  const rot = el.rotation ? `rotate(${el.rotation}deg)` : '';
  const op = el.opacity ?? 1;
  return frames.map((f) => {
    const out: Keyframe = { ...f };
    const t = (f.transform as string | undefined) ?? 'none';
    out.transform = [rot, t === 'none' ? '' : t].filter(Boolean).join(' ') || 'none';
    out.opacity = (f.opacity === undefined ? 1 : Number(f.opacity)) * op;
    return out;
  });
}

/** Run one build step. Resolves when every animation in it has finished (or was cancelled). */
export function playStep(root: HTMLElement, slide: Slide, stepIndex: number, onFrame?: (a: Animation[]) => void): { done: Promise<void>; animations: Animation[] } {
  const { steps } = buildSteps(slide);
  const step = steps[stepIndex];
  const anims: Animation[] = [];
  if (!step) return { done: Promise.resolve(), animations: anims };
  const fast = reduceMotion();
  for (const it of step.items) {
    const node = root.querySelector<HTMLElement>(`.fp-slide-inner > .fp-el[data-eid="${CSS.escape(it.anim.elementId)}"]`);
    const el = slide.elements.find((e) => e.id === it.anim.elementId);
    if (!node || !el) continue;
    node.style.visibility = 'visible';
    let frames = effectKeyframes(it.anim);
    let duration = it.anim.duration;
    let easing = 'cubic-bezier(0.2, 0, 0, 1)';
    if (it.anim.effect === 'appear') {
      frames = [{ opacity: 0 }, { opacity: 1 }];
      duration = 1;
      easing = 'step-end';
    }
    if (fast && it.anim.effect !== 'appear') {
      frames = it.anim.effect === 'fadeOut' ? [{ opacity: 1 }, { opacity: 0 }] : [{ opacity: 0 }, { opacity: 1 }];
      duration = Math.min(duration, 150);
    }
    const a = node.animate(composeFrames(frames, el), { duration: Math.max(1, duration), delay: it.start, easing, fill: 'both' });
    anims.push(a);
  }
  onFrame?.(anims);
  const done = Promise.all(anims.map((a) => a.finished.catch(() => undefined))).then(() => undefined);
  return { done, animations: anims };
}

/** Animate a slide transition between two rendered slide containers. */
export function playTransition(incoming: HTMLElement, outgoing: HTMLElement | null, t: Transition): { done: Promise<void>; animations: Animation[] } {
  if (!t || t.type === 'none') return { done: Promise.resolve(), animations: [] };
  const { incoming: inF, outgoing: outF } = transitionKeyframes(t.type);
  const fast = reduceMotion();
  const opts: KeyframeAnimationOptions = { duration: fast ? Math.min(150, t.duration) : t.duration, easing: 'cubic-bezier(0.4, 0, 0.2, 1)', fill: 'both' };
  const anims: Animation[] = [];
  if (inF.length) anims.push(incoming.animate(fast ? [{ opacity: 0 }, { opacity: 1 }] : inF, opts));
  if (outgoing && outF && !fast) anims.push(outgoing.animate(outF, opts));
  const done = Promise.all(anims.map((a) => a.finished.catch(() => undefined))).then(() => undefined);
  return { done, animations: anims };
}

export function finishAll(anims: Animation[]) {
  for (const a of anims) {
    try {
      a.finish();
    } catch {
      /* already finished or cancelled */
    }
  }
}

export function cancelAll(anims: Animation[]) {
  for (const a of anims) a.cancel();
}
