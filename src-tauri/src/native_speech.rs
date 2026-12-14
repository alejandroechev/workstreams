//! Pair Pilot's native voice (ADR 054): macOS's `AVSpeechSynthesizer`, which
//! offers the Premium and Enhanced voices that WebKit's `speechSynthesis`
//! hides. One synthesizer, created and driven on the main thread (AppKit's
//! run loop delivers its delegate callbacks there); each sentence is an
//! utterance with an id, and its start, finish and cancel are emitted as
//! `pair-speech` events. The tile's speech coordinator stays in TypeScript;
//! this is only the engine, and the WebView voice is the fallback elsewhere.

use serde::Serialize;

pub const SPEECH_EVENT: &str = "pair-speech";

/// A voice the synthesizer offers.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct NativeVoice {
    pub id: String,
    /// "Ava (Premium)": the voice's name with its quality, as the picker shows it.
    pub name: String,
    pub language: String,
    pub quality: &'static str,
}

/// What happened to an utterance.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct SpeechEvent {
    pub utterance: String,
    /// "start", "finish" or "cancel".
    pub kind: &'static str,
}

/// `AVSpeechSynthesisVoiceQuality` (1 default, 2 enhanced, 3 premium) as a label.
pub fn quality_label(raw: isize) -> &'static str {
    match raw {
        3 => "premium",
        2 => "enhanced",
        _ => "default",
    }
}

/// The picker's name: "Ava (Premium)", "Zoe (Enhanced)", or the plain name.
pub fn voice_label(name: &str, quality: &str) -> String {
    // macOS already names some voices "Ava (Premium)"; never say it twice.
    let base = name
        .trim_end_matches(" (Premium)")
        .trim_end_matches(" (Enhanced)");
    match quality {
        "premium" => format!("{base} (Premium)"),
        "enhanced" => format!("{base} (Enhanced)"),
        _ => base.to_string(),
    }
}

fn quality_rank(quality: &str) -> u8 {
    match quality {
        "premium" => 0,
        "enhanced" => 1,
        _ => 2,
    }
}

/// Premium first, then Enhanced, then the rest; by name within each.
pub fn sort_voices(voices: &mut [NativeVoice]) {
    voices.sort_by(|a, b| {
        quality_rank(a.quality)
            .cmp(&quality_rank(b.quality))
            .then_with(|| a.name.cmp(&b.name))
            .then_with(|| a.id.cmp(&b.id))
    });
}

/// Whether a stop for `requested` may stop the synthesizer, given the
/// utterances still queued or speaking (review #2): only if one of them is
/// pending, so a late stop never cuts a newer sentence. `None` stops all.
pub fn should_stop(pending: &[String], requested: Option<&[String]>) -> bool {
    match requested {
        None => !pending.is_empty(),
        Some(ids) => ids.iter().any(|id| pending.contains(id)),
    }
}

/// Maps the WebView-style rate (1 = normal) to `AVSpeechUtterance`'s range:
/// 1 is the default rate, 0.5 half of it, and above 1 the rest of the way to
/// the maximum by 2; clamped to `[min, max]`.
pub fn av_rate(web_rate: f64, min: f32, max: f32, default: f32) -> f32 {
    let r = if web_rate.is_finite() { web_rate } else { 1.0 };
    let mapped = if r <= 1.0 {
        f64::from(default) * r
    } else {
        f64::from(default) + (f64::from(max) - f64::from(default)) * (r - 1.0)
    };
    (mapped as f32).clamp(min, max)
}

#[cfg(target_os = "macos")]
pub mod mac {
    //! The engine itself. Everything here runs on the main thread.

    use super::{quality_label, sort_voices, voice_label, NativeVoice, SpeechEvent};
    use objc2::rc::Retained;
    use objc2::runtime::ProtocolObject;
    use objc2::{define_class, msg_send, AllocAnyThread, DefinedClass, MainThreadMarker};
    use objc2_avf_audio::{
        AVSpeechBoundary, AVSpeechSynthesisVoice, AVSpeechSynthesizer, AVSpeechSynthesizerDelegate,
        AVSpeechUtterance, AVSpeechUtteranceDefaultSpeechRate, AVSpeechUtteranceMaximumSpeechRate,
        AVSpeechUtteranceMinimumSpeechRate,
    };
    use objc2_foundation::{NSObject, NSObjectProtocol, NSString};
    use std::cell::RefCell;
    use std::collections::HashMap;
    use std::sync::{Arc, Mutex};

    pub type Emit = Arc<dyn Fn(SpeechEvent) + Send + Sync>;

    pub struct DelegateIvars {
        emit: Emit,
        /// Utterance (by address) → its id, while it is queued or speaking.
        ids: Mutex<HashMap<usize, String>>,
    }

    define_class!(
        #[unsafe(super(NSObject))]
        // AVFoundation may call a delegate on any thread: it only touches thread-safe state.
        #[name = "WorkstreamsPairSpeechDelegate"]
        #[ivars = DelegateIvars]
        pub struct Delegate;

        unsafe impl NSObjectProtocol for Delegate {}

        unsafe impl AVSpeechSynthesizerDelegate for Delegate {
            #[unsafe(method(speechSynthesizer:didStartSpeechUtterance:))]
            fn did_start(&self, _s: &AVSpeechSynthesizer, u: &AVSpeechUtterance) {
                self.fire(u, "start", false);
            }

            #[unsafe(method(speechSynthesizer:didFinishSpeechUtterance:))]
            fn did_finish(&self, _s: &AVSpeechSynthesizer, u: &AVSpeechUtterance) {
                self.fire(u, "finish", true);
            }

            #[unsafe(method(speechSynthesizer:didCancelSpeechUtterance:))]
            fn did_cancel(&self, _s: &AVSpeechSynthesizer, u: &AVSpeechUtterance) {
                self.fire(u, "cancel", true);
            }
        }
    );

    impl Delegate {
        fn new(emit: Emit) -> Retained<Self> {
            let this = Self::alloc().set_ivars(DelegateIvars {
                emit,
                ids: Mutex::new(HashMap::new()),
            });
            unsafe { msg_send![super(this), init] }
        }

        fn fire(&self, u: &AVSpeechUtterance, kind: &'static str, last: bool) {
            let key = u as *const AVSpeechUtterance as usize;
            let id = {
                let mut ids = self.ivars().ids.lock().unwrap();
                if last {
                    ids.remove(&key)
                } else {
                    ids.get(&key).cloned()
                }
            };
            if let Some(utterance) = id {
                (self.ivars().emit)(SpeechEvent { utterance, kind });
            }
        }
    }

    /// The installed voices, Premium first.
    pub fn voices() -> Vec<NativeVoice> {
        let all = unsafe { AVSpeechSynthesisVoice::speechVoices() };
        let mut out: Vec<NativeVoice> = all
            .iter()
            .map(|v| unsafe {
                let quality = quality_label(v.quality().0);
                NativeVoice {
                    id: v.identifier().to_string(),
                    name: voice_label(&v.name().to_string(), quality),
                    language: v.language().to_string(),
                    quality,
                }
            })
            .collect();
        sort_voices(&mut out);
        out
    }

    /// One synthesizer and its delegate. Main thread only.
    pub struct Engine {
        synth: Retained<AVSpeechSynthesizer>,
        delegate: Retained<Delegate>,
        /// Utterances still queued or speaking: the synthesizer only holds them weakly in callbacks.
        live: RefCell<HashMap<String, Retained<AVSpeechUtterance>>>,
    }

    impl Engine {
        /// The synthesizer is created (and only used) on the main thread.
        pub fn new(_mtm: MainThreadMarker, emit: Emit) -> Self {
            let synth = unsafe { AVSpeechSynthesizer::new() };
            let delegate = Delegate::new(emit);
            unsafe { synth.setDelegate(Some(ProtocolObject::from_ref(&*delegate))) };
            Self {
                synth,
                delegate,
                live: RefCell::new(HashMap::new()),
            }
        }

        /// The synthesizer's own rate for a WebView-style one.
        pub fn rate(web_rate: f64) -> f32 {
            unsafe {
                super::av_rate(
                    web_rate,
                    AVSpeechUtteranceMinimumSpeechRate,
                    AVSpeechUtteranceMaximumSpeechRate,
                    AVSpeechUtteranceDefaultSpeechRate,
                )
            }
        }

        /// A sentence as an utterance with `voice` (an identifier) and `rate`.
        pub fn utterance(
            text: &str,
            voice: Option<&str>,
            rate: f64,
        ) -> Retained<AVSpeechUtterance> {
            unsafe {
                let u = AVSpeechUtterance::speechUtteranceWithString(&NSString::from_str(text));
                if let Some(id) = voice {
                    if let Some(v) =
                        AVSpeechSynthesisVoice::voiceWithIdentifier(&NSString::from_str(id))
                    {
                        u.setVoice(Some(&v));
                    }
                }
                u.setRate(Self::rate(rate));
                u
            }
        }

        /// Queues `text` as utterance `id`; its start, finish or cancel is emitted.
        pub fn speak(&self, id: &str, text: &str, voice: Option<&str>, rate: f64) {
            let u = Self::utterance(text, voice, rate);
            let key = &*u as *const AVSpeechUtterance as usize;
            self.delegate
                .ivars()
                .ids
                .lock()
                .unwrap()
                .insert(key, id.to_string());
            self.live.borrow_mut().insert(id.to_string(), u.clone());
            unsafe { self.synth.speakUtterance(&u) };
            self.prune();
        }

        /// Stops at once (every queued utterance is cancelled, and says so),
        /// but only if one of `only` is still pending: a stale stop is a no-op.
        pub fn stop(&self, only: Option<&[String]>) {
            let pending: Vec<String> = self
                .delegate
                .ivars()
                .ids
                .lock()
                .unwrap()
                .values()
                .cloned()
                .collect();
            if super::should_stop(&pending, only) {
                unsafe {
                    self.synth
                        .stopSpeakingAtBoundary(AVSpeechBoundary::Immediate)
                };
            }
            self.prune();
        }

        pub fn pause(&self) {
            unsafe {
                self.synth
                    .pauseSpeakingAtBoundary(AVSpeechBoundary::Immediate)
            };
        }

        pub fn resume(&self) {
            unsafe { self.synth.continueSpeaking() };
        }

        pub fn is_speaking(&self) -> bool {
            unsafe { self.synth.isSpeaking() }
        }

        /// Forgets utterances whose events have all been delivered.
        fn prune(&self) {
            let ids = self.delegate.ivars().ids.lock().unwrap();
            let pending: std::collections::HashSet<&String> = ids.values().collect();
            self.live.borrow_mut().retain(|id, _| pending.contains(id));
        }

        pub fn synthesizer(&self) -> &AVSpeechSynthesizer {
            &self.synth
        }
    }
}

// ---------- Tauri wiring ----------

#[cfg(target_os = "macos")]
thread_local! {
    /// The engine lives on the main thread, made on first use.
    static ENGINE: std::cell::RefCell<Option<mac::Engine>> = const { std::cell::RefCell::new(None) };
}

/// Runs `f` with the engine on the main thread and returns its value.
#[cfg(target_os = "macos")]
async fn on_engine<T: Send + 'static>(
    app: tauri::AppHandle,
    f: impl FnOnce(&mac::Engine) -> T + Send + 'static,
) -> Result<T, String> {
    let (tx, rx) = tokio::sync::oneshot::channel();
    let emitter = app.clone();
    app.run_on_main_thread(move || {
        let Some(mtm) = objc2::MainThreadMarker::new() else {
            return;
        };
        let value = ENGINE.with(|cell| {
            let mut slot = cell.borrow_mut();
            let engine = slot.get_or_insert_with(|| {
                let app = emitter.clone();
                mac::Engine::new(
                    mtm,
                    std::sync::Arc::new(move |e: SpeechEvent| {
                        let _ = tauri::Emitter::emit(&app, SPEECH_EVENT, e);
                    }),
                )
            });
            f(engine)
        });
        let _ = tx.send(value);
    })
    .map_err(|e| e.to_string())?;
    rx.await
        .map_err(|_| "The native voice did not answer".to_string())
}

#[cfg(not(target_os = "macos"))]
const UNSUPPORTED: &str = "The native voice is only available on macOS";

/// The installed voices, Premium first.
#[tauri::command]
pub async fn speech_list_voices(app: tauri::AppHandle) -> Result<Vec<NativeVoice>, String> {
    #[cfg(target_os = "macos")]
    {
        on_engine(app, |_| mac::voices()).await
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = app;
        Err(UNSUPPORTED.to_string())
    }
}

/// Queues one sentence; `pair-speech` events report its start and end.
#[tauri::command]
pub async fn speech_speak(
    app: tauri::AppHandle,
    utterance: String,
    text: String,
    voice_id: Option<String>,
    rate: f64,
) -> Result<(), String> {
    #[cfg(target_os = "macos")]
    {
        on_engine(app, move |e| {
            e.speak(&utterance, &text, voice_id.as_deref(), rate)
        })
        .await
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = (app, utterance, text, voice_id, rate);
        Err(UNSUPPORTED.to_string())
    }
}

/// Stops `utterances` if one is still pending (none given: whatever is speaking).
#[tauri::command]
pub async fn speech_stop(
    app: tauri::AppHandle,
    utterances: Option<Vec<String>>,
) -> Result<(), String> {
    #[cfg(target_os = "macos")]
    {
        on_engine(app, move |e| e.stop(utterances.as_deref())).await
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = (app, utterances);
        Err(UNSUPPORTED.to_string())
    }
}

#[tauri::command]
pub async fn speech_pause(app: tauri::AppHandle) -> Result<(), String> {
    #[cfg(target_os = "macos")]
    {
        on_engine(app, |e| e.pause()).await
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = app;
        Err(UNSUPPORTED.to_string())
    }
}

#[tauri::command]
pub async fn speech_resume(app: tauri::AppHandle) -> Result<(), String> {
    #[cfg(target_os = "macos")]
    {
        on_engine(app, |e| e.resume()).await
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = app;
        Err(UNSUPPORTED.to_string())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn labels_the_quality() {
        assert_eq!(quality_label(3), "premium");
        assert_eq!(quality_label(2), "enhanced");
        assert_eq!(quality_label(1), "default");
        assert_eq!(quality_label(0), "default");
        assert_eq!(voice_label("Ava", "premium"), "Ava (Premium)");
        assert_eq!(voice_label("Ava (Premium)", "premium"), "Ava (Premium)");
        assert_eq!(voice_label("Zoe", "enhanced"), "Zoe (Enhanced)");
        assert_eq!(voice_label("Samantha", "default"), "Samantha");
    }

    #[test]
    fn sorts_premium_then_enhanced_then_the_rest() {
        let v = |name: &str, quality: &'static str| NativeVoice {
            id: name.to_lowercase(),
            name: name.to_string(),
            language: "en-US".into(),
            quality,
        };
        let mut voices = vec![
            v("Samantha", "default"),
            v("Zoe (Enhanced)", "enhanced"),
            v("Jamie (Premium)", "premium"),
            v("Ava (Premium)", "premium"),
            v("Albert", "default"),
        ];
        sort_voices(&mut voices);
        let names: Vec<&str> = voices.iter().map(|v| v.name.as_str()).collect();
        assert_eq!(
            names,
            [
                "Ava (Premium)",
                "Jamie (Premium)",
                "Zoe (Enhanced)",
                "Albert",
                "Samantha"
            ]
        );
    }

    #[test]
    fn a_stop_only_reaches_utterances_still_pending() {
        let pending = vec!["n2".to_string()];
        assert!(!should_stop(&pending, Some(&["n1".to_string()])));
        assert!(should_stop(
            &pending,
            Some(&["n1".to_string(), "n2".to_string()])
        ));
        assert!(should_stop(&pending, None));
        assert!(!should_stop(&[], None));
    }

    #[test]
    fn maps_the_rate_into_the_synthesizer_range() {
        // AVFoundation's constants: 0 minimum, 0.5 default, 1 maximum.
        let r = |x: f64| av_rate(x, 0.0, 1.0, 0.5);
        assert_eq!(r(1.0), 0.5);
        assert_eq!(r(0.5), 0.25);
        assert_eq!(r(1.5), 0.75);
        assert_eq!(r(2.0), 1.0);
        assert_eq!(r(9.0), 1.0);
        assert_eq!(r(-1.0), 0.0);
        assert_eq!(r(f64::NAN), 0.5);
    }
}

/// The real-machine check (ADR 054), run by `examples/native_speech_check.rs` on the main
/// thread (`npm run check:native-speech`); libtest runs tests off it, so it is not a unit test.
#[cfg(target_os = "macos")]
pub mod check {
    use super::mac::{voices, Engine};
    use super::SpeechEvent;
    use objc2_foundation::{NSDate, NSRunLoop};
    use std::sync::{Arc, Mutex};
    use std::time::{Duration, Instant};

    /// Lists the voices, writes an utterance to audio buffers, then speaks one
    /// aloud and waits for its start and finish events. Needs the main thread.
    pub fn run(timeout: Duration) -> Result<String, String> {
        let mtm = objc2::MainThreadMarker::new()
            .ok_or("the native voice check must run on the main thread")?;
        let all = voices();
        let premium: Vec<&str> = all
            .iter()
            .filter(|v| v.quality == "premium")
            .map(|v| v.name.as_str())
            .collect();
        let mut report = format!(
            "{} voices; premium: {}\n",
            all.len(),
            if premium.is_empty() {
                "none".to_string()
            } else {
                premium.join(", ")
            }
        );
        let voice = all
            .iter()
            .find(|v| v.quality == "premium" && v.language.starts_with("en"))
            .or_else(|| all.iter().find(|v| v.language.starts_with("en")))
            .ok_or("no English voice is installed")?;
        report.push_str(&format!("voice: {} ({})\n", voice.name, voice.id));

        let events: Arc<Mutex<Vec<SpeechEvent>>> = Arc::default();
        let sink = events.clone();
        let engine = Engine::new(mtm, Arc::new(move |e| sink.lock().unwrap().push(e)));

        // Synthesised to buffers, silently: the voice really renders audio.
        let frames = Arc::new(Mutex::new(0u64));
        {
            let sink = frames.clone();
            let u = Engine::utterance("Pair Pilot voice check.", Some(&voice.id), 1.0);
            let block = block2::RcBlock::new(
                move |buffer: std::ptr::NonNull<objc2_avf_audio::AVAudioBuffer>| {
                    let buffer = unsafe { buffer.as_ref() };
                    if let Some(pcm) = buffer.downcast_ref::<objc2_avf_audio::AVAudioPCMBuffer>() {
                        *sink.lock().unwrap() += u64::from(unsafe { pcm.frameLength() });
                    }
                },
            );
            unsafe {
                engine
                    .synthesizer()
                    .writeUtterance_toBufferCallback(&u, &*block as *const _ as *mut _)
            };
            spin_until(timeout, || {
                *frames.lock().unwrap() > 0 && !engine.is_speaking()
            });
        }
        let written = *frames.lock().unwrap();
        report.push_str(&format!("written: {written} frames\n"));
        if written == 0 {
            return Err(format!("{report}no audio was synthesised"));
        }

        engine.speak("check-1", "Pair Pilot voice check.", Some(&voice.id), 1.0);
        let done = spin_until(timeout, || {
            events
                .lock()
                .unwrap()
                .iter()
                .any(|e| e.kind == "finish" || e.kind == "cancel")
        });
        let got: Vec<String> = events
            .lock()
            .unwrap()
            .iter()
            .map(|e| format!("{}:{}", e.utterance, e.kind))
            .collect();
        report.push_str(&format!("events: {}\n", got.join(", ")));
        if !done || got != ["check-1:start", "check-1:finish"] {
            return Err(format!(
                "{report}expected check-1:start then check-1:finish"
            ));
        }
        Ok(report)
    }

    /// Runs the main run loop until `done` or the timeout; true when done.
    fn spin_until(timeout: Duration, mut done: impl FnMut() -> bool) -> bool {
        let start = Instant::now();
        while start.elapsed() < timeout {
            if done() {
                return true;
            }
            let until = NSDate::dateWithTimeIntervalSinceNow(0.05);
            NSRunLoop::currentRunLoop().runUntilDate(&until);
        }
        done()
    }
}
