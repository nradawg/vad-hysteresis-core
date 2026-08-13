/**
 * The hysteresis state machine and the segment boundaries it reports.
 *
 * Two decisions here are the whole point of the module, and both are places
 * where the obvious implementation is wrong in a way that never raises:
 *
 *   THE START IS THE RUN, NOT THE CONFIRMATION. A segment opens only after the
 *   level has held above the attack threshold for attackMs. Reporting the start
 *   where that requirement was met throws away the attackMs that proved it,
 *   which is exactly the onset. The start here is backdated to the first frame
 *   of the qualifying run.
 *
 *   THE END IS THE LAST HELD FRAME, NOT THE HANGOVER EXPIRY. The counter
 *   expiring is evidence that speech ended releaseMs ago, not that it ended
 *   now. Closing at the expiry staples releaseMs of silence onto the tail of
 *   every segment, which is inaudible in playback and very visible in a
 *   duration, a concatenation, or anything that pays per second of audio.
 *
 * The smoothed level decides, and the instantaneous level locates. The split is
 * asymmetric because the smoother is: on a rising edge the instantaneous level
 * leads, so backdating to the run start already lands on the onset, but on a
 * falling edge the smoothed level is still decaying from what came before. At a
 * 30 ms time constant it takes about 200 ms to fall the 30 dB from a speaking
 * level to a release threshold, so an end placed where the smoothed level
 * dropped sits 200 ms into the silence however the hangover was counted.
 *
 * Both values the naive version would have reported are still on the segment,
 * as confirmedAtSample and hangoverEndSample.
 */
import { LevelMeter, type FrameLevel, type PcmBlock } from './analysis.js';
import { resolveOptions, type ResolvedConfig, type VadOptions } from './config.js';
import { VadError } from './errors.js';

export interface Segment {
  /** First sample, inclusive. Backdated to the start of the qualifying run. */
  startSample: number;
  /**
   * One past the last sample. End of the last frame whose own energy held the
   * release threshold, which is where the audio stopped rather than where the
   * detector noticed.
   */
  endSample: number;
  startMs: number;
  endMs: number;
  durationMs: number;
  /**
   * Start of the frame at which the attack requirement was met. Reporting the
   * start here loses attackFrames minus one hops of the onset.
   */
  confirmedAtSample: number;
  /**
   * End of the frame at which the release counter ran out, or of the last frame
   * analyzed when the stream ended first. Reporting the end here carries the
   * hangover plus the smoother's decay inside every segment.
   */
  hangoverEndSample: number;
  /** True when the stream ended while the segment was still open. */
  closedByEndOfStream: boolean;
  /** Highest smoothed level seen inside the segment, in dBFS. */
  peakDb: number;
}

export interface VadStats {
  /** Runs that reached the attack threshold but never held it for attackMs. */
  abandonedOnsets: number;
  /** Segments discarded for being shorter than minSpeechMs. */
  droppedShortSegments: number;
  /** Float samples whose magnitude exceeded 1.0. */
  clippedSamples: number;
}

export interface VadResult {
  segments: Segment[];
  /** Samples that fell inside a complete analysis frame. */
  analyzedSamples: number;
  /** Trailing samples that did not fill a frame and were therefore not analyzed. */
  unanalyzedTailSamples: number;
  framesAnalyzed: number;
  totalSpeechMs: number;
  /** The smoothed level of every frame, or null unless collectLevels was set. */
  levelsDb: number[] | null;
  stats: VadStats;
  config: ResolvedConfig;
}

type State = 'silence' | 'speech';

/**
 * Streaming detector. Push PCM in blocks of any size, then call end().
 *
 * push() returns the segments that closed inside that block. A segment cannot
 * close until releaseMs of quiet has been observed, so streaming emission
 * necessarily lags the audio by at least that much.
 */
export class VadStream {
  private readonly cfg: ResolvedConfig;
  private readonly meter: LevelMeter;
  private readonly segments: Segment[] = [];
  private readonly levels: number[] | null;

  private state: State = 'silence';
  /** Index of the next frame to be processed. */
  private frameIndex = 0;
  /** First frame of the current run at or above the attack threshold. */
  private runStartFrame = -1;
  private runFrames = 0;
  /** Last frame at or above the release threshold, for the segment being built. */
  private lastHeldFrame = -1;
  private confirmedFrame = -1;
  private silenceFrames = 0;
  private peakDb = Number.NEGATIVE_INFINITY;
  private closed = false;

  private abandonedOnsets = 0;
  private droppedShortSegments = 0;

  constructor(options: VadOptions) {
    this.cfg = resolveOptions(options);
    this.meter = new LevelMeter(this.cfg);
    this.levels = this.cfg.collectLevels ? [] : null;
  }

  /** The resolved configuration, including the frame counts the options became. */
  get config(): ResolvedConfig {
    return this.cfg;
  }

  /** True while a segment is open. Its end is not known yet. */
  get inSpeech(): boolean {
    return this.state === 'speech';
  }

  push(block: PcmBlock): Segment[] {
    if (this.closed) {
      throw new VadError(
        'push() was called after end(). The stream is closed and its final segment has already been reported ' +
          'with an end derived from the audio that existed at the time, so appending more audio now would ' +
          'either contradict a boundary the caller already has or silently start a second stream inside the ' +
          'first. Construct a new VadStream for the new audio.',
        'closed',
      );
    }
    const before = this.segments.length;
    for (const level of this.meter.push(block)) this.consume(level);
    return this.segments.slice(before);
  }

  end(): VadResult {
    if (this.closed) {
      throw new VadError(
        'end() was called twice. The second call cannot mean anything new: the level state was consumed by the ' +
          'first, so a second closing pass would either repeat the last segment or invent one from an empty ' +
          'state. Keep the result the first call returned.',
        'closed',
      );
    }
    this.closed = true;

    if (this.state === 'speech') {
      this.close(true);
    } else if (this.runFrames > 0) {
      // A run was building when the audio ran out. It never held long enough to
      // be a segment, and inventing one from a partial run would report a start
      // the evidence does not support, so it is counted and not emitted.
      this.abandonedOnsets++;
    }

    const { hopSamples } = this.cfg;
    let totalSpeechMs = 0;
    for (const segment of this.segments) totalSpeechMs += segment.durationMs;

    return {
      segments: this.segments.slice(),
      analyzedSamples: this.meter.framesEmitted * hopSamples,
      unanalyzedTailSamples: this.meter.bufferedSamples,
      framesAnalyzed: this.meter.framesEmitted,
      totalSpeechMs,
      levelsDb: this.levels === null ? null : this.levels.slice(),
      stats: {
        abandonedOnsets: this.abandonedOnsets,
        droppedShortSegments: this.droppedShortSegments,
        clippedSamples: this.meter.clippedSamples,
      },
      config: this.cfg,
    };
  }

  private consume(level: FrameLevel): void {
    const { smoothedDb, instantDb } = level;
    if (this.levels !== null) this.levels.push(smoothedDb);
    const frame = this.frameIndex++;
    const { attackThresholdDb, releaseThresholdDb, attackFrames, releaseFrames } = this.cfg;

    if (this.state === 'silence') {
      if (smoothedDb < attackThresholdDb) {
        // A dip below the attack threshold breaks the run. The release
        // threshold does not rescue it: the lower threshold is what keeps an
        // established segment alive, and using it to start one would let a
        // level that never reached the attack threshold open a segment, which
        // is the chatter the two thresholds exist to prevent.
        if (this.runFrames > 0) this.abandonedOnsets++;
        this.runFrames = 0;
        this.runStartFrame = -1;
        return;
      }
      if (this.runFrames === 0) {
        this.runStartFrame = frame;
        // Seeded at the run start so that a segment can never end before it
        // begins, which is otherwise reachable when a spike early in the
        // smoother's memory holds the level up over frames that are all quiet.
        this.lastHeldFrame = frame;
        this.peakDb = Number.NEGATIVE_INFINITY;
      }
      this.runFrames++;
      if (instantDb >= releaseThresholdDb) this.lastHeldFrame = frame;
      if (smoothedDb > this.peakDb) this.peakDb = smoothedDb;
      if (this.runFrames >= attackFrames) {
        this.state = 'speech';
        this.confirmedFrame = frame;
        this.silenceFrames = 0;
      }
      return;
    }

    // Two separate questions, deliberately answered by two different levels.
    // Whether the segment stays open is a question about the recent past, and
    // the smoothed level answers it without breaking on a single quiet frame.
    // Where the segment ends is a question about this frame alone.
    if (instantDb >= releaseThresholdDb) this.lastHeldFrame = frame;

    if (smoothedDb >= releaseThresholdDb) {
      this.silenceFrames = 0;
      if (smoothedDb > this.peakDb) this.peakDb = smoothedDb;
      return;
    }

    this.silenceFrames++;
    if (this.silenceFrames >= releaseFrames) this.close(false);
  }

  private close(byEndOfStream: boolean): void {
    const { hopSamples, sampleRate, minSpeechMs } = this.cfg;
    const startSample = this.runStartFrame * hopSamples;
    const endSample = (this.lastHeldFrame + 1) * hopSamples;
    const analyzed = this.frameIndex * hopSamples;
    const durationMs = ((endSample - startSample) * 1000) / sampleRate;

    this.state = 'silence';
    this.runFrames = 0;
    this.runStartFrame = -1;
    this.lastHeldFrame = -1;
    this.silenceFrames = 0;

    // minSpeechMs is measured against the trimmed duration, not the padded one.
    // Measured against the padded duration, a two-frame click plus a 200 ms
    // hangover looks like 220 ms of speech and survives any threshold a caller
    // would reasonably set.
    if (durationMs + 1e-9 < minSpeechMs) {
      this.droppedShortSegments++;
      this.peakDb = Number.NEGATIVE_INFINITY;
      return;
    }

    this.segments.push({
      startSample,
      endSample,
      startMs: (startSample * 1000) / sampleRate,
      endMs: (endSample * 1000) / sampleRate,
      durationMs,
      confirmedAtSample: this.confirmedFrame * hopSamples,
      // The frame being processed is the one that ran the counter out, and
      // frameIndex has already moved past it, so this is the end of that frame.
      // When the stream ended first it is the end of the analyzed audio, which
      // is as far as a hangover-based detector could have gone anyway.
      hangoverEndSample: analyzed,
      closedByEndOfStream: byEndOfStream,
      peakDb: this.peakDb,
    });
    this.peakDb = Number.NEGATIVE_INFINITY;
  }
}

/**
 * One-shot form. Accepts a single block or a list of blocks; a list is analyzed
 * as one continuous stream, so splitting it changes nothing about the result.
 */
export function detectSpeech(pcm: PcmBlock | readonly PcmBlock[], options: VadOptions): VadResult {
  const stream = new VadStream(options);
  if (Array.isArray(pcm)) {
    for (const block of pcm as readonly PcmBlock[]) stream.push(block);
  } else {
    stream.push(pcm as PcmBlock);
  }
  return stream.end();
}
