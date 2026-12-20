use std::collections::HashSet;
use std::path::Path;
use std::process::Stdio;
use std::sync::{Arc, Mutex};
use tauri::State;
use tokio::process::Command;
use tokio::time::{Duration, timeout};

pub type ActivePids = Arc<Mutex<HashSet<u32>>>;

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
        "hevc" => vec!["-c:v:0", "libx265", "-crf:v:0", "18"],
        "vp9" => vec!["-c:v:0", "libvpx-vp9", "-crf:v:0", "18", "-b:v:0", "0"],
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

async fn run_ffmpeg(mut cmd: Command, tmp_output: &str, pids: &ActivePids) -> Result<(), String> {
    cmd.arg(tmp_output)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::piped());

    let child = cmd
        .spawn()
        .map_err(|e| format!("Failed to start ffmpeg: {}", e))?;

    let pid = child
        .id()
        .ok_or_else(|| "Failed to get ffmpeg PID".to_string())?;
    pids.lock().unwrap().insert(pid);

    let output = match timeout(Duration::from_secs(30 * 60), child.wait_with_output()).await {
        Ok(result) => result.map_err(|e| format!("ffmpeg error: {}", e))?,
        Err(_) => {
            kill_all(pids);
            pids.lock().unwrap().remove(&pid);
            let _ = tokio::fs::remove_file(tmp_output).await;
            return Err("ffmpeg timed out after 30 minutes".to_string());
        }
    };

    pids.lock().unwrap().remove(&pid);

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
pub async fn cancel_video(pids: State<'_, ActivePids>) -> Result<(), String> {
    kill_all(&pids);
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

pub fn kill_all(pids: &ActivePids) {
    let pids = pids.lock().unwrap().clone();
    for pid in pids {
        kill_pid(pid);
    }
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
    input: String,
    operation: String,
    tmp_dir: String,
    output_dir: String,
    pids: State<'_, ActivePids>,
) -> Result<Option<String>, String> {
    let filename = Path::new(&input)
        .file_name()
        .ok_or_else(|| "Invalid input path".to_string())?
        .to_string_lossy()
        .to_string();

    let tmp_output = format!("{}/{}_{}", tmp_dir, operation, filename);
    let output_path = unique_output_path(&output_dir, &filename).await;

    let codec = if operation.starts_with("rotate_") {
        detect_video_codec(&input).await.unwrap_or_default()
    } else {
        String::new()
    };
    let args = operation_args(&operation, &codec)?;

    let mut cmd = ffmpeg_command();
    cmd.arg("-y").arg("-i").arg(&input).args(args);

    run_ffmpeg(cmd, &tmp_output, &pids).await?;

    tokio::fs::rename(&tmp_output, &output_path)
        .await
        .map_err(|e| format!("Failed to move output: {}", e))?;

    let output_meta = tokio::fs::metadata(&output_path)
        .await
        .map_err(|e| format!("Output verification failed: {}", e))?;
    if output_meta.len() == 0 {
        return Err("Output file is empty after processing, input not deleted".to_string());
    }

    if let Err(e) = tokio::fs::remove_file(&input).await {
        return Ok(Some(format!("Input could not be deleted: {}", e)));
    }

    Ok(None)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rotate_codec_args_maps_known_codecs() {
        assert_eq!(
            rotate_codec_args("h264"),
            vec!["-c:v:0", "libx264", "-crf:v:0", "18"]
        );
        assert_eq!(
            rotate_codec_args("hevc"),
            vec!["-c:v:0", "libx265", "-crf:v:0", "18"]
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
    fn rotate_codec_args_only_target_the_first_video_stream() {
        for codec in [
            "h264",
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
                "18"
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
