use std::collections::{HashMap, HashSet};
use std::path::Path;
use std::process::Stdio;
use std::sync::Mutex;
use tauri::State;
use tokio::io::{AsyncBufReadExt, AsyncReadExt, BufReader};
use tokio::process::Command;
use tokio::time::{Duration, timeout};

const CANCELLED: &str = "Cancelled";

/// Running and cancelled video jobs. The frontend gets a job id from `new_video_job` for each `process_video`
/// call. Ids are unique while the app runs, also across reloads of the webview, which restart the frontend.
///
/// Cancelling is remembered per job from the moment its id is handed out, so a cancel that arrives before
/// `process_video` or ffmpeg starts (e.g. while ffprobe still runs) is not lost: the job then stops before
/// spawning ffmpeg or deleting its input. A cancel for a finished job is ignored.
#[derive(Default)]
pub struct Jobs {
    inner: Mutex<JobsInner>,
    /// Where the running ffmpeg processes are recorded, see `ffmpeg_pids`; set once at startup
    pid_records: std::sync::OnceLock<crate::ffmpeg_pids::PidRecords>,
}

#[derive(Default)]
struct JobsInner {
    next_id: u64,
    /// Ids handed out and not yet finished; only these can be cancelled
    active: HashSet<u64>,
    running: HashMap<u64, u32>,
    cancelled: HashSet<u64>,
}

impl Jobs {
    fn lock(&self) -> std::sync::MutexGuard<'_, JobsInner> {
        self.inner.lock().unwrap_or_else(|e| e.into_inner())
    }

    pub fn set_pid_records(&self, records: crate::ffmpeg_pids::PidRecords) {
        let _ = self.pid_records.set(records);
    }

    fn record_pid(&self, pid: u32) {
        if let Some(records) = self.pid_records.get() {
            records.record(pid);
        }
    }

    fn forget_pid(&self, pid: Option<u32>) {
        if let (Some(records), Some(pid)) = (self.pid_records.get(), pid) {
            records.forget(pid);
        }
    }

    /// A new job id, never handed out before while the app runs.
    fn allocate(&self) -> u64 {
        let mut inner = self.lock();
        inner.next_id += 1;
        let job = inner.next_id;
        inner.active.insert(job);
        job
    }

    fn cancel(&self, job: u64) {
        let mut inner = self.lock();
        if !inner.active.contains(&job) {
            return;
        }
        inner.cancelled.insert(job);
        if let Some(&pid) = inner.running.get(&job) {
            kill_pid(pid);
        }
    }

    fn is_cancelled(&self, job: u64) -> bool {
        self.lock().cancelled.contains(&job)
    }

    /// Records the ffmpeg process of `job`. Returns false if the job was cancelled before, in which case
    /// the caller must stop the process itself. Check and insert share one lock, so no cancel slips through.
    fn register(&self, job: u64, pid: u32) -> bool {
        let mut inner = self.lock();
        if inner.cancelled.contains(&job) {
            return false;
        }
        inner.running.insert(job, pid);
        drop(inner);
        self.record_pid(pid);
        true
    }

    fn unregister(&self, job: u64) {
        let pid = self.lock().running.remove(&job);
        self.forget_pid(pid);
    }

    /// Forgets the job once `process_video` returns.
    fn finish(&self, job: u64) {
        let mut inner = self.lock();
        inner.active.remove(&job);
        let pid = inner.running.remove(&job);
        inner.cancelled.remove(&job);
        drop(inner);
        self.forget_pid(pid);
    }

    /// Cancels every job handed out and not finished yet, killing the running ffmpeg processes.
    fn cancel_all(&self) {
        let mut inner = self.lock();
        let active: Vec<u64> = inner.active.iter().copied().collect();
        inner.cancelled.extend(active);
        for &pid in inner.running.values() {
            kill_pid(pid);
        }
    }

    fn is_idle(&self) -> bool {
        self.lock().active.is_empty()
    }

    pub fn kill_all(&self) {
        for &pid in self.lock().running.values() {
            kill_pid(pid);
        }
    }
}

/// Windows: keeps console programs (ffmpeg, ffprobe, taskkill) from opening a console window each time they
/// run, as the app itself has no console (`windows_subsystem = "windows"`).
#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

fn find_binary(name: &str, candidates: &[&str]) -> Command {
    let program = candidates
        .iter()
        .find(|path| cfg!(target_os = "macos") && Path::new(path).exists())
        .copied()
        .unwrap_or(name);
    #[allow(unused_mut)]
    let mut cmd = Command::new(program);
    #[cfg(windows)]
    cmd.creation_flags(CREATE_NO_WINDOW);
    cmd
}

fn ffmpeg_command() -> Command {
    find_binary(
        "ffmpeg",
        &[
            "/opt/homebrew/bin/ffmpeg",
            "/usr/local/bin/ffmpeg",
            "/usr/bin/ffmpeg",
        ],
    )
}

fn ffprobe_command() -> Command {
    find_binary(
        "ffprobe",
        &[
            "/opt/homebrew/bin/ffprobe",
            "/usr/local/bin/ffprobe",
            "/usr/bin/ffprobe",
        ],
    )
}

async fn ffprobe_output(args: &[&str], input: &str) -> Result<String, String> {
    let output = ffprobe_command()
        .args(["-v", "error"])
        .args(args)
        .arg(input)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .output()
        .await
        .map_err(|e| format!("Failed to run ffprobe: {}", e))?;

    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr);
        let last_line = stderr.lines().last().unwrap_or("").trim();
        return Err(if last_line.is_empty() {
            format!(
                "ffprobe exited with code {}",
                output.status.code().unwrap_or(-1)
            )
        } else {
            last_line.to_string()
        });
    }

    Ok(String::from_utf8_lossy(&output.stdout).trim().to_string())
}

async fn detect_video_codec(input: &str) -> Result<String, String> {
    ffprobe_output(
        &[
            "-select_streams",
            "v:0",
            "-show_entries",
            "stream=codec_name",
            "-of",
            "default=noprint_wrappers=1:nokey=1",
        ],
        input,
    )
    .await
}

/// Encoder settings for the rotated first video stream; every other stream is copied.
fn rotate_codec_args(codec: &str) -> Vec<&'static str> {
    match codec {
        "h264" => vec!["-c:v:0", "libx264", "-crf:v:0", "18"],
        // hvc1 instead of ffmpeg's default hev1, or QuickTime/Photos refuse MP4/MOV; Matroska ignores the tag
        "hevc" => vec!["-c:v:0", "libx265", "-crf:v:0", "18", "-tag:v:0", "hvc1"],
        // VP8 only has constrained quality: crf needs a bitrate cap
        "vp8" => vec!["-c:v:0", "libvpx", "-crf:v:0", "10", "-b:v:0", "10M"],
        "vp9" => vec!["-c:v:0", "libvpx-vp9", "-crf:v:0", "18", "-b:v:0", "0"],
        "av1" => vec!["-c:v:0", "libsvtav1", "-crf:v:0", "24"],
        "prores" => vec!["-c:v:0", "prores_ks", "-profile:v:0", "3"],
        "mjpeg" => vec!["-c:v:0", "mjpeg", "-q:v:0", "2"],
        "theora" => vec!["-c:v:0", "libtheora", "-q:v:0", "7"],
        "mpeg2video" => vec!["-c:v:0", "mpeg2video", "-q:v:0", "2"],
        "wmv1" | "wmv2" | "wmv3" => vec!["-c:v:0", "wmv2", "-q:v:0", "2"],
        _ => vec!["-c:v:0", "libx264", "-crf:v:0", "18"],
    }
}

/// Keeps every video, audio and subtitle stream and attachments (e.g. fonts in MKV). Without explicit maps
/// ffmpeg keeps only one stream per type, and the input is deleted afterwards. Data streams are left out:
/// some cannot be copied (Apple's `mebx` metadata), and the MOV muxer rebuilds the timecode track itself.
const STREAM_MAPS: [&str; 8] = [
    "-map", "0:v", "-map", "0:a?", "-map", "0:s?", "-map", "0:t?",
];

/// ffmpeg arguments between `-i <input>` and the output path. `codec` is the first video stream's codec
/// and only used for rotations.
fn operation_args(operation: &str, codec: &str) -> Result<Vec<&'static str>, String> {
    let mut args = STREAM_MAPS.to_vec();
    args.extend(["-c", "copy"]);
    match operation {
        "rotate_left" | "rotate_right" => {
            let transpose = if operation == "rotate_left" {
                "transpose=2"
            } else {
                "transpose=1"
            };
            args.extend(["-filter:v:0", transpose]);
            args.extend(rotate_codec_args(codec));
        }
        "fix" => args.extend(["-avoid_negative_ts", "make_zero"]),
        _ => return Err(format!("Unknown operation: {}", operation)),
    }
    Ok(args)
}

/// The full ffmpeg argument list for `input`, except the output path.
fn ffmpeg_args<'a>(input: &'a str, operation: &str, codec: &str) -> Result<Vec<&'a str>, String> {
    // progress reports on stdout let run_ffmpeg tell a slow job from a hung one
    let mut args = vec!["-y", "-nostats", "-progress", "pipe:1"];
    if operation == "fix" {
        // input option: generate missing timestamps while reading (after -i it would have no effect)
        args.extend(["-fflags", "+genpts"]);
    }
    args.extend(["-i", input]);
    args.extend(operation_args(operation, codec)?);
    // the output keeps the input's extension; ffmpeg cannot infer a muxer from .mp4v
    if Path::new(input)
        .extension()
        .is_some_and(|ext| ext.eq_ignore_ascii_case("mp4v"))
    {
        args.extend(["-f", "mp4"]);
    }
    Ok(args)
}

fn describe(d: Duration) -> String {
    match d.as_secs() {
        s if s >= 60 => format!("{} minutes", s / 60),
        s => format!("{} seconds", s.max(1)),
    }
}

/// How long ffmpeg may go without reporting progress before it counts as hung. There is no limit on the total
/// time: re-encoding a long 4K video can take hours.
const STALL_TIMEOUT: Duration = Duration::from_secs(5 * 60);

/// The time of the video ffmpeg has written so far, in seconds, from a line of its `-progress` output. ffmpeg
/// reports it as `out_time_us` and, despite the name, `out_time_ms` in microseconds; `N/A` before the first frame
/// and a negative value for streams starting before zero mean nothing yet.
fn parse_out_time(line: &str) -> Option<f64> {
    let value = line
        .strip_prefix("out_time_us=")
        .or_else(|| line.strip_prefix("out_time_ms="))?;
    let micros: i64 = value.trim().parse().ok()?;
    (micros >= 0).then(|| micros as f64 / 1_000_000.0)
}

/// The length of the video, if ffprobe could tell a sensible one; without it only the processed time is shown.
fn usable_duration(duration: Result<f64, String>) -> Option<f64> {
    duration.ok().filter(|d| d.is_finite() && *d > 0.0)
}

/// Runs ffmpeg (with `-progress pipe:1`, see `ffmpeg_args`) and stops it once it reports no progress for `stall`.
async fn run_ffmpeg(
    mut cmd: Command,
    tmp_output: &str,
    jobs: &Jobs,
    job: u64,
    stall: Duration,
    on_progress: &(dyn Fn(f64) + Send + Sync),
) -> Result<(), String> {
    cmd.arg(tmp_output)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());

    let mut child = cmd
        .spawn()
        .map_err(|e| format!("Failed to start ffmpeg: {}", e))?;

    let pid = child
        .id()
        .ok_or_else(|| "Failed to get ffmpeg PID".to_string())?;
    if !jobs.register(job, pid) {
        let _ = child.kill().await;
        let _ = tokio::fs::remove_file(tmp_output).await;
        return Err(CANCELLED.to_string());
    }

    // stderr is read alongside, so a full pipe never blocks ffmpeg
    let mut stderr_pipe = child.stderr.take().expect("stderr is piped");
    let stderr_task = tokio::spawn(async move {
        let mut buf = Vec::new();
        let _ = stderr_pipe.read_to_end(&mut buf).await;
        buf
    });
    let mut progress = BufReader::new(child.stdout.take().expect("stdout is piped")).lines();
    let status = loop {
        match timeout(stall, progress.next_line()).await {
            Ok(Ok(Some(line))) => {
                if let Some(seconds) = parse_out_time(&line) {
                    on_progress(seconds);
                }
            }
            // stdout closed: ffmpeg is exiting
            Ok(_) => match timeout(stall, child.wait()).await {
                Ok(status) => break status,
                Err(_) => break Err(std::io::ErrorKind::TimedOut.into()),
            },
            Err(_) => break Err(std::io::ErrorKind::TimedOut.into()),
        }
    };
    let status = match status {
        Ok(status) => status,
        Err(e) => {
            kill_pid(pid);
            let _ = child.wait().await;
            jobs.unregister(job);
            stderr_task.abort();
            let _ = tokio::fs::remove_file(tmp_output).await;
            return Err(if e.kind() == std::io::ErrorKind::TimedOut {
                format!("ffmpeg stopped: no progress for {}", describe(stall))
            } else {
                format!("ffmpeg error: {}", e)
            });
        }
    };
    jobs.unregister(job);
    let output = std::process::Output {
        status,
        stdout: Vec::new(),
        stderr: stderr_task.await.unwrap_or_default(),
    };

    if !output.status.success() {
        let _ = tokio::fs::remove_file(tmp_output).await;
        let stderr = String::from_utf8_lossy(&output.stderr);
        return Err(ffmpeg_failure(&stderr, output.status.code()));
    }

    Ok(())
}

/// The message for a failed ffmpeg run: a missing encoder by name (ffmpeg's own last line only says "Encoder not
/// found", e.g. for Theora with a build without libtheora), otherwise ffmpeg's last line, or the exit code.
fn ffmpeg_failure(stderr: &str, code: Option<i32>) -> String {
    let missing = stderr.lines().find_map(|line| {
        let rest = &line[line.find("Unknown encoder '")? + "Unknown encoder '".len()..];
        Some(rest[..rest.find('\'')?].to_string())
    });
    if let Some(encoder) = missing {
        return format!(
            "This ffmpeg has no encoder '{encoder}', which this video needs; install an ffmpeg that includes it"
        );
    }
    match stderr.lines().map(str::trim).rfind(|line| !line.is_empty()) {
        Some(line) => line.to_string(),
        None => format!("ffmpeg exited with code {}", code.unwrap_or(-1)),
    }
}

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

async fn video_duration(path: &str) -> Result<f64, String> {
    let stdout = ffprobe_output(
        &[
            "-show_entries",
            "format=duration",
            "-of",
            "default=noprint_wrappers=1:nokey=1",
        ],
        path,
    )
    .await?;

    stdout
        .parse::<f64>()
        .map_err(|e| format!("Could not parse duration from ffprobe output: {}", e))
}

#[cfg(unix)]
pub(crate) fn kill_pid(pid: u32) {
    unsafe {
        libc::kill(pid as libc::pid_t, libc::SIGTERM);
    }
}

#[cfg(windows)]
pub(crate) fn kill_pid(pid: u32) {
    use std::os::windows::process::CommandExt;
    let _ = std::process::Command::new("taskkill")
        .args(["/F", "/PID", &pid.to_string()])
        .creation_flags(CREATE_NO_WINDOW)
        .output();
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

    let filename = Path::new(input)
        .file_name()
        .ok_or_else(|| "Invalid input path".to_string())?
        .to_string_lossy()
        .to_string();

    let tmp_output = format!("{}/{}_{}", tmp_dir, operation, filename);

    let codec = if operation.starts_with("rotate_") {
        detect_video_codec(input).await.unwrap_or_default()
    } else {
        String::new()
    };
    let input_id = input_id(input)
        .await
        .map_err(|e| format!("Cannot read input: {}", e))?;
    let mut cmd = ffmpeg_command();
    cmd.args(ffmpeg_args(input, operation, &codec)?);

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
    fn jobs_refuse_to_register_a_cancelled_job() {
        let jobs = Jobs::default();
        let job = jobs.allocate();
        jobs.cancel(job);
        assert!(jobs.is_cancelled(job));
        assert!(!jobs.register(job, u32::MAX));
        assert!(jobs.lock().running.is_empty());
    }

    #[test]
    fn jobs_cancel_only_the_named_job() {
        let jobs = Jobs::default();
        let (one, two) = (jobs.allocate(), jobs.allocate());
        jobs.cancel(one);
        assert!(!jobs.is_cancelled(two));
        assert!(jobs.register(two, u32::MAX));
    }

    #[test]
    fn jobs_hand_out_unique_ids() {
        let jobs = Jobs::default();
        let (a, b) = (jobs.allocate(), jobs.allocate());
        assert_ne!(a, b);
    }

    #[test]
    fn jobs_keep_a_cancel_that_arrives_before_the_job_starts() {
        let jobs = Jobs::default();
        let job = jobs.allocate();
        jobs.cancel(job); // process_video has not run yet
        assert!(jobs.is_cancelled(job));
        assert!(!jobs.register(job, u32::MAX));
    }

    #[test]
    fn jobs_ignore_a_cancel_for_a_job_that_finished() {
        let jobs = Jobs::default();
        let job = jobs.allocate();
        jobs.finish(job);
        jobs.cancel(job); // too late: nothing to cancel, and nothing remembered
        assert!(!jobs.is_cancelled(job));
        assert!(jobs.lock().cancelled.is_empty());
    }

    #[test]
    fn jobs_ignore_a_cancel_for_an_id_never_handed_out() {
        let jobs = Jobs::default();
        jobs.cancel(42);
        assert!(jobs.lock().cancelled.is_empty());
    }

    #[test]
    fn jobs_finish_forgets_cancel_and_process() {
        let jobs = Jobs::default();
        assert!(jobs.register(3, u32::MAX));
        jobs.lock().cancelled.insert(3);
        jobs.finish(3);
        assert!(!jobs.is_cancelled(3));
        assert!(jobs.lock().running.is_empty());
    }

    #[test]
    fn jobs_record_a_running_ffmpeg_until_the_job_finishes() {
        let dir = std::env::temp_dir().join(format!("fm-jobs-pids-{}", std::process::id()));
        let jobs = Jobs::default();
        jobs.set_pid_records(crate::ffmpeg_pids::PidRecords::new(dir.clone()));
        let job = jobs.allocate();
        assert!(jobs.register(job, 4343));
        assert!(dir.join("4343").exists());
        jobs.finish(job);
        assert!(!dir.join("4343").exists());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn jobs_cancel_all_cancels_every_active_job() {
        let jobs = Jobs::default();
        let (one, two) = (jobs.allocate(), jobs.allocate());
        jobs.cancel_all();
        assert!(jobs.is_cancelled(one));
        assert!(jobs.is_cancelled(two));
        assert!(!jobs.register(two, u32::MAX));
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
        assert!(jobs.lock().active.is_empty());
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

    #[cfg(unix)]
    #[test]
    fn cancel_kills_the_registered_process() {
        let runtime = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap();
        runtime.block_on(async {
            let mut child = Command::new("sleep").arg("30").spawn().unwrap();
            let jobs = Jobs::default();
            let job = jobs.allocate();
            assert!(jobs.register(job, child.id().unwrap()));
            jobs.cancel(job);
            let status = timeout(Duration::from_secs(5), child.wait())
                .await
                .expect("process was not killed")
                .unwrap();
            assert!(!status.success());
        });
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
    fn rotate_codec_args_maps_known_codecs() {
        assert_eq!(
            rotate_codec_args("h264"),
            vec!["-c:v:0", "libx264", "-crf:v:0", "18"]
        );
        assert_eq!(
            rotate_codec_args("hevc"),
            vec!["-c:v:0", "libx265", "-crf:v:0", "18", "-tag:v:0", "hvc1"]
        );
        assert_eq!(
            rotate_codec_args("vp9"),
            vec!["-c:v:0", "libvpx-vp9", "-crf:v:0", "18", "-b:v:0", "0"]
        );
        assert_eq!(
            rotate_codec_args("unknown"),
            vec!["-c:v:0", "libx264", "-crf:v:0", "18"]
        );
    }

    #[test]
    fn rotate_codec_args_tag_hevc_as_hvc1_for_apple_players() {
        // MP4/MOV get the hev1 tag by default, which QuickTime and Photos refuse to play
        let args = rotate_codec_args("hevc");
        assert!(
            args.windows(2).any(|w| w == ["-tag:v:0", "hvc1"]),
            "{args:?}"
        );
    }

    #[test]
    fn rotate_codec_args_keep_webm_codecs() {
        // WebM only accepts VP8, VP9 and AV1, so falling back to H.264 makes the rotation fail
        assert_eq!(rotate_codec_args("vp8")[1], "libvpx");
        assert_eq!(rotate_codec_args("av1")[1], "libsvtav1");
    }

    #[test]
    fn rotate_codec_args_only_target_the_first_video_stream() {
        for codec in [
            "h264",
            "vp8",
            "av1",
            "hevc",
            "vp9",
            "prores",
            "mjpeg",
            "theora",
            "mpeg2video",
            "wmv2",
            "?",
        ] {
            for flag in rotate_codec_args(codec)
                .iter()
                .filter(|a| a.starts_with('-'))
            {
                assert!(
                    flag.ends_with(":v:0"),
                    "{codec}: {flag} applies to more than v:0"
                );
            }
        }
    }

    #[test]
    fn operation_args_keep_all_streams() {
        for operation in ["fix", "rotate_left", "rotate_right"] {
            let args = operation_args(operation, "h264").unwrap();
            assert_eq!(&args[..STREAM_MAPS.len()], STREAM_MAPS, "{operation}");
            assert_eq!(
                &args[STREAM_MAPS.len()..][..2],
                ["-c", "copy"],
                "{operation}"
            );
        }
    }

    #[test]
    fn operation_args_fix_copies_and_shifts_negative_timestamps() {
        assert_eq!(
            operation_args("fix", "").unwrap()[STREAM_MAPS.len() + 2..],
            ["-avoid_negative_ts", "make_zero"]
        );
    }

    #[test]
    fn ffmpeg_args_only_fix_has_input_options() {
        for operation in ["rotate_left", "rotate_right"] {
            assert_eq!(
                ffmpeg_args("in.mp4", operation, "h264").unwrap()[..6],
                ["-y", "-nostats", "-progress", "pipe:1", "-i", "in.mp4"]
            );
        }
    }

    #[test]
    fn operation_args_rotate_only_filters_the_first_video_stream() {
        let left = operation_args("rotate_left", "hevc").unwrap();
        assert_eq!(
            left[STREAM_MAPS.len() + 2..],
            [
                "-filter:v:0",
                "transpose=2",
                "-c:v:0",
                "libx265",
                "-crf:v:0",
                "18",
                "-tag:v:0",
                "hvc1"
            ]
        );
        let right = operation_args("rotate_right", "hevc").unwrap();
        assert!(
            right
                .windows(2)
                .any(|w| w == ["-filter:v:0", "transpose=1"])
        );
    }

    #[test]
    fn ffmpeg_args_fix_regenerates_timestamps_while_reading() {
        // genpts is a demuxer flag: after -i it would apply to the output and do nothing
        let args = ffmpeg_args("/in/clip.ts", "fix", "").unwrap();
        let input = args.iter().position(|a| *a == "-i").unwrap();
        let genpts = args.windows(2).position(|w| w == ["-fflags", "+genpts"]);
        assert!(genpts.is_some_and(|i| i < input), "{args:?}");
        assert_eq!(args[input + 1], "/in/clip.ts");
    }

    #[test]
    fn ffmpeg_args_names_the_muxer_for_mp4v() {
        // ffmpeg has no muxer registered for .mp4v and cannot pick one from the output name
        let args = ffmpeg_args("/in/clip.mp4v", "fix", "").unwrap();
        assert_eq!(args[args.len() - 2..], ["-f", "mp4"], "{args:?}");
        let args = ffmpeg_args("/in/CLIP.MP4V", "rotate_left", "h264").unwrap();
        assert_eq!(args[args.len() - 2..], ["-f", "mp4"], "{args:?}");
        assert!(
            !ffmpeg_args("/in/clip.mp4", "fix", "")
                .unwrap()
                .contains(&"-f")
        );
    }

    #[test]
    fn operation_args_rejects_unknown_operation() {
        assert!(operation_args("explode", "").is_err());
    }

    #[test]
    fn ffprobe_output_returns_error_for_missing_file() {
        let runtime = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap();

        let result = runtime.block_on(ffprobe_output(
            &["-show_entries", "format=duration"],
            "/tmp/definitely-not-a-real-video-file.mp4",
        ));

        assert!(result.is_err());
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

    /// `sh -c script` stands in for ffmpeg; run_ffmpeg appends the output path, which becomes `$0`.
    #[cfg(unix)]
    fn fake_ffmpeg(script: &str) -> Command {
        let mut cmd = Command::new("sh");
        cmd.args(["-c", script]);
        cmd
    }

    #[cfg(unix)]
    #[test]
    fn run_ffmpeg_lets_a_long_job_run_as_long_as_it_makes_progress() {
        let runtime = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap();
        // 2 s in total, but a progress report every 0.2 s: no stall
        let script = "for i in 1 2 3 4 5 6 7 8 9 10; do echo progress=continue; sleep 0.2; done";
        let result = runtime.block_on(run_ffmpeg(
            fake_ffmpeg(script),
            "/nonexistent/out.mp4",
            &Jobs::default(),
            1,
            Duration::from_millis(800),
            &|_| {},
        ));
        assert_eq!(result, Ok(()));
    }

    #[cfg(unix)]
    #[test]
    fn run_ffmpeg_reports_how_far_ffmpeg_got() {
        let runtime = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap();
        // the blocks ffmpeg writes with -progress pipe:1, shortened
        let script = "echo out_time_us=N/A; echo progress=continue; \
                      echo frame=10; echo out_time_us=1500000; echo progress=continue; \
                      echo out_time_us=3000000; echo speed=2.1x; echo progress=end";
        let reported = std::sync::Mutex::new(Vec::new());
        let result = runtime.block_on(run_ffmpeg(
            fake_ffmpeg(script),
            "/nonexistent/out.mp4",
            &Jobs::default(),
            3,
            Duration::from_secs(5),
            &|seconds| reported.lock().unwrap().push(seconds),
        ));
        assert_eq!(result, Ok(()));
        assert_eq!(*reported.lock().unwrap(), [1.5, 3.0]);
    }

    #[test]
    fn ffmpeg_failure_names_a_missing_encoder() {
        // what ffmpeg 9.1 writes when it was built without libtheora
        let stderr = "[vost#0:0 @ 0x7656c48000] Unknown encoder 'libtheora'\n\
                      [vost#0:0 @ 0x7656c48000] Error selecting an encoder\n\
                      Error opening output file out.ogv.\n\
                      Error opening output files: Encoder not found\n";
        assert_eq!(
            ffmpeg_failure(stderr, Some(8)),
            "This ffmpeg has no encoder 'libtheora', which this video needs; \
             install an ffmpeg that includes it"
        );
    }

    #[test]
    fn ffmpeg_failure_shows_the_last_line_or_the_exit_code() {
        assert_eq!(
            ffmpeg_failure(
                "frame=1\nInvalid data found when processing input\n",
                Some(1)
            ),
            "Invalid data found when processing input"
        );
        assert_eq!(ffmpeg_failure("", Some(1)), "ffmpeg exited with code 1");
        assert_eq!(ffmpeg_failure("  \n", None), "ffmpeg exited with code -1");
    }

    #[test]
    fn parse_out_time_reads_the_processed_time() {
        assert_eq!(parse_out_time("out_time_us=2500000"), Some(2.5));
        // ffmpeg's out_time_ms is in microseconds as well
        assert_eq!(parse_out_time("out_time_ms=2500000"), Some(2.5));
        assert_eq!(parse_out_time("out_time_us=N/A"), None);
        assert_eq!(parse_out_time("out_time_us=-23220"), None);
        assert_eq!(parse_out_time("out_time=00:00:02.500000"), None);
        assert_eq!(parse_out_time("speed=1.5x"), None);
    }

    #[test]
    fn usable_duration_only_takes_a_positive_length() {
        assert_eq!(usable_duration(Ok(1320.5)), Some(1320.5));
        assert_eq!(usable_duration(Ok(0.0)), None);
        assert_eq!(usable_duration(Ok(f64::NAN)), None);
        assert_eq!(usable_duration(Err("no duration".to_string())), None);
    }

    #[cfg(unix)]
    #[test]
    fn run_ffmpeg_stops_a_job_that_makes_no_progress() {
        let runtime = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap();
        let started = std::time::Instant::now();
        let result = runtime.block_on(run_ffmpeg(
            fake_ffmpeg("echo progress=continue; sleep 30"),
            "/nonexistent/out.mp4",
            &Jobs::default(),
            2,
            Duration::from_millis(500),
            &|_| {},
        ));
        assert!(result.is_err_and(|e| e.contains("no progress")));
        assert!(started.elapsed() < Duration::from_secs(5));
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
