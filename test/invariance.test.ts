/**
 * The tests this repo exists for.
 *
 * Everything here compares the module against `naiveVad` in helpers.ts, which
 * is the same detector with a per-frame smoothing coefficient and an end taken
 * from the hangover expiry. Each test states what the naive version does, so a
 * regression that reintroduces either bug fails here and nowhere else.
 */
import { describe, expect, test } from 'vitest';
import { detectSpeech, type VadOptions } from '../src/index.js';
import { chunk, concat, interleave, naiveVad, ramp, silence, tone, toInt16 } from './helpers.js';

const RATE = 16000;
const F = 300;

const base: VadOptions = {
  sampleRate: RATE,
  hopMs: 10,
  smoothingTauMs: 30,
  attackThresholdDb: -35,
  releaseThresholdDb: -45,
  attackMs: 30,
  releaseMs: 200,
};

const utterance = concat(
  silence(150, RATE),
  tone(250, RATE, F, 0.3),
  silence(80, RATE),
  tone(200, RATE, F, 0.25),
  silence(600, RATE),
);

describe('the same PCM gives the same answer however it is delivered', () => {
  test('every chunking is bit-identical to a single push', () => {
    const reference = detectSpeech(utterance, base).segments;
    expect(reference.length).toBeGreaterThan(0);
    for (const size of [1, 3, 137, 160, 320, 441, 999, 4096]) {
      expect(detectSpeech(chunk(utterance, size), base).segments).toEqual(reference);
    }
  });

  test('the 20 ms and 10 ms chunkings that break the naive version agree exactly', () => {
    const twenty = detectSpeech(chunk(utterance, 320), base).segments;
    const ten = detectSpeech(chunk(utterance, 160), base).segments;
    expect(ten).toEqual(twenty);
  });

  test('a chunking that never aligns with the hop still agrees', () => {
    const reference = detectSpeech(utterance, base).segments;
    expect(detectSpeech(chunk(utterance, 7), base).segments).toEqual(reference);
    expect(detectSpeech(chunk(utterance, 1009), base).segments).toEqual(reference);
  });

  test('integer PCM is invariant too', () => {
    const pcm = toInt16(utterance);
    const reference = detectSpeech(pcm, base).segments;
    for (const size of [1, 137, 320, 4096]) {
      const blocks = [];
      for (let at = 0; at < pcm.length; at += size) blocks.push(pcm.subarray(at, at + size));
      expect(detectSpeech(blocks, base).segments).toEqual(reference);
    }
  });

  test('interleaved stereo is invariant even when a push splits a pair', () => {
    const stereo = interleave(utterance, utterance);
    const stereoOptions = { ...base, channels: 2 };
    const reference = detectSpeech(stereo, stereoOptions).segments;
    expect(reference).toEqual(detectSpeech(utterance, base).segments);
    for (const size of [1, 137, 999]) {
      expect(detectSpeech(chunk(stereo, size), stereoOptions).segments).toEqual(reference);
    }
  });
});

describe('a per-frame smoothing coefficient moves the start', () => {
  // A slow rise is where the smoother's time constant decides the crossing. An
  // abrupt onset crosses any threshold within a millisecond, which hides the
  // bug rather than exercising it.
  const rising = concat(
    silence(200, RATE),
    ramp(2500, RATE, F, 0.0005, 0.05),
    tone(300, RATE, F, 0.05),
    silence(500, RATE),
  );
  const slow: VadOptions = { ...base, attackThresholdDb: -45, releaseThresholdDb: -55 };
  const naiveOptions = {
    sampleRate: RATE,
    alphaPerFrame: 0.25,
    attackThresholdDb: -45,
    releaseThresholdDb: -55,
    attackMs: 30,
    releaseMs: 200,
  };

  test('the naive detector reports a different start for 10 ms and 20 ms frames', () => {
    const ten = naiveVad(chunk(rising, 160), naiveOptions);
    const twenty = naiveVad(chunk(rising, 320), naiveOptions);
    expect(ten).toHaveLength(1);
    expect(twenty).toHaveLength(1);
    const shift = Math.abs((ten[0]?.startMs ?? 0) - (twenty[0]?.startMs ?? 0));
    expect(shift).toBeGreaterThanOrEqual(30);
  });

  test('this module reports the same start for both', () => {
    const ten = detectSpeech(chunk(rising, 160), slow).segments;
    const twenty = detectSpeech(chunk(rising, 320), slow).segments;
    expect(ten[0]?.startSample).toBe(twenty[0]?.startSample);
  });

  test('changing the analysis hop itself moves the start by at most one hop', () => {
    const ten = detectSpeech(rising, { ...slow, hopMs: 10 }).segments;
    const twenty = detectSpeech(rising, { ...slow, hopMs: 20 }).segments;
    expect(Math.abs((ten[0]?.startMs ?? 0) - (twenty[0]?.startMs ?? 0))).toBeLessThanOrEqual(20);
  });

  test('and the naive start is late, because the confirmation is not the onset', () => {
    const ours = detectSpeech(rising, slow).segments;
    const naive = naiveVad(chunk(rising, 160), naiveOptions);
    expect(ours[0]?.startMs).toBeLessThan(naive[0]?.startMs ?? 0);
  });
});

describe('a per-frame smoothing coefficient merges utterances', () => {
  // Two short bursts with a gap that the 10 ms filter clears and the 20 ms
  // filter does not, because doubling the hop doubles the constant coefficient
  // filter's real time constant.
  const bursts = concat(
    silence(200, RATE),
    tone(120, RATE, F, 0.06),
    silence(160, RATE),
    tone(120, RATE, F, 0.06),
    silence(500, RATE),
  );
  const tight: VadOptions = { ...base, releaseThresholdDb: -43, attackMs: 20, releaseMs: 20 };
  const naiveOptions = {
    sampleRate: RATE,
    alphaPerFrame: 0.25,
    attackThresholdDb: -35,
    releaseThresholdDb: -43,
    attackMs: 20,
    releaseMs: 20,
  };

  test('the naive detector finds two utterances at 10 ms and one at 20 ms', () => {
    expect(naiveVad(chunk(bursts, 160), naiveOptions)).toHaveLength(2);
    expect(naiveVad(chunk(bursts, 320), naiveOptions)).toHaveLength(1);
  });

  test('this module finds two at either hop', () => {
    expect(detectSpeech(bursts, { ...tight, hopMs: 10 }).segments).toHaveLength(2);
    expect(detectSpeech(bursts, { ...tight, hopMs: 20 }).segments).toHaveLength(2);
  });

  test('and puts them where the bursts are', () => {
    const segments = detectSpeech(bursts, tight).segments;
    expect(segments.map((s) => [s.startMs, s.endMs])).toEqual([
      [200, 320],
      [480, 600],
    ]);
  });
});

describe('the hangover expiry is not the end of the speech', () => {
  const pcm = concat(silence(200, RATE), tone(400, RATE, F, 0.3), silence(800, RATE));
  // Given the same hop, this coefficient makes the naive smoother the identical
  // filter to this module's, so the only differences left between the two are
  // the two reporting decisions.
  const naiveOptions = {
    sampleRate: RATE,
    alphaPerFrame: 1 - Math.exp(-10 / 30),
    attackThresholdDb: -35,
    releaseThresholdDb: -45,
    attackMs: 30,
    releaseMs: 200,
  };

  test('the audio stops at 600 ms and this module says 600 ms', () => {
    const [segment] = detectSpeech(pcm, base).segments;
    expect(segment?.endMs).toBe(600);
  });

  test('the naive end is hundreds of milliseconds of silence later', () => {
    const [naive] = naiveVad(chunk(pcm, 160), naiveOptions);
    expect(naive?.endMs).toBeGreaterThan(1000);
  });

  test('the naive end is exactly what this module reports as hangoverEndSample', () => {
    const [segment] = detectSpeech(pcm, base).segments;
    const [naive] = naiveVad(chunk(pcm, 160), naiveOptions);
    expect(((segment?.hangoverEndSample ?? 0) * 1000) / RATE).toBe(naive?.endMs);
  });

  test('and the naive start is exactly confirmedAtSample', () => {
    const [segment] = detectSpeech(pcm, base).segments;
    const [naive] = naiveVad(chunk(pcm, 160), naiveOptions);
    expect(((segment?.confirmedAtSample ?? 0) * 1000) / RATE).toBe(naive?.startMs);
    expect(segment?.startMs).toBeLessThan(naive?.startMs ?? 0);
  });

  test('the naive end also moves when the caller rechunks', () => {
    const ten = naiveVad(chunk(pcm, 160), naiveOptions);
    const twenty = naiveVad(chunk(pcm, 320), naiveOptions);
    expect(ten[0]?.endMs).not.toBe(twenty[0]?.endMs);
  });

  test('every extra millisecond the naive version keeps is silence', () => {
    const [segment] = detectSpeech(pcm, base).segments;
    const [naive] = naiveVad(chunk(pcm, 160), naiveOptions);
    const extraMs = (naive?.endMs ?? 0) - (segment?.endMs ?? 0);
    expect(extraMs).toBeGreaterThan(400);
    // Everything after 600 ms in this signal is exactly zero.
    const tail = pcm.subarray((600 * RATE) / 1000);
    for (let i = 0; i < tail.length; i++) expect(tail[i]).toBe(0);
  });
});

describe('the smoothing survives a change of hop', () => {
  test('the level curve at 10 ms and 20 ms agree at a shared instant', () => {
    const pcm = concat(silence(100, RATE), tone(400, RATE, F, 0.3), silence(300, RATE));
    const ten = detectSpeech(pcm, { ...base, hopMs: 10, collectLevels: true }).levelsDb ?? [];
    const twenty = detectSpeech(pcm, { ...base, hopMs: 20, collectLevels: true }).levelsDb ?? [];
    // Frame 30 of the fine grid and frame 15 of the coarse one both end at
    // 310 ms, which is 10 ms into the utterance and the steepest part of the
    // rise, where a mismatched time constant would be at its most visible.
    expect(Math.abs((ten[30] as number) - (twenty[15] as number))).toBeLessThan(1.5);
  });

  test('a constant coefficient would not, which is the mechanism', () => {
    // One coarse step retains 0.75 of the old value, two fine steps retain
    // 0.5625. The filter is a different filter at every hop.
    const constant = 0.25;
    expect(1 - constant).not.toBeCloseTo((1 - constant) ** 2, 3);
    const derived10 = detectSpeech(silence(10, RATE), { ...base, hopMs: 10 }).config.alpha;
    const derived20 = detectSpeech(silence(20, RATE), { ...base, hopMs: 20 }).config.alpha;
    expect(1 - derived20).toBeCloseTo((1 - derived10) ** 2, 12);
  });
});
