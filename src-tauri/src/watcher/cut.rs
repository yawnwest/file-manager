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
    let result = run_ffmpeg(cmd, &tmp_name, jobs, job_id, STALL_TIMEOUT, report).await;
    let result = if jobs.is_cancelled(job_id) {
        Err(CANCELLED.to_string())
    } else {
        match result {
            Ok(()) => replace_output(&tmp, output).await,
            Err(e) => Err(e),
        }
    };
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

    /// Whole run with the installed ffmpeg; run it with `cargo test -- --ignored`
    #[test]
    #[ignore = "needs ffmpeg"]
    fn cuts_a_real_video_fast_and_exact_and_again() {
        let dir = test_dir("real");
        let input = dir.join("my clip.mp4");
        let made = std::process::Command::new("ffmpeg")
            .args(["-v", "error", "-y", "-f", "lavfi", "-i"])
            .arg("testsrc=d=10:s=160x120:r=25")
            .args(["-f", "lavfi", "-i", "sine=d=10", "-g", "125"])
            .arg(&input)
            .status()
            .unwrap();
        assert!(made.success());
        let output = dir.join("my clip").join("my clip 1.mp4");
        let jobs = Jobs::default();
        for (exact, end) in [(false, 6.0), (true, 6.0), (true, 4.0)] {
            let cut = Cut {
                exact,
                ..cut(&input, &output, 3.0, end)
            };
            assert_eq!(run(&cut, &jobs, jobs.allocate()), Ok(()));
            let length = tokio::runtime::Builder::new_current_thread()
                .enable_all()
                .build()
                .unwrap()
                .block_on(super::super::ffmpeg::video_duration(&cut.output))
                .unwrap();
            assert!((length - (end - 3.0)).abs() < 0.2, "{exact}: {length}");
        }
        let files = std::fs::read_dir(output.parent().unwrap()).unwrap().count();
        assert!(input.exists());
        let _ = std::fs::remove_dir_all(&dir);
        assert_eq!(files, 1);
    }
}
