/**
 * Slideshow navigation state: which visible slide, how many build steps have
 * played, and whether the latest change should animate. Shared by the
 * audience view, presenter view and the audience window.
 */
import type { Presentation, Slide } from '../model/types';
import { buildSteps } from '../model/animation';

export interface Cue {
  index: number;
  step: number;
  /** Steps already shown before this cue animates (for auto steps after a transition). */
  from: number;
  animate: boolean;
  key: number;
}

export class ShowController {
  slides = $state.raw<Slide[]>([]);
  cue = $state<Cue>({ index: 0, step: 0, from: 0, animate: false, key: 0 });
  ended = $state(false);
  private n = 0;

  constructor(doc: Presentation, startSlideId?: string) {
    this.setDoc(doc);
    const i = startSlideId ? this.slides.findIndex((s) => s.id === startSlideId) : 0;
    this.go(Math.max(0, i), true);
  }

  setDoc(doc: Presentation) {
    const cur = this.slides[this.cue.index]?.id;
    this.slides = doc.slides.filter((s) => !s.hidden);
    if (cur) {
      const i = this.slides.findIndex((s) => s.id === cur);
      if (i >= 0 && i !== this.cue.index) this.cue = { ...this.cue, index: i, key: ++this.n };
    }
    if (this.cue.index >= this.slides.length) this.cue = { ...this.cue, index: Math.max(0, this.slides.length - 1), step: 0, from: 0, key: ++this.n };
  }

  get slide(): Slide | undefined {
    return this.slides[this.cue.index];
  }
  get next(): Slide | undefined {
    return this.slides[this.cue.index + 1];
  }
  stepsOf(i: number) {
    const s = this.slides[i];
    return s ? buildSteps(s) : { steps: [], auto: false };
  }
  get remainingSteps(): number {
    return this.stepsOf(this.cue.index).steps.length - this.cue.step;
  }

  /** Go to a slide. The first automatic build step plays right after the transition. */
  go(index: number, animate: boolean, fullyBuilt = false) {
    if (!this.slides.length) return;
    const i = Math.max(0, Math.min(this.slides.length - 1, index));
    const { steps, auto } = this.stepsOf(i);
    this.ended = false;
    if (fullyBuilt) this.cue = { index: i, step: steps.length, from: steps.length, animate: false, key: ++this.n };
    else this.cue = { index: i, step: auto ? 1 : 0, from: 0, animate, key: ++this.n };
  }

  forward() {
    if (this.ended) return;
    const { steps } = this.stepsOf(this.cue.index);
    if (this.cue.step < steps.length) {
      // 'after previous' chains continue automatically within the step itself (see buildSteps).
      this.cue = { index: this.cue.index, step: this.cue.step + 1, from: this.cue.step, animate: true, key: ++this.n };
    } else if (this.cue.index < this.slides.length - 1) this.go(this.cue.index + 1, true);
    else this.ended = true;
  }

  back() {
    if (this.ended) {
      this.ended = false;
      return;
    }
    const { auto } = this.stepsOf(this.cue.index);
    const minStep = auto ? 1 : 0;
    if (this.cue.step > minStep) this.cue = { index: this.cue.index, step: this.cue.step - 1, from: this.cue.step - 1, animate: false, key: ++this.n };
    else if (this.cue.index > 0) this.go(this.cue.index - 1, false, true);
  }

  /** Jump (from a link or the presenter list) without animation. */
  jump(index: number) {
    this.go(index, false);
  }

  applyRemote(c: { index: number; step: number; ended: boolean }) {
    this.ended = c.ended;
    if (c.index === this.cue.index && c.step === this.cue.step) return;
    const animate = c.index === this.cue.index ? c.step === this.cue.step + 1 : c.index === this.cue.index + 1;
    this.cue = { index: c.index, step: c.step, from: animate && c.index === this.cue.index ? this.cue.step : 0, animate, key: ++this.n };
  }
}
