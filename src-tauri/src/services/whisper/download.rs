//! Resumable, verified model downloads from Hugging Face.

use std::{path::Path, time::Duration};

use serde::Serialize;
use sha2::{Digest, Sha256};
use tauri::{AppHandle, Emitter, Runtime};
use tokio::io::AsyncWriteExt;

const CHUNK_TIMEOUT: Duration = Duration::from_secs(30);
const ATTEMPTS: u32 = 4;

#[derive(Serialize, Clone)]
struct DownloadProgress {
    id: String,
    downloaded: u64,
    total: u64,
}

/// Expected size and SHA-256 of a file, from the Hugging Face API.
struct Expected {
    size: Option<u64>,
    sha256: Option<String>,
}

async fn expected(client: &reqwest::Client, repo: &str, file: &str) -> Expected {
    let none = Expected { size: None, sha256: None };
    let url = format!("https://huggingface.co/api/models/{repo}/tree/main");
    let Ok(Ok(resp)) = tokio::time::timeout(Duration::from_secs(10), client.get(&url).send()).await else {
        return none;
    };
    let Ok(list) = resp.json::<serde_json::Value>().await else { return none };
    let Some(entry) = list.as_array().and_then(|l| l.iter().find(|e| e["path"].as_str() == Some(file))) else {
        return none;
    };
    let lfs = &entry["lfs"];
    Expected {
        // the top-level size of a pointer file is tiny, so only trust it when it's plausible
        size: lfs["size"].as_u64().or_else(|| entry["size"].as_u64().filter(|s| *s > 100_000)),
        sha256: lfs["oid"].as_str().filter(|s| s.len() == 64).map(|s| s.to_lowercase()),
    }
}

async fn sha256_file(path: &Path) -> Result<String, String> {
    let path = path.to_path_buf();
    tokio::task::spawn_blocking(move || -> Result<String, String> {
        use std::io::Read;
        let mut file = std::fs::File::open(&path).map_err(|e| e.to_string())?;
        let mut hasher = Sha256::new();
        let mut buf = vec![0u8; 1 << 20];
        loop {
            let n = file.read(&mut buf).map_err(|e| e.to_string())?;
            if n == 0 {
                break;
            }
            hasher.update(&buf[..n]);
        }
        Ok(hasher.finalize().iter().map(|b| format!("{b:02x}")).collect())
    })
    .await
    .map_err(|e| e.to_string())?
}

/// Downloads `repo/file` to `path`. Partial downloads are resumed, retried a
/// few times, and the result is checked against the expected size and hash
/// before it's moved into place (so a damaged file never looks complete).
/// `progress_id` is the id reported in `whisper-download` events (None = silent).
pub async fn download<R: Runtime>(app: &AppHandle<R>, repo: &str, file: &str, path: &Path, progress_id: Option<&str>) -> Result<(), String> {
    if let Some(dir) = path.parent() {
        tokio::fs::create_dir_all(dir).await.map_err(|e| e.to_string())?;
    }
    let client = reqwest::Client::builder()
        .connect_timeout(Duration::from_secs(15))
        .build()
        .map_err(|e| e.to_string())?;
    let expected = expected(&client, repo, file).await;
    let url = format!("https://huggingface.co/{repo}/resolve/main/{file}");
    log::info!(
        "downloading {file} (expected {} bytes, checksum {})",
        expected.size.map_or("?".into(), |s| s.to_string()),
        if expected.sha256.is_some() { "known" } else { "unknown" }
    );
    let tmp = path.with_extension("bin.part");

    let mut last_error = String::new();
    for attempt in 0..ATTEMPTS {
        if attempt > 0 {
            tokio::time::sleep(Duration::from_secs(2 * attempt as u64)).await;
        }
        match fetch(app, &client, &url, &tmp, expected.size, progress_id).await {
            Ok(()) => {
                last_error.clear();
                break;
            }
            Err(e) => {
                log::warn!("download of {file} failed (attempt {}/{ATTEMPTS}): {e}", attempt + 1);
                last_error = e
            }
        }
    }
    if !last_error.is_empty() {
        return Err(format!("Download failed: {last_error}"));
    }

    let size = tokio::fs::metadata(&tmp).await.map_err(|e| e.to_string())?.len();
    if expected.size.is_some_and(|s| s != size) {
        log::error!("download of {file} incomplete: got {size} bytes, expected {:?}", expected.size);
        let _ = tokio::fs::remove_file(&tmp).await;
        return Err("Download was incomplete, please try again".into());
    }
    if let Some(want) = &expected.sha256 {
        if &sha256_file(&tmp).await? != want {
            log::error!("download of {file} failed the checksum check");
            let _ = tokio::fs::remove_file(&tmp).await;
            return Err("Downloaded file was damaged, please try again".into());
        }
    }
    tokio::fs::rename(&tmp, path).await.map_err(|e| e.to_string())?;
    log::info!("downloaded {file} ({size} bytes)");
    Ok(())
}

async fn fetch<R: Runtime>(
    app: &AppHandle<R>,
    client: &reqwest::Client,
    url: &str,
    tmp: &Path,
    expected_size: Option<u64>,
    progress_id: Option<&str>,
) -> Result<(), String> {
    let mut have = tokio::fs::metadata(tmp).await.map(|m| m.len()).unwrap_or(0);
    if expected_size.is_some_and(|s| have == s) {
        return Ok(());
    }
    if expected_size.is_some_and(|s| have > s) {
        have = 0;
    }

    let mut request = client.get(url);
    if have > 0 {
        request = request.header(reqwest::header::RANGE, format!("bytes={have}-"));
    }
    let mut resp = request.send().await.map_err(|e| e.to_string())?;
    let status = resp.status();
    let resuming = status == reqwest::StatusCode::PARTIAL_CONTENT;
    if status == reqwest::StatusCode::RANGE_NOT_SATISFIABLE {
        // the partial file is unusable - start over on the next attempt
        let _ = tokio::fs::remove_file(tmp).await;
        return Err("could not resume".into());
    }
    if !status.is_success() {
        return Err(format!("HTTP {status}"));
    }
    if !resuming {
        have = 0;
    }
    let total = expected_size.unwrap_or_else(|| have + resp.content_length().unwrap_or(0));

    let mut file = tokio::fs::OpenOptions::new()
        .create(true)
        .write(true)
        .append(resuming)
        .truncate(!resuming)
        .open(tmp)
        .await
        .map_err(|e| e.to_string())?;
    let mut downloaded = have;
    let mut last_emit = 0u64;
    loop {
        let chunk = tokio::time::timeout(CHUNK_TIMEOUT, resp.chunk())
            .await
            .map_err(|_| "connection stalled".to_string())?
            .map_err(|e| e.to_string())?;
        let Some(chunk) = chunk else { break };
        file.write_all(&chunk).await.map_err(|e| e.to_string())?;
        downloaded += chunk.len() as u64;
        if let Some(id) = progress_id {
            if downloaded - last_emit > 1_000_000 || downloaded == total {
                last_emit = downloaded;
                app.emit("whisper-download", DownloadProgress { id: id.to_string(), downloaded, total }).ok();
            }
        }
    }
    file.flush().await.map_err(|e| e.to_string())?;
    if expected_size.is_some_and(|s| downloaded < s) {
        return Err("connection closed early".into());
    }
    Ok(())
}
