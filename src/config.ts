/**
 * Option resolution.
 *
 * Everything downstream of this file is expressed in analysis frames, never in
 * milliseconds. That is deliberate: a duration in milliseconds and a smoothing
 * coefficient are the two things that have to be re-derived whenever the hop
 * changes, and doing the derivation once, here, is what keeps the detector from
 * carrying a hidden dependency on how the audio happens to be chunked.
 */
import { VadError, describe } from './errors.js';

/**
 * Power is clamped here before the logarithm, so digital silence reports this
 * level instead of -Infinity, which would poison every later comparison the
 * same way a NaN would. POWER_FLOOR is its linear equivalent.
 */
export const LEVEL_FLOOR_DB = -120;
export const POWER_FLOOR = 1e-12;

/**
 * Float PCM is expected in [-1, 1]. Real material does exceed 1.0 after mixing,
 * so that alone is not an error, but +18 dBFS is not something a normalized
 * signal reaches. A block past it is almost always integer PCM that was copied
 * into a float array without being divided by 32768.
 */
export const MAX_PLAUSIBLE_SAMPLE = 8;

export const MIN_SAMPLE_RATE = 1000;
export const MAX_SAMPLE_RATE = 768_000;
export const MAX_CHANNELS = 32;

export interface VadOptions {
  /** Hertz, per channel. Required: it cannot be recovered from the samples. */
  sampleRate: number;
  /** Interleaved channel count. Channels are averaged to mono before analysis. */
  channels?: number;
  /** Analysis frame length. Must be a whole number of samples at this rate. */
  hopMs?: number;
  /** Time constant of the power smoother. Zero means no smoothing. */
  smoothingTauMs?: number;
  /** Level at or above which a frame counts toward starting a segment. */
  attackThresholdDb?: number;
  /** Level at or above which a frame counts as still holding an open segment. */
  releaseThresholdDb?: number;
  /** How long the level must hold above the attack threshold to open a segment. */
  attackMs?: number;
  /** How long it must stay below the release threshold to close one. */
  releaseMs?: number;
  /** Segments shorter than this are discarded rather than reported. */
  minSpeechMs?: number;
  /** Keep the per-frame level in the result. Off by default: one number per hop. */
  collectLevels?: boolean;
}

export interface ResolvedConfig {
  readonly sampleRate: number;
  readonly channels: number;
  /** Analysis frame length in samples. Always a whole number. */
  readonly hopSamples: number;
  /** Analysis frame length in milliseconds, exact for the resolved hopSamples. */
  readonly hopMs: number;
  /** Per-frame smoothing coefficient, derived from hopMs and smoothingTauMs. */
  readonly alpha: number;
  readonly smoothingTauMs: number;
  readonly attackThresholdDb: number;
  readonly releaseThresholdDb: number;
  /** attackMs rounded up to whole frames, never below one. */
  readonly attackFrames: number;
  /** releaseMs rounded up to whole frames. Zero is legal and means close immediately. */
  readonly releaseFrames: number;
  readonly minSpeechMs: number;
  readonly collectLevels: boolean;
}

export const DEFAULTS = {
  channels: 1,
  hopMs: 10,
  smoothingTauMs: 30,
  attackThresholdDb: -35,
  releaseThresholdDb: -45,
  attackMs: 30,
  releaseMs: 200,
  minSpeechMs: 0,
  collectLevels: false,
} as const;

function numberOr(value: unknown, fallback: number, name: string): number {
  if (value === undefined) return fallback;
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new VadError(
      `${name} was ${describe(value)}, which is not a finite number. Every option here is a physical quantity ` +
        'in hertz, milliseconds, or decibels, and a value that is not a finite number makes the comparison it ' +
        `feeds always false, which shows up as a detector that never fires rather than as an error. Pass a ` +
        `finite number or omit ${name} to take the default of ${fallback}.`,
      'badConfig',
    );
  }
  return value;
}

function requireRange(value: number, name: string, low: number, high: number, unit: string): void {
  if (value < low || value > high) {
    throw new VadError(
      `${name} was ${value} ${unit}, which is outside the supported range of ${low} to ${high} ${unit}. ` +
        'A value this far out is a units mistake far more often than an intent, and accepting it would produce ' +
        `boundaries that look plausible and are not. Pass a value inside the range.`,
      'badConfig',
    );
  }
}

/**
 * A hop that lands on a whole number of samples at the given rate, as close as
 * possible to the one the caller asked for. Used only to make a refusal
 * actionable.
 */
function nearestWholeSampleHopMs(sampleRate: number, wantedMs: number): number {
  const samples = Math.max(1, Math.round((wantedMs * sampleRate) / 1000));
  return (samples * 1000) / sampleRate;
}

export function resolveOptions(options: VadOptions): ResolvedConfig {
  if (options === null || typeof options !== 'object') {
    throw new VadError(
      `The detector was constructed with ${describe(options)} instead of an options object. The sample rate ` +
        'cannot be recovered from PCM, and assuming one scales every threshold crossing and every reported ' +
        'timestamp by the ratio of the assumed rate to the real one. Pass at least { sampleRate }.',
      'badConfig',
    );
  }

  const sampleRate = numberOr(options.sampleRate, Number.NaN, 'sampleRate');
  if (!Number.isInteger(sampleRate) || sampleRate < MIN_SAMPLE_RATE || sampleRate > MAX_SAMPLE_RATE) {
    throw new VadError(
      `sampleRate was ${describe(options.sampleRate)}, which is not a whole number of hertz between ` +
        `${MIN_SAMPLE_RATE} and ${MAX_SAMPLE_RATE}. Every millisecond this module reports is a sample count ` +
        'divided by this number, so a wrong rate moves every boundary by a constant ratio without ever looking ' +
        'wrong. Pass the rate the PCM was captured at, for example 16000.',
      'badConfig',
    );
  }

  const channels = numberOr(options.channels, DEFAULTS.channels, 'channels');
  if (!Number.isInteger(channels) || channels < 1 || channels > MAX_CHANNELS) {
    throw new VadError(
      `channels was ${describe(options.channels)}, which is not a whole number between 1 and ${MAX_CHANNELS}. ` +
        'Interleaved input is read in groups of this size, so a wrong count reads one channel as several and ' +
        'turns the level curve into an artefact of the interleave. Pass the channel count of the PCM you push.',
      'badConfig',
    );
  }

  const wantedHopMs = numberOr(options.hopMs, DEFAULTS.hopMs, 'hopMs');
  requireRange(wantedHopMs, 'hopMs', 0.5, 1000, 'ms');
  const hopSamplesExact = (wantedHopMs * sampleRate) / 1000;
  const hopSamples = Math.round(hopSamplesExact);
  if (hopSamples < 1 || Math.abs(hopSamplesExact - hopSamples) > 1e-9) {
    throw new VadError(
      `hopMs ${wantedHopMs} at ${sampleRate} Hz works out to ${hopSamplesExact} samples, which is not a whole ` +
        'number. The analysis grid has to sit on sample boundaries, because a grid defined in samples is what ' +
        'makes the result identical no matter how the caller splits the stream into pushes. Use ' +
        `${nearestWholeSampleHopMs(sampleRate, wantedHopMs)} ms at this rate, or pick a rate the hop divides.`,
      'badConfig',
    );
  }
  const hopMs = (hopSamples * 1000) / sampleRate;

  const smoothingTauMs = numberOr(options.smoothingTauMs, DEFAULTS.smoothingTauMs, 'smoothingTauMs');
  requireRange(smoothingTauMs, 'smoothingTauMs', 0, 10_000, 'ms');

  const attackThresholdDb = numberOr(options.attackThresholdDb, DEFAULTS.attackThresholdDb, 'attackThresholdDb');
  const releaseThresholdDb = numberOr(options.releaseThresholdDb, DEFAULTS.releaseThresholdDb, 'releaseThresholdDb');

  if (attackThresholdDb > 0) {
    throw new VadError(
      `attackThresholdDb was ${attackThresholdDb}, which is above 0 dBFS. Zero is full scale for the RMS of a ` +
        'normalized signal, so no frame can ever reach this threshold and the detector would report no speech ' +
        'at all while looking like it worked. Thresholds here are negative, for example -35.',
      'badConfig',
    );
  }
  if (releaseThresholdDb <= LEVEL_FLOOR_DB || attackThresholdDb <= LEVEL_FLOOR_DB) {
    throw new VadError(
      `Thresholds were attack ${attackThresholdDb} dBFS and release ${releaseThresholdDb} dBFS, and levels in ` +
        `this module are floored at ${LEVEL_FLOOR_DB} dBFS so that digital silence has a finite level. A ` +
        'threshold at or below the floor is satisfied by silence, which means a segment that opens never ' +
        `closes. Keep both thresholds above ${LEVEL_FLOOR_DB} dBFS.`,
      'badConfig',
    );
  }
  if (attackThresholdDb <= releaseThresholdDb) {
    throw new VadError(
      `attackThresholdDb (${attackThresholdDb} dBFS) is not above releaseThresholdDb (${releaseThresholdDb} ` +
        'dBFS). Hysteresis is the gap between the two: without it a level sitting on the boundary flips the ' +
        'state on every frame and the output is a burst of one-frame segments instead of one utterance. Raise ' +
        'attackThresholdDb, lower releaseThresholdDb, or omit both and take the 10 dB default gap.',
      'badConfig',
    );
  }

  const attackMs = numberOr(options.attackMs, DEFAULTS.attackMs, 'attackMs');
  requireRange(attackMs, 'attackMs', 0, 60_000, 'ms');
  const releaseMs = numberOr(options.releaseMs, DEFAULTS.releaseMs, 'releaseMs');
  requireRange(releaseMs, 'releaseMs', 0, 60_000, 'ms');
  const minSpeechMs = numberOr(options.minSpeechMs, DEFAULTS.minSpeechMs, 'minSpeechMs');
  requireRange(minSpeechMs, 'minSpeechMs', 0, 60_000, 'ms');

  if (options.collectLevels !== undefined && typeof options.collectLevels !== 'boolean') {
    throw new VadError(
      `collectLevels was ${describe(options.collectLevels)}, which is not a boolean. It decides whether the ` +
        'result carries one number per analysis frame, which for a long recording is a real allocation, so it ' +
        'is not inferred from a truthy value. Pass true or false.',
      'badConfig',
    );
  }

  return {
    sampleRate,
    channels,
    hopSamples,
    hopMs,
    // The coefficient is derived from the hop and the time constant instead of
    // being a constant like 0.25. A constant coefficient pins the filter to the
    // frame grid: its real time constant is hopMs / -ln(1 - alpha), so halving
    // the hop halves the window the filter averages over, the level curve
    // changes shape, and the threshold crossing lands on a different sample.
    // 1 - exp(-hop / tau) is the exact discretization of a first-order lowpass
    // with time constant tau, so every hop that covers the same audio converges
    // on the same curve and the crossing stays where it was.
    alpha: smoothingTauMs === 0 ? 1 : 1 - Math.exp(-hopMs / smoothingTauMs),
    smoothingTauMs,
    attackThresholdDb,
    releaseThresholdDb,
    // Rounded up, so a requested duration is never under-served, and floored at
    // one frame because a segment that no frame voted for is not a segment. The
    // epsilon absorbs the case where the division lands a hair above an integer.
    attackFrames: Math.max(1, Math.ceil((attackMs * sampleRate) / 1000 / hopSamples - 1e-9)),
    // Zero is legal here and means the segment closes on the first frame below
    // the release threshold, with no hangover at all.
    releaseFrames: Math.max(0, Math.ceil((releaseMs * sampleRate) / 1000 / hopSamples - 1e-9)),
    minSpeechMs,
    collectLevels: options.collectLevels ?? DEFAULTS.collectLevels,
  };
}
