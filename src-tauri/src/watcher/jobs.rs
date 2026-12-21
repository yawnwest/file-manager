//! The registry of video jobs: which are running (with their ffmpeg process) and which were cancelled.

use std::collections::{HashMap, HashSet};
use std::sync::Mutex;

#[cfg(windows)]
use super::CREATE_NO_WINDOW;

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
    pub(super) fn allocate(&self) -> u64 {
        let mut inner = self.lock();
        inner.next_id += 1;
        let job = inner.next_id;
        inner.active.insert(job);
        job
    }

    pub(super) fn cancel(&self, job: u64) {
        let mut inner = self.lock();
        if !inner.active.contains(&job) {
            return;
        }
        inner.cancelled.insert(job);
        if let Some(&pid) = inner.running.get(&job) {
            kill_pid(pid);
        }
    }

    pub(super) fn is_cancelled(&self, job: u64) -> bool {
        self.lock().cancelled.contains(&job)
    }

    /// Records the ffmpeg process of `job`. Returns false if the job was cancelled before, in which case
    /// the caller must stop the process itself. Check and insert share one lock, so no cancel slips through.
    pub(super) fn register(&self, job: u64, pid: u32) -> bool {
        let mut inner = self.lock();
        if inner.cancelled.contains(&job) {
            return false;
        }
        inner.running.insert(job, pid);
        drop(inner);
        self.record_pid(pid);
        true
    }

    pub(super) fn unregister(&self, job: u64) {
        let pid = self.lock().running.remove(&job);
        self.forget_pid(pid);
    }

    /// Forgets the job once `process_video` returns.
    pub(super) fn finish(&self, job: u64) {
        let mut inner = self.lock();
        inner.active.remove(&job);
        let pid = inner.running.remove(&job);
        inner.cancelled.remove(&job);
        drop(inner);
        self.forget_pid(pid);
    }

    /// Cancels every job handed out and not finished yet, killing the running ffmpeg processes.
    pub(super) fn cancel_all(&self) {
        let mut inner = self.lock();
        let active: Vec<u64> = inner.active.iter().copied().collect();
        inner.cancelled.extend(active);
        for &pid in inner.running.values() {
            kill_pid(pid);
        }
    }

    pub(super) fn is_idle(&self) -> bool {
        self.lock().active.is_empty()
    }

    pub fn kill_all(&self) {
        for &pid in self.lock().running.values() {
            kill_pid(pid);
        }
    }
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

    #[cfg(unix)]
    #[test]
    fn cancel_kills_the_registered_process() {
        use tokio::process::Command;
        use tokio::time::{Duration, timeout};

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
}
