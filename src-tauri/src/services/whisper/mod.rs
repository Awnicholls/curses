//! Local speech-to-text with whisper.cpp (via whisper-rs).
//!
//! The frontend splits the microphone into phrases and sends them as raw 16 kHz
//! mono f32 PCM: repeatedly while a phrase is spoken (live text) and once when
//! it ends (final text). Here each phrase is checked with Silero VAD, cleaned up
//! and transcribed (`engine.rs`). Models are English-only ggml files downloaded
//! on demand into the app data directory (`download.rs`).

mod download;
mod engine;

use std::{
    collections::HashSet,
    path::PathBuf,
    sync::{Arc, Mutex},
};

use serde::Serialize;
use tauri::{
    command,
    ipc::{InvokeBody, Request},
    plugin::{Builder, TauriPlugin},
    AppHandle, Manager, Runtime, State,
};

use engine::{Engine, TranscribeOptions, TranscribeResult, VAD_MODEL_FILE};

const MODEL_REPO: &str = "ggerganov/whisper.cpp";
const VAD_REPO: &str = "ggml-org/whisper-vad";

/// English-only models light enough for live transcription, fastest first.
/// q8_0 files are compressed with almost no loss in accuracy; q5_1 are smaller
/// still but lose a little more. (id, label, approximate download size in MB)
const MODELS: &[(&str, &str, u32)] = &[
    ("tiny.en-q8_0", "Tiny, compressed - fastest", 44),
    ("tiny.en", "Tiny", 78),
    ("base.en-q5_1", "Base, smallest download", 60),
    ("base.en-q8_0", "Base, compressed - recommended", 82),
    ("base.en", "Base", 148),
    ("small.en-q5_1", "Small, smaller download", 190),
    ("small.en-q8_0", "Small, compressed - most accurate", 264),
    ("small.en", "Small - most accurate, slowest", 488),
];

struct WhisperPlugin(Arc<Inner>);

struct Inner {
    engine: Engine,
    downloading: Mutex<HashSet<String>>,
}

impl Inner {
    fn model_path(&self, id: &str) -> Result<PathBuf, String> {
        if !MODELS.iter().any(|(m, _, _)| *m == id) {
            return Err(format!("Unknown model \"{id}\""));
        }
        Ok(self.engine.models_dir().join(format!("ggml-{id}.bin")))
    }

    fn start_download(&self, key: &str) -> Result<(), String> {
        if !self.downloading.lock().map_err(|e| e.to_string())?.insert(key.to_string()) {
            return Err("Already downloading".into());
        }
        Ok(())
    }

    fn end_download(&self, key: &str) {
        if let Ok(mut set) = self.downloading.lock() {
            set.remove(key);
        }
    }
}

#[derive(Serialize)]
struct ModelInfo {
    id: String,
    label: String,
    size_mb: u32,
    downloaded: bool,
}

#[command]
fn list_models(state: State<'_, WhisperPlugin>) -> Vec<ModelInfo> {
    MODELS
        .iter()
        .map(|(id, label, size_mb)| ModelInfo {
            id: id.to_string(),
            label: label.to_string(),
            size_mb: *size_mb,
            downloaded: state.0.engine.models_dir().join(format!("ggml-{id}.bin")).exists(),
        })
        .collect()
}

#[command]
async fn download_model<R: Runtime>(app: AppHandle<R>, state: State<'_, WhisperPlugin>, id: String) -> Result<(), String> {
    let inner = state.0.clone();
    let path = inner.model_path(&id)?;
    // the voice-activity model is tiny; fetch it alongside any model
    ensure_vad(app.clone(), inner.clone());
    if path.exists() {
        return Ok(());
    }
    inner.start_download(&id)?;
    let result = download::download(&app, MODEL_REPO, &format!("ggml-{id}.bin"), &path, Some(&id)).await;
    inner.end_download(&id);
    if let Err(e) = &result {
        log::error!("model {id} download failed: {e}");
    }
    result
}

/// Downloads the Silero VAD model in the background if it's missing. Failing is
/// fine: transcription works without it (just with less filtering).
fn ensure_vad<R: Runtime>(app: AppHandle<R>, inner: Arc<Inner>) {
    let path = inner.engine.vad_path();
    if path.exists() || inner.start_download(VAD_MODEL_FILE).is_err() {
        return;
    }
    tauri::async_runtime::spawn(async move {
        if let Err(e) = download::download(&app, VAD_REPO, VAD_MODEL_FILE, &path, None).await {
            log::warn!("voice detection model download failed (transcription works without it): {e}");
        }
        inner.end_download(VAD_MODEL_FILE);
    });
}

#[command]
fn delete_model(state: State<'_, WhisperPlugin>, id: String) -> Result<(), String> {
    let path = state.0.model_path(&id)?;
    state.0.engine.unload_if(&id);
    if path.exists() {
        std::fs::remove_file(path).map_err(|e| e.to_string())?;
    }
    Ok(())
}

/// Loads a model ahead of time so the first phrase isn't delayed by it.
#[command]
async fn load_model<R: Runtime>(app: AppHandle<R>, state: State<'_, WhisperPlugin>, id: String) -> Result<(), String> {
    let inner = state.0.clone();
    ensure_vad(app, inner.clone());
    let path = inner.model_path(&id)?;
    tauri::async_runtime::spawn_blocking(move || inner.engine.load(&id, &path))
        .await
        .map_err(|e| e.to_string())?
}

/// Frees the model's memory (used a while after speech-to-text stops).
#[command]
async fn unload_model(state: State<'_, WhisperPlugin>) -> Result<(), String> {
    let inner = state.0.clone();
    inner.engine.cancel_all();
    // waits for a running job to finish (it was just cancelled)
    tauri::async_runtime::spawn_blocking(move || inner.engine.unload())
        .await
        .map_err(|e| e.to_string())
}

/// Cancels running jobs: "interim" = live-text jobs only, anything else = all.
#[command]
fn cancel(state: State<'_, WhisperPlugin>, kind: String) {
    if kind == "interim" {
        state.0.engine.cancel_interim();
    } else {
        state.0.engine.cancel_all();
    }
}

/// Body layout: [u32 LE json length][json options][f32 LE samples, 16 kHz mono]
/// (raw bytes avoid serialising hundreds of thousands of floats as JSON)
fn parse_body(body: &InvokeBody) -> Result<(TranscribeOptions, Vec<f32>), String> {
    let owned: Vec<u8>;
    let bytes: &[u8] = match body {
        InvokeBody::Raw(bytes) => bytes,
        // fallback IPC sends typed arrays as a JSON number array
        InvokeBody::Json(serde_json::Value::Array(values)) => {
            owned = values.iter().map(|v| v.as_u64().unwrap_or(0) as u8).collect();
            &owned
        }
        _ => return Err("Invalid request body".into()),
    };
    if bytes.len() < 4 {
        return Err("Invalid request body".into());
    }
    let json_len = u32::from_le_bytes([bytes[0], bytes[1], bytes[2], bytes[3]]) as usize;
    let json_end = 4 + json_len;
    if bytes.len() < json_end {
        return Err("Invalid request body".into());
    }
    let options: TranscribeOptions = serde_json::from_slice(&bytes[4..json_end]).map_err(|e| e.to_string())?;
    let samples = bytes[json_end..]
        .chunks_exact(4)
        .map(|b| f32::from_le_bytes([b[0], b[1], b[2], b[3]]))
        .collect();
    Ok((options, samples))
}

#[command]
async fn transcribe(request: Request<'_>, state: State<'_, WhisperPlugin>) -> Result<TranscribeResult, String> {
    let (options, samples) = parse_body(request.body())?;
    if samples.is_empty() {
        return Ok(TranscribeResult::default());
    }
    let inner = state.0.clone();
    let model_path = inner.model_path(&options.model)?;
    // loading the model and inference are CPU heavy - keep them off the async runtime
    tauri::async_runtime::spawn_blocking(move || inner.engine.transcribe(options, &model_path, samples))
        .await
        .map_err(|e| e.to_string())?
}

pub fn init<R: Runtime>() -> TauriPlugin<R> {
    Builder::new("whisper")
        .invoke_handler(tauri::generate_handler![
            list_models,
            download_model,
            delete_model,
            load_model,
            unload_model,
            cancel,
            transcribe
        ])
        .setup(|app, _api| {
            // route whisper.cpp's console output into the (unused) log crate
            whisper_rs::install_logging_hooks();
            let models_dir = app
                .path()
                .app_data_dir()
                .map(|dir| dir.join("whisper-models"))
                .unwrap_or_else(|_| PathBuf::from("whisper-models"));
            app.manage(WhisperPlugin(Arc::new(Inner {
                engine: Engine::new(models_dir),
                downloading: Mutex::new(HashSet::new()),
            })));
            Ok(())
        })
        .build()
}
