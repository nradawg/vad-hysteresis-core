/**
 * vad-hysteresis-core: an energy voice activity detector whose speech
 * boundaries are a property of the audio rather than of the way the audio was
 * delivered.
 *
 * Two things go silently wrong in the obvious implementation:
 *
 *   THE SMOOTHER IS TIED TO THE FRAME GRID. An EMA with a fixed per-frame
 *   coefficient has a real time constant of hopMs / -ln(1 - alpha), so the same
 *   PCM rechunked from 20 ms frames into 10 ms frames is averaged over half the
 *   window and crosses the threshold at a different sample. See config.ts,
 *   where the coefficient is derived from a time constant, and analysis.ts,
 *   where the analysis grid belongs to the stream rather than to the push.
 *
 *   THE END IS THE HANGOVER EXPIRY, which is evidence that speech ended
 *   releaseMs ago. See detector.ts.
 */
export { VadError, type VadErrorCode } from './errors.js';

export {
  DEFAULTS,
  LEVEL_FLOOR_DB,
  MAX_CHANNELS,
  MAX_PLAUSIBLE_SAMPLE,
  MAX_SAMPLE_RATE,
  MIN_SAMPLE_RATE,
  POWER_FLOOR,
  resolveOptions,
  type ResolvedConfig,
  type VadOptions,
} from './config.js';

export { LevelMeter, type FrameLevel, type PcmBlock } from './analysis.js';

export {
  VadStream,
  detectSpeech,
  type Segment,
  type VadResult,
  type VadStats,
} from './detector.js';
