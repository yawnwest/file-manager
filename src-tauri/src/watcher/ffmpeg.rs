//! Running ffmpeg and ffprobe: finding them, their arguments for each operation, progress and errors.

use std::path::Path;
use std::process::Stdio;
use tokio::io::{AsyncBufReadExt, AsyncReadExt, BufReader};
use tokio::process::Command;
use tokio::time::{Duration, timeout};

#[cfg(windows)]
use super::CREATE_NO_WINDOW;
use super::jobs::{Jobs, kill_pid};
use super::{CANCELLED, Operation};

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

pub(super) fn ffmpeg_command() -> Command {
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

pub(super) async fn detect_video_codec(input: &str) -> Result<String, String> {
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

/// Encoder settings that keep the codec of the first video stream when it has to be encoded again (rotating, exact
/// cuts); every other stream is copied.
fn encoder_args(codec: &str) -> Vec<&'static str> {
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
fn operation_args(operation: Operation, codec: &str) -> Vec<&'static str> {
    let mut args = STREAM_MAPS.to_vec();
    args.extend(["-c", "copy"]);
    match operation {
        Operation::RotateLeft | Operation::RotateRight => {
            let transpose = if operation == Operation::RotateLeft {
                "transpose=2"
            } else {
                "transpose=1"
            };
            args.extend(["-filter:v:0", transpose]);
            args.extend(encoder_args(codec));
        }
        Operation::Fix => args.extend(["-avoid_negative_ts", "make_zero"]),
    }
    args
}

/// The full ffmpeg argument list for `input`, except the output path.
pub(super) fn ffmpeg_args<'a>(input: &'a str, operation: Operation, codec: &str) -> Vec<&'a str> {
    // progress reports on stdout let run_ffmpeg tell a slow job from a hung one
    let mut args = vec!["-y", "-nostats", "-progress", "pipe:1"];
    if operation == Operation::Fix {
        // input option: generate missing timestamps while reading (after -i it would have no effect)
        args.extend(["-fflags", "+genpts"]);
    }
    args.extend(["-i", input]);
    args.extend(operation_args(operation, codec));
    args.extend(muxer_args(input));
    args
}

/// The output keeps the input's extension; ffmpeg cannot infer a muxer from .mp4v.
fn muxer_args(input: &str) -> &'static [&'static str] {
    let mp4v = Path::new(input)
        .extension()
        .is_some_and(|ext| ext.eq_ignore_ascii_case("mp4v"));
    if mp4v { &["-f", "mp4"] } else { &[] }
}

/// The full ffmpeg argument list, except the output path, to cut `start` to `end` (seconds) out of `input`.
///
/// Without `exact_codec` everything is copied: fast and lossless, but the video can only start at a keyframe. ffmpeg
/// takes the one before `start`; MP4 and MOV hide the surplus with an edit list, other formats show it. With
/// `exact_codec` (the codec of the first video stream) that stream is encoded again and starts at `start` itself.
pub(super) fn cut_args(
    input: &str,
    start: f64,
    end: f64,
    exact_codec: Option<&str>,
) -> Vec<String> {
    let (start, end) = (format!("{start:.3}"), format!("{end:.3}"));
    let mut args = vec!["-y", "-nostats", "-progress", "pipe:1"];
    // input options: seek in the file instead of decoding everything before `start`
    args.extend(["-ss", &start, "-to", &end, "-i", input]);
    args.extend(STREAM_MAPS);
    args.extend(["-c", "copy"]);
    if let Some(codec) = exact_codec {
        // or the copied sound and subtitles begin at the keyframe, seconds before the encoded picture
        args.extend(["-copypriorss:a", "0", "-copypriorss:s", "0"]);
        args.extend(encoder_args(codec));
    }
    args.extend(muxer_args(input));
    args.into_iter().map(String::from).collect()
}

fn describe(d: Duration) -> String {
    match d.as_secs() {
        s if s >= 60 => format!("{} minutes", s / 60),
        s => format!("{} seconds", s.max(1)),
    }
}

/// How long ffmpeg may go without reporting progress before it counts as hung. There is no limit on the total
/// time: re-encoding a long 4K video can take hours.
pub(super) const STALL_TIMEOUT: Duration = Duration::from_secs(5 * 60);

/// The time of the video ffmpeg has written so far, in seconds, from a line of its `-progress` output. ffmpeg
/// reports it as `out_time_us` and, despite the name, `out_time_ms` in microseconds; `N/A` before the first frame
/// and a negative value for streams starting before zero mean nothing yet.
fn parse_out_time(line: &str) -> Option<f64> {
    let value = line
        .strip_prefix("out_time_us=")
        .or_else(|| line.strip_prefix("out_time_ms="))?;
    let micros: i64 = value.trim().parse().ok()?;
    (micros >= 0).then_some(micros as f64 / 1_000_000.0)
}

/// The length of the video, if ffprobe could tell a sensible one; without it only the processed time is shown.
pub(super) fn usable_duration(duration: Result<f64, String>) -> Option<f64> {
    duration.ok().filter(|d| d.is_finite() && *d > 0.0)
}

/// Runs ffmpeg (with `-progress pipe:1`, see `ffmpeg_args`) and stops it once it reports no progress for `stall`.
/// A failed or cancelled run leaves no `tmp_output`; a cancel wins even if it came in just as ffmpeg finished.
pub(super) async fn run_ffmpeg(
    cmd: Command,
    tmp_output: &str,
    jobs: &Jobs,
    job: u64,
    stall: Duration,
    on_progress: &(dyn Fn(f64) + Send + Sync),
) -> Result<(), String> {
    let result = run_to_end(cmd, tmp_output, jobs, job, stall, on_progress).await;
    if jobs.is_cancelled(job) {
        let _ = tokio::fs::remove_file(tmp_output).await;
        return Err(CANCELLED.to_string());
    }
    result
}

async fn run_to_end(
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

pub(super) async fn video_duration(path: &str) -> Result<f64, String> {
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

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn encoder_args_maps_known_codecs() {
        assert_eq!(
            encoder_args("h264"),
            vec!["-c:v:0", "libx264", "-crf:v:0", "18"]
        );
        assert_eq!(
            encoder_args("hevc"),
            vec!["-c:v:0", "libx265", "-crf:v:0", "18", "-tag:v:0", "hvc1"]
        );
        assert_eq!(
            encoder_args("vp9"),
            vec!["-c:v:0", "libvpx-vp9", "-crf:v:0", "18", "-b:v:0", "0"]
        );
        assert_eq!(
            encoder_args("unknown"),
            vec!["-c:v:0", "libx264", "-crf:v:0", "18"]
        );
    }

    #[test]
    fn encoder_args_tag_hevc_as_hvc1_for_apple_players() {
        // MP4/MOV get the hev1 tag by default, which QuickTime and Photos refuse to play
        let args = encoder_args("hevc");
        assert!(
            args.windows(2).any(|w| w == ["-tag:v:0", "hvc1"]),
            "{args:?}"
        );
    }

    #[test]
    fn encoder_args_keep_webm_codecs() {
        // WebM only accepts VP8, VP9 and AV1, so falling back to H.264 makes the rotation fail
        assert_eq!(encoder_args("vp8")[1], "libvpx");
        assert_eq!(encoder_args("av1")[1], "libsvtav1");
    }

    #[test]
    fn encoder_args_only_target_the_first_video_stream() {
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
            for flag in encoder_args(codec).iter().filter(|a| a.starts_with('-')) {
                assert!(
                    flag.ends_with(":v:0"),
                    "{codec}: {flag} applies to more than v:0"
                );
            }
        }
    }

    #[test]
    fn operation_args_keep_all_streams() {
        for operation in [
            Operation::Fix,
            Operation::RotateLeft,
            Operation::RotateRight,
        ] {
            let args = operation_args(operation, "h264");
            assert_eq!(&args[..STREAM_MAPS.len()], STREAM_MAPS, "{operation:?}");
            assert_eq!(
                &args[STREAM_MAPS.len()..][..2],
                ["-c", "copy"],
                "{operation:?}"
            );
        }
    }

    #[test]
    fn operation_args_fix_copies_and_shifts_negative_timestamps() {
        assert_eq!(
            operation_args(Operation::Fix, "")[STREAM_MAPS.len() + 2..],
            ["-avoid_negative_ts", "make_zero"]
        );
    }

    #[test]
    fn ffmpeg_args_only_fix_has_input_options() {
        for operation in [Operation::RotateLeft, Operation::RotateRight] {
            assert_eq!(
                ffmpeg_args("in.mp4", operation, "h264")[..6],
                ["-y", "-nostats", "-progress", "pipe:1", "-i", "in.mp4"]
            );
        }
    }

    #[test]
    fn operation_args_rotate_only_filters_the_first_video_stream() {
        let left = operation_args(Operation::RotateLeft, "hevc");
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
        let right = operation_args(Operation::RotateRight, "hevc");
        assert!(
            right
                .windows(2)
                .any(|w| w == ["-filter:v:0", "transpose=1"])
        );
    }

    #[test]
    fn ffmpeg_args_fix_regenerates_timestamps_while_reading() {
        // genpts is a demuxer flag: after -i it would apply to the output and do nothing
        let args = ffmpeg_args("/in/clip.ts", Operation::Fix, "");
        let input = args.iter().position(|a| *a == "-i").unwrap();
        let genpts = args.windows(2).position(|w| w == ["-fflags", "+genpts"]);
        assert!(genpts.is_some_and(|i| i < input), "{args:?}");
        assert_eq!(args[input + 1], "/in/clip.ts");
    }

    #[test]
    fn ffmpeg_args_names_the_muxer_for_mp4v() {
        // ffmpeg has no muxer registered for .mp4v and cannot pick one from the output name
        let args = ffmpeg_args("/in/clip.mp4v", Operation::Fix, "");
        assert_eq!(args[args.len() - 2..], ["-f", "mp4"], "{args:?}");
        let args = ffmpeg_args("/in/CLIP.MP4V", Operation::RotateLeft, "h264");
        assert_eq!(args[args.len() - 2..], ["-f", "mp4"], "{args:?}");
        assert!(!ffmpeg_args("/in/clip.mp4", Operation::Fix, "").contains(&"-f"));
    }

    #[test]
    fn cut_args_copy_every_stream_and_seek_in_the_input() {
        let args = cut_args("/in/clip.mkv", 90.0, 165.25, None);
        assert_eq!(
            args[4..10],
            ["-ss", "90.000", "-to", "165.250", "-i", "/in/clip.mkv"]
        );
        assert_eq!(args[10..10 + STREAM_MAPS.len()], STREAM_MAPS);
        assert_eq!(args[10 + STREAM_MAPS.len()..], ["-c", "copy"]);
    }

    #[test]
    fn cut_args_exact_encodes_the_picture_and_keeps_the_sound_in_sync() {
        let args = cut_args("/in/clip.mp4", 1.0, 2.0, Some("h264"));
        assert!(args.windows(2).any(|w| w == ["-c:v:0", "libx264"]));
        assert!(args.windows(2).any(|w| w == ["-copypriorss:a", "0"]));
    }

    #[test]
    fn cut_args_names_the_muxer_for_mp4v() {
        let args = cut_args("/in/clip.mp4v", 1.0, 2.0, None);
        assert_eq!(args[args.len() - 2..], ["-f", "mp4"]);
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

    #[cfg(unix)]
    #[test]
    fn run_ffmpeg_drops_the_output_of_a_job_cancelled_as_it_finished() {
        let runtime = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap();
        let tmp = std::env::temp_dir().join(format!("fm-cancelled-{}.mp4", std::process::id()));
        std::fs::write(&tmp, b"finished").unwrap();
        let jobs = Jobs::default();
        let job = jobs.allocate();
        // the shell ignores the kill, so that ffmpeg "succeeds" although it was cancelled
        let script = "trap '' TERM; echo out_time_us=1000000; sleep 0.2";
        let result = runtime.block_on(run_ffmpeg(
            fake_ffmpeg(script),
            tmp.to_str().unwrap(),
            &jobs,
            job,
            Duration::from_secs(5),
            &|_| jobs.cancel(job),
        ));
        let left = tmp.exists();
        let _ = std::fs::remove_file(&tmp);
        assert_eq!(result, Err(CANCELLED.to_string()));
        assert!(!left);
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
}
