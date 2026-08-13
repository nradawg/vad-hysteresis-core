# vad-hysteresis-core

Find where speech starts and stops in PCM, and report boundaries that stay put when the caller changes its buffer size.

```ts
import { detectSpeech } from 'vad-hysteresis-core';

const { segments } = detectSpeech(pcm, {
  sampleRate: 16000,        // required
  attackThresholdDb: -35,   // level that opens a segment
  releaseThresholdDb: -45,  // level that keeps one open
  attackMs: 30,             // how long it must hold to open
  releaseMs: 200,           // how long it must stay quiet to close
});

for (const s of segments) {
  console.log(s.startMs, s.endMs, s.durationMs);
}
```

Streaming, in blocks of any size:

```ts
const vad = new VadStream({ sampleRate: 16000 });
for await (const block of mic) {
  for (const segment of vad.push(block)) enqueue(segment);
}
const { segments, stats } = vad.end();
```

## The obvious version, on the same audio

Take 200 ms of silence, then 400 ms of speech, then 800 ms of silence. Smooth frame energy with an EMA, open a segment once the level has been above the threshold for `attackMs`, close it when the hangover counter runs out.

That detector reports **220 ms to 1010 ms**. The speech is 200 ms to 600 ms.

It is wrong at both ends, in opposite directions: 20 ms of the onset is missing and 410 ms of silence is inside the segment. Both numbers above come from a detector using the *identical* smoothing filter to this one, so neither error is a tuning problem. They are the two reporting decisions.

## The start moves when the caller changes its buffer size

An EMA applied once per frame with a constant coefficient is not a fixed filter. Its real time constant is `hopMs / -ln(1 - alpha)`, so a coefficient of 0.25 is a 34.8 ms filter on 10 ms frames and a 69.5 ms filter on 20 ms frames. Rechunk the audio and you have changed the filter.

On a signal that rises slowly into speech, that detector reports the start at 620 ms when fed 10 ms frames and at 660 ms when fed the same samples as 20 ms frames. Forty milliseconds is an initial consonant. Nothing errors, nothing looks wrong, and the number is a fact about the transport rather than about the audio.

Two things here make that impossible.

**The coefficient is derived, not chosen.** `alpha = 1 - exp(-hopMs / smoothingTauMs)` is the exact discretization of a first-order lowpass, so one step at 20 ms retains what two steps at 10 ms retain and both grids converge on the same curve. The test asserts that `1 - alpha20` matches `(1 - alpha10) ** 2`.

**The analysis grid belongs to the stream, not to the push.** Samples are counted from the beginning of the stream and a frame closes at every multiple of `hopSamples`, so `push()` sizes are invisible to the detector. Pushing the same PCM one sample at a time, in 137-sample blocks, in 4096-sample blocks, or all at once produces identical segments, not merely close ones: the sum of squares accumulates in sample order in every case, so the arithmetic is the same arithmetic.

Smoothing runs on mean square power rather than on decibels, for the same reason. Power integrates linearly over time. The average of a set of logarithms depends on how many of them there were.

## The start is the run, not the confirmation

`attackMs` exists so that a click does not open a segment. When the requirement is met, the evidence that satisfied it is the `attackMs` that just elapsed, which is the onset: the plosive or fricative that made the level rise. Reporting the start at the frame where the counter expired throws away exactly the part that proved there was speech.

The start reported here is backdated to the first frame of the qualifying run. The confirmation point is still on the segment as `confirmedAtSample`, and it is exactly what the naive detector reports.

## The end is the last frame that held speech, not the hangover expiry

`releaseMs` exists so that a stop consonant does not split one utterance into two. The counter running out is evidence that speech ended `releaseMs` ago, not that it ended now. Closing there staples the hangover onto the tail of every segment: inaudible in playback, very visible in a duration, a concatenation, a diarization boundary, or anything billed per second of audio.

Trimming the hangover back off is not enough, because the smoothed level is also still falling. At a 30 ms time constant it takes about 200 ms to drop the 30 dB from a speaking level to a release threshold, so a boundary placed wherever the smoothed level crossed sits 200 ms into the silence even with `releaseMs` set to zero.

So the two questions are answered by two different levels. **The smoothed level decides, and the instantaneous level locates.** Whether the segment stays open is a question about the recent past, and smoothing is what keeps a single quiet frame from ending an utterance. Where the segment ends is a question about one frame alone, and the answer is the last frame whose own energy held the release threshold.

The split is asymmetric because the smoother is. On a rising edge the instantaneous level leads the smoothed one, so backdating to the run start already lands on the onset. On a falling edge the smoothed level is still decaying from what came before and cannot locate anything.

Every segment carries `hangoverEndSample`, which is where the counter actually expired. In the test suite it equals the naive detector's end to the sample.

## Refusing rather than guessing

The module raises `VadError` with a `code` instead of picking a plausible default when the answer would be a guess:

- **`sampleRate` is required.** It cannot be recovered from PCM, and assuming one scales every boundary by a constant ratio without ever looking wrong.
- **A hop that is not a whole number of samples.** `hopMs: 7` at 44100 Hz is 308.7 samples. The grid has to sit on sample boundaries or the invariance above is not available. The message names a hop that does divide.
- **Thresholds with no hysteresis between them.** If `attackThresholdDb` is not above `releaseThresholdDb`, a level sitting on the boundary flips the state every frame and the output is a burst of one-frame segments.
- **A threshold above 0 dBFS or at or below the level floor.** The first can never be reached, so nothing is ever speech. The second is satisfied by digital silence, so a segment that opens never closes.
- **A NaN or Infinity sample.** One of these enters the smoother and stays there, after which every comparison against every threshold is false. The failure mode is a detector that silently reports no speech for the rest of the stream.
- **Float samples far outside [-1, 1].** A block containing 3000.0 is integer PCM that was never divided by 32768. Mild clipping above 1.0 is counted in `stats.clippedSamples` and not refused, because real material does exceed full scale after mixing.
- **A stream that changes sample format halfway through.** Int16 and float carry different full scale references, and splicing the two level curves puts a 90 dB step in the middle of the audio.
- **`push()` after `end()`, or a second `end()`.** The final segment was already reported against the audio that existed at the time.

Runs that reach the attack threshold and never hold it are counted in `stats.abandonedOnsets` rather than emitted as short segments, and `minSpeechMs` is measured against the trimmed duration. Measured against the padded one, a two-frame click plus a 200 ms hangover looks like 220 ms of speech and survives any threshold a caller would set.

## Known limitations

**This is an energy detector.** It finds sound, not speech. A door slam, music, a fan, or background conversation above the threshold is a segment. Nothing here does spectral analysis or classification.

**The thresholds are absolute dBFS and there is no noise floor tracking.** A recording whose noise floor sits above `releaseThresholdDb` produces one segment covering everything. Pick thresholds per capture chain, or measure the floor yourself and pass thresholds relative to it.

**Boundaries are quantised to `hopMs`.** `startSample` and `endSample` are always frame boundaries, so at the 10 ms default they can be up to 10 ms off inside the frame that contained the transition.

**The start still lags the true acoustic onset.** It is the first frame whose smoothed level reached the attack threshold, which on a gradual onset is after the sound began. The lag is consistent and reproducible, not zero. Callers who need the sound before the threshold was crossed should pad the start themselves.

**Invariance is across push sizes, not across analysis grids.** Changing `hopMs` from 10 to 20 changes the grid and can move a boundary by up to one hop. The guarantee is that the same configuration gives the same answer no matter how the caller delivers the samples.

**Trailing samples that do not fill a frame are not analyzed.** They are reported as `unanalyzedTailSamples` rather than zero-padded, because padding fabricates silence that can end a segment early.

**Channels are averaged.** A stereo pair with speech on one side and silence on the other reads 6 dB quieter than the same speech in mono, and a pair that is out of phase cancels to nothing. Downmix yourself if that matters.

**Streaming emission lags.** A segment cannot be reported until the release requirement has been observed, so `push()` returns a segment at least `releaseMs` plus the smoother's decay after the speech actually ended.

**`MAX_PLAUSIBLE_SAMPLE` is a heuristic.** Float PCM legitimately above +18 dBFS is refused as unnormalized. That is a trade against the much more common mistake of forgetting to scale integer PCM.

## Test

```bash
npm install
npm test   # 96 tests: chunking invariance, hysteresis, boundary placement, malformed input
```

The invariance suite compares this module against a reference implementation with a per-frame coefficient and an end taken from the hangover expiry, so a regression that reintroduces either bug fails there and nowhere else.

## License

MIT
