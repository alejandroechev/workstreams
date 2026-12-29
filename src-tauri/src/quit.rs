//! Quitting without freezing the window: what the app started is stopped on
//! background threads while the UI shows how far it got, then the app exits.

use std::sync::atomic::{AtomicU8, Ordering};
use std::time::Duration;
use tauri::{AppHandle, Emitter, Manager};

/// The app exits after this long even if something didn't stop. Each part
/// gives up sooner by itself.
const LIMIT: Duration = Duration::from_secs(8);
const PART: Duration = Duration::from_secs(2);

/// Running, then stopping what it started, then free to exit.
struct Quit(AtomicU8);

impl Quit {
    /// True for the first caller only.
    fn begin(&self) -> bool {
        self.0
            .compare_exchange(0, 1, Ordering::SeqCst, Ordering::SeqCst)
            .is_ok()
    }

    fn finish(&self) {
        self.0.store(2, Ordering::SeqCst);
    }

    fn finished(&self) -> bool {
        self.0.load(Ordering::SeqCst) == 2
    }
}

static QUIT: Quit = Quit(AtomicU8::new(0));

/// Whether everything was stopped, so the app may exit.
pub fn finished() -> bool {
    QUIT.finished()
}

/// Runs `work` on a thread of its own and waits for it up to `limit`. True
/// when it ended in time.
fn within(limit: Duration, work: impl FnOnce() + Send + 'static) -> bool {
    let (done, ended) = std::sync::mpsc::channel();
    std::thread::spawn(move || {
        work();
        let _ = done.send(());
    });
    ended.recv_timeout(limit).is_ok()
}

/// Starts quitting, once; returns at once.
pub fn begin(app: &AppHandle) {
    if !QUIT.begin() {
        return;
    }
    let app = app.clone();
    std::thread::spawn(move || {
        let stopping = app.clone();
        if !within(LIMIT, move || stop_everything(&stopping)) {
            eprintln!("[quit] something didn't stop in time; exiting anyway");
        }
        QUIT.finish();
        app.exit(0);
    });
}

fn stop_everything(app: &AppHandle) {
    std::thread::scope(|scope| {
        scope.spawn(|| {
            app.state::<crate::AppState>()
                .pty
                .close_all(&|closed, total| {
                    let _ = app.emit(
                        "app-closing",
                        serde_json::json!({ "closed": closed, "total": total }),
                    );
                });
        });
        // Pair Pilot's run_command process groups (ADR 051).
        scope.spawn(|| {
            if let Some(pair) = app.try_state::<crate::pair_pilot::PairPilotState>() {
                pair.commands.kill_all();
            }
        });
        scope.spawn(|| {
            if let Some(runtime) = crate::pipelines::runtime() {
                runtime.kill_all(PART);
            }
        });
        scope.spawn(crate::agent_turn::stop_all);
        // Nothing new starts, every generation is cancelled, and their
        // workers get a moment to remove their run folders (ADR 048).
        scope.spawn(|| crate::diagram_image::jobs().shutdown(PART));
    });
}

#[tauri::command]
pub(crate) fn quit_app(app: AppHandle) {
    begin(&app);
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::Instant;

    #[test]
    fn quitting_begins_once_and_the_app_may_exit_only_when_it_finished() {
        let quit = Quit(AtomicU8::new(0));
        assert!(!quit.finished());
        assert!(quit.begin());
        assert!(!quit.begin(), "a second click changes nothing");
        assert!(!quit.finished());
        quit.finish();
        assert!(quit.finished());
        assert!(!quit.begin());
    }

    #[test]
    fn something_that_never_stops_does_not_hold_the_exit() {
        let began = Instant::now();
        assert!(!within(Duration::from_millis(50), || {
            std::thread::sleep(Duration::from_secs(5))
        }));
        assert!(began.elapsed() < Duration::from_secs(2));
        assert!(within(Duration::from_secs(5), || {}));
    }
}
