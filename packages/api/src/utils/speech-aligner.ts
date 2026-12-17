import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import { homedir } from "node:os";
import { join } from "node:path";

import type * as Ort from "onnxruntime-node";

import { type CharTimestamps } from "./speech-alignment";

/**
 * In-process forced alignment of a known script to its speech, used for OpenAI realtime speech and
 * transcription, which carry no timing. The model is MMS-FA (Meta's CTC forced aligner, 1,130 languages,
 * CC-BY-NC 4.0) quantized to int8 ONNX: it scores every 20 ms frame of 16 kHz audio against 28
 * letters, and a Viterbi pass walks the script's letters through those scores in order.
 *
 * The model file and `onnxruntime-node` ship in the Docker image. Elsewhere `qgrid --install-aligner`
 * puts the model at DEFAULT_MODEL_PATH (`QGRID_ALIGNER_MODEL` overrides it) and the runtime under
 * RUNTIME_DIR; without them alignment throws and callers return the result without timing.
 */

const SAMPLE_RATE = 16_000;
const SAMPLES_PER_FRAME = 320;
const BLANK = 0;

// Model output ids 4..30, in this order (vocab of the HF conversion of torchaudio MMS_FA).
const LETTERS = "aienoutsrmkldghybpwcvjzf'qx";
const LETTER_ID = new Map([...LETTERS].map((letter, i) => [letter, i + 4]));

// Extra emission column with log-probability 0: it matches any sound. Wrapped around the script it
// absorbs speech that is not in it (a spoken preamble); over digits and other unspellable text it
// takes however they were read (a penalty made long numbers push their neighbours away instead).
const STAR = 31;
const WINDOW_SAMPLES = 30 * SAMPLE_RATE;
const CONTEXT_SAMPLES = 2 * SAMPLE_RATE;
const IDLE_UNLOAD_MS = 10 * 60_000;

// Viterbi back-pointers take frames x (2 x tokens + 1) bytes. Frames and tokens both grow with the
// audio, so the table grows with its square: 100 MB fits about 4 minutes of dense English speech.
const MAX_TRELLIS_CELLS = 100_000_000;

// Keep both paths in sync with `qgrid --install-aligner` (packages/cli/src/aligner.ts).
const DEFAULT_MODEL_PATH = join(homedir(), ".cache", "qgrid", "models", "mms-300m-fa-int8.onnx");
const RUNTIME_DIR = join(homedir(), ".cache", "qgrid", "runtime");

export class SpeechAlignerUnavailableError extends Error {}

// Revised Romanization per syllable, without cross-syllable sound changes (enough for timing).
const INITIAL = "g kk n d tt r m b pp s ss _ j jj ch k t p h".split(" ");
const MEDIAL = "a ae ya yae eo e yeo ye o wa wae oe yo u wo we wi yu eu ui i".split(" ");
const FINAL = "_ k k k n n n t l k m l l l p l m p p t t ng t t k t p t".split(" ");
const syllable = (part: string) => (part === "_" ? "" : part);

function romanizeHangul(char: string): string | undefined {
  const code = char.codePointAt(0)! - 0xac00;

  if (code < 0 || code > 11171) return undefined;

  return (
    syllable(INITIAL[Math.floor(code / 588)]!) +
    MEDIAL[Math.floor((code % 588) / 28)]! +
    syllable(FINAL[code % 28]!)
  );
}

/**
 * The model letters a character is read as: "" when silent (spaces, punctuation), undefined when
 * spoken but not spellable in the model's alphabet (digits, currency signs, other scripts).
 */
function lettersOf(char: string): string | undefined {
  const plain = char
    .normalize("NFKD")
    .replace(/\p{M}/gu, "")
    .toLowerCase()
    .replace(/[’‘ʼ]/g, "'");

  if (plain !== "" && [...plain].every((letter) => LETTER_ID.has(letter))) return plain;
  const hangul = romanizeHangul(char);

  if (hangul !== undefined) return hangul;

  // ponytail: other scripts fall back to the star; port uroman when they need letter-level timing.
  return /[\p{L}\p{N}$€£¥%&@#+=]/u.test(char) ? undefined : "";
}

/** Model token ids for a script, with the characters (code point indices) each token covers. */
export function scriptTargets(chars: string[]) {
  const ids: number[] = [];
  const owners: number[][] = [];
  // A run of unspellable characters inside one word ("21", "3:30") is a single star.
  let starRun = false;

  chars.forEach((char, i) => {
    const letters = lettersOf(char);

    if (letters === undefined) {
      if (starRun) owners.at(-1)!.push(i);
      else {
        ids.push(STAR);
        owners.push([i]);
      }

      starRun = true;

      return;
    }

    if (letters !== "" || /\s/.test(char)) starRun = false;

    for (const letter of letters) {
      ids.push(LETTER_ID.get(letter)!);
      owners.push([i]);
    }
  });

  return { ids, owners };
}

/** Frame-wise log-softmax over the requested window slice plus the star column. */
function emissionRows(
  logits: Float32Array,
  classes: number,
  startFrame: number,
  endFrame: number,
): Float64Array[] {
  const count = Math.max(0, endFrame - startFrame);
  const rows: Float64Array[] = [];

  for (let i = 0; i < count; i++) {
    const offset = (startFrame + i) * classes;
    const row = new Float64Array(classes + 1);
    let max = -Infinity;

    for (let c = 0; c < classes; c++) {
      const value = logits[offset + c]!;

      if (value > max) max = value;
    }

    let sum = 0;

    for (let c = 0; c < classes; c++) sum += Math.exp(logits[offset + c]! - max);
    const logSum = max + Math.log(sum);

    for (let c = 0; c < classes; c++) row[c] = logits[offset + c]! - logSum;
    row[STAR] = 0;
    rows.push(row);
  }

  return rows;
}

function assertTrellisFits(frames: number, tokens: number): void {
  const states = 2 * tokens + 1;

  if (frames * states <= MAX_TRELLIS_CELLS) return;
  const limitSec = Math.floor((MAX_TRELLIS_CELLS / states) * (SAMPLES_PER_FRAME / SAMPLE_RATE));

  throw new Error(
    `speech is too long to align: this script can be timed in up to ${limitSec} s of audio`,
  );
}

const ALIGN_YIELD_CELLS = 4_000_000;

function runViterbiSlice(
  emissions: Float64Array[],
  labels: Uint8Array,
  back: Uint8Array,
  states: number,
  previous: Float64Array,
  current: Float64Array,
  fromFrame: number,
  toFrame: number,
): [Float64Array, Float64Array] {
  let prev: Float64Array = previous;
  let curr: Float64Array = current;

  for (let t = fromFrame; t < toFrame; t++) {
    curr.fill(-Infinity);
    const emit = emissions[t]!;
    const rowOffset = t * states;

    for (let s = 0; s < states; s++) {
      let best = prev[s]!;
      let step = 0;

      if (s >= 1) {
        const fromPrev = prev[s - 1]!;

        if (fromPrev > best) {
          best = fromPrev;
          step = 1;
        }
      }

      if (s >= 2 && (s & 1) === 1 && labels[s] !== labels[s - 2]) {
        const skipBlank = prev[s - 2]!;

        if (skipBlank > best) {
          best = skipBlank;
          step = 2;
        }
      }

      if (best === -Infinity) continue;
      curr[s] = best + emit[labels[s]!]!;
      back[rowOffset + s] = step;
    }

    const swap = prev;
    prev = curr;
    curr = swap;
  }

  return [prev, curr];
}

function backtrackSpans(
  back: Uint8Array,
  previous: Float64Array,
  frames: number,
  states: number,
  targetCount: number,
): Array<[number, number]> {
  let s = previous[states - 1]! >= previous[states - 2]! ? states - 1 : states - 2;
  const spans = Array.from({ length: targetCount }, (): [number, number] => [Infinity, -Infinity]);

  for (let t = frames - 1; t >= 0; t--) {
    if ((s & 1) === 1) {
      const span = spans[(s - 1) >>> 1]!;

      if (t < span[0]) span[0] = t;

      if (t + 1 > span[1]) span[1] = t + 1;
    }

    s -= back[t * states + s]!;
  }

  return spans;
}

function prepareTrellis(emissions: Float64Array[], targets: number[]) {
  const frames = emissions.length;
  const states = 2 * targets.length + 1;

  if (frames < targets.length) throw new Error("speech is too short for its script");
  assertTrellisFits(frames, targets.length);

  const labels = new Uint8Array(states);

  for (let s = 1; s < states; s += 2) labels[s] = targets[(s - 1) >>> 1]!;

  const back = new Uint8Array(frames * states);
  const previous = new Float64Array(states).fill(-Infinity);
  const current = new Float64Array(states);
  previous[0] = emissions[0]![BLANK]!;
  previous[1] = emissions[0]![labels[1]!]!;

  return { frames, states, labels, back, previous, current };
}

/** CTC Viterbi forced alignment: the [startFrame, endFrame) span of each target token. */
export function forcedAlign(emissions: Float64Array[], targets: number[]): Array<[number, number]> {
  const { frames, states, labels, back, previous, current } = prepareTrellis(emissions, targets);

  const [finalPrev] = runViterbiSlice(
    emissions,
    labels,
    back,
    states,
    previous,
    current,
    1,
    frames,
  );

  return backtrackSpans(back, finalPrev, frames, states, targets.length);
}

async function forcedAlignAsync(
  emissions: Float64Array[],
  targets: number[],
): Promise<Array<[number, number]>> {
  const { frames, states, labels, back, previous, current } = prepareTrellis(emissions, targets);
  const framesPerSlice = Math.max(1, Math.floor(ALIGN_YIELD_CELLS / states));
  let prev: Float64Array = previous;
  let curr: Float64Array = current;

  for (let t = 1; t < frames; t += framesPerSlice) {
    const to = Math.min(frames, t + framesPerSlice);
    [prev, curr] = runViterbiSlice(emissions, labels, back, states, prev, curr, t, to);

    if (to < frames) {
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
  }

  return backtrackSpans(back, prev, frames, states, targets.length);
}

const seconds = (value: number) => Math.round(value * 1000) / 1000;

/**
 * Per-character timing from token spans: a star's span is split evenly over its characters; inside
 * a word each timed character runs until the next one starts, untimed characters (punctuation)
 * take zero length after the previous one, and whitespace takes the pause between words.
 */
export function charTimestamps(
  chars: string[],
  owners: number[][],
  spans: Array<[number, number]>,
  secondsPerFrame: number,
  durationSec: number,
): CharTimestamps {
  const timed: Array<[number, number] | undefined> = chars.map(() => undefined);

  spans.forEach(([start, end], k) => {
    const covered = owners[k]!;
    const width = (end - start) / covered.length;

    covered.forEach((i, n) => {
      const part: [number, number] = [start + width * n, start + width * (n + 1)];
      const previous = timed[i];
      timed[i] = previous ? [Math.min(previous[0], part[0]), Math.max(previous[1], part[1])] : part;
    });
  });

  const graphTimes: Array<[number, number]> = chars.map(() => [0, 0]);
  let wordEnd = 0;

  for (let i = 0; i < chars.length;) {
    if (/\s/.test(chars[i]!)) {
      let j = i;

      while (j < chars.length && /\s/.test(chars[j]!)) j++;
      let next: [number, number] | undefined;

      for (let m = j; m < timed.length; m++) {
        if (timed[m] !== undefined) {
          next = timed[m];
          break;
        }
      }

      const nextStart = next ? next[0] * secondsPerFrame : durationSec;

      for (let k = i; k < j; k++)
        graphTimes[k] = [seconds(wordEnd), seconds(Math.max(wordEnd, nextStart))];
      i = j;
      continue;
    }

    let j = i;

    while (j < chars.length && !/\s/.test(chars[j]!)) j++;
    const timedInWord: number[] = [];

    for (let k = i; k < j; k++) {
      if (timed[k] !== undefined) timedInWord.push(k);
    }

    let cursor = timedInWord.length > 0 ? timed[timedInWord[0]!]![0] * secondsPerFrame : wordEnd;
    let timedPos = 0;

    for (let k = i; k < j; k++) {
      const span = timed[k];

      if (!span) {
        graphTimes[k] = [seconds(cursor), seconds(cursor)];
        continue;
      }

      const nextTimed = timedInWord[timedPos + 1];
      timedPos += 1;
      const end = (nextTimed === undefined ? span[1] : timed[nextTimed]![0]) * secondsPerFrame;
      graphTimes[k] = [seconds(span[0] * secondsPerFrame), seconds(end)];
      cursor = end;
    }

    wordEnd = cursor;
    i = j;
  }

  return { graphChars: chars, graphTimes };
}

/** PCM16 little-endian mono at `sampleRate` to 16 kHz float samples (linear interpolation). */
function to16kFloat(pcm: Uint8Array, sampleRate: number): Float32Array {
  const view = new DataView(pcm.buffer, pcm.byteOffset, pcm.byteLength);
  const inputLength = Math.floor(pcm.byteLength / 2);
  const ratio = sampleRate / SAMPLE_RATE;
  const output = new Float32Array(Math.floor(inputLength / ratio));

  for (let i = 0; i < output.length; i++) {
    const position = i * ratio;
    const left = Math.floor(position);
    const right = Math.min(left + 1, inputLength - 1);
    const a = view.getInt16(left * 2, true);
    const b = view.getInt16(right * 2, true);
    output[i] = (a + (b - a) * (position - left)) / 32768;
  }

  return output;
}

function normalized(samples: Float32Array): Float32Array {
  const len = samples.length;
  let sum = 0;

  for (let i = 0; i < len; i++) sum += samples[i]!;
  const mean = sum / len;
  let sqSum = 0;

  for (let i = 0; i < len; i++) {
    const diff = samples[i]! - mean;
    sqSum += diff * diff;
  }

  const invStd = 1 / (Math.sqrt(sqSum / len) || 1);
  const out = new Float32Array(len);

  for (let i = 0; i < len; i++) out[i] = (samples[i]! - mean) * invStd;

  return out;
}

interface LoadedModel {
  ort: typeof Ort;
  session: Ort.InferenceSession;
}

let model: Promise<LoadedModel> | undefined;
let loadedModelPath: string | undefined;
let inFlight = 0;
let idleTimer: NodeJS.Timeout | undefined;

/** Loads the session on first use; it is released after IDLE_UNLOAD_MS without requests. */
async function loadModel(): Promise<LoadedModel> {
  const path = process.env.QGRID_ALIGNER_MODEL || DEFAULT_MODEL_PATH;

  if (!model || loadedModelPath !== path) {
    if (!existsSync(path)) {
      throw new SpeechAlignerUnavailableError(
        `speech aligner model not found at ${path} (run \`qgrid --install-aligner\` or set QGRID_ALIGNER_MODEL)`,
      );
    }

    loadedModelPath = path;
    model = openModel(path);
  }

  try {
    return await model;
  } catch (error) {
    model = undefined;
    loadedModelPath = undefined;
    throw error;
  }
}

async function openModel(path: string): Promise<LoadedModel> {
  const ort = await loadRuntime();

  return { ort, session: await ort.InferenceSession.create(path) };
}

/** The installed onnxruntime-node package, else the copy `qgrid --install-aligner` unpacked. */
async function loadRuntime(): Promise<typeof Ort> {
  let failure: unknown;

  try {
    return await import("onnxruntime-node");
  } catch (error) {
    failure = error;
  }

  try {
    if (existsSync(join(RUNTIME_DIR, "node_modules", "onnxruntime-node"))) {
      // SAFETY: the same pinned onnxruntime-node package, loaded from qgrid's runtime folder.
      return createRequire(join(RUNTIME_DIR, "index.js"))("onnxruntime-node") as typeof Ort;
    }
  } catch (error) {
    failure = error;
  }

  const reason = failure instanceof Error ? failure.message : String(failure);

  throw new SpeechAlignerUnavailableError(
    `speech aligner runtime onnxruntime-node failed to load: ${reason} (run \`qgrid --install-aligner\`)`,
  );
}

function scheduleUnload(): void {
  clearTimeout(idleTimer);
  idleTimer = setTimeout(() => {
    if (inFlight > 0 || !model) return;
    const releasing = model;
    model = undefined;
    void releasing.then(({ session }) => session.release()).catch(() => undefined);
  }, IDLE_UNLOAD_MS);
  idleTimer.unref();
}

/** Model emissions for the whole clip, computed in 30 s windows with 2 s of context per side. */
async function emissionsFor(loaded: LoadedModel, samples: Float32Array): Promise<Float64Array[]> {
  const rows: Float64Array[] = [];

  for (let start = 0; start < samples.length; start += WINDOW_SAMPLES) {
    const from = Math.max(0, start - CONTEXT_SAMPLES);
    const to = Math.min(samples.length, start + WINDOW_SAMPLES + CONTEXT_SAMPLES);
    const chunk = normalized(samples.subarray(from, to));

    const output = await loaded.session.run({
      input_values: new loaded.ort.Tensor("float32", chunk, [1, chunk.length]),
    });

    const logits = output.logits!;
    // SAFETY: the MMS-FA export emits `logits` as float32 [batch, frames, classes].
    const [, frames, classes] = logits.dims as [number, number, number];
    const skip = (start - from) / SAMPLES_PER_FRAME;
    const keep = Math.ceil(Math.min(WINDOW_SAMPLES, samples.length - start) / SAMPLES_PER_FRAME);

    // SAFETY: float32 tensors expose their data as Float32Array.
    const windowRows = emissionRows(
      logits.data as Float32Array,
      classes,
      skip,
      Math.min(frames, skip + keep),
    );

    rows.push(...windowRows);
  }

  return rows;
}

/**
 * Per-character timing of `script` in PCM16 mono speech. Throws SpeechAlignerUnavailableError when
 * the model or runtime is missing, and Error when the script has nothing to align or the audio is
 * too short or too long.
 */
export async function alignSpeech(
  pcm: Uint8Array,
  sampleRate: number,
  script: string,
): Promise<CharTimestamps> {
  const chars = Array.from(script);
  const { ids, owners } = scriptTargets(chars);

  if (!ids.some((id) => id !== STAR)) throw new Error("script has no letters to align");
  // Edge stars, unless the script already starts or ends with one (repeated labels need a blank).
  const lead = ids[0] === STAR ? [] : [STAR];
  const tail = ids.at(-1) === STAR ? [] : [STAR];
  const targets = [...lead, ...ids, ...tail];
  const durationSec = pcm.byteLength / 2 / sampleRate;
  // Rejected before the model runs: emissions for a long clip take seconds of CPU.
  assertTrellisFits(Math.ceil((durationSec * SAMPLE_RATE) / SAMPLES_PER_FRAME), targets.length);
  // Counted before the model is awaited, so the idle unload cannot release it under this request.
  inFlight++;

  try {
    const loaded = await loadModel();
    const samples = to16kFloat(pcm, sampleRate);
    const emissions = await emissionsFor(loaded, samples);
    const secondsPerFrame = samples.length / SAMPLE_RATE / emissions.length;

    const spans = (await forcedAlignAsync(emissions, targets)).slice(
      lead.length,
      lead.length + ids.length,
    );

    return charTimestamps(chars, owners, spans, secondsPerFrame, durationSec);
  } finally {
    inFlight--;
    scheduleUnload();
  }
}
