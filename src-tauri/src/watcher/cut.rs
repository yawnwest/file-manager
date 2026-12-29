//! Cutting a segment out of a video, for the cutter.

use std::path::{Path, PathBuf};
use tauri::State;

use super::ffmpeg::{STALL_TIMEOUT, cut_args, detect_video_codec, ffmpeg_command, run_ffmpeg};
use super::{CANCELLED, Jobs};

/// What to cut: `start` to `end` (seconds) of `input`, written to `output`.
struct Cut {
    input: String,
    output: String,
    start: f64,
    end: f64,
    /// Encode the video again to start exactly at `start`, instead of at the keyframe before it
    exact: bool,
}

/// Cuts one segment and replaces a file already at `output`. The input is never changed.
#[tauri::command]
#[allow(clippy::too_many_arguments)] // the arguments of the frontend's call
pub async fn cut_video(
    job_id: u64,
    input: String,
    output: String,
    start: f64,
    end: f64,
    exact: bool,
    on_progress: tauri::ipc::Channel<serde_json::Value>,
    jobs: State<'_, Jobs>,
) -> Result<(), String> {
    let report = |processed: f64| {
        // the page may be gone (reload)
        let _ =
            on_progress.send(serde_json::json!({ "processed": processed, "total": end - start }));
    };
    let cut = Cut {
        input,
        output,
        start,
        end,
        exact,
    };
    let result = cut_video_job(job_id, &cut, &jobs, &report).await;
    jobs.finish(job_id);
    result
}

/// Where ffmpeg writes first: next to the output, so that the finished file only needs renaming. The name depends on
/// the output alone, so what a crash left behind is overwritten by the next cut.
fn tmp_path(output: &Path) -> Option<PathBuf> {
    let name = output.file_name()?.to_string_lossy();
    Some(output.with_file_name(format!(".fm-cut-{name}")))
}

async fn cut_video_job(
    job_id: u64,
    cut: &Cut,
    jobs: &Jobs,
    report: &(dyn Fn(f64) + Send + Sync),
) -> Result<(), String> {
    if jobs.is_cancelled(job_id) {
        return Err(CANCELLED.to_string());
    }
    if !(cut.start.is_finite() && cut.end.is_finite() && cut.start >= 0.0 && cut.start < cut.end) {
        return Err("The end must be after the start".to_string());
    }
    if !Path::new(&cut.input).is_file() {
        return Err("The video no longer exists".to_string());
    }
    let output = Path::new(&cut.output);
    let (Some(tmp), Some(dir)) = (tmp_path(output), output.parent()) else {
        return Err("Invalid output path".to_string());
    };
    let codec = if cut.exact {
        Some(detect_video_codec(&cut.input).await?)
    } else {
        None
    };
    tokio::fs::create_dir_all(dir)
        .await
        .map_err(|e| format!("Cannot create {}: {e}", dir.display()))?;

    let mut cmd = ffmpeg_command();
    cmd.args(cut_args(&cut.input, cut.start, cut.end, codec.as_deref()));
    let tmp_name = tmp.to_string_lossy();
    run_ffmpeg(cmd, &tmp_name, jobs, job_id, STALL_TIMEOUT, report).await?;
    let result = replace_output(&tmp, output).await;
    if result.is_err() {
        let _ = tokio::fs::remove_file(&tmp).await;
    }
    result
}

/// Puts the finished segment in the place of an earlier one, which stays if the new one is empty.
async fn replace_output(tmp: &Path, output: &Path) -> Result<(), String> {
    let len = tokio::fs::metadata(tmp)
        .await
        .map_err(|e| format!("Output verification failed: {e}"))?
        .len();
    if len == 0 {
        return Err("The segment is empty".to_string());
    }
    tokio::fs::rename(tmp, output)
        .await
        .map_err(|e| format!("Cannot write {}: {e}", output.display()))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn run(cut: &Cut, jobs: &Jobs, job: u64) -> Result<(), String> {
        tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap()
            .block_on(cut_video_job(job, cut, jobs, &|_| {}))
    }

    fn cut(input: &Path, output: &Path, start: f64, end: f64) -> Cut {
        Cut {
            input: input.to_string_lossy().into_owned(),
            output: output.to_string_lossy().into_owned(),
            start,
            end,
            exact: false,
        }
    }

    fn test_dir(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("fm-cut-{name}-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn rejects_times_that_are_no_segment() {
        let jobs = Jobs::default();
        let missing = Path::new("/definitely/missing/clip.mp4");
        for (start, end) in [(5.0, 5.0), (5.0, 1.0), (-1.0, 5.0), (f64::NAN, 5.0)] {
            let result = run(&cut(missing, missing, start, end), &jobs, jobs.allocate());
            assert_eq!(result, Err("The end must be after the start".to_string()));
        }
    }

    #[test]
    fn stops_before_work_when_cancelled() {
        let jobs = Jobs::default();
        let job = jobs.allocate();
        jobs.cancel(job);
        let missing = Path::new("/definitely/missing/clip.mp4");
        assert_eq!(
            run(&cut(missing, missing, 0.0, 1.0), &jobs, job),
            Err(CANCELLED.to_string())
        );
    }

    #[test]
    fn a_failed_cut_keeps_the_earlier_segment_and_the_input() {
        let dir = test_dir("failed");
        let (input, output) = (dir.join("clip.mp4"), dir.join("clip").join("clip 1.mp4"));
        std::fs::create_dir_all(output.parent().unwrap()).unwrap();
        std::fs::write(&input, b"not a video").unwrap();
        std::fs::write(&output, b"earlier").unwrap();
        let jobs = Jobs::default();
        // fails with or without ffmpeg installed
        let result = run(&cut(&input, &output, 0.0, 1.0), &jobs, jobs.allocate());
        let (kept, source) = (std::fs::read(&output), std::fs::read(&input));
        let tmp_left = tmp_path(&output).unwrap().exists();
        let _ = std::fs::remove_dir_all(&dir);
        assert!(result.is_err());
        assert_eq!(kept.unwrap(), b"earlier");
        assert_eq!(source.unwrap(), b"not a video");
        assert!(!tmp_left);
    }

    #[test]
    fn replace_output_overwrites_the_earlier_segment_unless_the_new_one_is_empty() {
        let runtime = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap();
        let dir = test_dir("replace");
        let output = dir.join("clip 1.mp4");
        let tmp = tmp_path(&output).unwrap();
        std::fs::write(&output, b"earlier").unwrap();
        std::fs::write(&tmp, b"").unwrap();
        let empty = runtime.block_on(replace_output(&tmp, &output));
        let after_empty = std::fs::read(&output).unwrap();
        std::fs::write(&tmp, b"new").unwrap();
        let full = runtime.block_on(replace_output(&tmp, &output));
        let after_full = std::fs::read(&output).unwrap();
        let _ = std::fs::remove_dir_all(&dir);
        assert!(empty.is_err());
        assert_eq!(after_empty, b"earlier");
        assert_eq!(full, Ok(()));
        assert_eq!(after_full, b"new");
    }

    /// When the first flash and the first beep of a video made by `flashes_and_beeps` begin, in seconds
    fn first_flash_and_beep(video: &str) -> (f64, f64) {
        let output = std::process::Command::new("ffmpeg")
            .args(["-hide_banner", "-i", video])
            .args(["-vf", "negate,blackdetect=d=0.02:pix_th=0.5"])
            .args(["-af", "silencedetect=n=-30dB:d=0.3"])
            .args(["-f", "null", "-"])
            .output()
            .unwrap();
        let log = String::from_utf8_lossy(&output.stderr).into_owned();
        let first = |name: &str| -> f64 {
            let rest = &log[log
                .find(name)
                .unwrap_or_else(|| panic!("no {name} in {log}"))
                + name.len()..];
            let number = rest.trim_start().split([' ', '\n', '\r']).next().unwrap();
            number.parse().unwrap()
        };
        // negated, a flash is black; a silence ends where a beep begins
        (first("black_start:"), first("silence_end:"))
    }

    /// 10 s of black and silence with a flash and a beep of 0.1 s at every full second; keyframes every 5 s
    fn flashes_and_beeps(path: &Path) {
        let made = std::process::Command::new("ffmpeg")
            .args(["-v", "error", "-y", "-f", "lavfi", "-i"])
            .arg("color=black:s=160x120:r=25:d=10,drawbox=c=white:t=fill:enable='lt(mod(t,1),0.1)'")
            .args(["-f", "lavfi", "-i"])
            .arg("aevalsrc='if(lt(mod(t,1),0.1),sin(2*PI*1000*t),0)':d=10:s=48000")
            .args(["-c:v", "libx264", "-g", "125", "-sc_threshold", "0"])
            .args(["-c:a", "aac"])
            .arg(path)
            .status()
            .unwrap();
        assert!(made.success());
    }

    /// Whole run with the installed ffmpeg; run it with `cargo test -- --ignored`, as CI does on Linux
    #[test]
    #[ignore = "needs ffmpeg"]
    fn cuts_a_real_video_in_sync_and_replaces_the_earlier_segment() {
        let dir = test_dir("real");
        let jobs = Jobs::default();
        // 3.5 is far from the keyframes at 0 and 5. MP4 hides what comes before the start with an edit list, MKV
        // cannot: there a copy starts at the keyframe, and sound that begins too early shows
        for (extension, exact, end) in [
            ("mp4", false, 6.0),
            ("mp4", true, 6.0),
            ("mp4", true, 5.0),
            ("mkv", true, 6.0),
        ] {
            let input = dir.join(format!("my clip.{extension}"));
            flashes_and_beeps(&input);
            let output = dir.join("my clip").join(format!("my clip 1.{extension}"));
            let cut = Cut {
                exact,
                ..cut(&input, &output, 3.5, end)
            };
            assert_eq!(run(&cut, &jobs, jobs.allocate()), Ok(()));
            let length = tokio::runtime::Builder::new_current_thread()
                .enable_all()
                .build()
                .unwrap()
                .block_on(super::super::ffmpeg::video_duration(&cut.output))
                .unwrap();
            assert!(
                (length - (end - 3.5)).abs() < 0.2,
                "{extension}, exact {exact}: {length} s"
            );
            // both begin at 4.0 in the input
            let (flash, beep) = first_flash_and_beep(&cut.output);
            assert!(
                (flash - 0.5).abs() < 0.1,
                "{extension}, exact {exact}: flash at {flash} s"
            );
            assert!(
                (beep - 0.5).abs() < 0.1,
                "{extension}, exact {exact}: beep at {beep} s"
            );
        }
        // one segment per format, no temporary files, and the inputs are still there
        let count = |dir: &Path| std::fs::read_dir(dir).unwrap().count();
        let (segments, all) = (count(&dir.join("my clip")), count(&dir));
        let _ = std::fs::remove_dir_all(&dir);
        assert_eq!((segments, all), (2, 3));
    }
}
