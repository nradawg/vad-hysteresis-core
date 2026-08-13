/**
 * Signal generators and a deliberately naive reference detector.
 *
 * The reference is not a strawman built to lose. It converts attackMs and
 * releaseMs to frame counts correctly, uses the same two thresholds, and uses
 * the same hysteresis rule. The only two things it does differently are the two
 * things this repo exists to fix: its smoothing coefficient is a per-frame
 * constant, and it reports the segment end where the release counter expired.
 */

export function samplesFor(ms: number, sampleRate: number): number {
  return Math.round((ms * sampleRate) / 1000);
}

export function silence(ms: number, sampleRate: number): Float32Array {
  return new Float32Array(samplesFor(ms, sampleRate));
}

/** A sine at a constant amplitude. Phase is continuous from t = 0 of this block. */
export function tone(ms: number, sampleRate: number, freq: number, amp: number): Float32Array {
  const out = new Float32Array(samplesFor(ms, sampleRate));
  for (let i = 0; i < out.length; i++) {
    out[i] = amp * Math.sin((2 * Math.PI * freq * i) / sampleRate);
  }
  return out;
}

/** A sine whose amplitude moves linearly from `from` to `to` across the block. */
export function ramp(
  ms: number,
  sampleRate: number,
  freq: number,
  from: number,
  to: number,
): Float32Array {
  const out = new Float32Array(samplesFor(ms, sampleRate));
  const n = Math.max(1, out.length - 1);
  for (let i = 0; i < out.length; i++) {
    const amp = from + ((to - from) * i) / n;
    out[i] = amp * Math.sin((2 * Math.PI * freq * i) / sampleRate);
  }
  return out;
}

export function concat(...blocks: Float32Array[]): Float32Array {
  let total = 0;
  for (const block of blocks) total += block.length;
  const out = new Float32Array(total);
  let at = 0;
  for (const block of blocks) {
    out.set(block, at);
    at += block.length;
  }
  return out;
}

/** Split into fixed-size views. The last piece may be short. */
export function chunk(pcm: Float32Array, size: number): Float32Array[] {
  const out: Float32Array[] = [];
  for (let at = 0; at < pcm.length; at += size) {
    out.push(pcm.subarray(at, Math.min(at + size, pcm.length)));
  }
  return out;
}

export function toInt16(pcm: Float32Array): Int16Array {
  const out = new Int16Array(pcm.length);
  for (let i = 0; i < pcm.length; i++) {
    const v = pcm[i] as number;
    out[i] = Math.max(-32768, Math.min(32767, Math.round(v * 32768)));
  }
  return out;
}

/** Interleave two mono blocks of equal length. */
export function interleave(left: Float32Array, right: Float32Array): Float32Array {
  const out = new Float32Array(left.length + right.length);
  for (let i = 0; i < left.length; i++) {
    out[2 * i] = left[i] as number;
    out[2 * i + 1] = right[i] as number;
  }
  return out;
}

export interface NaiveOptions {
  sampleRate: number;
  /** The bug: a coefficient per frame rather than per unit of time. */
  alphaPerFrame: number;
  attackThresholdDb: number;
  releaseThresholdDb: number;
  attackMs: number;
  releaseMs: number;
}

export interface NaiveSegment {
  startMs: number;
  endMs: number;
}

export function naiveVad(frames: Float32Array[], o: NaiveOptions): NaiveSegment[] {
  const out: NaiveSegment[] = [];
  let smoothed = 0;
  let primed = false;
  let speech = false;
  let above = 0;
  let hangover = 0;
  let startMs = 0;
  let atMs = 0;

  for (const frame of frames) {
    const frameMs = (frame.length * 1000) / o.sampleRate;
    const attackFrames = Math.max(1, Math.ceil(o.attackMs / frameMs - 1e-9));
    const releaseFrames = Math.max(0, Math.ceil(o.releaseMs / frameMs - 1e-9));

    let sumSq = 0;
    for (let i = 0; i < frame.length; i++) {
      const v = frame[i] as number;
      sumSq += v * v;
    }
    const power = frame.length === 0 ? 0 : sumSq / frame.length;
    if (primed) smoothed += o.alphaPerFrame * (power - smoothed);
    else {
      smoothed = power;
      primed = true;
    }
    const db = 10 * Math.log10(Math.max(smoothed, 1e-12));

    if (!speech) {
      if (db >= o.attackThresholdDb) {
        above++;
        if (above >= attackFrames) {
          speech = true;
          hangover = 0;
          // Reported where the counter expired, not where the run began.
          startMs = atMs;
        }
      } else {
        above = 0;
      }
    } else if (db >= o.releaseThresholdDb) {
      hangover = 0;
    } else {
      hangover++;
      if (hangover >= releaseFrames) {
        speech = false;
        above = 0;
        // Reported at hangover expiry, so the quiet is inside the segment.
        out.push({ startMs, endMs: atMs + frameMs });
      }
    }

    atMs += frameMs;
  }

  if (speech) out.push({ startMs, endMs: atMs });
  return out;
}
