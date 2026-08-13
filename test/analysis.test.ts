import { describe, expect, test } from 'vitest';
import { LEVEL_FLOOR_DB, LevelMeter, VadError, resolveOptions } from '../src/index.js';
import { chunk, concat, interleave, silence, tone, toInt16 } from './helpers.js';

const RATE = 16000;
const F = 300;

function meter(overrides: Record<string, unknown> = {}): LevelMeter {
  return new LevelMeter(resolveOptions({ sampleRate: RATE, ...overrides } as never));
}

describe('framing', () => {
  test('emits one level per hop and nothing before the hop is full', () => {
    const m = meter({ hopMs: 10 });
    expect(m.push(new Float32Array(159))).toHaveLength(0);
    expect(m.push(new Float32Array(1))).toHaveLength(1);
    expect(m.push(new Float32Array(320))).toHaveLength(2);
    expect(m.framesEmitted).toBe(3);
  });

  test('reports the tail that did not fill a frame', () => {
    const m = meter({ hopMs: 10 });
    m.push(new Float32Array(170));
    expect(m.framesEmitted).toBe(1);
    expect(m.bufferedSamples).toBe(10);
  });

  test('digital silence sits on the level floor rather than at negative infinity', () => {
    const [level] = meter().push(silence(10, RATE));
    expect(level?.instantDb).toBeCloseTo(LEVEL_FLOOR_DB, 6);
    expect(Number.isFinite(level?.smoothedDb ?? Number.NaN)).toBe(true);
  });

  test('a constant at full scale reads 0 dBFS', () => {
    const block = new Float32Array(160).fill(1);
    const [level] = meter().push(block);
    expect(level?.instantDb).toBeCloseTo(0, 9);
  });

  test('a full scale sine reads its RMS, not its peak', () => {
    const [level] = meter().push(tone(10, RATE, F, 1));
    expect(level?.instantDb).toBeCloseTo(-3.0103, 3);
  });

  test('the first frame seeds the smoother instead of fading in from zero', () => {
    const levels = meter().push(tone(10, RATE, F, 0.5));
    expect(levels[0]?.smoothedDb).toBeCloseTo(levels[0]?.instantDb ?? Number.NaN, 9);
  });

  test('a zero time constant makes the smoothed level the instantaneous one', () => {
    const levels = meter({ smoothingTauMs: 0 }).push(concat(tone(30, RATE, F, 0.4), silence(30, RATE)));
    for (const level of levels) expect(level.smoothedDb).toBeCloseTo(level.instantDb, 9);
  });

  test('the smoother lags a step, which is the whole reason it exists', () => {
    const levels = meter({ smoothingTauMs: 30 }).push(concat(silence(50, RATE), tone(50, RATE, F, 0.4)));
    const onset = levels[5];
    expect(onset).toBeDefined();
    expect(onset?.instantDb).toBeGreaterThan((onset?.smoothedDb ?? 0) + 3);
  });
});

describe('sample formats', () => {
  test('int16 and float carry the same level for the same signal', () => {
    const float = tone(50, RATE, F, 0.5);
    const fromFloat = meter().push(float).map((l) => l.instantDb);
    const fromInt = meter().push(toInt16(float)).map((l) => l.instantDb);
    expect(fromInt).toHaveLength(fromFloat.length);
    for (let i = 0; i < fromFloat.length; i++) {
      expect(fromInt[i]).toBeCloseTo(fromFloat[i] as number, 2);
    }
  });

  test('the most negative int16 maps to exactly minus one', () => {
    const block = new Int16Array(160).fill(-32768);
    const [level] = meter().push(block);
    expect(level?.instantDb).toBeCloseTo(0, 9);
  });

  test('refuses an array type it cannot interpret', () => {
    expect(() => meter().push(new Int8Array(160) as never)).toThrow(/not PCM this module can read/);
    expect(() => meter().push(new Int32Array(160) as never)).toThrow(/Int32Array/);
    expect(() => meter().push([0, 0, 0] as never)).toThrow(/an array/);
  });

  test('refuses a stream that changes sample format halfway through', () => {
    const m = meter();
    m.push(new Int16Array(160));
    try {
      m.push(new Float32Array(160));
      throw new Error('should have refused');
    } catch (error) {
      expect(error).toBeInstanceOf(VadError);
      expect((error as VadError).code).toBe('mixedFormat');
      expect((error as VadError).message).toContain('full scale');
    }
  });

  test('float32 and float64 are the same format and may be mixed', () => {
    const m = meter();
    m.push(new Float32Array(160));
    expect(() => m.push(new Float64Array(160))).not.toThrow();
  });

  test('refuses NaN, which would otherwise silence the detector forever', () => {
    const block = new Float32Array(160).fill(0.5);
    block[42] = Number.NaN;
    try {
      meter().push(block);
      throw new Error('should have refused');
    } catch (error) {
      expect((error as VadError).code).toBe('notFinite');
      expect((error as VadError).message).toContain('Sample 42');
    }
  });

  test('refuses Infinity as well as NaN', () => {
    const block = new Float32Array(160).fill(0.1);
    block[7] = Number.POSITIVE_INFINITY;
    expect(() => meter().push(block)).toThrow(/Sample 7/);
  });

  test('refuses float samples that are plainly integer PCM', () => {
    const block = new Float32Array(160).fill(3000);
    try {
      meter().push(block);
      throw new Error('should have refused');
    } catch (error) {
      expect((error as VadError).code).toBe('unnormalized');
      expect((error as VadError).message).toContain('32768');
    }
  });

  test('counts mild clipping instead of refusing it', () => {
    const block = new Float32Array(160).fill(0.2);
    block[0] = 1.5;
    block[1] = -1.5;
    const m = meter();
    expect(() => m.push(block)).not.toThrow();
    expect(m.clippedSamples).toBe(2);
  });
});

describe('channels', () => {
  test('two identical channels downmix to the mono signal', () => {
    const mono = tone(50, RATE, F, 0.4);
    const stereo = interleave(mono, mono);
    const a = meter().push(mono);
    const b = meter({ channels: 2 }).push(stereo);
    expect(b.map((l) => l.instantDb)).toEqual(a.map((l) => l.instantDb));
  });

  test('a channel group split across pushes does not shift the interleave', () => {
    const mono = tone(50, RATE, F, 0.4);
    const stereo = interleave(mono, mono);
    const whole = meter({ channels: 2 }).push(stereo);
    const piecemeal = meter({ channels: 2 });
    const levels = [];
    for (const block of chunk(stereo, 137)) levels.push(...piecemeal.push(block));
    expect(levels).toEqual(whole);
  });

  test('an out of phase pair cancels to silence, which is what downmixing means', () => {
    const mono = tone(50, RATE, F, 0.4);
    const inverted = mono.map((v) => -v) as Float32Array;
    const [level] = meter({ channels: 2 }).push(interleave(mono, inverted));
    expect(level?.instantDb).toBeCloseTo(LEVEL_FLOOR_DB, 6);
  });
});

describe('the analysis grid belongs to the stream, not to the push', () => {
  const signal = concat(silence(60, RATE), tone(120, RATE, F, 0.3), silence(60, RATE));

  test('every chunking produces bit-identical levels', () => {
    const reference = meter().push(signal);
    for (const size of [1, 3, 137, 160, 320, 999, 4096]) {
      const m = meter();
      const levels = [];
      for (const block of chunk(signal, size)) levels.push(...m.push(block));
      expect(levels).toEqual(reference);
    }
  });

  test('a frame straddling a push boundary is still one frame', () => {
    const m = meter();
    const first = m.push(signal.subarray(0, 250));
    const second = m.push(signal.subarray(250, 500));
    expect(first).toHaveLength(1);
    expect(second).toHaveLength(2);
    expect(m.bufferedSamples).toBe(500 - 3 * 160);
  });
});
