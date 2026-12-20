use std::collections::{HashMap, HashSet};
use std::path::Path;
use std::process::Stdio;
use std::sync::Mutex;
use tauri::State;
use tokio::process::Command;
use tokio::time::{Duration, timeout};

const CANCELLED: &str = "Cancelled";

/// Running and cancelled video jobs. A job id is chosen by the frontend for each `process_video` call.
///
/// Cancelling is remembered per job, so a cancel that arrives before ffmpeg is spawned (e.g. while
/// ffprobe still runs) is not lost: the job then stops before spawning ffmpeg or deleting its input.
#[derive(Default)]
pub struct Jobs(Mutex<JobsInner>);

#[derive(Default)]
struct JobsInner {
    running: HashMap<u64, u32>,
    cancelled: HashSet<u64>,
}

impl Jobs {
    fn lock(&self) -> std::sync::MutexGuard<'_, JobsInner> {
        self.0.lock().unwrap_or_else(|e| e.into_inner())
    }

    fn cancel(&self, job: u64) {
        let mut inner = self.lock();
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
        true
    }

    fn unregister(&self, job: u64) {
        self.lock().running.remove(&job);
    }

    /// Forgets the job once `process_video` returns.
    fn finish(&self, job: u64) {
        let mut inner = self.lock();
        inner.running.remove(&job);
        inner.cancelled.remove(&job);
    }

    pub fn kill_all(&self) {
        for &pid in self.lock().running.values() {
            kill_pid(pid);
        }
    }
}

fn find_binary(name: &str, candidates: &[&str]) -> Command {
    for path in candidates {
        if cfg!(target_os = "macos") && Path::new(path).exists() {
            return Command::new(path);
        }
    }
    Command::new(name)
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
        "fix" => args.extend(["-avoid_negative_ts", "make_zero", "-fflags", "+genpts"]),
        _ => return Err(format!("Unknown operation: {}", operation)),
    }
    Ok(args)
}

async fn run_ffmpeg(
    mut cmd: Command,
    tmp_output: &str,
    jobs: &Jobs,
    job: u64,
) -> Result<(), String> {
    cmd.arg(tmp_output)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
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

    let output = match timeout(Duration::from_secs(30 * 60), child.wait_with_output()).await {
        Ok(result) => {
            jobs.unregister(job);
            result.map_err(|e| format!("ffmpeg error: {}", e))?
        }
        Err(_) => {
            kill_pid(pid);
            jobs.unregister(job);
            let _ = tokio::fs::remove_file(tmp_output).await;
            return Err("ffmpeg timed out after 30 minutes".to_string());
        }
    };

    if !output.status.success() {
        let _ = tokio::fs::remove_file(tmp_output).await;
        let stderr = String::from_utf8_lossy(&output.stderr);
        let last_line = stderr.lines().last().unwrap_or("").trim().to_string();
        return Err(if last_line.is_empty() {
            format!(
                "ffmpeg exited with code {}",
                output.status.code().unwrap_or(-1)
            )
        } else {
            last_line
        });
    }

    Ok(())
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
pub async fn cancel_video(job_id: u64, jobs: State<'_, Jobs>) -> Result<(), String> {
    jobs.cancel(job_id);
    Ok(())
}

#[tauri::command]
pub async fn get_video_duration(path: String) -> Result<f64, String> {
    let stdout = ffprobe_output(
        &[
            "-show_entries",
            "format=duration",
            "-of",
            "default=noprint_wrappers=1:nokey=1",
        ],
        &path,
    )
    .await?;

    stdout
        .parse::<f64>()
        .map_err(|e| format!("Could not parse duration from ffprobe output: {}", e))
}

#[cfg(unix)]
fn kill_pid(pid: u32) {
    unsafe {
        libc::kill(pid as libc::pid_t, libc::SIGTERM);
    }
}

#[cfg(windows)]
fn kill_pid(pid: u32) {
    let _ = std::process::Command::new("taskkill")
        .args(["/F", "/PID", &pid.to_string()])
        .output();
}

async fn unique_output_path(output_dir: &str, filename: &str) -> String {
    let output_dir_path = Path::new(output_dir);
    let path = Path::new(filename);
    let stem = path.file_stem().unwrap_or_default().to_string_lossy();
    let ext = path
        .extension()
        .map(|e| format!(".{}", e.to_string_lossy()))
        .unwrap_or_default();

    let candidate = output_dir_path.join(filename);
    if !tokio::fs::try_exists(&candidate).await.unwrap_or(false) {
        return candidate.to_string_lossy().into_owned();
    }

    let mut counter = 1u32;
    loop {
        let candidate = output_dir_path.join(format!("{} ({}){}", stem, counter, ext));
        if !tokio::fs::try_exists(&candidate).await.unwrap_or(false) {
            return candidate.to_string_lossy().into_owned();
        }
        counter += 1;
    }
}

#[tauri::command]
pub async fn process_video(
    job_id: u64,
    input: String,
    operation: String,
    tmp_dir: String,
    output_dir: String,
    jobs: State<'_, Jobs>,
) -> Result<Option<String>, String> {
    let result = process_video_job(job_id, &input, &operation, &tmp_dir, &output_dir, &jobs).await;
    jobs.finish(job_id);
    result
}

async fn process_video_job(
    job_id: u64,
    input: &str,
    operation: &str,
    tmp_dir: &str,
    output_dir: &str,
    jobs: &Jobs,
) -> Result<Option<String>, String> {
    if jobs.is_cancelled(job_id) {
        return Err(CANCELLED.to_string());
    }

    let filename = Path::new(input)
        .file_name()
        .ok_or_else(|| "Invalid input path".to_string())?
        .to_string_lossy()
        .to_string();

    let tmp_output = format!("{}/{}_{}", tmp_dir, operation, filename);
    let output_path = unique_output_path(output_dir, &filename).await;

    let codec = if operation.starts_with("rotate_") {
        detect_video_codec(input).await.unwrap_or_default()
    } else {
        String::new()
    };
    let args = operation_args(operation, &codec)?;

    let mut cmd = ffmpeg_command();
    cmd.arg("-y").arg("-i").arg(input).args(args);

    let result = run_ffmpeg(cmd, &tmp_output, jobs, job_id).await;
    // A cancel that came in while ffmpeg ran (or just as it finished) wins: keep the input untouched.
    if jobs.is_cancelled(job_id) {
        let _ = tokio::fs::remove_file(&tmp_output).await;
        return Err(CANCELLED.to_string());
    }
    result?;

    tokio::fs::rename(&tmp_output, &output_path)
        .await
        .map_err(|e| format!("Failed to move output: {}", e))?;

    let output_meta = tokio::fs::metadata(&output_path)
        .await
        .map_err(|e| format!("Output verification failed: {}", e))?;
    if output_meta.len() == 0 {
        return Err("Output file is empty after processing, input not deleted".to_string());
    }

    if let Err(e) = tokio::fs::remove_file(input).await {
        return Ok(Some(format!("Input could not be deleted: {}", e)));
    }

    Ok(None)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn jobs_refuse_to_register_a_cancelled_job() {
        let jobs = Jobs::default();
        jobs.cancel(1);
        assert!(jobs.is_cancelled(1));
        assert!(!jobs.register(1, u32::MAX));
        assert!(jobs.lock().running.is_empty());
    }

    #[test]
    fn jobs_cancel_only_the_named_job() {
        let jobs = Jobs::default();
        jobs.cancel(1);
        assert!(!jobs.is_cancelled(2));
        assert!(jobs.register(2, u32::MAX));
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
            assert!(jobs.register(4, child.id().unwrap()));
            jobs.cancel(4);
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
        jobs.cancel(5);
        // a non-existent input would otherwise fail differently (in ffprobe/ffmpeg)
        let result = runtime.block_on(process_video_job(
            5,
            "/definitely/missing/clip.mp4",
            "rotate_left",
            "/definitely/missing/tmp",
            "/definitely/missing/output",
            &jobs,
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
    fn operation_args_fix_copies_and_regenerates_timestamps() {
        assert_eq!(
            operation_args("fix", "").unwrap()[STREAM_MAPS.len() + 2..],
            ["-avoid_negative_ts", "make_zero", "-fflags", "+genpts"]
        );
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
    fn unique_output_path_adds_numeric_suffix_when_needed() {
        let runtime = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap();

        let temp_dir = std::env::temp_dir().join(format!(
            "file-manager-tests-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        std::fs::create_dir_all(&temp_dir).unwrap();

        let existing_file = temp_dir.join("sample.mp4");
        std::fs::write(&existing_file, b"fake").unwrap();

        let output_path =
            runtime.block_on(unique_output_path(temp_dir.to_str().unwrap(), "sample.mp4"));

        assert_eq!(
            output_path,
            temp_dir.join("sample (1).mp4").to_string_lossy()
        );

        let _ = std::fs::remove_dir_all(&temp_dir);
    }
}
