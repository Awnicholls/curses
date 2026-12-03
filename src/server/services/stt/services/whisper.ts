import { invoke } from "@tauri-apps/api/core";
import { toast } from "react-toastify";
import { proxy } from "valtio";
import { STT_State } from "../schema";
import { ISTTReceiver, ISTTService } from "../types";
import { createLogger } from "@/utils/logger";

const log = createLogger("whisper");

// Local Whisper speech-to-text (whisper.cpp in the Tauri backend), English only,
// with live text. Built to share a machine with VRChat/a game and OBS, so it is
// CPU-only and tries hard not to waste work:
//
// - The microphone is captured in an AudioWorklet (off the UI thread) at 16 kHz
//   and split into ~30 ms frames.
// - A cheap energy detector with hysteresis and an adaptive noise floor splits
//   speech into phrases. Every phrase is double-checked with Silero VAD in Rust
//   before its text is shown, so noise and breathing don't become captions.
// - While a phrase is spoken it's re-transcribed as live (interim) text, only
//   when nothing else is waiting and no more often than the machine can keep up
//   with. When the speaker pauses, the phrase is transcribed once more, with
//   better settings, as the final text. A live job that's no longer needed is
//   cancelled mid-way.
// - Final jobs that pile up (slow machine) are merged into one job, so captions
//   catch up instead of falling further behind.
// - Microphone loss is detected (track ended, device removed, no audio for a few
//   seconds) and reported as retryable, so the service restarts it.

const TARGET_RATE = 16000;
const FRAME_MS = 30;
const PRE_ROLL_MS = 300;          // audio kept from before speech starts
const START_FRAMES = 2;           // loud frames in a row needed to start a phrase (ignores clicks)
const MIN_SPEECH_MS = 250;        // shorter blips are ignored
const MAX_PHRASE_MS = 8000;       // long monologues are split so live text stays quick
const CUT_SEARCH_MS = 1500;
const MIN_PAUSE_MS = 300;       // where to look for a quiet point to split at
const TRAILING_KEEP_MS = 300;     // silence kept after the last word
const MIN_THRESHOLD = 0.008;      // RMS floor for "speech"
const MAX_NOISE_FLOOR = 0.05;
const MAX_REJECT_LEVEL = 0.03;    // never ignore anything louder than this
const REJECT_DECAY = 0.999;       // per frame: noise memory fades over ~20 s
const PROMPT_CONTEXT_CHARS = 200;
const CONTEXT_RESET_MS = 20000;   // previous text stops being useful context after this
const MIN_INTERIM_AUDIO_MS = 700; // don't guess from less audio than this
const MIN_INTERIM_INTERVAL_MS = 450;
const MAX_MERGED_FINAL_MS = 25000;
const WATCHDOG_MS = 3000;         // no audio for this long = microphone is gone
const MAX_ERRORS_IN_A_ROW = 3;
const UNLOAD_AFTER_MS = 2 * 60_000;

// Text Whisper is known to invent on near-silent or noisy audio.
const HALLUCINATIONS = [
  /^(thank(s| you)( so much| very much)?( for watching| for listening)?[.!]?)+$/i,
  /^(please )?(like and )?subscribe[.!]?$/i,
  /^(subtitles|captions|transcribed|transcription) (by|from)\b/i,
  /amara\.org/i,
  /^you\.?$/i,
  /^bye\.?$/i,
  /^[.…\s]+$/,
  /^[\[(][^\])]*[\])]$/,  // "[BLANK_AUDIO]", "(music)", ...
  /^[♪♫\s]+$/,
];

type Frame = { samples: Float32Array, rms: number };
type Job = {
  kind: "interim" | "final"
  phraseIds: number[]
  frames: Frame[]
  audioMs: number
  endedAt: number       // when the (first) phrase ended, for latency stats
};
type TranscribeResult = {
  text: string
  speech: boolean
  cancelled: boolean
  no_speech: number
  avg_logprob: number
  infer_ms: number
  audio_ms: number
};

/** Live numbers for the settings panel. */
export const whisperStats = proxy({
  running: false,
  inferMs: 0,        // last job
  rtf: 0,            // processing time / audio length of the last final job
  latencyMs: 0,      // end of speech -> final text, last phrase
  behind: false,     // finals are waiting / being merged
  vad: false,        // Silero VAD in use
});

let unloadTimer: number | undefined;

export class STT_WhisperService implements ISTTService {
  constructor(private bindings: ISTTReceiver) {}

  #stream?: MediaStream;
  #context?: AudioContext;
  #source?: MediaStreamAudioSourceNode;
  #node?: AudioNode;
  #workletUrl?: string;
  #running = false;
  #rate = TARGET_RATE;
  #frameSize = 480;
  #watchdog?: number;
  #audioCheck?: number;
  #lastFrameAt = 0;
  #frameCount = 0;
  #peakRms = 0;
  #onDeviceChange?: () => void;

  // high-pass filter state for the energy detector (ignores hum and rumble)
  #hpX = 0;
  #hpY = 0;

  // phrase detection
  #preRoll: Frame[] = [];
  #phrase: Frame[] = [];
  #inSpeech = false;
  #loudRun = 0;
  #speechMs = 0;
  #silenceMs = 0;
  #silentFrames = 0;
  #phraseMs = 0;
  #noiseFloor = 0.004;
  // level of noise Silero recently rejected: louder sounds must beat it to start
  // a phrase (decays, so it can't deafen the detector for long)
  #rejectLevel = 0;

  // phrase bookkeeping for live text
  #phraseId = 0;
  #finalizedId = 0;
  #confirmed = new Set<number>();   // phrases Silero has confirmed as speech
  #lastInterimAt = 0;
  #interimCost = 0;                 // how long the last live job took
  #interimPhraseId = 0;             // phrase whose live text is on screen (0 = none)
  #lastInterim = "";

  // jobs: one runs at a time; finals first, live text only when idle
  #finals: Job[] = [];
  #runningJob?: Job;
  #wantInterim = false;
  #errors = 0;

  #lastText = "";
  #lastFinalAt = 0;

  get state() {
    return window.ApiServer.state.services.stt.data.whisper;
  }

  dispose(): void {
    this.stop();
  }

  async start(state: STT_State) {
    const { model } = state.whisper;
    if (!model.trim())
      return this.bindings.onStop("Options missing");
    clearTimeout(unloadTimer);
    const w = state.whisper;
    log.info(`starting: model ${model}, quality ${w.quality}, threads ${w.threads || "auto"}, live text ${w.interim ? "on" : "off"}, voice detection ${w.vad ? "on" : "off"}, pause ${w.pause} ms`);

    try {
      const models = await invoke<{ id: string, downloaded: boolean }[]>("plugin:whisper|list_models");
      if (!models.find(m => m.id === model)?.downloaded) {
        log.warn(`model ${model} is not downloaded`);
        return this.bindings.onStop("[Whisper] Download the selected model first");
      }
      // load the model now so the first phrase isn't delayed by it
      const loadStart = performance.now();
      await invoke("plugin:whisper|load_model", { id: model });
      log.info(`model ready in ${Math.round(performance.now() - loadStart)} ms`);
    } catch (error) {
      log.error("model failed to load:", error);
      return this.bindings.onStop(`[Whisper] ${error}`);
    }

    try {
      await this.#openAudio(state.whisper);
    } catch (error) {
      this.#closeAudio();
      log.error("microphone could not be opened:", error);
      // the microphone may come back (unplugged, in use by another app)
      return this.bindings.onStop(`[Whisper] Microphone unavailable: ${(error as Error)?.message ?? error}`, { retry: true });
    }

    this.#resetVad();
    this.#running = true;
    this.#lastFrameAt = performance.now();
    this.#watchdog = setInterval(() => {
      if (this.#running && performance.now() - this.#lastFrameAt > WATCHDOG_MS)
        this.#fail("Microphone stopped sending audio", true);
    }, 1000) as unknown as number;
    whisperStats.running = true;
    whisperStats.vad = !!this.state.vad;
    this.#audioCheck = setTimeout(() => this.#reportAudio(), 5000) as unknown as number;
    log.info("listening");
    this.bindings.onStart();
  }

  // A few seconds in: is audio arriving, and is it more than silence? The most
  // common "nothing happens" causes are a muted/wrong microphone or a missing
  // microphone permission, which give a stream of zeros rather than an error.
  #reportAudio() {
    if (!this.#running)
      return;
    const peak = this.#peakRms;
    log.info(`audio check: ${this.#frameCount} frames received, loudest level ${peak.toFixed(4)}, noise floor ${this.#noiseFloor.toFixed(4)}, speech threshold ${Math.max(MIN_THRESHOLD, this.#noiseFloor * 3).toFixed(4)}`);
    if (this.#frameCount === 0)
      log.error("no audio frames are arriving from the microphone");
    else if (peak < 0.0005)
      log.warn("the microphone is completely silent - check it isn't muted, that the right device is selected, and that the app has microphone permission");
    else if (peak < MIN_THRESHOLD)
      log.warn("the microphone is very quiet - speech may not be detected; raise the mic gain or turn on automatic gain");
  }

  stop(): void {
    this.#shutdown();
  }

  #fail(message: string, retry: boolean) {
    if (this.#running)
      this.#shutdown(`[Whisper] ${message}`, retry);
  }

  #shutdown(error?: string, retry = false) {
    const wasRunning = this.#running;
    this.#running = false;
    if (wasRunning) {
      if (error) log.warn(`stopping: ${error}${retry ? " (will restart)" : ""}`);
      else log.info("stopped");
    }
    clearTimeout(this.#audioCheck);
    clearInterval(this.#watchdog);
    this.#watchdog = undefined;
    this.#closeAudio();
    this.#resetVad();
    this.#finals = [];
    this.#wantInterim = false;
    whisperStats.running = false;
    whisperStats.behind = false;
    if (wasRunning) {
      // abort whatever is still transcribing, and free the model's memory if
      // speech-to-text stays off for a while
      invoke("plugin:whisper|cancel", { kind: "all" }).catch(() => {});
      clearTimeout(unloadTimer);
      unloadTimer = setTimeout(() => invoke("plugin:whisper|unload_model").catch(() => {}), UNLOAD_AFTER_MS) as unknown as number;
      this.bindings.onStop(error, { retry });
    }
  }

  // --- audio capture -------------------------------------------------------

  async #openAudio(settings: STT_State["whisper"]) {
    const base: MediaTrackConstraints = {
      channelCount: 1,
      echoCancellation: !!settings.echoCancellation,
      noiseSuppression: !!settings.noiseSuppression,
      autoGainControl: !!settings.autoGain,
    };
    const device = settings.device;
    if (device && device !== "default") {
      try {
        this.#stream = await navigator.mediaDevices.getUserMedia({ audio: { ...base, deviceId: { exact: device } } });
      } catch (error) {
        console.warn("[Whisper] selected microphone unavailable, using the default one", error);
        toast.warn("Selected microphone not found - using the default microphone");
      }
    }
    this.#stream ??= await navigator.mediaDevices.getUserMedia({ audio: base });
    const track = this.#stream.getAudioTracks()[0];
    log.info(`microphone: "${track?.label || "unknown"}" (${device && device !== "default" ? "selected" : "default"} device), settings ${JSON.stringify(track?.getSettings?.() ?? {})}`);
    track?.addEventListener("ended", () => this.#fail("Microphone disconnected", true));

    if (device && device !== "default") {
      this.#onDeviceChange = async () => {
        const devices = await navigator.mediaDevices.enumerateDevices().catch(() => []);
        if (devices.length && !devices.some(d => d.kind === "audioinput" && d.deviceId === device))
          this.#fail("Microphone disconnected", true);
      };
      navigator.mediaDevices.addEventListener("devicechange", this.#onDeviceChange);
    }

    // Ask for 16 kHz so the browser does a proper (filtered) resample. Some
    // engines refuse a different rate than the microphone; fall back to theirs.
    try {
      this.#context = new AudioContext({ sampleRate: TARGET_RATE, latencyHint: "playback" });
      this.#source = this.#context.createMediaStreamSource(this.#stream);
    } catch (error) {
      log.warn("16 kHz audio context not supported, resampling in code:", error);
      await this.#context?.close().catch(() => {});
      this.#context = new AudioContext({ latencyHint: "playback" });
      this.#source = this.#context.createMediaStreamSource(this.#stream);
    }
    this.#rate = this.#context.sampleRate;
    this.#frameSize = Math.round(this.#rate * FRAME_MS / 1000);
    if (this.#context.state === "suspended")
      await this.#context.resume().catch(() => {});

    if (this.#context.audioWorklet) {
      this.#workletUrl = URL.createObjectURL(new Blob([WORKLET_SOURCE], { type: "application/javascript" }));
      await this.#context.audioWorklet.addModule(this.#workletUrl);
      const node = new AudioWorkletNode(this.#context, "curses-capture", {
        numberOfInputs: 1,
        numberOfOutputs: 1,
        outputChannelCount: [1],
        processorOptions: { frameSize: this.#frameSize },
      });
      node.port.onmessage = (e: MessageEvent<Float32Array>) => this.#onFrame(e.data);
      this.#node = node;
    } else {
      // very old engines: ScriptProcessor (runs on the UI thread)
      const processor = this.#context.createScriptProcessor(2048, 1, 1);
      let pending = new Float32Array(0);
      processor.onaudioprocess = (e) => {
        const input = e.inputBuffer.getChannelData(0);
        const joined = new Float32Array(pending.length + input.length);
        joined.set(pending);
        joined.set(input, pending.length);
        let offset = 0;
        for (; offset + this.#frameSize <= joined.length; offset += this.#frameSize)
          this.#onFrame(joined.slice(offset, offset + this.#frameSize));
        pending = joined.slice(offset);
      };
      this.#node = processor;
    }
    this.#source.connect(this.#node);
    // the node outputs silence; it's connected so the engine keeps it running
    this.#node.connect(this.#context.destination);
    log.info(`audio: ${this.#rate} Hz context (${this.#context.state}), capture via ${this.#context.audioWorklet ? "AudioWorklet" : "ScriptProcessor"}`);
  }

  #closeAudio() {
    if (this.#node instanceof AudioWorkletNode) {
      this.#node.port.onmessage = null;
      this.#node.port.postMessage("stop");
    }
    this.#node?.disconnect();
    this.#source?.disconnect();
    this.#stream?.getTracks().forEach(t => t.stop());
    this.#context?.close().catch(() => {});
    if (this.#workletUrl)
      URL.revokeObjectURL(this.#workletUrl);
    if (this.#onDeviceChange)
      navigator.mediaDevices.removeEventListener("devicechange", this.#onDeviceChange);
    this.#node = this.#source = this.#stream = this.#context = undefined;
    this.#workletUrl = undefined;
    this.#onDeviceChange = undefined;
  }

  // --- phrase detection ----------------------------------------------------

  #resetVad() {
    this.#preRoll = [];
    this.#phrase = [];
    this.#inSpeech = false;
    this.#loudRun = 0;
    this.#speechMs = this.#silenceMs = this.#phraseMs = this.#silentFrames = 0;
  }

  #onFrame(raw: Float32Array) {
    if (!this.#running)
      return;
    this.#lastFrameAt = performance.now();
    this.#frameCount++;
    const samples = this.#rate === TARGET_RATE ? raw : downsample(raw, this.#rate, TARGET_RATE);
    if (!samples.length)
      return;

    // energy of the high-passed signal (~150 Hz): hum, fans and desk bumps don't count
    const a = 0.943;
    let sum = 0;
    for (let i = 0; i < samples.length; i++) {
      const x = samples[i];
      const y = a * (this.#hpY + x - this.#hpX);
      this.#hpX = x;
      this.#hpY = y;
      sum += y * y;
    }
    const frame: Frame = { samples, rms: Math.sqrt(sum / samples.length) };
    if (frame.rms > this.#peakRms)
      this.#peakRms = frame.rms;
    const frameMs = (samples.length / TARGET_RATE) * 1000;
    this.#detect(frame, frameMs);
  }

  #detect(frame: Frame, frameMs: number) {
    this.#rejectLevel *= REJECT_DECAY;
    const startThreshold = Math.max(MIN_THRESHOLD, this.#noiseFloor * 3, this.#rejectLevel);
    const keepThreshold = Math.max(MIN_THRESHOLD * 0.7, this.#noiseFloor * 2);
    // Under ~300 ms every short breath ends a phrase: each tiny phrase costs a
    // full transcription (slow) and loses the context that makes text accurate.
    const pauseMs = Math.max(MIN_PAUSE_MS, Number(this.state.pause) || 600);

    if (!this.#inSpeech) {
      // follow the background level: quickly down, slowly up
      const rate = frame.rms < startThreshold ? 0.03 : 0.002;
      this.#noiseFloor = Math.min(MAX_NOISE_FLOOR, this.#noiseFloor * (1 - rate) + frame.rms * rate);
      this.#preRoll.push(frame);
      while (this.#preRoll.length > 1 && this.#preRoll.length * frameMs > PRE_ROLL_MS)
        this.#preRoll.shift();
      this.#loudRun = frame.rms > startThreshold ? this.#loudRun + 1 : 0;
      if (this.#loudRun >= START_FRAMES) {
        this.#inSpeech = true;
        this.#phraseId++;
        this.#phrase = this.#preRoll;
        this.#preRoll = [];
        this.#phraseMs = this.#phrase.length * frameMs;
        this.#speechMs = this.#loudRun * frameMs;
        this.#silenceMs = this.#silentFrames = 0;
        this.#lastInterimAt = Date.now();
      }
      return;
    }

    this.#phrase.push(frame);
    this.#phraseMs += frameMs;
    if (frame.rms > keepThreshold) {
      this.#speechMs += frameMs;
      this.#silenceMs = this.#silentFrames = 0;
    } else {
      this.#silenceMs += frameMs;
      this.#silentFrames++;
    }

    if (this.#silenceMs >= pauseMs) {
      // drop most of the trailing silence: it costs time and adds nothing
      const keep = Math.ceil(TRAILING_KEEP_MS / frameMs);
      const drop = Math.max(0, this.#silentFrames - keep);
      this.#endPhrase(this.#phrase.slice(0, this.#phrase.length - drop), this.#speechMs);
      this.#resetVad();
      return;
    }

    if (this.#phraseMs >= MAX_PHRASE_MS) {
      this.#splitPhrase(frameMs);
      return;
    }

    this.#requestInterim();
  }

  // Long phrase: finalise up to the quietest moment of the last ~1.5 s (between
  // words, ideally) and carry on with the rest as a new phrase.
  #splitPhrase(frameMs: number) {
    const searchFrames = Math.min(this.#phrase.length - 1, Math.ceil(CUT_SEARCH_MS / frameMs));
    let cut = this.#phrase.length - 1;
    for (let i = this.#phrase.length - searchFrames; i < this.#phrase.length - 1; i++)
      if (this.#phrase[i].rms < this.#phrase[cut].rms)
        cut = i;
    const head = this.#phrase.slice(0, cut + 1);
    const tail = this.#phrase.slice(cut + 1);
    this.#endPhrase(head, this.#speechMs);

    const keepThreshold = Math.max(MIN_THRESHOLD * 0.7, this.#noiseFloor * 2);
    this.#phraseId++;
    this.#phrase = tail;
    this.#phraseMs = tail.length * frameMs;
    this.#speechMs = tail.filter(f => f.rms > keepThreshold).length * frameMs;
    this.#silenceMs = this.#silentFrames = 0;
    this.#lastInterimAt = Date.now();
  }

  #endPhrase(frames: Frame[], speechMs: number) {
    const id = this.#phraseId;
    this.#finalizedId = id;
    this.#wantInterim = false;
    // a live job for this phrase is now wasted work - cancel it mid-way
    if (this.#runningJob?.kind === "interim")
      invoke("plugin:whisper|cancel", { kind: "interim" }).catch(() => {});
    if (speechMs < MIN_SPEECH_MS || !frames.length) {
      if (this.#interimPhraseId === id)
        this.#clearInterim();
      return;
    }
    this.#enqueueFinal({
      kind: "final",
      phraseIds: [id],
      frames,
      audioMs: frames.length * FRAME_MS,
      endedAt: Date.now(),
    });
  }

  // --- jobs ----------------------------------------------------------------

  #enqueueFinal(job: Job) {
    // Merge with a final that's still waiting: one longer job is cheaper than
    // two short ones, and lets a slow machine catch up instead of lagging more.
    const waiting = this.#finals[this.#finals.length - 1];
    if (waiting && waiting.audioMs + job.audioMs <= MAX_MERGED_FINAL_MS) {
      waiting.frames = waiting.frames.concat(job.frames);
      waiting.audioMs += job.audioMs;
      waiting.phraseIds.push(...job.phraseIds);
      whisperStats.behind = true;
    } else {
      this.#finals.push(job);
    }
    this.#pump();
  }

  #requestInterim() {
    if (!this.state.interim)
      return;
    // live text only when nothing else is waiting, and no more often than the
    // last live job took to run (so a slow machine isn't kept at 100% CPU)
    const interval = Math.max(MIN_INTERIM_INTERVAL_MS, this.#interimCost * 1.5);
    if (this.#runningJob || this.#finals.length
      || this.#phraseMs < MIN_INTERIM_AUDIO_MS
      || this.#speechMs < MIN_SPEECH_MS
      || Date.now() - this.#lastInterimAt < interval)
      return;
    this.#lastInterimAt = Date.now();
    this.#wantInterim = true;
    this.#pump();
  }

  #pump() {
    if (this.#runningJob || !this.#running)
      return;
    let job = this.#finals.shift();
    if (!job && this.#wantInterim && this.#inSpeech) {
      this.#wantInterim = false;
      job = {
        kind: "interim",
        phraseIds: [this.#phraseId],
        frames: this.#phrase.slice(),
        audioMs: this.#phraseMs,
        endedAt: 0,
      };
    }
    if (!job)
      return;
    if (!this.#finals.length)
      whisperStats.behind = false;
    this.#runningJob = job;
    this.#execute(job)
      .catch(error => log.error("job failed:", error))
      .finally(() => {
        this.#runningJob = undefined;
        this.#pump();
      });
  }

  async #execute(job: Job) {
    const isFinal = job.kind === "final";
    const phraseId = job.phraseIds[job.phraseIds.length - 1];
    if (!isFinal && phraseId <= this.#finalizedId)
      return;

    const settings = this.state;
    // Silero checks every final, and live text until a phrase is confirmed
    const useVad = !!settings.vad && (isFinal || !this.#confirmed.has(phraseId));
    const result = await this.#transcribe(job.frames, isFinal, useVad);
    if (!this.#running || !result || result.cancelled)
      return;

    whisperStats.inferMs = result.infer_ms;
    if (isFinal)
      log.info(`final: ${result.audio_ms} ms of audio in ${result.infer_ms} ms, ${result.speech ? `${result.text.length} chars` : "not speech"} (no-speech ${result.no_speech.toFixed(2)}, confidence ${result.avg_logprob.toFixed(2)}), ${job.phraseIds.length} phrase(s), delay ${Date.now() - job.endedAt} ms`);
    else
      log.debug(`live: ${result.audio_ms} ms in ${result.infer_ms} ms, speech ${result.speech}`);
    if (isFinal) {
      whisperStats.rtf = result.audio_ms ? +(result.infer_ms / result.audio_ms).toFixed(2) : 0;
      whisperStats.latencyMs = Date.now() - job.endedAt;
    } else {
      this.#interimCost = result.infer_ms;
    }

    if (!result.speech && useVad) {
      // Not speech: noise got past the energy detector. Remember its level so
      // the same noise doesn't keep starting phrases (and costing CPU).
      const level = job.frames.reduce((s, f) => s + f.rms, 0) / Math.max(1, job.frames.length);
      this.#rejectLevel = Math.min(MAX_REJECT_LEVEL, Math.max(this.#rejectLevel, level * 1.2));
      if (isFinal)
        log.info(`ignored noise (level ${level.toFixed(4)}); similar sounds will be ignored for a while`);
    } else if (result.speech) {
      job.phraseIds.forEach(id => this.#confirmed.add(id));
    }
    const text = cleanText(result.text);
    if (result.text && !text)
      log.info(`dropped likely made-up text: "${result.text}"`);

    if (!isFinal) {
      if (phraseId <= this.#finalizedId || !text || text === this.#lastInterim)
        return;
      this.#interimPhraseId = phraseId;
      this.#lastInterim = text;
      this.bindings.onInterim(text);
      return;
    }

    for (const id of job.phraseIds)
      this.#confirmed.delete(id);
    const coversLiveText = job.phraseIds.includes(this.#interimPhraseId);
    if (!text) {
      // nothing usable was said - remove any live text left on screen
      if (coversLiveText)
        this.#clearInterim();
      return;
    }
    this.#lastText = text;
    this.#lastFinalAt = Date.now();
    this.bindings.onFinal(text);
    if (coversLiveText) {
      this.#interimPhraseId = 0;
      this.#lastInterim = "";
    } else if (this.#lastInterim) {
      // live text of a newer phrase was on screen: put it back after the final
      this.bindings.onInterim(this.#lastInterim);
    }
  }

  #clearInterim() {
    this.#lastInterim = "";
    if (this.#interimPhraseId) {
      this.#interimPhraseId = 0;
      this.bindings.onInterim("");
    }
  }

  async #transcribe(frames: Frame[], isFinal: boolean, vad: boolean): Promise<TranscribeResult | undefined> {
    const { model, prompt, quality, threads } = this.state;
    // recent text helps keep names and spelling consistent between phrases
    const recent = Date.now() - this.#lastFinalAt < CONTEXT_RESET_MS ? this.#lastText.slice(-PROMPT_CONTEXT_CHARS) : "";
    const options = {
      model,
      prompt: [prompt.trim(), recent].filter(Boolean).join(" "),
      final: isFinal,
      quality,
      threads: Math.max(0, Math.floor(Number(threads) || 0)),
      vad,
    };

    try {
      const result = await invoke<TranscribeResult>("plugin:whisper|transcribe", packRequest(options, concat(frames.map(f => f.samples))));
      this.#errors = 0;
      return result;
    } catch (error) {
      const message = String(error);
      // a missing or broken model won't fix itself; anything else gets a few chances
      log.error(`transcription error (${isFinal ? "final" : "live"}, ${frames.length * FRAME_MS} ms of audio): ${message}`);
      if (/not downloaded|Failed to load|Unknown model/i.test(message)) {
        this.#fail(message, false);
      } else if (++this.#errors >= MAX_ERRORS_IN_A_ROW) {
        this.#fail(`${message} (${MAX_ERRORS_IN_A_ROW} errors in a row)`, true);
      }
      return undefined;
    }
  }
}

function cleanText(text: string) {
  const value = text.trim();
  return HALLUCINATIONS.some(r => r.test(value)) ? "" : value;
}

// Buffers the audio thread's 128-sample blocks into frames and posts them.
const WORKLET_SOURCE = `
class CursesCapture extends AudioWorkletProcessor {
  constructor(options) {
    super();
    this.size = options.processorOptions.frameSize;
    this.buf = new Float32Array(this.size);
    this.n = 0;
    this.alive = true;
    this.port.onmessage = (e) => { if (e.data === "stop") this.alive = false; };
  }
  process(inputs) {
    const ch = inputs[0] && inputs[0][0];
    if (ch) {
      for (let i = 0; i < ch.length; i++) {
        this.buf[this.n++] = ch[i];
        if (this.n === this.size) {
          this.port.postMessage(this.buf, [this.buf.buffer]);
          this.buf = new Float32Array(this.size);
          this.n = 0;
        }
      }
    }
    return this.alive;
  }
}
registerProcessor("curses-capture", CursesCapture);
`;

// [u32 LE json length][json options][f32 LE samples] - matches the Rust side
function packRequest(options: object, samples: Float32Array) {
  const json = new TextEncoder().encode(JSON.stringify(options));
  const out = new Uint8Array(4 + json.length + samples.length * 4);
  const view = new DataView(out.buffer);
  view.setUint32(0, json.length, true);
  out.set(json, 4);
  const offset = 4 + json.length;
  for (let i = 0; i < samples.length; i++)
    view.setFloat32(offset + i * 4, samples[i], true);
  return out;
}

function concat(chunks: Float32Array[]) {
  const out = new Float32Array(chunks.reduce((n, c) => n + c.length, 0));
  let offset = 0;
  for (const c of chunks) {
    out.set(c, offset);
    offset += c.length;
  }
  return out;
}

// averages samples into the lower rate (only used when the engine wouldn't
// give us a 16 kHz context)
function downsample(input: Float32Array, fromRate: number, toRate: number) {
  if (toRate >= fromRate)
    return input;
  const ratio = fromRate / toRate;
  const out = new Float32Array(Math.floor(input.length / ratio));
  for (let i = 0; i < out.length; i++) {
    const start = Math.floor(i * ratio);
    const end = Math.min(input.length, Math.floor((i + 1) * ratio));
    let sum = 0;
    for (let j = start; j < end; j++) sum += input[j];
    out[i] = sum / Math.max(1, end - start);
  }
  return out;
}
