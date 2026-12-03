//! App log file: `<app log dir>/curses.log` (rotated to `curses.old.log` at 5 MB).
//!
//! Everything goes here: the frontend's warnings/errors and service events
//! (`plugin:logger|write`), Rust `log` macros, whisper.cpp's own messages (via
//! whisper-rs' log backend) and panics. Users can open the folder from the app
//! and send the file when something goes wrong during a stream.

use std::{
    fs::{self, OpenOptions},
    io::Write,
    path::PathBuf,
    sync::{Mutex, OnceLock},
    time::{SystemTime, UNIX_EPOCH},
};

use tauri::{
    command,
    plugin::{Builder, TauriPlugin},
    Manager, Runtime,
};

const MAX_LOG_BYTES: u64 = 5 * 1024 * 1024;
const MAX_MESSAGE_CHARS: usize = 4000;

static LOG_PATH: OnceLock<PathBuf> = OnceLock::new();
static WRITE_LOCK: Mutex<()> = Mutex::new(());

/// Appends one line to the log file (and stderr in debug builds).
pub fn write_line(level: &str, source: &str, message: &str) {
    let mut message = message.trim_end().replace('\n', "\n    ");
    if message.len() > MAX_MESSAGE_CHARS {
        let mut cut = MAX_MESSAGE_CHARS;
        while !message.is_char_boundary(cut) {
            cut -= 1;
        }
        message.truncate(cut);
        message.push_str(" ...");
    }
    let line = format!("{} {:<5} [{}] {}\n", timestamp(), level.to_uppercase(), source, message);
    if cfg!(debug_assertions) {
        eprint!("{line}");
    }
    let Some(path) = LOG_PATH.get() else { return };
    let _guard = WRITE_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    if fs::metadata(path).map(|m| m.len() > MAX_LOG_BYTES).unwrap_or(false) {
        let _ = fs::rename(path, path.with_file_name("curses.old.log"));
    }
    if let Ok(mut file) = OpenOptions::new().create(true).append(true).open(path) {
        let _ = file.write_all(line.as_bytes());
    }
}

/// UTC time as `YYYY-MM-DD HH:MM:SS.mmm` (no date crate needed).
fn timestamp() -> String {
    let now = SystemTime::now().duration_since(UNIX_EPOCH).unwrap_or_default();
    let secs = now.as_secs() as i64;
    let (days, rem) = (secs.div_euclid(86_400), secs.rem_euclid(86_400));
    // days since 1970-01-01 -> civil date (Howard Hinnant's algorithm)
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1_460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let day = doy - (153 * mp + 2) / 5 + 1;
    let month = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = yoe + era * 400 + i64::from(month <= 2);
    format!(
        "{year:04}-{month:02}-{day:02} {:02}:{:02}:{:02}.{:03}",
        rem / 3600,
        rem % 3600 / 60,
        rem % 60,
        now.subsec_millis()
    )
}

/// Sends the `log` crate (our Rust code and whisper.cpp) to the log file.
struct FileLogger;

impl log::Log for FileLogger {
    fn enabled(&self, metadata: &log::Metadata) -> bool {
        // whisper.cpp prints a lot of model details at info level on every load;
        // keep its warnings and errors only
        let noisy = metadata.target().starts_with("whisper_rs") && metadata.level() > log::Level::Warn;
        metadata.level() <= log::Level::Info && !noisy
    }

    fn log(&self, record: &log::Record) {
        if !self.enabled(record.metadata()) {
            return;
        }
        let message = record.args().to_string();
        // whisper.cpp reports a cancelled job (live text that's no longer needed)
        // as "failed to encode/decode". Real failures are logged by engine.rs
        // with the reason, so these lines are only noise.
        if record.target().starts_with("whisper_rs") && (message.contains("failed to encode") || message.contains("failed to decode")) {
            return;
        }
        let source = record.target().split("::").last().unwrap_or("rust");
        write_line(record.level().as_str(), source, &message);
    }

    fn flush(&self) {}
}

static LOGGER: FileLogger = FileLogger;

#[command]
fn write(level: String, source: String, message: String) {
    write_line(&level, &source, &message);
}

#[command]
fn log_path() -> Option<String> {
    LOG_PATH.get().map(|p| p.to_string_lossy().into_owned())
}

/// Opens the folder holding the log file in Finder / Explorer.
#[command]
fn open_folder() -> Result<(), String> {
    let dir = LOG_PATH.get().and_then(|p| p.parent()).ok_or("No log folder")?;
    let program = if cfg!(target_os = "windows") {
        "explorer"
    } else if cfg!(target_os = "macos") {
        "open"
    } else {
        "xdg-open"
    };
    std::process::Command::new(program).arg(dir).spawn().map_err(|e| e.to_string())?;
    Ok(())
}

pub fn init<R: Runtime>() -> TauriPlugin<R> {
    Builder::new("logger")
        .invoke_handler(tauri::generate_handler![write, log_path, open_folder])
        .setup(|app, _api| {
            if let Ok(dir) = app.path().app_log_dir() {
                if fs::create_dir_all(&dir).is_ok() {
                    let _ = LOG_PATH.set(dir.join("curses.log"));
                }
            }
            if log::set_logger(&LOGGER).is_ok() {
                log::set_max_level(log::LevelFilter::Info);
            }
            // panics end up in the log too (then the default handler runs)
            let default_hook = std::panic::take_hook();
            std::panic::set_hook(Box::new(move |info| {
                write_line("error", "panic", &info.to_string());
                default_hook(info);
            }));
            write_line(
                "info",
                "app",
                &format!(
                    "Curses {} starting ({} {})",
                    app.package_info().version,
                    std::env::consts::OS,
                    std::env::consts::ARCH
                ),
            );
            Ok(())
        })
        .build()
}
