//! Records the ffmpeg processes the app starts, one file per process named by its pid and holding the app's pid.
//! An app that is killed (crash, force quit, `tauri dev` rebuilding) cannot stop its ffmpeg, which then runs on
//! next to the job the restarted app begins on the same video, both writing the same file. At the next start such
//! a leftover is stopped before the watcher runs its first job.

use std::fs;
use std::path::PathBuf;

/// Looking at and stopping processes; replaced in tests.
pub trait Processes {
    fn is_alive(&self, pid: u32) -> bool;
    fn is_ffmpeg(&self, pid: u32) -> bool;
    fn kill(&self, pid: u32);
}

pub struct PidRecords {
    dir: PathBuf,
}

impl PidRecords {
    pub fn new(dir: PathBuf) -> Self {
        Self { dir }
    }

    /// Best effort: without the record the app works as before, only a leftover would not be found.
    pub fn record(&self, ffmpeg_pid: u32) {
        let _ = fs::create_dir_all(&self.dir).and_then(|()| {
            fs::write(
                self.dir.join(ffmpeg_pid.to_string()),
                std::process::id().to_string(),
            )
        });
    }

    pub fn forget(&self, ffmpeg_pid: u32) {
        let _ = fs::remove_file(self.dir.join(ffmpeg_pid.to_string()));
    }

    /// Stops each recorded ffmpeg whose app is gone. The records of an app that still runs (a second instance) are
    /// kept; a pid that now belongs to another program is never stopped.
    pub fn stop_orphans(&self, processes: &impl Processes) {
        let Ok(entries) = fs::read_dir(&self.dir) else {
            return;
        };
        for entry in entries.flatten() {
            let path = entry.path();
            let ffmpeg_pid = entry
                .file_name()
                .to_str()
                .and_then(|n| n.parse::<u32>().ok());
            let app_pid = fs::read_to_string(&path)
                .ok()
                .and_then(|c| c.trim().parse::<u32>().ok());
            let (Some(ffmpeg_pid), Some(app_pid)) = (ffmpeg_pid, app_pid) else {
                let _ = fs::remove_file(&path);
                continue;
            };
            if processes.is_alive(app_pid) {
                continue;
            }
            if processes.is_alive(ffmpeg_pid) && processes.is_ffmpeg(ffmpeg_pid) {
                processes.kill(ffmpeg_pid);
            }
            let _ = fs::remove_file(&path);
        }
    }
}

/// The processes of the operating system.
pub struct OsProcesses;

impl Processes for OsProcesses {
    #[cfg(unix)]
    fn is_alive(&self, pid: u32) -> bool {
        // signal 0 only checks; EPERM means the process exists but belongs to someone else
        let result = unsafe { libc::kill(pid as libc::pid_t, 0) };
        result == 0 || std::io::Error::last_os_error().raw_os_error() == Some(libc::EPERM)
    }

    #[cfg(windows)]
    fn is_alive(&self, pid: u32) -> bool {
        windows_image_name(pid).is_some()
    }

    #[cfg(unix)]
    fn is_ffmpeg(&self, pid: u32) -> bool {
        // `comm` is the executable: a full path on macOS, the bare name on Linux
        std::process::Command::new("ps")
            .args(["-p", &pid.to_string(), "-o", "comm="])
            .output()
            .ok()
            .map(|out| String::from_utf8_lossy(&out.stdout).trim().to_string())
            .is_some_and(|comm| comm.rsplit('/').next() == Some("ffmpeg"))
    }

    #[cfg(windows)]
    fn is_ffmpeg(&self, pid: u32) -> bool {
        windows_image_name(pid).is_some_and(|name| name.eq_ignore_ascii_case("ffmpeg.exe"))
    }

    fn kill(&self, pid: u32) {
        crate::watcher::kill_pid(pid);
    }
}

/// The executable name of process `pid`, from `tasklist`; None if there is no such process.
#[cfg(windows)]
fn windows_image_name(pid: u32) -> Option<String> {
    use std::os::windows::process::CommandExt;
    const CREATE_NO_WINDOW: u32 = 0x0800_0000;
    let out = std::process::Command::new("tasklist")
        .args(["/FI", &format!("PID eq {pid}"), "/FO", "CSV", "/NH"])
        .creation_flags(CREATE_NO_WINDOW)
        .output()
        .ok()?;
    // `"ffmpeg.exe","1234",...`, or an INFO line without quotes when no process matches
    let line = String::from_utf8_lossy(&out.stdout);
    let name = line.trim().strip_prefix('"')?.split('"').next()?;
    Some(name.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::cell::RefCell;
    use std::collections::HashSet;
    use std::sync::atomic::{AtomicUsize, Ordering};

    struct TempDir(PathBuf);

    impl TempDir {
        fn new() -> Self {
            static COUNTER: AtomicUsize = AtomicUsize::new(0);
            let path = std::env::temp_dir().join(format!(
                "fm-pids-{}-{}",
                std::process::id(),
                COUNTER.fetch_add(1, Ordering::Relaxed)
            ));
            Self(path)
        }
    }

    impl Drop for TempDir {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    #[derive(Default)]
    struct FakeProcesses {
        alive: HashSet<u32>,
        ffmpeg: HashSet<u32>,
        killed: RefCell<Vec<u32>>,
    }

    impl Processes for FakeProcesses {
        fn is_alive(&self, pid: u32) -> bool {
            self.alive.contains(&pid)
        }
        fn is_ffmpeg(&self, pid: u32) -> bool {
            self.ffmpeg.contains(&pid)
        }
        fn kill(&self, pid: u32) {
            self.killed.borrow_mut().push(pid);
        }
    }

    /// A record as a previous app with pid `app_pid` left it
    fn leftover(dir: &TempDir, ffmpeg_pid: u32, app_pid: u32) {
        fs::create_dir_all(&dir.0).unwrap();
        fs::write(dir.0.join(ffmpeg_pid.to_string()), app_pid.to_string()).unwrap();
    }

    fn records_in(dir: &TempDir) -> Vec<String> {
        let mut names: Vec<String> = fs::read_dir(&dir.0)
            .map(|d| {
                d.map(|e| e.unwrap().file_name().to_string_lossy().into_owned())
                    .collect()
            })
            .unwrap_or_default();
        names.sort();
        names
    }

    #[test]
    fn records_a_process_with_the_app_pid_and_forgets_it() {
        let dir = TempDir::new();
        let records = PidRecords::new(dir.0.clone());
        records.record(4242);
        assert_eq!(
            fs::read_to_string(dir.0.join("4242")).unwrap(),
            std::process::id().to_string()
        );
        records.forget(4242);
        assert!(records_in(&dir).is_empty());
    }

    #[test]
    fn stops_the_ffmpeg_of_an_app_that_is_gone() {
        let dir = TempDir::new();
        leftover(&dir, 100, 900);
        let processes = FakeProcesses {
            alive: HashSet::from([100]),
            ffmpeg: HashSet::from([100]),
            ..Default::default()
        };
        PidRecords::new(dir.0.clone()).stop_orphans(&processes);
        assert_eq!(*processes.killed.borrow(), [100]);
        assert!(records_in(&dir).is_empty());
    }

    #[test]
    fn leaves_the_ffmpeg_of_another_running_app_alone() {
        let dir = TempDir::new();
        leftover(&dir, 100, 900);
        let processes = FakeProcesses {
            alive: HashSet::from([100, 900]),
            ffmpeg: HashSet::from([100]),
            ..Default::default()
        };
        PidRecords::new(dir.0.clone()).stop_orphans(&processes);
        assert!(processes.killed.borrow().is_empty());
        assert_eq!(records_in(&dir), ["100"]);
    }

    #[test]
    fn never_stops_a_process_that_took_over_the_pid() {
        let dir = TempDir::new();
        leftover(&dir, 100, 900);
        let processes = FakeProcesses {
            alive: HashSet::from([100]),
            ..Default::default()
        };
        PidRecords::new(dir.0.clone()).stop_orphans(&processes);
        assert!(processes.killed.borrow().is_empty());
        assert!(records_in(&dir).is_empty());
    }

    #[test]
    fn removes_unreadable_records() {
        let dir = TempDir::new();
        fs::create_dir_all(&dir.0).unwrap();
        fs::write(dir.0.join("not-a-pid"), "x").unwrap();
        fs::write(dir.0.join("100"), "garbage").unwrap();
        let processes = FakeProcesses {
            alive: HashSet::from([100]),
            ffmpeg: HashSet::from([100]),
            ..Default::default()
        };
        PidRecords::new(dir.0.clone()).stop_orphans(&processes);
        assert!(processes.killed.borrow().is_empty());
        assert!(records_in(&dir).is_empty());
    }

    #[cfg(unix)]
    #[test]
    fn os_processes_see_this_process_alive_and_not_as_ffmpeg() {
        let own = std::process::id();
        assert!(OsProcesses.is_alive(own));
        assert!(!OsProcesses.is_ffmpeg(own));
        assert!(!OsProcesses.is_alive(i32::MAX as u32));
    }

    #[cfg(unix)]
    #[test]
    fn stops_a_real_leftover_ffmpeg_of_a_killed_app() {
        let dir = TempDir::new();
        fs::create_dir_all(&dir.0).unwrap();
        // a stand-in for ffmpeg: `sleep` under the name ffmpeg
        let fake_ffmpeg = dir.0.join("ffmpeg");
        fs::copy("/bin/sleep", &fake_ffmpeg).unwrap();
        let mut ffmpeg = std::process::Command::new(&fake_ffmpeg)
            .arg("30")
            .spawn()
            .unwrap();
        // a stand-in for the killed app: a process that has ended
        let mut app = std::process::Command::new("true").spawn().unwrap();
        app.wait().unwrap();

        let records = PidRecords::new(dir.0.join("records"));
        fs::create_dir_all(dir.0.join("records")).unwrap();
        fs::write(
            dir.0.join("records").join(ffmpeg.id().to_string()),
            app.id().to_string(),
        )
        .unwrap();
        records.stop_orphans(&OsProcesses);

        let status = ffmpeg.wait().unwrap();
        assert!(!status.success(), "the leftover ffmpeg was not stopped");
    }

    #[test]
    fn works_without_a_record_folder() {
        let dir = TempDir::new();
        PidRecords::new(dir.0.clone()).stop_orphans(&FakeProcesses::default());
    }
}
