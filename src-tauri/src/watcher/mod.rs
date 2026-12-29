//! The backend of the watcher and the cutter: the commands that process a video with ffmpeg and manage its jobs.

pub mod cut;
mod ffmpeg;
mod jobs;

use std::path::Path;
use std::process::Stdio;
use tauri::State;
use tokio::time::{Duration, timeout};

use ffmpeg::{
    STALL_TIMEOUT, detect_video_codec, ffmpeg_args, ffmpeg_command, run_ffmpeg, usable_duration,
    video_duration,
};
pub use jobs::Jobs;
pub(crate) use jobs::kill_pid;

const CANCELLED: &str = "Cancelled";

/// What the watcher does to a video, named after its operation folder.
#[derive(Clone, Copy, Debug, PartialEq)]
enum Operation {
    RotateLeft,
    RotateRight,
    Fix,
}

impl Operation {
    /// The operation of the folder `name` (`rotate_left`, `rotate_right` or `fix`), as the frontend sends it.
    fn parse(name: &str) -> Result<Self, String> {
        match name {
            "rotate_left" => Ok(Self::RotateLeft),
            "rotate_right" => Ok(Self::RotateRight),
            "fix" => Ok(Self::Fix),
            _ => Err(format!("Unknown operation: {name}")),
        }
    }

    /// The folder name, which also prefixes the temporary output
    fn name(self) -> &'static str {
        match self {
            Self::RotateLeft => "rotate_left",
            Self::RotateRight => "rotate_right",
            Self::Fix => "fix",
        }
    }
}

/// Windows: keeps console programs (ffmpeg, ffprobe, taskkill) from opening a console window each time they
/// run, as the app itself has no console (`windows_subsystem = "windows"`).
#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

#[tauri::command]
pub async fn check_ffmpeg() -> Result<(), String> {
    ffmpeg_command()
        .arg("-version")
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status()
        .await
        .map_err(|_| "ffmpeg is not installed or not found in PATH".to_string())?;
    Ok(())
}

#[tauri::command]
pub async fn new_video_job(jobs: State<'_, Jobs>) -> Result<u64, String> {
    Ok(jobs.allocate())
}

/// Waits until no job is active any more; false if that takes longer than `limit`.
async fn wait_until_idle(jobs: &Jobs, limit: Duration) -> bool {
    timeout(limit, async {
        while !jobs.is_idle() {
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
    })
    .await
    .is_ok()
}

/// How long `cancel_all_videos` waits for the cancelled jobs to clean up.
const CANCEL_ALL_LIMIT: Duration = Duration::from_secs(10);

/// Cancels the jobs of a previous page (a reload, or a module swapped during development) and waits until they
/// have cleaned up: a cancelled job deletes its temporary output, which must not hit the next job's file of the
/// same name. The window has one watcher, so a job still running when a new one starts has nobody to report to.
#[tauri::command]
pub async fn cancel_all_videos(jobs: State<'_, Jobs>) -> Result<(), String> {
    jobs.cancel_all();
    if wait_until_idle(&jobs, CANCEL_ALL_LIMIT).await {
        Ok(())
    } else {
        Err("Video jobs of the previous page did not stop".to_string())
    }
}

#[tauri::command]
pub async fn cancel_video(job_id: u64, jobs: State<'_, Jobs>) -> Result<(), String> {
    jobs.cancel(job_id);
    Ok(())
}

#[tauri::command]
pub async fn get_video_duration(path: String) -> Result<f64, String> {
    video_duration(&path).await
}

/// Moves the finished `tmp_output` into `output_dir` under `filename`, or `stem (n).ext` when that name is taken.
///
/// The name is picked only now, after ffmpeg ran, and the move never replaces a file: a hard link fails when
/// the target exists (unlike rename, which overwrites), so a file the user put into `output_dir` meanwhile stays.
async fn move_to_output(
    tmp_output: &Path,
    output_dir: &Path,
    filename: &str,
) -> std::io::Result<std::path::PathBuf> {
    let name = Path::new(filename);
    let stem = name.file_stem().unwrap_or_default().to_string_lossy();
    let ext = name
        .extension()
        .map(|e| format!(".{}", e.to_string_lossy()))
        .unwrap_or_default();

    let mut counter = 0u32;
    loop {
        let target = if counter == 0 {
            output_dir.join(filename)
        } else {
            output_dir.join(format!("{stem} ({counter}){ext}"))
        };
        counter += 1;
        match tokio::fs::hard_link(tmp_output, &target).await {
            Ok(()) => {
                // a leftover is removed with the app's tmp folder later
                let _ = tokio::fs::remove_file(tmp_output).await;
                return Ok(target);
            }
            Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => {}
            // file systems without hard links: check, then rename
            Err(_) => {
                if !tokio::fs::try_exists(&target).await? {
                    tokio::fs::rename(tmp_output, &target).await?;
                    return Ok(target);
                }
            }
        }
    }
}

#[tauri::command]
pub async fn process_video(
    job_id: u64,
    input: String,
    operation: String,
    tmp_dir: String,
    output_dir: String,
    on_progress: tauri::ipc::Channel<serde_json::Value>,
    jobs: State<'_, Jobs>,
) -> Result<serde_json::Value, String> {
    let report = |processed: f64, total: Option<f64>| {
        // the page may be gone (reload): the job goes on regardless
        let _ = on_progress.send(serde_json::json!({ "processed": processed, "total": total }));
    };
    let result = process_video_job(
        job_id,
        &input,
        &operation,
        &tmp_dir,
        &output_dir,
        &jobs,
        &report,
    )
    .await;
    jobs.finish(job_id);
    result.map(|input| input.to_json())
}

async fn process_video_job(
    job_id: u64,
    input: &str,
    operation: &str,
    tmp_dir: &str,
    output_dir: &str,
    jobs: &Jobs,
    report: &(dyn Fn(f64, Option<f64>) + Send + Sync),
) -> Result<InputAfterRun, String> {
    if jobs.is_cancelled(job_id) {
        return Err(CANCELLED.to_string());
    }
    let operation = Operation::parse(operation)?;

    let filename = Path::new(input)
        .file_name()
        .ok_or_else(|| "Invalid input path".to_string())?
        .to_string_lossy()
        .to_string();

    let tmp_output = format!("{}/{}_{}", tmp_dir, operation.name(), filename);

    let codec = if operation != Operation::Fix {
        detect_video_codec(input).await.unwrap_or_default()
    } else {
        String::new()
    };
    let input_id = input_id(input)
        .await
        .map_err(|e| format!("Cannot read input: {}", e))?;
    let mut cmd = ffmpeg_command();
    cmd.args(ffmpeg_args(input, operation, &codec));

    let total = usable_duration(video_duration(input).await);
    let on_progress = |processed: f64| report(processed, total);
    let result = run_ffmpeg(cmd, &tmp_output, jobs, job_id, STALL_TIMEOUT, &on_progress).await;
    // A cancel that came in while ffmpeg ran (or just as it finished) wins: keep the input untouched.
    if jobs.is_cancelled(job_id) {
        let _ = tokio::fs::remove_file(&tmp_output).await;
        return Err(CANCELLED.to_string());
    }
    result?;

    let output_path = move_to_output(Path::new(&tmp_output), Path::new(output_dir), &filename)
        .await
        .map_err(|e| format!("Failed to move output: {}", e))?;

    let output_meta = tokio::fs::metadata(&output_path)
        .await
        .map_err(|e| format!("Output verification failed: {}", e))?;
    if output_meta.len() == 0 {
        return Err("Output file is empty after processing, input not deleted".to_string());
    }

    Ok(remove_input(input, &input_id).await)
}

/// What became of the input once its output was written.
#[derive(Debug, PartialEq)]
enum InputAfterRun {
    Deleted,
    /// Replaced or changed while ffmpeg read it: kept, as it was never processed
    Changed,
    /// Could not be deleted, for this reason
    NotDeleted(String),
}

impl InputAfterRun {
    /// The result of `process_video`: a warning for the log, and whether the file is to be queued again.
    fn to_json(&self) -> serde_json::Value {
        let (warning, requeue) = match self {
            Self::Deleted => (None, false),
            Self::Changed => (
                Some("Input changed during processing, not deleted".to_string()),
                true,
            ),
            Self::NotDeleted(reason) => {
                (Some(format!("Input could not be deleted: {reason}")), false)
            }
        };
        serde_json::json!({ "warning": warning, "requeue": requeue })
    }
}

/// What identifies the input file that ffmpeg read, to notice it being replaced or changed meanwhile.
#[derive(Debug, PartialEq)]
struct InputId {
    len: u64,
    modified: Option<std::time::SystemTime>,
    #[cfg(unix)]
    dev_ino: (u64, u64),
    /// Volume serial number and file index, the Windows counterpart of device and inode. Size and mtime alone
    /// are not enough there: a replacement of the same size can get the same mtime (coarse timer ticks).
    #[cfg(windows)]
    volume_file: (u32, u64),
}

async fn input_id(path: &str) -> std::io::Result<InputId> {
    let meta = tokio::fs::metadata(path).await?;
    Ok(InputId {
        len: meta.len(),
        modified: meta.modified().ok(),
        #[cfg(unix)]
        dev_ino: {
            use std::os::unix::fs::MetadataExt;
            (meta.dev(), meta.ino())
        },
        #[cfg(windows)]
        volume_file: windows_file_id(path)?,
    })
}

#[cfg(windows)]
fn windows_file_id(path: &str) -> std::io::Result<(u32, u64)> {
    use std::os::windows::io::AsRawHandle;
    use windows_sys::Win32::Storage::FileSystem::{
        BY_HANDLE_FILE_INFORMATION, GetFileInformationByHandle,
    };
    let file = std::fs::File::open(path)?;
    // SAFETY: the handle is open for the call, and an all-zero BY_HANDLE_FILE_INFORMATION is a valid value
    let mut info: BY_HANDLE_FILE_INFORMATION = unsafe { std::mem::zeroed() };
    if unsafe { GetFileInformationByHandle(file.as_raw_handle(), &mut info) } == 0 {
        return Err(std::io::Error::last_os_error());
    }
    let index = (u64::from(info.nFileIndexHigh) << 32) | u64::from(info.nFileIndexLow);
    Ok((info.dwVolumeSerialNumber, index))
}

/// Deletes the processed input, unless it is no longer the file ffmpeg read (replaced or still being written):
/// that one was never processed.
async fn remove_input(input: &str, before: &InputId) -> InputAfterRun {
    match input_id(input).await {
        Ok(now) if now == *before => {}
        Ok(_) => return InputAfterRun::Changed,
        Err(e) => return InputAfterRun::NotDeleted(e.to_string()),
    }
    match tokio::fs::remove_file(input).await {
        Ok(()) => InputAfterRun::Deleted,
        Err(e) => InputAfterRun::NotDeleted(e.to_string()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn operation_reads_the_folder_names_and_rejects_others() {
        for operation in [
            Operation::RotateLeft,
            Operation::RotateRight,
            Operation::Fix,
        ] {
            assert_eq!(Operation::parse(operation.name()), Ok(operation));
        }
        assert_eq!(
            Operation::parse("explode"),
            Err("Unknown operation: explode".to_string())
        );
    }

    #[test]
    fn wait_until_idle_returns_once_the_cancelled_jobs_finished() {
        let runtime = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap();
        let jobs = std::sync::Arc::new(Jobs::default());
        let job = jobs.allocate();
        let finisher = {
            let jobs = jobs.clone();
            std::thread::spawn(move || {
                std::thread::sleep(std::time::Duration::from_millis(200));
                jobs.finish(job);
            })
        };
        assert!(runtime.block_on(wait_until_idle(&jobs, Duration::from_secs(5))));
        finisher.join().unwrap();
        assert!(jobs.is_idle());
    }

    #[test]
    fn wait_until_idle_gives_up_after_the_limit() {
        let runtime = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap();
        let jobs = Jobs::default();
        jobs.allocate(); // never finishes
        assert!(!runtime.block_on(wait_until_idle(&jobs, Duration::from_millis(200))));
    }

    #[test]
    fn process_video_job_stops_before_work_when_cancelled() {
        let runtime = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap();
        let jobs = Jobs::default();
        let job = jobs.allocate();
        jobs.cancel(job);
        // a non-existent input would otherwise fail differently (in ffprobe/ffmpeg)
        let result = runtime.block_on(process_video_job(
            job,
            "/definitely/missing/clip.mp4",
            "rotate_left",
            "/definitely/missing/tmp",
            "/definitely/missing/output",
            &jobs,
            &|_, _| {},
        ));
        assert_eq!(result, Err(CANCELLED.to_string()));
    }

    #[test]
    fn tells_the_frontend_what_became_of_the_input() {
        use serde_json::json;
        assert_eq!(
            InputAfterRun::Deleted.to_json(),
            json!({ "warning": null, "requeue": false })
        );
        assert_eq!(
            InputAfterRun::Changed.to_json(),
            json!({ "warning": "Input changed during processing, not deleted", "requeue": true })
        );
        assert_eq!(
            InputAfterRun::NotDeleted("Permission denied".into()).to_json(),
            json!({ "warning": "Input could not be deleted: Permission denied", "requeue": false })
        );
    }

    #[test]
    fn remove_input_keeps_a_file_that_was_replaced_or_changed_during_processing() {
        let runtime = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap();
        let dir = std::env::temp_dir().join(format!("fm-input-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let input = dir.join("clip.mp4");
        let input_str = input.to_str().unwrap();
        runtime.block_on(async {
            // replaced: the user copied a new clip.mp4 (same size) over it while ffmpeg ran
            std::fs::write(&input, b"old clip").unwrap();
            let before = input_id(input_str).await.unwrap();
            let new = dir.join("new.mp4");
            std::fs::write(&new, b"new clip").unwrap();
            std::fs::rename(&new, &input).unwrap();
            let outcome = remove_input(input_str, &before).await;
            assert_eq!(std::fs::read(&input).unwrap(), b"new clip");
            assert_eq!(outcome, InputAfterRun::Changed);

            // changed in place (same file, more data appended)
            let before = input_id(input_str).await.unwrap();
            std::fs::OpenOptions::new()
                .append(true)
                .open(&input)
                .and_then(|mut f| std::io::Write::write_all(&mut f, b" more"))
                .unwrap();
            assert_eq!(
                remove_input(input_str, &before).await,
                InputAfterRun::Changed
            );
            assert!(input.exists());

            // unchanged: deleted
            let before = input_id(input_str).await.unwrap();
            assert_eq!(
                remove_input(input_str, &before).await,
                InputAfterRun::Deleted
            );
            assert!(!input.exists());
        });
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn move_to_output_never_replaces_a_file_that_appeared_meanwhile() {
        let runtime = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap();
        let dir = std::env::temp_dir().join(format!("fm-output-{}", std::process::id()));
        let (tmp_dir, output_dir) = (dir.join(".fm-tmp"), dir.join("output"));
        std::fs::create_dir_all(&tmp_dir).unwrap();
        std::fs::create_dir_all(&output_dir).unwrap();
        let tmp_output = tmp_dir.join("fix_clip.mp4");
        std::fs::write(&tmp_output, b"processed").unwrap();
        // copied into output/ by the user while ffmpeg was running
        std::fs::write(output_dir.join("clip.mp4"), b"user file").unwrap();

        let result = runtime.block_on(move_to_output(&tmp_output, &output_dir, "clip.mp4"));
        let user_file = std::fs::read(output_dir.join("clip.mp4"));
        let moved = std::fs::read(output_dir.join("clip (1).mp4"));
        let tmp_left = tmp_output.exists();
        let _ = std::fs::remove_dir_all(&dir);

        assert_eq!(user_file.unwrap(), b"user file");
        assert_eq!(result.unwrap(), output_dir.join("clip (1).mp4"));
        assert_eq!(moved.unwrap(), b"processed");
        assert!(!tmp_left);
    }
}
