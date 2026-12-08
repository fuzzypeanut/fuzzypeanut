/** Lightweight interaction metrics (Help → Performance). */
export interface PerfSample { label: string; execMs: number; frameMs: number; at: number }

const samples: PerfSample[] = [];
const MAX = 300;

/** Record a command: execMs is model time; frameMs is time until the next painted frame. */
export function trackCommand(label: string, start: number) {
  const execMs = performance.now() - start;
  if (typeof requestAnimationFrame === 'undefined') return;
  requestAnimationFrame(() => {
    setTimeout(() => {
      samples.push({ label, execMs, frameMs: performance.now() - start, at: Date.now() });
      if (samples.length > MAX) samples.shift();
    }, 0);
  });
}

export function perfSamples(): PerfSample[] {
  return [...samples];
}

export function percentile(values: number[], p: number): number {
  if (!values.length) return 0;
  const s = [...values].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.floor((p / 100) * s.length))];
}

export function memoryUsage(): { usedMB: number; totalMB: number } | null {
  const m = (performance as any).memory;
  if (!m) return null;
  return { usedMB: m.usedJSHeapSize / 1048576, totalMB: m.totalJSHeapSize / 1048576 };
}

/** Frame-time recorder used while a slideshow plays. */
export class FrameMeter {
  private last = 0;
  private raf = 0;
  frames: number[] = [];
  start() {
    const tick = (t: number) => {
      if (this.last) this.frames.push(t - this.last);
      if (this.frames.length > 600) this.frames.shift();
      this.last = t;
      this.raf = requestAnimationFrame(tick);
    };
    this.raf = requestAnimationFrame(tick);
  }
  stop() {
    cancelAnimationFrame(this.raf);
    this.last = 0;
  }
}

export const showMeter = new FrameMeter();
