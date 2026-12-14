// @test-skip: a manual real-machine check binary; its logic is native_speech::check.
//! The native voice's real-machine check (ADR 054): lists the voices (the
//! Premium ones included), writes an utterance to audio buffers and speaks
//! one aloud, asserting its start and finish events. macOS only; runs on the
//! main thread, as AVFoundation's callbacks need its run loop.
//!
//! `cargo run -p workstreams --example native_speech_check` (or `npm run check:native-speech`).

#[cfg(target_os = "macos")]
fn main() {
    match workstreams_lib::native_speech::check::run(std::time::Duration::from_secs(20)) {
        Ok(report) => {
            print!("{report}");
            println!("native speech check: OK");
        }
        Err(report) => {
            eprint!("{report}");
            eprintln!("\nnative speech check: FAILED");
            std::process::exit(1);
        }
    }
}

#[cfg(not(target_os = "macos"))]
fn main() {
    println!("native speech check: skipped (macOS only)");
}
