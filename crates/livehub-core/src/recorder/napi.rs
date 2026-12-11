//! napi surface for the recording engine plus crash recovery.

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};

use napi_derive::napi;

use crate::recorder::session::{ensure_output_dir, stream_into, RecordOptions, RecordingEngine};

// ---------------------------------------------------------------------------
// napi objects
// ---------------------------------------------------------------------------

#[napi(object)]
pub struct RecordOptionsJs {
    pub id: String,
    pub url: String,
    pub fallback_url: Option<String>,
    pub referer: String,
    pub user_agent: String,
    pub cookie: Option<String>,
    pub output_dir: String,
    pub file_name: String,
}

#[napi(object)]
pub struct RecordingResultJs {
    pub file_path: String,
    pub duration_ms: i64,
    pub bytes: i64,
    pub interrupted: bool,
    pub codec: String,
}

#[napi(object)]
pub struct RecordingStatusJs {
    pub state: String,
    pub duration_ms: i64,
    pub bytes: i64,
    pub last_error: Option<String>,
}

#[napi(object)]
pub struct PendingRecordingJs {
    pub file_path: String,
    pub size_bytes: i64,
}

// ---------------------------------------------------------------------------
// Live session registry
// ---------------------------------------------------------------------------

struct LiveRecording {
    cancel: Arc<AtomicBool>,
    /// Set once the writer task has produced a final result.
    /// Stored as plain fields so the value can be moved out without cloning
    /// (napi objects are not Clone).
    result: Arc<Mutex<RecordingOutcomeSlot>>,
    state: Arc<Mutex<(String, i64, i64, Option<String>)>>, // state, duration, bytes, last_error
}

#[derive(Default)]
struct RecordingOutcomeSlot {
    done: bool,
    file_path: String,
    duration_ms: i64,
    bytes: i64,
    interrupted: bool,
    codec: String,
    error: Option<String>,
}

impl RecordingOutcomeSlot {
    fn take(&mut self) -> Option<Result<RecordingResultJs, String>> {
        if !self.done {
            return None;
        }
        if let Some(err) = self.error.take() {
            return Some(Err(err));
        }
        Some(Ok(RecordingResultJs {
            file_path: std::mem::take(&mut self.file_path),
            duration_ms: self.duration_ms,
            bytes: self.bytes,
            interrupted: self.interrupted,
            codec: std::mem::take(&mut self.codec),
        }))
    }
}

fn registry() -> &'static Mutex<HashMap<String, LiveRecording>> {
    static REG: std::sync::OnceLock<Mutex<HashMap<String, LiveRecording>>> =
        std::sync::OnceLock::new();
    REG.get_or_init(|| Mutex::new(HashMap::new()))
}

fn to_result_js(r: crate::recorder::session::RecordingResult) -> RecordingResultJs {
    RecordingResultJs {
        file_path: r.file_path,
        duration_ms: r.duration_ms,
        bytes: r.bytes as i64,
        interrupted: r.interrupted,
        codec: r.codec,
    }
}

fn to_opts(js: &RecordOptionsJs) -> RecordOptions {
    RecordOptions {
        id: js.id.clone(),
        url: js.url.clone(),
        fallback_url: js.fallback_url.clone(),
        referer: js.referer.clone(),
        user_agent: js.user_agent.clone(),
        cookie: js.cookie.clone(),
        output_dir: js.output_dir.clone(),
        file_name: js.file_name.clone(),
    }
}

/// Starts recording. Returns immediately; the stream is pulled on a tokio task.
#[napi]
pub async fn start_recording(opts: RecordOptionsJs) -> napi::Result<()> {
    let session_opts = to_opts(&opts);
    let id = opts.id.clone();

    {
        let reg = registry().lock().unwrap();
        if reg.contains_key(&id) {
            return Err(napi::Error::from_reason(format!(
                "recording {} is already active",
                id
            )));
        }
    }

    // Fail fast when the output directory is unusable, so callers get a clear
    // error instead of a recording that dies later.
    if let Err(e) = ensure_output_dir(&session_opts) {
        return Err(napi::Error::from_reason(format!(
            "cannot create output directory {}: {}",
            session_opts.output_dir, e
        )));
    }

    let cancel = Arc::new(AtomicBool::new(false));
    let result_slot: Arc<Mutex<RecordingOutcomeSlot>> =
        Arc::new(Mutex::new(RecordingOutcomeSlot::default()));
    let state_slot = Arc::new(Mutex::new((
        "recording".to_string(),
        0i64,
        0i64,
        None::<String>,
    )));

    {
        let mut reg = registry().lock().unwrap();
        reg.insert(
            id.clone(),
            LiveRecording {
                cancel: cancel.clone(),
                result: result_slot.clone(),
                state: state_slot.clone(),
            },
        );
    }

    tokio::spawn(async move {
        // A panic anywhere below would otherwise leave the slot "done: false"
        // forever: await_recording_finalized would never resolve and the pane
        // could never record again. This guard marks the task finished on every
        // exit path, including unwinding.
        let _done_guard = DoneGuard {
            slot: result_slot.clone(),
            state: state_slot.clone(),
        };

        let mut engine = RecordingEngine::new(&session_opts);
        let stream_outcome = stream_into(&mut engine, &session_opts, &cancel).await;

        let outcome: Result<RecordingResultJs, String> = match stream_outcome {
            Ok(cancelled) => match engine.finish() {
                Ok(mut r) => {
                    r.interrupted = !cancelled;
                    Ok(to_result_js(r))
                }
                Err(e) => Err(format!("finishing recording failed: {}", e)),
            },
            Err(e) => {
                // Stream could not be established at all. Still try to finish so
                // whatever reached the file stays playable.
                match engine.finish() {
                    Ok(mut r) => {
                        r.interrupted = true;
                        Ok(to_result_js(r))
                    }
                    Err(_) => Err(format!("stream failed: {}", e)),
                }
            }
        };

        {
            let mut st = state_slot.lock().unwrap();
            match &outcome {
                Ok(r) => {
                    st.0 = "stopped".to_string();
                    st.1 = r.duration_ms;
                    st.2 = r.bytes;
                }
                Err(msg) => {
                    st.0 = "failed".to_string();
                    st.3 = Some(msg.clone());
                }
            }
        }

        let mut slot = result_slot.lock().unwrap();
        slot.done = true;
        match outcome {
            Ok(r) => {
                slot.file_path = r.file_path;
                slot.duration_ms = r.duration_ms;
                slot.bytes = r.bytes;
                slot.interrupted = r.interrupted;
                slot.codec = r.codec;
            }
            Err(msg) => slot.error = Some(msg),
        }
    });

    Ok(())
}

/// Marks a recording finished even when the task exits abnormally.
///
/// The normal path sets `done` itself; this guard only fills in when the task
/// panicked or returned early, so the entry can never stay "recording" forever.
struct DoneGuard {
    slot: Arc<Mutex<RecordingOutcomeSlot>>,
    state: Arc<Mutex<(String, i64, i64, Option<String>)>>,
}

impl Drop for DoneGuard {
    fn drop(&mut self) {
        if let Ok(mut slot) = self.slot.lock() {
            if !slot.done {
                slot.done = true;
                if slot.error.is_none() {
                    slot.error = Some("录制任务异常退出".to_string());
                }
            }
        }
        if let Ok(mut st) = self.state.lock() {
            if st.0 == "recording" {
                st.0 = "failed".to_string();
                if st.3.is_none() {
                    st.3 = Some("录制任务异常退出".to_string());
                }
            }
        }
    }
}

/// Signals a recording to stop. Returns immediately.
#[napi]
pub fn stop_recording(id: String) -> napi::Result<()> {
    let reg = registry().lock().unwrap();
    match reg.get(&id) {
        Some(rec) => {
            rec.cancel.store(true, Ordering::Relaxed);
            Ok(())
        }
        None => Err(napi::Error::from_reason(format!(
            "no active recording for id {}",
            id
        ))),
    }
}

/// Waits for a recording to finalize, up to `timeout_ms` (default 10s).
#[napi]
pub async fn await_recording_finalized(
    id: String,
    timeout_ms: Option<i64>,
) -> napi::Result<Option<RecordingResultJs>> {
    let deadline =
        std::time::Instant::now() + std::time::Duration::from_millis(timeout_ms.unwrap_or(10_000).max(0) as u64);

    loop {
        {
            let reg = registry().lock().unwrap();
            let Some(rec) = reg.get(&id) else {
                return Ok(None);
            };
            let taken = rec.result.lock().unwrap().take();
            if let Some(outcome) = taken {
                drop(reg);
                registry().lock().unwrap().remove(&id);
                return match outcome {
                    Ok(r) => Ok(Some(r)),
                    Err(msg) => Err(napi::Error::from_reason(msg)),
                };
            }
        }

        if std::time::Instant::now() >= deadline {
            return Ok(None);
        }
        tokio::time::sleep(std::time::Duration::from_millis(50)).await;
    }
}

#[napi]
pub fn is_recording_active(id: String) -> bool {
    registry().lock().unwrap().contains_key(&id)
}

#[napi]
pub fn get_recording_status(id: String) -> Option<RecordingStatusJs> {
    let reg = registry().lock().unwrap();
    reg.get(&id).map(|rec| {
        let st = rec.state.lock().unwrap();
        RecordingStatusJs {
            state: st.0.clone(),
            duration_ms: st.1,
            bytes: st.2,
            last_error: st.3.clone(),
        }
    })
}

/// Promotes leftover `*__rec.part` files to their final name.
///
/// Only files carrying `__rec.part` are touched, so other programs' `.part`
/// files in the same directory are left alone. An existing final file is never
/// overwritten.
#[napi]
pub fn recover_pending_recordings(dir: String) -> Vec<PendingRecordingJs> {
    recover_pending_sync(&dir)
}

pub fn recover_pending_sync(dir: &str) -> Vec<PendingRecordingJs> {
    let mut found = Vec::new();
    let Ok(entries) = std::fs::read_dir(Path::new(dir)) else {
        return found;
    };

    for entry in entries.flatten() {
        let path = entry.path();
        let Some(name) = path.file_name().and_then(|n| n.to_str()) else {
            continue;
        };
        let Some(stem) = name.strip_suffix(crate::recorder::session::PART_MARKER) else {
            continue;
        };
        let final_name = format!("{}.mp4", stem);
        let final_path: PathBuf = Path::new(dir).join(&final_name);
        if final_path.exists() {
            continue; // never clobber a finished recording
        }
        let size = entry.metadata().map(|m| m.len() as i64).unwrap_or(0);
        if std::fs::rename(&path, &final_path).is_err() {
            continue;
        }
        found.push(PendingRecordingJs {
            file_path: final_path.to_string_lossy().to_string(),
            size_bytes: size,
        });
    }
    found
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tmp_dir(tag: &str) -> PathBuf {
        // Unique per test run: leftover state from an earlier run can never make
        // a later one pass or fail for the wrong reason. Runs are cleaned up by
        // the developer/CI, not by deleting inside the tests.
        let d = std::env::temp_dir().join(format!(
            "livehub-test-napi-{}-{}",
            tag,
            std::process::id()
        ));
        std::fs::create_dir_all(&d).unwrap();
        d
    }

    #[test]
    fn recover_promotes_part_files_with_marker() {
        let dir = tmp_dir("a");
        let part = dir.join("douyu_x_20261210_100012__rec.part");
        std::fs::write(&part, b"fake").unwrap();

        let found = recover_pending_sync(dir.to_str().unwrap());
        assert_eq!(found.len(), 1);
        assert!(found[0].file_path.ends_with("douyu_x_20261210_100012.mp4"));
        assert!(dir.join("douyu_x_20261210_100012.mp4").exists());
        assert!(!part.exists());
    }

    #[test]
    fn recover_ignores_part_files_without_marker() {
        let dir = tmp_dir("d");
        std::fs::write(dir.join("other-program.mp4.part"), b"x").unwrap();
        assert!(recover_pending_sync(dir.to_str().unwrap()).is_empty());
        assert!(dir.join("other-program.mp4.part").exists());
    }

    #[test]
    fn recover_skips_targets_that_already_exist() {
        let dir = tmp_dir("b");
        std::fs::write(dir.join("b.mp4"), b"real").unwrap();
        std::fs::write(dir.join("b__rec.part"), b"stale").unwrap();

        recover_pending_sync(dir.to_str().unwrap());
        assert_eq!(std::fs::read(dir.join("b.mp4")).unwrap(), b"real");
    }

    #[test]
    fn recover_ignores_non_part_files() {
        let dir = tmp_dir("c");
        std::fs::write(dir.join("c.mp4"), b"done").unwrap();
        assert!(recover_pending_sync(dir.to_str().unwrap()).is_empty());
    }

    #[test]
    fn recover_on_missing_dir_returns_empty() {
        assert!(recover_pending_sync("/definitely/not/a/real/dir/here").is_empty());
    }
}
