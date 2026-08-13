import { describe, expect, test } from 'vitest';
import { VadError, VadStream, detectSpeech, type VadOptions } from '../src/index.js';
import { chunk, concat, silence, tone } from './helpers.js';

const RATE = 16000;
const F = 300;

/** Amplitude 0.3 at 300 Hz is a sine of about -13.5 dBFS RMS. */
const LOUD = 0.3;

const base: VadOptions = {
  sampleRate: RATE,
  hopMs: 10,
  smoothingTauMs: 30,
  attackThresholdDb: -35,
  releaseThresholdDb: -45,
  attackMs: 30,
  releaseMs: 200,
};

describe('boundaries', () => {
  const speech = concat(silence(200, RATE), tone(400, RATE, F, LOUD), silence(600, RATE));

  test('silence alone produces nothing', () => {
    const result = detectSpeech(silence(1000, RATE), base);
    expect(result.segments).toHaveLength(0);
    expect(result.totalSpeechMs).toBe(0);
  });

  test('one utterance produces one segment at the sample the audio started', () => {
    const [segment, ...rest] = detectSpeech(speech, base).segments;
    expect(rest).toHaveLength(0);
    expect(segment?.startMs).toBe(200);
    expect(segment?.startSample).toBe(3200);
  });

  test('the start is backdated to the run, not reported at the confirmation', () => {
    const [segment] = detectSpeech(speech, base).segments;
    // attackMs 30 at a 10 ms hop is three frames, so a detector reporting the
    // confirmation would lose the first two.
    expect(segment?.confirmedAtSample).toBe((segment?.startSample ?? 0) + 2 * 160);
    expect(segment?.startSample).toBeLessThan(segment?.confirmedAtSample ?? 0);
  });

  test('with no attack requirement the two coincide', () => {
    const [segment] = detectSpeech(speech, { ...base, attackMs: 0 }).segments;
    expect(segment?.confirmedAtSample).toBe(segment?.startSample);
  });

  test('the end is where the audio stopped, not where the hangover expired', () => {
    const [segment] = detectSpeech(speech, base).segments;
    expect(segment?.endMs).toBe(600);
    expect(segment?.hangoverEndSample).toBeGreaterThan(segment?.endSample ?? 0);
  });

  test('the hangover the segment would have carried is at least releaseMs long', () => {
    const [segment] = detectSpeech(speech, base).segments;
    const carried = (segment?.hangoverEndSample ?? 0) - (segment?.endSample ?? 0);
    expect(carried).toBeGreaterThanOrEqual((200 * RATE) / 1000);
  });

  test('the duration is the trimmed one', () => {
    const [segment] = detectSpeech(speech, base).segments;
    expect(segment?.durationMs).toBe(400);
    expect(detectSpeech(speech, base).totalSpeechMs).toBe(400);
  });

  test('the peak level is the level of the utterance', () => {
    const [segment] = detectSpeech(speech, base).segments;
    expect(segment?.peakDb).toBeGreaterThan(-14.5);
    expect(segment?.peakDb).toBeLessThan(-13);
  });

  test('audio that is already speaking at sample zero starts at sample zero', () => {
    const result = detectSpeech(concat(tone(300, RATE, F, LOUD), silence(600, RATE)), base);
    expect(result.segments[0]?.startSample).toBe(0);
  });
});

describe('hysteresis', () => {
  test('a gap shorter than the release does not split the utterance', () => {
    const pcm = concat(
      silence(100, RATE),
      tone(200, RATE, F, LOUD),
      silence(100, RATE),
      tone(200, RATE, F, LOUD),
      silence(600, RATE),
    );
    const { segments } = detectSpeech(pcm, base);
    expect(segments).toHaveLength(1);
    expect(segments[0]?.startMs).toBe(100);
    expect(segments[0]?.endMs).toBe(600);
  });

  test('a long gap does split it, and each end is its own audio', () => {
    const pcm = concat(
      silence(100, RATE),
      tone(200, RATE, F, LOUD),
      silence(600, RATE),
      tone(200, RATE, F, LOUD),
      silence(600, RATE),
    );
    const { segments } = detectSpeech(pcm, base);
    expect(segments).toHaveLength(2);
    expect(segments[0]?.startMs).toBe(100);
    expect(segments[0]?.endMs).toBe(300);
    expect(segments[1]?.startMs).toBe(900);
    expect(segments[1]?.endMs).toBe(1100);
  });

  test('a level between the two thresholds never opens a segment', () => {
    // -40 dBFS RMS sits under the attack threshold and over the release one.
    const pcm = concat(silence(100, RATE), tone(1000, RATE, F, 0.01414), silence(200, RATE));
    expect(detectSpeech(pcm, base).segments).toHaveLength(0);
  });

  test('removing the hangover does not move the end', () => {
    const pcm = concat(
      silence(100, RATE),
      tone(200, RATE, F, LOUD),
      silence(600, RATE),
      tone(200, RATE, F, LOUD),
      silence(600, RATE),
    );
    const withHangover = detectSpeech(pcm, base).segments;
    const without = detectSpeech(pcm, { ...base, releaseMs: 0 }).segments;
    expect(without.map((s) => [s.startMs, s.endMs])).toEqual(withHangover.map((s) => [s.startMs, s.endMs]));
    expect(without[0]?.hangoverEndSample).toBeLessThan(withHangover[0]?.hangoverEndSample ?? 0);
  });

  test('a run that never holds long enough is counted and not reported', () => {
    const pcm = concat(silence(100, RATE), tone(20, RATE, F, LOUD), silence(600, RATE));
    const result = detectSpeech(pcm, { ...base, attackMs: 200 });
    expect(result.segments).toHaveLength(0);
    expect(result.stats.abandonedOnsets).toBe(1);
  });

  test('a run still building when the audio runs out is counted, not invented', () => {
    const pcm = concat(silence(100, RATE), tone(10, RATE, F, LOUD));
    const result = detectSpeech(pcm, { ...base, attackMs: 200 });
    expect(result.segments).toHaveLength(0);
    expect(result.stats.abandonedOnsets).toBe(1);
  });

  test('a segment open when the audio runs out is closed and marked', () => {
    const pcm = concat(silence(100, RATE), tone(300, RATE, F, LOUD));
    const [segment] = detectSpeech(pcm, base).segments;
    expect(segment?.closedByEndOfStream).toBe(true);
    expect(segment?.endMs).toBe(400);
  });
});

describe('minSpeechMs', () => {
  const click = concat(silence(100, RATE), tone(20, RATE, F, LOUD), silence(600, RATE));

  test('a click is a short segment when nothing filters it', () => {
    const [segment] = detectSpeech(click, base).segments;
    expect(segment?.durationMs).toBeLessThan(50);
  });

  test('the click looks long enough to keep if the hangover is counted', () => {
    const [segment] = detectSpeech(click, base).segments;
    const padded = ((segment?.hangoverEndSample ?? 0) - (segment?.startSample ?? 0)) / 16;
    expect(padded).toBeGreaterThan(100);
  });

  test('so the filter measures the trimmed duration and drops it', () => {
    const result = detectSpeech(click, { ...base, minSpeechMs: 100 });
    expect(result.segments).toHaveLength(0);
    expect(result.stats.droppedShortSegments).toBe(1);
  });

  test('a real utterance survives the same filter', () => {
    const pcm = concat(silence(100, RATE), tone(400, RATE, F, LOUD), silence(600, RATE));
    const result = detectSpeech(pcm, { ...base, minSpeechMs: 100 });
    expect(result.segments).toHaveLength(1);
    expect(result.stats.droppedShortSegments).toBe(0);
  });
});

describe('streaming', () => {
  const pcm = concat(
    silence(100, RATE),
    tone(200, RATE, F, LOUD),
    silence(600, RATE),
    tone(200, RATE, F, LOUD),
    silence(600, RATE),
  );

  test('push returns only the segments that closed inside it', () => {
    const stream = new VadStream(base);
    expect(stream.push(concat(silence(100, RATE), tone(200, RATE, F, LOUD)))).toHaveLength(0);
    expect(stream.inSpeech).toBe(true);
    const closed = stream.push(silence(600, RATE));
    expect(closed).toHaveLength(1);
    expect(closed[0]?.endMs).toBe(300);
    expect(stream.inSpeech).toBe(false);
  });

  test('the segments push returned add up to the segments end reports', () => {
    const stream = new VadStream(base);
    const streamed = [];
    for (const block of chunk(pcm, 333)) streamed.push(...stream.push(block));
    const result = stream.end();
    expect(streamed).toEqual(result.segments);
    expect(result.segments).toEqual(detectSpeech(pcm, base).segments);
  });

  test('detectSpeech accepts a list of blocks as one stream', () => {
    expect(detectSpeech(chunk(pcm, 777), base).segments).toEqual(detectSpeech(pcm, base).segments);
  });

  test('refuses a push after the stream was closed', () => {
    const stream = new VadStream(base);
    stream.push(silence(100, RATE));
    stream.end();
    try {
      stream.push(silence(100, RATE));
      throw new Error('should have refused');
    } catch (error) {
      expect(error).toBeInstanceOf(VadError);
      expect((error as VadError).code).toBe('closed');
    }
  });

  test('refuses a second end', () => {
    const stream = new VadStream(base);
    stream.push(silence(100, RATE));
    stream.end();
    expect(() => stream.end()).toThrow(/end\(\) was called twice/);
  });
});

describe('reporting', () => {
  test('counts only the samples that filled a frame', () => {
    const stream = new VadStream(base);
    stream.push(new Float32Array(1000));
    const result = stream.end();
    expect(result.framesAnalyzed).toBe(6);
    expect(result.analyzedSamples).toBe(960);
    expect(result.unanalyzedTailSamples).toBe(40);
  });

  test('levels are withheld unless asked for', () => {
    const pcm = concat(silence(100, RATE), tone(100, RATE, F, LOUD));
    expect(detectSpeech(pcm, base).levelsDb).toBeNull();
    const withLevels = detectSpeech(pcm, { ...base, collectLevels: true });
    expect(withLevels.levelsDb).toHaveLength(withLevels.framesAnalyzed);
  });

  test('the resolved configuration comes back with the result', () => {
    const result = detectSpeech(silence(100, RATE), base);
    expect(result.config.hopSamples).toBe(160);
    expect(result.config.attackFrames).toBe(3);
    expect(result.config.releaseFrames).toBe(20);
  });

  test('clipping is reported rather than refused', () => {
    const loud = tone(100, RATE, F, 1.4);
    const result = detectSpeech(concat(silence(100, RATE), loud, silence(400, RATE)), base);
    expect(result.stats.clippedSamples).toBeGreaterThan(0);
    expect(result.segments).toHaveLength(1);
  });

  test('a stream shorter than one frame reports nothing and says so', () => {
    const result = detectSpeech(new Float32Array(100), base);
    expect(result.framesAnalyzed).toBe(0);
    expect(result.segments).toHaveLength(0);
    expect(result.unanalyzedTailSamples).toBe(100);
  });

  test('an empty push is accepted and changes nothing', () => {
    const stream = new VadStream(base);
    expect(stream.push(new Float32Array(0))).toHaveLength(0);
    expect(stream.end().framesAnalyzed).toBe(0);
  });
});
