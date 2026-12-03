//! Whisper inference: model/state lifetime, Silero VAD, audio clean-up,
//! decoding settings and result filtering. Nothing in here knows about Tauri.

use std::{
    ffi::c_void,
    panic::{catch_unwind, AssertUnwindSafe},
    path::{Path, PathBuf},
    sync::{
        atomic::{AtomicBool, AtomicU64, Ordering},
        Arc, Mutex, MutexGuard,
    },
    time::Instant,
};

use serde::{Deserialize, Serialize};
use whisper_rs::{
    FullParams, SamplingStrategy, WhisperContext, WhisperContextParameters, WhisperState,
    WhisperVadContext, WhisperVadContextParams, WhisperVadParams,
};

pub const SAMPLE_RATE: usize = 16_000;
pub const VAD_MODEL_FILE: &str = "ggml-silero-v5.1.2.bin";

/// How much CPU the final (on-screen) text may use.
#[derive(Deserialize, Clone, Copy, PartialEq, Eq, Default, Debug)]
#[serde(rename_all = "lowercase")]
pub enum Quality {
    /// greedy decoding and a tight audio window everywhere
    Fast,
    /// beam search (3) for final text, modest audio window
    #[default]
    Balanced,
    /// beam search (5) and Whisper's full 30 s window for final text
    Accurate,
}

#[derive(Deserialize, Debug)]
pub struct TranscribeOptions {
    pub model: String,
    #[serde(default)]
    pub prompt: String,
    /// final text for a finished phrase (interim/live text when false)
    #[serde(default, rename = "final")]
    pub is_final: bool,
    #[serde(default)]
    pub quality: Quality,
    /// 0 = automatic
    #[serde(default)]
    pub threads: u32,
    /// check the audio with Silero VAD first and trim silence
    #[serde(default)]
    pub vad: bool,
}

#[derive(Serialize, Default, Debug)]
pub struct TranscribeResult {
    pub text: String,
    /// false when the audio held no speech (VAD or Whisper's own no-speech check)
    pub speech: bool,
    /// the job was cancelled before it finished
    pub cancelled: bool,
    pub no_speech: f32,
    pub avg_logprob: f32,
    /// time spent in this call, including VAD
    pub infer_ms: u32,
    /// length of the audio that was sent
    pub audio_ms: u32,
}

struct LoadedModel {
    id: String,
    ctx: Arc<WhisperContext>,
    // creating a state allocates large buffers, so it's reused for every phrase
    state: WhisperState,
}

pub struct Engine {
    models_dir: PathBuf,
    loaded: Mutex<Option<LoadedModel>>,
    vad: Mutex<Option<WhisperVadContext>>,
    /// VAD model failed to load - don't retry on every phrase
    vad_broken: AtomicBool,
    /// bumped to cancel running live-text jobs
    interim_gen: Arc<AtomicU64>,
    /// bumped to cancel every running job (stop)
    all_gen: Arc<AtomicU64>,
}

/// A panic inside whisper must not leave the app unable to transcribe until it
/// restarts, so poisoned locks are recovered (and the model reloaded, see below).
fn lock<T>(m: &Mutex<T>) -> MutexGuard<'_, T> {
    m.lock().unwrap_or_else(|e| e.into_inner())
}

impl Engine {
    pub fn new(models_dir: PathBuf) -> Self {
        Self {
            models_dir,
            loaded: Mutex::new(None),
            vad: Mutex::new(None),
            vad_broken: AtomicBool::new(false),
            interim_gen: Arc::new(AtomicU64::new(0)),
            all_gen: Arc::new(AtomicU64::new(0)),
        }
    }

    pub fn models_dir(&self) -> &Path {
        &self.models_dir
    }

    pub fn vad_path(&self) -> PathBuf {
        self.models_dir.join(VAD_MODEL_FILE)
    }

    pub fn cancel_interim(&self) {
        self.interim_gen.fetch_add(1, Ordering::SeqCst);
    }

    pub fn cancel_all(&self) {
        self.all_gen.fetch_add(1, Ordering::SeqCst);
    }

    /// Frees the model (and the VAD) - used when speech-to-text is stopped.
    pub fn unload(&self) {
        *lock(&self.loaded) = None;
        *lock(&self.vad) = None;
    }

    /// Frees the model only if it's the given one (before deleting its file).
    pub fn unload_if(&self, id: &str) {
        let mut loaded = lock(&self.loaded);
        if loaded.as_ref().is_some_and(|m| m.id == id) {
            *loaded = None;
        }
    }

    pub fn load(&self, id: &str, path: &Path) -> Result<(), String> {
        let mut loaded = lock(&self.loaded);
        Self::ensure_loaded(&mut loaded, id, path)
    }

    fn ensure_loaded(slot: &mut Option<LoadedModel>, id: &str, path: &Path) -> Result<(), String> {
        if slot.as_ref().is_some_and(|m| m.id == id) {
            return Ok(());
        }
        // free the previous model before loading another one
        *slot = None;
        let started = Instant::now();
        if !path.exists() {
            return Err("Model is not downloaded".into());
        }
        let mut params = WhisperContextParameters::default();
        // faster attention, noticeably so on CPU
        params.flash_attn(true);
        let path_str = path.to_str().ok_or("Invalid model path")?;
        let ctx = WhisperContext::new_with_params(path_str, params).map_err(|e| {
            log::error!("failed to load model {id} from {}: {e}", path.display());
            format!("Failed to load the model ({e}). The file may be damaged - delete it and download it again.")
        })?;
        let ctx = Arc::new(ctx);
        let state = ctx.create_state().map_err(|e| format!("Failed to prepare the model: {e}"))?;
        *slot = Some(LoadedModel { id: id.to_string(), ctx, state });
        log::info!("loaded model {id} in {} ms ({} threads by default)", started.elapsed().as_millis(), thread_count(0));
        // which CPU features this build of whisper.cpp uses (AVX2, FMA, ...): a
        // build without them is many times slower
        log::info!("whisper.cpp system info: {}", whisper_rs::print_system_info().trim());
        Ok(())
    }

    /// Range of `samples` that holds speech, padded a little.
    /// `None` = VAD unavailable, `Some(None)` = no speech at all.
    fn speech_range(&self, samples: &[f32]) -> Option<Option<(usize, usize)>> {
        if self.vad_broken.load(Ordering::Relaxed) {
            return None;
        }
        let mut guard = lock(&self.vad);
        if guard.is_none() {
            let path = self.vad_path();
            if !path.exists() {
                log::warn!("voice detection model not downloaded yet - transcribing without it");
                return None; // still downloading, or offline
            }
            let mut params = WhisperVadContextParams::new();
            // the VAD is tiny: one thread leaves the rest for whisper / the game
            params.set_n_threads(1);
            params.set_use_gpu(false);
            match WhisperVadContext::new(path.to_str()?, params) {
                Ok(vad) => {
                    log::info!("voice detection (Silero VAD) loaded");
                    *guard = Some(vad)
                }
                Err(e) => {
                    log::error!("voice detection model failed to load, continuing without it: {e}");
                    self.vad_broken.store(true, Ordering::Relaxed);
                    return None;
                }
            }
        }
        let vad = guard.as_mut()?;

        let mut params = WhisperVadParams::new();
        params.set_threshold(0.5);
        params.set_min_speech_duration(200);
        params.set_min_silence_duration(150);
        params.set_speech_pad(30);
        let segments = match catch_unwind(AssertUnwindSafe(|| vad.segments_from_samples(params, samples))) {
            Ok(Ok(segments)) => segments,
            Ok(Err(e)) => {
                log::warn!("voice detection failed on this phrase: {e}");
                return None;
            }
            Err(_) => {
                log::error!("voice detection crashed; it's turned off until the app restarts");
                self.vad_broken.store(true, Ordering::Relaxed);
                *guard = None;
                return None;
            }
        };

        let mut start: Option<f32> = None;
        let mut end: f32 = 0.0;
        for segment in segments {
            start = Some(start.map_or(segment.start, |s| s.min(segment.start)));
            end = end.max(segment.end);
        }
        let Some(start) = start else { return Some(None) };
        // timestamps are in centiseconds; keep some context around the words
        let to_samples = |cs: f32| ((cs / 100.0) * SAMPLE_RATE as f32) as isize;
        let a = (to_samples(start) - (SAMPLE_RATE as isize / 5)).max(0) as usize;
        let b = ((to_samples(end) + (SAMPLE_RATE as isize * 3 / 10)) as usize).min(samples.len());
        if b <= a {
            return Some(None);
        }
        Some(Some((a, b)))
    }

    pub fn transcribe(&self, opts: TranscribeOptions, model_path: &Path, mut samples: Vec<f32>) -> Result<TranscribeResult, String> {
        let started = Instant::now();
        let audio_ms = (samples.len() * 1000 / SAMPLE_RATE) as u32;
        let elapsed = |started: Instant| started.elapsed().as_millis().min(u32::MAX as u128) as u32;
        let all_gen = self.all_gen.load(Ordering::SeqCst);
        let interim_gen = self.interim_gen.load(Ordering::SeqCst);

        high_pass(&mut samples);

        if opts.vad {
            match self.speech_range(&samples) {
                Some(None) => {
                    return Ok(TranscribeResult { speech: false, infer_ms: elapsed(started), audio_ms, ..Default::default() });
                }
                Some(Some((a, b))) => {
                    samples.truncate(b);
                    samples.drain(..a);
                }
                None => {}
            }
        }

        normalize(&mut samples);
        // whisper.cpp won't decode less than ~1 s reliably; pad with silence
        if samples.len() < SAMPLE_RATE + SAMPLE_RATE / 10 {
            samples.resize(SAMPLE_RATE + SAMPLE_RATE / 10, 0.0);
        }

        let mut guard = lock(&self.loaded);
        Self::ensure_loaded(&mut guard, &opts.model, model_path)?;
        let model = guard.as_mut().ok_or("Model is not loaded")?;

        let gens = Gens { all: self.all_gen.clone(), interim: self.interim_gen.clone(), all_start: all_gen, interim_start: interim_gen };
        let outcome = catch_unwind(AssertUnwindSafe(|| run(model, &opts, &samples, &gens)));
        let mut result = match outcome {
            Ok(result) => result?,
            Err(_) => {
                // the state may be broken - reload the model on the next phrase
                log::error!("whisper panicked while transcribing; the model will be reloaded");
                *guard = None;
                return Err("Whisper crashed on this phrase; the model will be reloaded".into());
            }
        };
        result.infer_ms = elapsed(started);
        result.audio_ms = audio_ms;
        Ok(result)
    }
}

struct Gens {
    all: Arc<AtomicU64>,
    interim: Arc<AtomicU64>,
    all_start: u64,
    interim_start: u64,
}

impl Gens {
    fn cancelled(&self, interim: bool) -> bool {
        self.all.load(Ordering::SeqCst) != self.all_start
            || (interim && self.interim.load(Ordering::SeqCst) != self.interim_start)
    }
}

struct AbortCheck<'a> {
    gens: &'a Gens,
    interim: bool,
}

unsafe extern "C" fn abort_trampoline(data: *mut c_void) -> bool {
    if data.is_null() {
        return false;
    }
    let check = &*(data as *const AbortCheck);
    check.gens.cancelled(check.interim)
}

/// Readable reason for whisper.cpp's numeric errors (whisper_full_with_state).
fn whisper_error_reason(error: &whisper_rs::WhisperError) -> String {
    let text = error.to_string();
    let code = text.rsplit(':').next().and_then(|c| c.trim().parse::<i32>().ok());
    match code {
        Some(-1) => "could not prepare the audio (mel spectrogram)".into(),
        Some(-2) => "could not detect the language".into(),
        Some(-3) | Some(-4) | Some(-5) => "the audio is too long for the model".into(),
        Some(-6) => "could not encode the audio (error -6)".into(),
        Some(-7) | Some(-8) => "could not decode the audio".into(),
        _ => text,
    }
}

pub fn thread_count(requested: u32) -> i32 {
    let logical = std::thread::available_parallelism().map(|n| n.get()).unwrap_or(4);
    if requested > 0 {
        return requested.clamp(1, logical as u32) as i32;
    }
    // Roughly half the logical cores (hyper-threads don't help whisper), capped
    // at 6 and always leaving at least 2 free, so the game, VRChat and OBS's
    // encoder keep enough CPU. Set the thread count by hand to go higher.
    (logical / 2).min(6).min(logical.saturating_sub(2)).max(2) as i32
}

struct Decoded {
    text: String,
    no_speech: f32,
    avg_logprob: f32,
}

fn decode(model: &mut LoadedModel, opts: &TranscribeOptions, samples: &[f32], gens: &Gens, temperature: f32) -> Result<Option<Decoded>, String> {
    let interim = !opts.is_final;
    let strategy = match (opts.is_final, opts.quality) {
        (true, Quality::Accurate) if temperature == 0.0 => SamplingStrategy::BeamSearch { beam_size: 5, patience: -1.0 },
        (true, Quality::Balanced) if temperature == 0.0 => SamplingStrategy::BeamSearch { beam_size: 3, patience: -1.0 },
        (true, _) if temperature > 0.0 => SamplingStrategy::Greedy { best_of: 2 },
        _ => SamplingStrategy::Greedy { best_of: 1 },
    };
    let mut params = FullParams::new(strategy);
    params.set_n_threads(thread_count(opts.threads));

    // Whisper normally encodes a 30 s window even for a 2 s phrase. Shrinking the
    // audio context to the phrase (50 frames per second) makes short phrases many
    // times faster, at some cost in accuracy - so live text uses a tight window and
    // final text a roomier one (or the full window on "accurate").
    let frames = ((samples.len() as f32 / SAMPLE_RATE as f32) * 50.0).ceil() as i32;
    // The encoder's cost grows with this window, and it's most of the work:
    // the full 1500 made a 1 s phrase on small.en take ~10 s on a 4-thread CPU.
    let audio_ctx = match (opts.is_final, opts.quality) {
        (true, Quality::Accurate) => (frames + 256).clamp(768, 1500),
        (true, Quality::Balanced) => (frames + 128).clamp(384, 1500),
        _ => (frames + 64).clamp(256, 1500),
    };
    params.set_audio_ctx(audio_ctx);

    params.set_language(Some("en"));
    let prompt = opts.prompt.replace('\0', "");
    if !prompt.trim().is_empty() {
        params.set_initial_prompt(&prompt);
    }
    params.set_no_context(true);
    // one segment, no timestamps: the fastest path for short live phrases
    params.set_single_segment(true);
    params.set_no_timestamps(true);
    params.set_temperature(temperature);
    // no automatic temperature fallback: it can stall for seconds (one manual retry below instead)
    params.set_temperature_inc(0.0);
    params.set_suppress_blank(true);
    // no "[MUSIC]", "(laughs)" and similar
    params.set_suppress_nst(true);
    params.set_print_special(false);
    params.set_print_progress(false);
    params.set_print_realtime(false);
    params.set_print_timestamps(false);

    // Cancellation check, polled by whisper.cpp while it works. Not using
    // whisper-rs' `set_abort_callback_safe`: in 0.16 its trampoline reads the
    // double-boxed closure as if it were the closure itself, so the check reads
    // garbage and randomly aborts (whisper.cpp then reports error -6, "failed to
    // encode"). `check` lives on this stack frame until `full` returns.
    let check = AbortCheck { gens, interim };
    unsafe {
        params.set_abort_callback(Some(abort_trampoline));
        params.set_abort_callback_user_data(&check as *const AbortCheck as *mut c_void);
    }

    let result = model.state.full(params, samples);
    drop(check);
    if let Err(e) = result {
        if gens.cancelled(interim) {
            return Ok(None);
        }
        let reason = whisper_error_reason(&e);
        log::error!(
            "transcription failed: {reason} ({e}); model {}, {} ms of audio, audio_ctx {audio_ctx}, final {}",
            model.id,
            samples.len() * 1000 / SAMPLE_RATE,
            opts.is_final
        );
        return Err(format!("Transcription failed: {reason}"));
    }
    if gens.cancelled(interim) {
        return Ok(None);
    }

    let eot = model.ctx.token_eot();
    let mut text = String::new();
    let mut no_speech = 0.0f32;
    let mut logprob_sum = 0.0f32;
    let mut tokens = 0u32;
    for (i, segment) in model.state.as_iter().enumerate() {
        if i == 0 {
            no_speech = segment.no_speech_probability();
        }
        text.push_str(&segment.to_str_lossy().map(|s| s.into_owned()).unwrap_or_default());
        for t in 0..segment.n_tokens() {
            if let Some(token) = segment.get_token(t) {
                // skip special tokens (timestamps, end of text, ...)
                if token.token_id() < eot {
                    logprob_sum += token.token_data().plog;
                    tokens += 1;
                }
            }
        }
    }
    let avg_logprob = if tokens > 0 { logprob_sum / tokens as f32 } else { 0.0 };
    Ok(Some(Decoded { text: text.trim().to_string(), no_speech, avg_logprob }))
}

fn run(model: &mut LoadedModel, opts: &TranscribeOptions, samples: &[f32], gens: &Gens) -> Result<TranscribeResult, String> {
    let Some(mut best) = decode(model, opts, samples, gens, 0.0)? else {
        return Ok(TranscribeResult { cancelled: true, ..Default::default() });
    };
    let (mut text, mut repeated) = collapse_repeats(&best.text);

    // A looping final result gets one retry with a little randomness (what
    // Whisper's own temperature fallback does, but bounded). Merely unsure
    // results aren't retried: it doubled the time and rarely changed the text.
    if opts.is_final && opts.quality != Quality::Fast && !text.is_empty() && repeated {
        if let Some(retry) = decode(model, opts, samples, gens, 0.4)? {
            let (retry_text, retry_repeated) = collapse_repeats(&retry.text);
            if (!retry_repeated && repeated) || retry.avg_logprob > best.avg_logprob {
                best = retry;
                text = retry_text;
                repeated = retry_repeated;
            }
        }
    }
    let _ = repeated;

    // Whisper's own rule for "this was not speech": likely silence and unsure text
    let not_speech = best.no_speech > 0.6 && best.avg_logprob < -1.0;
    Ok(TranscribeResult {
        text: if not_speech { String::new() } else { text },
        speech: !not_speech,
        cancelled: false,
        no_speech: best.no_speech,
        avg_logprob: best.avg_logprob,
        infer_ms: 0,
        audio_ms: 0,
    })
}

/// Removes DC offset and rumble below ~80 Hz (desk bumps, fans, mic handling).
fn high_pass(samples: &mut [f32]) {
    let a = (-2.0 * std::f32::consts::PI * 80.0 / SAMPLE_RATE as f32).exp();
    let (mut prev_x, mut prev_y) = (0.0f32, 0.0f32);
    for s in samples.iter_mut() {
        let y = a * (prev_y + *s - prev_x);
        prev_x = *s;
        prev_y = y;
        *s = y;
    }
}

/// Brings quiet speech up to a level the small models handle well.
fn normalize(samples: &mut [f32]) {
    let peak = samples.iter().fold(0.0f32, |m, s| m.max(s.abs()));
    if peak < 1e-4 {
        return;
    }
    let gain = (0.9 / peak).min(6.0);
    if gain > 1.05 {
        for s in samples.iter_mut() {
            *s = (*s * gain).clamp(-1.0, 1.0);
        }
    }
}

/// Collapses Whisper's repetition loops ("I'm going. I'm going. I'm going.").
/// A single word may repeat up to three times ("no no no" is real speech);
/// a repeated phrase is kept once. Returns whether anything was removed.
pub fn collapse_repeats(text: &str) -> (String, bool) {
    let words: Vec<&str> = text.split_whitespace().collect();
    let norm: Vec<String> = words
        .iter()
        .map(|w| w.trim_matches(|c: char| !c.is_alphanumeric()).to_lowercase())
        .collect();
    let mut out: Vec<&str> = Vec::with_capacity(words.len());
    let mut changed = false;
    let mut i = 0;
    while i < words.len() {
        let mut collapsed = false;
        for n in (1..=8).rev() {
            let unit = &norm[i..(i + n).min(words.len())];
            if i + n * 3 > words.len() || unit.iter().all(|w| w.is_empty()) || is_periodic(unit) {
                continue;
            }
            let mut reps = 1;
            while i + (reps + 1) * n <= words.len() && norm[i + reps * n..i + (reps + 1) * n] == norm[i..i + n] {
                reps += 1;
            }
            let keep = if n == 1 { 3 } else { 1 };
            if reps >= 3 && reps > keep {
                out.extend_from_slice(&words[i..i + n * keep]);
                i += reps * n;
                changed = true;
                collapsed = true;
                break;
            }
        }
        if !collapsed {
            out.push(words[i]);
            i += 1;
        }
    }
    (out.join(" "), changed)
}

/// "ha ha" is "ha" repeated: leave it to the shorter unit's rule.
fn is_periodic(unit: &[String]) -> bool {
    (1..unit.len()).any(|d| unit.len() % d == 0 && (d..unit.len()).all(|k| unit[k] == unit[k - d]))
}

#[cfg(test)]
mod tests {
    use super::{abort_trampoline, collapse_repeats, AbortCheck, Gens};
    use std::{
        ffi::c_void,
        sync::{atomic::{AtomicU64, Ordering}, Arc},
    };

    #[test]
    fn abort_check_only_fires_when_cancelled() {
        let all = Arc::new(AtomicU64::new(7));
        let interim = Arc::new(AtomicU64::new(3));
        let gens = Gens { all: all.clone(), interim: interim.clone(), all_start: 7, interim_start: 3 };
        let live = AbortCheck { gens: &gens, interim: true };
        let fin = AbortCheck { gens: &gens, interim: false };
        let call = |c: &AbortCheck| unsafe { abort_trampoline(c as *const AbortCheck as *mut c_void) };
        assert!(!call(&live) && !call(&fin));
        interim.fetch_add(1, Ordering::SeqCst);
        assert!(call(&live), "live text is cancelled");
        assert!(!call(&fin), "final text keeps going");
        all.fetch_add(1, Ordering::SeqCst);
        assert!(call(&fin), "stop cancels everything");
    }

    #[test]
    fn keeps_normal_text() {
        assert_eq!(collapse_repeats("no no no, I said no").0, "no no no, I said no");
        assert!(!collapse_repeats("hello there how are you").1);
    }

    #[test]
    fn collapses_loops() {
        assert_eq!(collapse_repeats("I'm going. I'm going. I'm going. I'm going.").0, "I'm going.");
        assert_eq!(collapse_repeats("ha ha ha ha ha ha").0, "ha ha ha");
        assert_eq!(collapse_repeats("okay so the the the the the end").0, "okay so the the the end");
    }
}
