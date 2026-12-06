use serde_json::json;
use std::{
    cell::RefCell,
    path::{Path, PathBuf},
    sync::{
        atomic::{AtomicU64, Ordering},
        Arc, Condvar, Mutex, OnceLock,
    },
    thread,
    time::{Duration, SystemTime, UNIX_EPOCH},
};

static TAKE: AtomicU64 = AtomicU64::new(0);
static FILE: OnceLock<Option<PathBuf>> = OnceLock::new();
static WRITE: Mutex<u64> = Mutex::new(0);

thread_local! {
    static INPUT: RefCell<Option<Scope>> = const { RefCell::new(None) };
}

struct Scope {
    run_id: String,
    pid: u64,
    take: Option<u64>,
    stopped: Arc<(Mutex<bool>, Condvar)>,
}

pub fn with_target<T>(run: Option<&str>, pid: u64, work: impl FnOnce() -> T) -> T {
    let Some(run_id) = run.filter(|id| !id.is_empty() && id.len() <= 256) else {
        return work();
    };
    INPUT.with(|input| {
        let previous = input.replace(Some(Scope {
            run_id: run_id.to_owned(),
            pid,
            take: None,
            stopped: Arc::new((Mutex::new(false), Condvar::new())),
        }));
        let result = work();
        if let Some(scope) = input.replace(previous) {
            if let Some(take) = scope.take {
                let (lock, wake) = &*scope.stopped;
                let mut stopped = lock.lock().unwrap();
                *stopped = true;
                wake.notify_one();
                publish(take, &scope.run_id, scope.pid, false);
            }
        }
        result
    })
}

/// Call only after input was emitted or the target acquired the foreground.
pub fn took_foreground() {
    INPUT.with_borrow_mut(|input| {
        let Some(scope) = input.as_mut().filter(|scope| scope.take.is_none()) else {
            return;
        };
        let take = TAKE.fetch_add(1, Ordering::Relaxed) + 1;
        scope.take = Some(take);
        publish(take, &scope.run_id, scope.pid, true);
        let stopped = Arc::clone(&scope.stopped);
        let run_id = scope.run_id.clone();
        let pid = scope.pid;
        thread::spawn(move || {
            let (lock, wake) = &*stopped;
            let mut done = lock.lock().unwrap();
            while !*done {
                let (next, timeout) = wake.wait_timeout(done, Duration::from_secs(1)).unwrap();
                done = next;
                if !*done && timeout.timed_out() {
                    publish(take, &run_id, pid, true);
                }
            }
        });
    });
}

fn publish(take: u64, run_id: &str, pid: u64, active: bool) {
    let Some(file) = FILE.get_or_init(|| {
        std::env::current_exe()
            .ok()
            .as_deref()
            .and_then(Path::parent)
            .map(|dir| dir.join("foreground.json"))
    }) else {
        return;
    };
    let mut newest = WRITE.lock().unwrap();
    if take < *newest {
        return;
    }
    *newest = take;
    let now = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64;
    let helper = std::process::id();
    let data = json!({
        "v": 1, "active": active, "helperPid": helper, "takeId": take, "runId": run_id,
        "updatedAt": now, "expiresAt": now + if active { 2500 } else { 350 }, "targetPid": pid,
    });
    let temp = file.with_file_name(format!("foreground-{helper}.tmp"));
    if std::fs::write(&temp, data.to_string()).is_ok() {
        let _ = std::fs::rename(&temp, file);
    }
}
