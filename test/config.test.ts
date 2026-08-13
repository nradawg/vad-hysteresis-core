import { describe, expect, test } from 'vitest';
import { DEFAULTS, LEVEL_FLOOR_DB, VadError, resolveOptions } from '../src/index.js';

const RATE = 16000;

describe('resolution', () => {
  test('fills in every default', () => {
    const cfg = resolveOptions({ sampleRate: RATE });
    expect(cfg.sampleRate).toBe(RATE);
    expect(cfg.channels).toBe(DEFAULTS.channels);
    expect(cfg.hopMs).toBe(DEFAULTS.hopMs);
    expect(cfg.attackThresholdDb).toBe(DEFAULTS.attackThresholdDb);
    expect(cfg.releaseThresholdDb).toBe(DEFAULTS.releaseThresholdDb);
    expect(cfg.collectLevels).toBe(false);
  });

  test('turns the hop into a whole number of samples', () => {
    expect(resolveOptions({ sampleRate: RATE, hopMs: 10 }).hopSamples).toBe(160);
    expect(resolveOptions({ sampleRate: 48000, hopMs: 20 }).hopSamples).toBe(960);
    expect(resolveOptions({ sampleRate: 44100, hopMs: 10 }).hopSamples).toBe(441);
  });

  test('derives the smoothing coefficient from the hop and the time constant', () => {
    const ten = resolveOptions({ sampleRate: RATE, hopMs: 10, smoothingTauMs: 30 });
    const twenty = resolveOptions({ sampleRate: RATE, hopMs: 20, smoothingTauMs: 30 });
    expect(ten.alpha).toBeCloseTo(1 - Math.exp(-1 / 3), 12);
    expect(twenty.alpha).toBeCloseTo(1 - Math.exp(-2 / 3), 12);
    // The property that matters: one step at the coarse hop retains the same
    // fraction as two steps at the fine hop, so the filter is the same filter.
    expect(1 - twenty.alpha).toBeCloseTo((1 - ten.alpha) ** 2, 12);
  });

  test('a zero time constant means no smoothing at all', () => {
    expect(resolveOptions({ sampleRate: RATE, smoothingTauMs: 0 }).alpha).toBe(1);
  });

  test('rounds durations up to whole frames and never below one attack frame', () => {
    expect(resolveOptions({ sampleRate: RATE, hopMs: 10, attackMs: 30 }).attackFrames).toBe(3);
    expect(resolveOptions({ sampleRate: RATE, hopMs: 10, attackMs: 25 }).attackFrames).toBe(3);
    expect(resolveOptions({ sampleRate: RATE, hopMs: 10, attackMs: 0 }).attackFrames).toBe(1);
    expect(resolveOptions({ sampleRate: RATE, hopMs: 10, attackMs: 5 }).attackFrames).toBe(1);
  });

  test('a zero release is legal and means no hangover', () => {
    expect(resolveOptions({ sampleRate: RATE, releaseMs: 0 }).releaseFrames).toBe(0);
    expect(resolveOptions({ sampleRate: RATE, hopMs: 10, releaseMs: 200 }).releaseFrames).toBe(20);
    expect(resolveOptions({ sampleRate: RATE, hopMs: 20, releaseMs: 200 }).releaseFrames).toBe(10);
  });

  test('the resolved hop in milliseconds matches the resolved hop in samples', () => {
    const cfg = resolveOptions({ sampleRate: 44100, hopMs: 10 });
    expect(cfg.hopMs).toBeCloseTo((cfg.hopSamples * 1000) / 44100, 12);
  });
});

describe('refusals', () => {
  test('refuses a missing options object', () => {
    expect(() => resolveOptions(undefined as never)).toThrow(VadError);
    expect(() => resolveOptions(undefined as never)).toThrow(/sample rate cannot be recovered/);
  });

  test('refuses a missing sample rate', () => {
    try {
      resolveOptions({} as never);
      throw new Error('should have refused');
    } catch (error) {
      expect(error).toBeInstanceOf(VadError);
      expect((error as VadError).code).toBe('badConfig');
      expect((error as VadError).message).toContain('sampleRate was undefined');
    }
  });

  test('refuses a fractional sample rate', () => {
    expect(() => resolveOptions({ sampleRate: 16000.5 })).toThrow(/whole number of hertz/);
  });

  test('refuses a sample rate outside the supported range', () => {
    expect(() => resolveOptions({ sampleRate: 8 })).toThrow(/whole number of hertz/);
    expect(() => resolveOptions({ sampleRate: 10_000_000 })).toThrow(/whole number of hertz/);
  });

  test('refuses a channel count that is not a whole number in range', () => {
    expect(() => resolveOptions({ sampleRate: RATE, channels: 0 })).toThrow(/channels was 0/);
    expect(() => resolveOptions({ sampleRate: RATE, channels: 2.5 })).toThrow(/channels was 2.5/);
    expect(() => resolveOptions({ sampleRate: RATE, channels: 99 })).toThrow(/channels was 99/);
  });

  test('refuses a hop that does not land on a sample boundary', () => {
    expect(() => resolveOptions({ sampleRate: 44100, hopMs: 7 })).toThrow(/not a whole\s+number/);
  });

  test('the hop it suggests instead actually resolves', () => {
    let message = '';
    try {
      resolveOptions({ sampleRate: 44100, hopMs: 7 });
    } catch (error) {
      message = (error as VadError).message;
    }
    const match = /Use ([\d.]+) ms/.exec(message);
    expect(match).not.toBeNull();
    const suggested = Number(match?.[1]);
    expect(Number.isFinite(suggested)).toBe(true);
    expect(resolveOptions({ sampleRate: 44100, hopMs: suggested }).hopSamples).toBe(309);
  });

  test('refuses an attack threshold above full scale', () => {
    expect(() => resolveOptions({ sampleRate: RATE, attackThresholdDb: 6 })).toThrow(/above 0 dBFS/);
  });

  test('refuses a threshold at or below the level floor', () => {
    expect(() =>
      resolveOptions({ sampleRate: RATE, attackThresholdDb: -100, releaseThresholdDb: LEVEL_FLOOR_DB }),
    ).toThrow(/floored at -120 dBFS/);
    expect(() =>
      resolveOptions({ sampleRate: RATE, attackThresholdDb: -200, releaseThresholdDb: -300 }),
    ).toThrow(/floored at -120 dBFS/);
  });

  test('refuses thresholds with no hysteresis between them', () => {
    expect(() =>
      resolveOptions({ sampleRate: RATE, attackThresholdDb: -40, releaseThresholdDb: -40 }),
    ).toThrow(/is not above releaseThresholdDb/);
    expect(() =>
      resolveOptions({ sampleRate: RATE, attackThresholdDb: -50, releaseThresholdDb: -40 }),
    ).toThrow(/is not above releaseThresholdDb/);
  });

  test('the hysteresis refusal names both thresholds and the consequence', () => {
    try {
      resolveOptions({ sampleRate: RATE, attackThresholdDb: -40, releaseThresholdDb: -40 });
      throw new Error('should have refused');
    } catch (error) {
      const message = (error as VadError).message;
      expect(message).toContain('-40 dBFS');
      expect(message).toContain('one-frame segments');
    }
  });

  test('refuses an option that is not a number', () => {
    expect(() => resolveOptions({ sampleRate: RATE, attackMs: '30' as never })).toThrow(/attackMs was "30"/);
    expect(() => resolveOptions({ sampleRate: RATE, hopMs: null as never })).toThrow(/hopMs was null/);
  });

  test('refuses NaN and Infinity, which would disable the comparison silently', () => {
    expect(() => resolveOptions({ sampleRate: RATE, releaseMs: Number.NaN })).toThrow(/releaseMs was NaN/);
    expect(() => resolveOptions({ sampleRate: RATE, smoothingTauMs: Infinity })).toThrow(
      /smoothingTauMs was Infinity/,
    );
  });

  test('refuses durations outside the supported range', () => {
    expect(() => resolveOptions({ sampleRate: RATE, attackMs: -1 })).toThrow(/outside the supported range/);
    expect(() => resolveOptions({ sampleRate: RATE, releaseMs: 90_000 })).toThrow(/outside the supported range/);
    expect(() => resolveOptions({ sampleRate: RATE, minSpeechMs: -5 })).toThrow(/outside the supported range/);
  });

  test('refuses a truthy value where a boolean was meant', () => {
    expect(() => resolveOptions({ sampleRate: RATE, collectLevels: 1 as never })).toThrow(
      /collectLevels was 1/,
    );
  });

  test('every refusal here carries the badConfig code', () => {
    const bad: unknown[] = [
      {},
      { sampleRate: 16000.5 },
      { sampleRate: RATE, channels: 0 },
      { sampleRate: 44100, hopMs: 7 },
      { sampleRate: RATE, attackThresholdDb: 3 },
      { sampleRate: RATE, attackThresholdDb: -40, releaseThresholdDb: -40 },
      { sampleRate: RATE, attackMs: Number.NaN },
    ];
    for (const options of bad) {
      try {
        resolveOptions(options as never);
        throw new Error(`should have refused ${JSON.stringify(options)}`);
      } catch (error) {
        expect(error).toBeInstanceOf(VadError);
        expect((error as VadError).code).toBe('badConfig');
      }
    }
  });
});
