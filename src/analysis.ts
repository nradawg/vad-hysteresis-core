/**
 * From pushed PCM to one smoothed level per analysis frame.
 *
 * The property that matters here is that the analysis grid belongs to the
 * stream, not to the push. Samples are counted from the beginning of the stream
 * and a frame closes at every multiple of hopSamples, so a caller pushing 20 ms
 * blocks, 10 ms blocks, or one block per sample produces identical levels. A
 * detector that treats each pushed block as a frame has no such property, which
 * is the difference between a boundary that is a fact about the audio and one
 * that is a fact about the transport.
 */
import { MAX_PLAUSIBLE_SAMPLE, POWER_FLOOR, type ResolvedConfig } from './config.js';
import { VadError, describe } from './errors.js';

export type PcmBlock = Int16Array | Float32Array | Float64Array;

/** One analysis frame, reported both smoothed and unsmoothed. */
export interface FrameLevel {
  /** Smoothed level in dBFS. What the state machine decides on. */
  smoothedDb: number;
  /**
   * Level of this frame alone, in dBFS. What places a boundary once the state
   * machine has decided there is one, because a smoothed level cannot say where
   * the audio stopped: it is still decaying from what came before.
   */
  instantDb: number;
}

type SampleFormat = 'int16' | 'float';

function formatOf(block: unknown): SampleFormat {
  if (block instanceof Int16Array) return 'int16';
  if (block instanceof Float32Array || block instanceof Float64Array) return 'float';
  throw new VadError(
    `push() was given ${describe(block)}, which is not PCM this module can read. Full scale differs by format ` +
      '(32768 for Int16Array, 1.0 for Float32Array and Float64Array), and reading one as the other shifts every ' +
      'level by about 90 dB, which puts silence above the threshold or speech below it. Pass an Int16Array, a ' +
      'Float32Array, or a Float64Array.',
    'badInput',
  );
}

/** Mean square power to dBFS, floored so that digital silence has a finite level. */
function toDb(power: number): number {
  return 10 * Math.log10(power > POWER_FLOOR ? power : POWER_FLOOR);
}

/**
 * Turns a stream of pushes into a stream of levels in dBFS.
 *
 * Smoothing runs on mean square power rather than on decibels. Power integrates
 * linearly over time, so a first-order filter on power is the same filter no
 * matter how the time axis is divided into frames. The same filter applied to
 * decibels is not, because the logarithm is taken before the averaging and the
 * average of logarithms depends on how many of them there were. Decibels are
 * produced at the end, for comparison against the thresholds.
 */
export class LevelMeter {
  private readonly cfg: ResolvedConfig;
  private format: SampleFormat | null = null;
  private channelSum = 0;
  private channelFilled = 0;
  private sumSq = 0;
  private filled = 0;
  private smoothed = 0;
  private primed = false;
  private frames = 0;
  private clipped = 0;

  constructor(cfg: ResolvedConfig) {
    this.cfg = cfg;
  }

  /** Analysis frames completed so far. */
  get framesEmitted(): number {
    return this.frames;
  }

  /** Samples held back because they do not fill a whole frame yet. */
  get bufferedSamples(): number {
    return this.filled;
  }

  /** Float samples whose magnitude exceeded 1.0. Reported, not refused. */
  get clippedSamples(): number {
    return this.clipped;
  }

  /**
   * Consume a block and return the level of every frame that closed inside it.
   * Returns an empty array when the block did not complete a frame.
   */
  push(block: PcmBlock): FrameLevel[] {
    const format = formatOf(block);
    if (this.format === null) {
      this.format = format;
    } else if (this.format !== format) {
      throw new VadError(
        `This stream started in ${this.format} and was handed a ${format} block. The two carry different full ` +
          'scale references, so continuing would splice a level curve computed against 32768 onto one computed ' +
          'against 1.0 and every threshold crossing after the splice would be wrong. Convert the whole stream ' +
          'to one format before pushing, or start a new detector for the new format.',
        'mixedFormat',
      );
    }

    const isFloat = format === 'float';
    const scale = isFloat ? 1 : 1 / 32768;
    const { channels, hopSamples, alpha } = this.cfg;
    const levels: FrameLevel[] = [];

    for (let i = 0; i < block.length; i++) {
      // noUncheckedIndexedAccess types this as possibly undefined; the loop
      // bound already guarantees it is in range.
      const raw = block[i] as number;

      if (isFloat) {
        if (!Number.isFinite(raw)) {
          throw new VadError(
            `Sample ${i} of this block was ${describe(raw)}. A single one of these enters the smoother and ` +
              'stays there, after which every comparison against every threshold is false, so the detector ' +
              'reports no speech for the rest of the stream and never says why. Clean the decode path, or ' +
              'replace the bad samples with zeros before pushing.',
            'notFinite',
          );
        }
        const magnitude = raw < 0 ? -raw : raw;
        if (magnitude > MAX_PLAUSIBLE_SAMPLE) {
          throw new VadError(
            `Sample ${i} of this block was ${raw}, and float PCM here is expected in [-1, 1]. A value past ` +
              `${MAX_PLAUSIBLE_SAMPLE} is roughly +18 dBFS, which normalized audio does not reach, so this is ` +
              'almost always integer PCM copied into a float array without being divided by 32768. Divide by ' +
              '32768, or push the original Int16Array and let this module scale it.',
            'unnormalized',
          );
        }
        if (magnitude > 1) this.clipped++;
      }

      let mono = raw * scale;
      if (channels > 1) {
        // Partial channel groups are carried across pushes, so a block that
        // splits a stereo pair does not shift every later sample by one channel.
        this.channelSum += mono;
        if (++this.channelFilled < channels) continue;
        mono = this.channelSum / channels;
        this.channelSum = 0;
        this.channelFilled = 0;
      }

      // Accumulated in sample order, one sample at a time, which is the same
      // order for every possible split of the stream into pushes. That is what
      // makes rechunked audio produce bit-identical power, not merely close.
      this.sumSq += mono * mono;
      if (++this.filled < hopSamples) continue;

      const power = this.sumSq / hopSamples;
      this.sumSq = 0;
      this.filled = 0;

      if (this.primed) {
        this.smoothed += alpha * (power - this.smoothed);
      } else {
        // Seeded with the first frame rather than with zero. Seeding at zero
        // fabricates a fade-in the audio does not contain, which delays a
        // segment that was already in progress at sample zero by roughly the
        // time constant and clips whatever was being said when recording began.
        this.smoothed = power;
        this.primed = true;
      }

      this.frames++;
      levels.push({
        smoothedDb: toDb(this.smoothed),
        instantDb: toDb(power),
      });
    }

    return levels;
  }
}
