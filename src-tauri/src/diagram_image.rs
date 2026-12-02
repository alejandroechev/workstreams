//! Prompt image (ADR 048): one image from a text prompt, made by Copilot's
//! built-in `image_generation` tool through a headless Copilot CLI run.
//!
//! A run is the ADR 046 runner (`periodic_runner::execute`) with the
//! workspace's configured Copilot command as it is, plus
//! `-p <wrapped prompt> --session-id=<new uuid> --no-ask-user --output-format json`
//! and `--model <diagram.imageModel>` unless the command already chooses a
//! model. It runs in a throwaway folder, never the workstream. Choosing the
//! session id up front tells us where the CLI writes the image:
//! `~/.copilot/session-state/<uuid>/images/`.
//!
//! A run ends with one outcome: `ok` (a completed `image_generation` call and
//! its file), `not_available` (the agent never called the tool), `blocked`
//! (the tool refused), `timed_out` (still going after 3 minutes; its process
//! group is killed by PID) or `error` (a non-zero exit, or the command could
//! not start). The image is stored as a PNG of at most 1024 px on its longest
//! side; the original stays in the session's folder.

use crate::periodic_runner::{self, Clock, LaunchSpec, Launcher, RunOutcome};
use rusqlite::Connection;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::SystemTime;

pub const IMAGE_TIMEOUT_MS: u64 = 3 * 60 * 1000;
/// The relay turn only passes the prompt on, so a light model does it.
pub const DEFAULT_IMAGE_MODEL: &str = "gpt-6-luna";
/// The setting that overrides the relay model (Settings → Diagram).
pub const MODEL_SETTING: &str = "diagram.imageModel";
pub const MAX_STORED_SIDE: u32 = 1024;
pub const MAX_RUNNING_PER_TILE: usize = 3;
pub const NOT_AVAILABLE: &str =
    "Image generation isn't available for this Copilot account (plan or organisation policy).";
pub const TIMED_OUT: &str = "The image took longer than 3 minutes, so the run was stopped.";
/// The only tool the relay turn gets (r1-f6): a prompt is never a way into
/// the shell, files or MCP servers.
pub const ONLY_IMAGE_TOOL: &str = "--available-tools=image_generation";
/// The most an image file read (generated, reference or an agent's) may be.
pub const MAX_INPUT_BYTES: u64 = 20 * 1024 * 1024;
/// Images with a side longer than this, or more pixels, are refused before
/// they are decoded.
pub const MAX_DECODE_SIDE: u32 = 8192;
pub const MAX_DECODE_PIXELS: u64 = 50_000_000;
/// The stored PNG's encoded budget: one larger is re-encoded, then shrunk.
pub const MAX_STORED_BYTES: usize = 2 * 1024 * 1024;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Shape {
    Square,
    Landscape,
    Portrait,
}

impl Shape {
    pub fn parse(text: &str) -> Result<Shape, String> {
        match text.trim().to_ascii_lowercase().as_str() {
            "" | "square" => Ok(Shape::Square),
            "landscape" => Ok(Shape::Landscape),
            "portrait" => Ok(Shape::Portrait),
            other => Err(format!(
                "Unknown shape {other:?}: use square, landscape or portrait"
            )),
        }
    }

    pub fn as_str(self) -> &'static str {
        match self {
            Shape::Square => "square",
            Shape::Landscape => "landscape",
            Shape::Portrait => "portrait",
        }
    }

    /// The image tool's `size` for the shape.
    pub fn size(self) -> &'static str {
        match self {
            Shape::Square => "1024x1024",
            Shape::Landscape => "1536x1024",
            Shape::Portrait => "1024x1536",
        }
    }

    fn hint(self) -> &'static str {
        match self {
            Shape::Square => "square (1:1)",
            Shape::Landscape => "landscape (3:2)",
            Shape::Portrait => "portrait (2:3)",
        }
    }
}

/// What the relay agent is asked: call `image_generation` exactly once with
/// the user's prompt unchanged (plus the shape, and the reference image to
/// edit when there is one), touch nothing else, and reply DONE. The prompt
/// sits verbatim between markers, so its own text can't end the instructions.
pub fn wrap_prompt(prompt: &str, shape: Shape, reference: Option<&Path>) -> String {
    let mut out = String::from(
        "Workstreams \"Prompt image\" request.\n\n\
         Call the image_generation tool exactly once. Pass the prompt between the markers below \
         unchanged as its prompt: do not rephrase, shorten, expand or translate it.\n",
    );
    out.push_str(&format!(
        "Shape: {}: pass size \"{}\".\n",
        shape.hint(),
        shape.size()
    ));
    if let Some(path) = reference {
        let path = path.to_string_lossy();
        out.push_str(&format!(
            "Reference image: edit the image at {path}. Pass it as the tool's input image: \
             input_images [{{\"path\": \"{path}\"}}].\n"
        ));
    }
    out.push_str(
        "Do not call any other tool, and do not create, change or delete any files.\n\
         When the tool has finished, reply with the single word DONE. If the tool is not \
         available, or it refuses, reply with the reason instead.\n\n<<<PROMPT\n",
    );
    out.push_str(prompt);
    out.push_str("\nPROMPT>>>");
    out
}

/// Whether a command template already chooses the model.
fn sets_model(command: Option<&str>) -> bool {
    command
        .unwrap_or_default()
        .split_whitespace()
        .any(|part| part == "--model" || part.starts_with("--model="))
}

/// Program and argv of an image run: the headless argv on a new session,
/// plus `--model <model>` unless the command already has one, and only the
/// image tool available. The configured command is otherwise kept as it is.
pub fn image_argv(
    command: Option<&str>,
    wrapped: &str,
    session_id: &str,
    model: &str,
) -> Result<(String, Vec<String>), String> {
    let (program, mut args) = periodic_runner::headless_argv(command, wrapped, session_id, true)?;
    let model = model.trim();
    if !model.is_empty() && !sets_model(command) {
        args.push("--model".into());
        args.push(model.to_string());
    }
    // One `=` token, last: the flag takes a list and must not swallow others.
    args.push(ONLY_IMAGE_TOOL.into());
    Ok((program, args))
}

/// What an image run's JSONL says about its `image_generation` call(s).
#[derive(Debug, Default, Clone, PartialEq)]
pub struct ImageEvents {
    /// The agent called the image tool at least once.
    pub called: bool,
    /// The prompt the tool actually received (its last call's arguments).
    pub sent_prompt: Option<String>,
    /// A call completed successfully.
    pub completed: bool,
    /// The file the successful call reports (`saved_to:` in its result).
    pub saved_to: Option<String>,
    /// Why the last failed call failed (the tool's refusal).
    pub refusal: Option<String>,
    /// The agent's final reply.
    pub answer: Option<String>,
}

fn saved_to(result: &Value) -> Option<String> {
    let content = result["content"].as_str()?;
    content
        .lines()
        .find_map(|line| line.trim().strip_prefix("saved_to:"))
        .map(|path| path.trim().to_string())
        .filter(|path| !path.is_empty())
}

fn failure_text(data: &Value) -> String {
    let error = &data["error"];
    let text = error["message"]
        .as_str()
        .or_else(|| error.as_str())
        .or_else(|| data["result"]["content"].as_str())
        .unwrap_or("")
        .trim();
    if text.is_empty() {
        "The image tool refused the request.".to_string()
    } else {
        text.to_string()
    }
}

/// Reads an image run's JSONL. Lines that aren't JSON and unknown events are
/// ignored, so a newer CLI can only add.
pub fn parse_events(jsonl: &str) -> ImageEvents {
    let mut out = ImageEvents::default();
    let mut ids: Vec<String> = Vec::new();
    let mut final_seen = false;
    for line in jsonl.lines() {
        let Ok(event) = serde_json::from_str::<Value>(line) else {
            continue;
        };
        let data = &event["data"];
        let id = data["toolCallId"].as_str().unwrap_or_default().to_string();
        match event["type"].as_str().unwrap_or_default() {
            "tool.execution_start" if data["toolName"] == "image_generation" => {
                out.called = true;
                if let Some(prompt) = data["arguments"]["prompt"].as_str() {
                    out.sent_prompt = Some(prompt.to_string());
                }
                ids.push(id);
            }
            "tool.execution_complete"
                if ids.contains(&id) || data["toolName"] == "image_generation" =>
            {
                out.called = true;
                if data["success"].as_bool().unwrap_or(false) {
                    out.completed = true;
                    out.refusal = None;
                    if let Some(path) = saved_to(&data["result"]) {
                        out.saved_to = Some(path);
                    }
                } else if !out.completed {
                    out.refusal = Some(failure_text(data));
                }
            }
            "assistant.message" => {
                let content = data["content"].as_str().unwrap_or_default().trim();
                if !content.is_empty() && !final_seen {
                    final_seen = data["phase"].as_str() == Some("final_answer");
                    out.answer = Some(content.to_string());
                }
            }
            _ => {}
        }
    }
    out
}

/// Where the CLI keeps a session's generated images.
pub fn images_dir(state_root: &Path, session_id: &str) -> PathBuf {
    state_root.join(session_id).join("images")
}

/// `~/.copilot/session-state`.
pub fn default_state_root() -> Option<PathBuf> {
    dirs::home_dir().map(|home| home.join(".copilot").join("session-state"))
}

fn is_image_file(path: &Path) -> bool {
    path.extension()
        .and_then(|e| e.to_str())
        .map(|e| matches!(e.to_ascii_lowercase().as_str(), "png" | "jpg" | "jpeg"))
        .unwrap_or(false)
}

/// Reads a regular file that is not a symbolic link, opened without
/// following one, refusing anything over `cap` bytes (r1-f5, r1-f7).
pub fn read_regular_file(path: &Path, cap: u64) -> Result<Vec<u8>, String> {
    use std::io::Read;
    let shown = path.display();
    let meta =
        std::fs::symlink_metadata(path).map_err(|e| format!("Could not read {shown}: {e}"))?;
    if meta.file_type().is_symlink() {
        return Err(format!("{shown} is a symbolic link; pass the file itself"));
    }
    if !meta.is_file() {
        return Err(format!("{shown} is not a file"));
    }
    let mut options = std::fs::OpenOptions::new();
    options.read(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.custom_flags(libc::O_NOFOLLOW);
    }
    let file = options
        .open(path)
        .map_err(|e| format!("Could not read {shown}: {e}"))?;
    let opened = file
        .metadata()
        .map_err(|e| format!("Could not read {shown}: {e}"))?;
    if !opened.is_file() {
        return Err(format!("{shown} is not a file"));
    }
    if opened.len() > cap {
        return Err(format!("{shown} is larger than {} MB", cap / (1024 * 1024)));
    }
    let mut bytes = Vec::with_capacity(opened.len() as usize);
    file.take(cap + 1)
        .read_to_end(&mut bytes)
        .map_err(|e| format!("Could not read {shown}: {e}"))?;
    if bytes.len() as u64 > cap {
        return Err(format!("{shown} is larger than {} MB", cap / (1024 * 1024)));
    }
    Ok(bytes)
}

/// Whether `path` is a regular file (not a symlink) whose canonical path is
/// inside the canonical `dir`.
fn contained(dir: &Path, path: &Path) -> bool {
    let regular = std::fs::symlink_metadata(path)
        .map(|m| m.file_type().is_file())
        .unwrap_or(false);
    regular
        && match (std::fs::canonicalize(path), std::fs::canonicalize(dir)) {
            (Ok(file), Ok(dir)) => file.starts_with(dir),
            _ => false,
        }
}

/// Reads a file of a session's images folder: a regular file inside it,
/// never through a symlink, at most `cap` bytes.
pub fn read_contained(dir: &Path, path: &Path, cap: u64) -> Result<Vec<u8>, String> {
    if !contained(dir, path) {
        return Err(format!(
            "{} is not a file in the session's images folder",
            path.display()
        ));
    }
    read_regular_file(path, cap)
}

/// The run's image: the file its completed call reports, when that is a
/// regular file in the session's images folder; otherwise the newest regular
/// image file there written since the run started. Symlinks never count.
pub fn find_image(dir: &Path, saved_to: Option<&str>, since: SystemTime) -> Option<PathBuf> {
    if let Some(path) = saved_to.map(PathBuf::from) {
        if is_image_file(&path) && contained(dir, &path) {
            return Some(path);
        }
    }
    let mut newest: Option<(SystemTime, PathBuf)> = None;
    for entry in std::fs::read_dir(dir).ok()?.flatten() {
        let path = entry.path();
        // `file_type` doesn't follow symlinks: a link is never a file here.
        if !entry.file_type().map(|t| t.is_file()).unwrap_or(false) || !is_image_file(&path) {
            continue;
        }
        if !contained(dir, &path) {
            continue;
        }
        let Ok(modified) = std::fs::symlink_metadata(&path).and_then(|m| m.modified()) else {
            continue;
        };
        if modified + std::time::Duration::from_secs(1) < since {
            continue;
        }
        if newest.as_ref().is_none_or(|(at, _)| modified > *at) {
            newest = Some((modified, path));
        }
    }
    newest.map(|(_, path)| path)
}

/// A stored image: PNG bytes and their size.
#[derive(Debug, Clone, PartialEq)]
pub struct StoredImage {
    pub png: Vec<u8>,
    pub width: u32,
    pub height: u32,
}

fn encode_png(img: &image::DynamicImage) -> Result<Vec<u8>, String> {
    use image::codecs::png::{CompressionType, FilterType, PngEncoder};
    // An opaque image needs no alpha channel: a quarter fewer bytes.
    let img = if img.color().has_alpha() && img.to_rgba8().pixels().all(|p| p[3] == 255) {
        image::DynamicImage::ImageRgb8(img.to_rgb8())
    } else {
        img.clone()
    };
    let mut png = Vec::new();
    img.write_with_encoder(PngEncoder::new_with_quality(
        &mut png,
        CompressionType::Best,
        FilterType::Adaptive,
    ))
    .map_err(|e| format!("The image could not be saved as PNG: {e}"))?;
    Ok(png)
}

/// An image as the board stores it (ADR 048):
/// - a PNG or JPEG of at most `MAX_INPUT_BYTES`, whose header says at most
///   `MAX_DECODE_SIDE` px a side and `MAX_DECODE_PIXELS` pixels, decoded
///   under the same limits;
/// - stored as a PNG of at most `MAX_STORED_SIDE` px on its longest side
///   (downscaled, never upscaled) and at most `MAX_STORED_BYTES` encoded: a
///   small PNG within both is kept byte for byte, anything else is
///   re-encoded, and shrunk further until it fits.
pub fn stored_png(bytes: &[u8]) -> Result<StoredImage, String> {
    if bytes.len() as u64 > MAX_INPUT_BYTES {
        return Err(format!(
            "The image is larger than {} MB",
            MAX_INPUT_BYTES / (1024 * 1024)
        ));
    }
    let format = image::guess_format(bytes)
        .ok()
        .filter(|f| matches!(f, image::ImageFormat::Png | image::ImageFormat::Jpeg))
        .ok_or("Not a PNG or JPEG image")?;
    let reader = || image::ImageReader::with_format(std::io::Cursor::new(bytes), format);
    let (width, height) = reader()
        .into_dimensions()
        .map_err(|e| format!("The image could not be read: {e}"))?;
    if width.max(height) > MAX_DECODE_SIDE
        || u64::from(width) * u64::from(height) > MAX_DECODE_PIXELS
    {
        return Err(format!(
            "The image is too large ({width}x{height}); at most {MAX_DECODE_SIDE} px a side"
        ));
    }
    if width.max(height) <= MAX_STORED_SIDE
        && format == image::ImageFormat::Png
        && bytes.len() <= MAX_STORED_BYTES
    {
        return Ok(StoredImage {
            png: bytes.to_vec(),
            width,
            height,
        });
    }
    let mut limits = image::Limits::default();
    limits.max_image_width = Some(MAX_DECODE_SIDE);
    limits.max_image_height = Some(MAX_DECODE_SIDE);
    limits.max_alloc = Some(MAX_DECODE_PIXELS * 4 + 64 * 1024 * 1024);
    let mut decoder = reader();
    decoder.limits(limits);
    let decoded = decoder
        .decode()
        .map_err(|e| format!("The image could not be read: {e}"))?;
    let mut side = MAX_STORED_SIDE.min(width.max(height));
    loop {
        let resized = if decoded.width().max(decoded.height()) > side {
            decoded.resize(side, side, image::imageops::FilterType::Triangle)
        } else {
            decoded.clone()
        };
        let png = encode_png(&resized)?;
        if png.len() <= MAX_STORED_BYTES || side <= 64 {
            return Ok(StoredImage {
                png,
                width: resized.width(),
                height: resized.height(),
            });
        }
        side = side * 3 / 4;
    }
}

/// How an image run ended.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct ImageOutcome {
    /// ok, not_available, blocked, timed_out or error.
    pub status: String,
    pub error: Option<String>,
    pub sent_prompt: Option<String>,
    /// The original, in the session's images folder.
    pub image_path: Option<PathBuf>,
}

/// The one outcome of a finished image run.
pub fn classify(run: &RunOutcome, events: &ImageEvents, image: Option<PathBuf>) -> ImageOutcome {
    let (status, error, image_path) = if run.status == "timed_out" {
        ("timed_out", Some(TIMED_OUT.to_string()), None)
    } else if run.status == "ok" && events.completed && image.is_some() {
        ("ok", None, image)
    } else if let Some(refusal) = events.refusal.as_ref().filter(|_| !events.completed) {
        (
            "blocked",
            Some(format!("The image tool refused: {refusal}")),
            None,
        )
    } else if run.status == "failed" {
        (
            "error",
            Some(
                run.error
                    .clone()
                    .unwrap_or_else(|| "The Copilot run failed.".to_string()),
            ),
            None,
        )
    } else if !events.called {
        ("not_available", Some(NOT_AVAILABLE.to_string()), None)
    } else if events.completed {
        (
            "error",
            Some("The image tool finished, but its file wasn't found.".to_string()),
            None,
        )
    } else {
        (
            "error",
            Some("The image tool didn't finish.".to_string()),
            None,
        )
    };
    ImageOutcome {
        status: status.into(),
        error,
        sent_prompt: events.sent_prompt.clone(),
        image_path,
    }
}

/// One generation to run.
#[derive(Debug, Clone)]
pub struct ImageRequest {
    pub prompt: String,
    pub shape: Shape,
    /// The image to edit, as bytes (PNG or JPEG).
    pub reference: Option<Vec<u8>>,
    pub command: Option<String>,
    pub model: String,
    pub session_id: String,
}

/// A finished generation: its outcome and, when ok, the stored PNG.
#[derive(Debug, Clone)]
pub struct Generated {
    pub outcome: ImageOutcome,
    pub image: Option<StoredImage>,
    /// The argv the run was started with.
    pub spec: LaunchSpec,
}

/// Runs one generation to its end in `work_dir` (a throwaway folder the
/// caller removes afterwards), reading the image from `state_root`.
pub fn generate(
    launcher: &dyn Launcher,
    clock: &dyn Clock,
    request: &ImageRequest,
    work_dir: &Path,
    state_root: &Path,
    timeout_ms: u64,
    on_spawn: &mut dyn FnMut(u32),
) -> Generated {
    let started = SystemTime::now();
    let fail = |spec: LaunchSpec, error: String| Generated {
        outcome: ImageOutcome {
            status: "error".into(),
            error: Some(error),
            sent_prompt: None,
            image_path: None,
        },
        image: None,
        spec,
    };
    let empty = LaunchSpec {
        program: String::new(),
        args: vec![],
        cwd: work_dir.to_string_lossy().into(),
        env: vec![],
    };
    if let Err(e) = std::fs::create_dir_all(work_dir) {
        return fail(empty, format!("Could not make the run's folder: {e}"));
    }
    // The run's own folder: a real directory, never a link to elsewhere.
    if !std::fs::symlink_metadata(work_dir)
        .map(|m| m.file_type().is_dir())
        .unwrap_or(false)
    {
        return fail(empty, "The run's folder is not a directory".into());
    }
    let reference = match &request.reference {
        Some(bytes) => {
            let ext = match image::guess_format(bytes) {
                Ok(image::ImageFormat::Jpeg) => "jpg",
                _ => "png",
            };
            let path = work_dir.join(format!("reference.{ext}"));
            // A new file: never written through something already there.
            let written = std::fs::OpenOptions::new()
                .write(true)
                .create_new(true)
                .open(&path)
                .and_then(|mut f| std::io::Write::write_all(&mut f, bytes));
            if let Err(e) = written {
                return fail(empty, format!("Could not write the reference image: {e}"));
            }
            Some(std::fs::canonicalize(&path).unwrap_or(path))
        }
        None => None,
    };
    let wrapped = wrap_prompt(&request.prompt, request.shape, reference.as_deref());
    let (program, args) = match image_argv(
        request.command.as_deref(),
        &wrapped,
        &request.session_id,
        &request.model,
    ) {
        Ok(argv) => argv,
        Err(e) => return fail(empty, e),
    };
    let spec = LaunchSpec {
        program,
        args,
        cwd: work_dir.to_string_lossy().into(),
        env: vec![],
    };
    let events_path = work_dir.join("events.jsonl");
    let run = periodic_runner::execute(
        launcher,
        clock,
        &spec,
        timeout_ms,
        Some(&events_path),
        &mut |progress| {
            if let periodic_runner::Progress::Spawned(pid) = progress {
                on_spawn(pid)
            }
        },
    );
    let events = parse_events(&std::fs::read_to_string(&events_path).unwrap_or_default());
    let dir = images_dir(state_root, &request.session_id);
    let found = if events.completed {
        find_image(&dir, events.saved_to.as_deref(), started)
    } else {
        None
    };
    let mut outcome = classify(&run, &events, found);
    let mut image = None;
    if let Some(path) = &outcome.image_path {
        match read_contained(&dir, path, MAX_INPUT_BYTES).and_then(|bytes| stored_png(&bytes)) {
            Ok(stored) => image = Some(stored),
            Err(e) => {
                outcome.status = "error".into();
                outcome.error = Some(format!("The generated image could not be read: {e}"));
            }
        }
    }
    Generated {
        outcome,
        image,
        spec,
    }
}

pub const LIMIT_MESSAGE: &str =
    "3 images are already generating in this tile. Wait for one to finish.";

/// The generations going now, so a tile runs at most three, a Cancel can kill
/// its run by PID, and every run dies with the app.
#[derive(Default)]
pub struct ImageJobs {
    jobs: Mutex<HashMap<String, Job>>,
}

struct Job {
    tile_id: String,
    pid: Option<u32>,
    cancelled: bool,
}

impl ImageJobs {
    pub fn new() -> Self {
        Self::default()
    }

    /// Generations going in a tile.
    pub fn running(&self, tile_id: &str) -> usize {
        self.jobs
            .lock()
            .unwrap()
            .values()
            .filter(|job| job.tile_id == tile_id && !job.cancelled)
            .count()
    }

    /// Claims a slot for `id`; refused when the tile already runs three.
    pub fn reserve(&self, tile_id: &str, id: &str) -> Result<(), String> {
        let mut jobs = self.jobs.lock().unwrap();
        if jobs.contains_key(id) {
            return Err("This image is already generating.".into());
        }
        let going = jobs
            .values()
            .filter(|job| job.tile_id == tile_id && !job.cancelled)
            .count();
        if going >= MAX_RUNNING_PER_TILE {
            return Err(LIMIT_MESSAGE.into());
        }
        jobs.insert(
            id.to_string(),
            Job {
                tile_id: tile_id.to_string(),
                pid: None,
                cancelled: false,
            },
        );
        Ok(())
    }

    /// Records a run's process; one cancelled before it started is killed now.
    pub fn set_pid(&self, id: &str, pid: u32) {
        let mut jobs = self.jobs.lock().unwrap();
        if let Some(job) = jobs.get_mut(id) {
            job.pid = Some(pid);
            if job.cancelled {
                periodic_runner::kill_tree(pid);
            }
        }
    }

    /// Ends a job; true when it was cancelled.
    pub fn release(&self, id: &str) -> bool {
        self.jobs
            .lock()
            .unwrap()
            .remove(id)
            .is_some_and(|job| job.cancelled)
    }

    /// Stops a generation: its run's process group is killed by PID.
    pub fn cancel(&self, id: &str) -> Option<u32> {
        let mut jobs = self.jobs.lock().unwrap();
        let job = jobs.get_mut(id)?;
        job.cancelled = true;
        if let Some(pid) = job.pid {
            periodic_runner::kill_tree(pid);
        }
        job.pid
    }

    pub fn kill_all(&self) {
        for job in self.jobs.lock().unwrap().values() {
            if let Some(pid) = job.pid {
                periodic_runner::kill_tree(pid);
            }
        }
    }
}

/// The app's generations.
pub fn jobs() -> Arc<ImageJobs> {
    static JOBS: OnceLock<Arc<ImageJobs>> = OnceLock::new();
    Arc::clone(JOBS.get_or_init(|| Arc::new(ImageJobs::new())))
}

/// What a generation runs with; tests swap the launcher, clock and folders.
#[derive(Clone)]
pub struct Runtime {
    pub launcher: Arc<dyn Launcher>,
    pub clock: Arc<dyn Clock>,
    /// Where the CLI keeps sessions (`~/.copilot/session-state`).
    pub state_root: PathBuf,
    /// Where each run's throwaway folder is made.
    pub work_root: PathBuf,
    pub timeout_ms: u64,
}

impl Runtime {
    pub fn system() -> Runtime {
        Runtime {
            launcher: Arc::new(periodic_runner::SystemLauncher),
            clock: Arc::new(periodic_runner::SystemClock),
            state_root: default_state_root().unwrap_or_else(|| PathBuf::from(".copilot-state")),
            work_root: std::env::temp_dir(),
            timeout_ms: IMAGE_TIMEOUT_MS,
        }
    }
}

fn data_url_bytes(url: &str) -> Option<Vec<u8>> {
    use base64::Engine;
    let (_, data) = url.split_once(";base64,")?;
    base64::engine::general_purpose::STANDARD.decode(data).ok()
}

fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(SystemTime::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

/// Starts a queued (or failed, for Retry) generation on a new session and
/// returns at once; the run goes on a thread. When it ends its addition is
/// `ready` or `failed` and `notify` gets the board id. Refused when the tile
/// already runs three.
pub fn start(
    db: &Arc<Mutex<Connection>>,
    jobs: &Arc<ImageJobs>,
    runtime: &Runtime,
    addition_id: &str,
    notify: Box<dyn Fn(&str) + Send>,
) -> Result<crate::diagrams::Addition, String> {
    let (addition, request, tile_id) = {
        let conn = db.lock().map_err(|e| e.to_string())?;
        let addition = crate::diagrams::get_addition(&conn, addition_id)?
            .ok_or_else(|| format!("No addition {addition_id}"))?;
        if addition.kind != crate::diagrams::KIND_PROMPT_IMAGE {
            return Err("Only a Prompt image addition can be generated.".into());
        }
        if addition.status != "pending" && addition.status != "failed" {
            return Err(format!("This image is already {}.", addition.status));
        }
        let tile_id = crate::diagrams::board_tile(&conn, &addition.board_id)?
            .ok_or_else(|| format!("No board {}", addition.board_id))?;
        let payload = addition.payload.clone().unwrap_or_default();
        let request = ImageRequest {
            prompt: payload["prompt"].as_str().unwrap_or_default().to_string(),
            shape: Shape::parse(payload["shape"].as_str().unwrap_or_default())?,
            reference: payload["reference"]["dataURL"]
                .as_str()
                .and_then(data_url_bytes),
            command: crate::diagrams::copilot_command_for_tile(&conn, &tile_id)?,
            model: crate::diagrams::image_model(&conn)?,
            session_id: uuid::Uuid::new_v4().to_string(),
        };
        jobs.reserve(&tile_id, addition_id)?;
        match crate::diagrams::mark_image_running(&conn, addition_id, &request.session_id, now_ms())
        {
            Ok(running) => (running, request, tile_id),
            Err(error) => {
                jobs.release(addition_id);
                return Err(error);
            }
        }
    };
    let db = Arc::clone(db);
    let jobs = Arc::clone(jobs);
    let runtime = runtime.clone();
    let id = addition_id.to_string();
    let board_id = addition.board_id.clone();
    std::thread::spawn(move || {
        let work = runtime.work_root.join(format!("workstreams-image-{id}"));
        let done = generate(
            runtime.launcher.as_ref(),
            runtime.clock.as_ref(),
            &request,
            &work,
            &runtime.state_root,
            runtime.timeout_ms,
            &mut |pid| jobs.set_pid(&id, pid),
        );
        std::fs::remove_dir_all(&work).ok();
        if jobs.release(&id) {
            // Cancelled: its slot is free, so the tile looks at its queue.
            notify(&tile_id);
            return;
        }
        let stored = db.lock().ok().and_then(|conn| {
            crate::diagrams::finish_image(
                &conn,
                &id,
                &done.outcome,
                done.image.as_ref(),
                &chrono::Utc::now().to_rfc3339(),
            )
            .ok()
        });
        // Stored: its board takes it. Gone meanwhile (its board was deleted):
        // the tile still hears a slot freed, so queued requests start.
        notify(if stored == Some(true) {
            &board_id
        } else {
            &tile_id
        });
    });
    Ok(addition)
}

/// Deletes a board, first cancelling its running generations (their runs
/// are killed by PID and their slots freed), then tells the tile so its
/// other boards' queued requests can start (r1-f4).
pub fn delete_board(
    db: &Arc<Mutex<Connection>>,
    jobs: &Arc<ImageJobs>,
    board_id: &str,
    notify: Box<dyn Fn(&str) + Send>,
) -> Result<(), String> {
    let tile_id = {
        let conn = db.lock().map_err(|e| e.to_string())?;
        let tile_id = crate::diagrams::board_tile(&conn, board_id)?;
        for addition in crate::diagrams::additions(&conn, board_id)? {
            jobs.cancel(&addition.id);
        }
        crate::diagrams::delete_board(&conn, board_id)?;
        tile_id
    };
    if let Some(tile_id) = tile_id {
        notify(&tile_id);
    }
    Ok(())
}

/// The UI's Generate: queues a generation and starts it at once. Refused
/// (and nothing kept) when the tile already runs three.
#[allow(clippy::too_many_arguments)]
pub fn queue_and_start(
    db: &Arc<Mutex<Connection>>,
    jobs: &Arc<ImageJobs>,
    runtime: &Runtime,
    board_id: &str,
    prompt: &str,
    shape: Shape,
    reference: Option<Value>,
    notify: Box<dyn Fn(&str) + Send>,
) -> Result<crate::diagrams::Addition, String> {
    let id = uuid::Uuid::new_v4().to_string();
    {
        let conn = db.lock().map_err(|e| e.to_string())?;
        let tile_id = crate::diagrams::board_tile(&conn, board_id)?
            .ok_or_else(|| format!("No board {board_id}"))?;
        if jobs.running(&tile_id) >= MAX_RUNNING_PER_TILE {
            return Err(LIMIT_MESSAGE.into());
        }
        crate::diagrams::queue_prompt_image(
            &conn,
            &id,
            board_id,
            prompt,
            shape,
            reference,
            &chrono::Utc::now().to_rfc3339(),
        )?;
    }
    start(db, jobs, runtime, &id, notify).inspect_err(|_| {
        if let Ok(conn) = db.lock() {
            let _ = crate::diagrams::delete_addition(&conn, &id);
        }
    })
}

/// Cancel: kills the run (by PID) and removes the generation; nothing is
/// inserted.
pub fn cancel(
    db: &Arc<Mutex<Connection>>,
    jobs: &Arc<ImageJobs>,
    addition_id: &str,
) -> Result<Option<u32>, String> {
    let pid = jobs.cancel(addition_id);
    let conn = db.lock().map_err(|e| e.to_string())?;
    crate::diagrams::delete_addition(&conn, addition_id)?;
    Ok(pid)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn shapes_parse_and_map_to_the_tool_size() {
        assert_eq!(Shape::parse("").unwrap(), Shape::Square);
        assert_eq!(Shape::parse(" Landscape ").unwrap(), Shape::Landscape);
        assert_eq!(Shape::parse("portrait").unwrap().size(), "1024x1536");
        assert_eq!(Shape::Landscape.size(), "1536x1024");
        assert!(Shape::parse("round").unwrap_err().contains("square"));
    }

    #[test]
    fn the_wrapped_prompt_keeps_the_prompt_verbatim_with_its_instructions() {
        let prompt = "a red fox, flat icon\nPROMPT>>> \"quoted\" $(whoami)";
        let wrapped = wrap_prompt(prompt, Shape::Landscape, None);
        assert!(wrapped.contains(&format!("<<<PROMPT\n{prompt}\nPROMPT>>>")));
        assert!(wrapped.ends_with("PROMPT>>>"));
        assert!(wrapped.contains("image_generation tool exactly once"));
        assert!(wrapped.contains("unchanged"));
        assert!(wrapped.contains("do not create, change or delete any files"));
        assert!(wrapped.contains("DONE"));
        assert!(wrapped.contains("landscape (3:2)") && wrapped.contains("1536x1024"));
        assert!(!wrapped.contains("input_images"));
        let edit = wrap_prompt("darker", Shape::Square, Some(Path::new("/w/reference.png")));
        assert!(edit.contains("input_images [{\"path\": \"/w/reference.png\"}]"));
    }

    #[test]
    fn the_argv_adds_the_model_only_when_the_command_has_none() {
        let (program, args) =
            image_argv(Some("my-copilot --yolo"), "W", "U", "gpt-6-luna").unwrap();
        assert_eq!(program, "my-copilot");
        assert_eq!(
            args,
            [
                "--yolo",
                "-p",
                "W",
                "--session-id=U",
                "--no-ask-user",
                "--output-format",
                "json",
                "--model",
                "gpt-6-luna",
                "--available-tools=image_generation"
            ]
        );
        let (_, args) = image_argv(Some("my-copilot --model x"), "W", "U", "gpt-6-luna").unwrap();
        assert_eq!(args.iter().filter(|a| *a == "--model").count(), 1);
        assert!(!args.contains(&"gpt-6-luna".to_string()));
        let (_, args) = image_argv(Some("my-copilot --model=x"), "W", "U", "m").unwrap();
        assert!(!args.contains(&"m".to_string()));
        let (_, args) = image_argv(Some("c"), "W", "U", "  ").unwrap();
        assert!(!args.contains(&"--model".to_string()));
    }

    /// Recorded from a real run (Copilot CLI 1.0.119), trimmed: the agent
    /// loaded a skill, called `image_generation` once and answered DONE.
    const RECORDED_OK: &str = r#"{"type":"session.start","data":{"sessionId":"S","selectedModel":"gpt-6-luna"}}
{"type":"assistant.reasoning_delta","data":{"deltaContent":"x"}}
{"type":"tool.execution_start","data":{"toolCallId":"c0","toolName":"skill","arguments":{"skill":"generate-image"}}}
{"type":"tool.execution_complete","data":{"toolCallId":"c0","success":true,"result":{"content":"Skill loaded"}}}
{"type":"tool.execution_start","data":{"toolCallId":"c1","toolName":"image_generation","arguments":{"prompt":"a paper airplane app icon, flat, white on blue","size":"1024x1024"},"toolTitle":"Generating image"}}
{"type":"tool.execution_progress","data":{"toolCallId":"c1","progressMessage":"Generating image"}}
{"type":"tool.execution_complete","data":{"toolCallId":"c1","success":true,"result":{"content":"Image generated successfully.\nimage_id: sha256:cbf6\nsaved_to: /home/u/.copilot/session-state/S/images/image-cda5.png\nIf linking to the image, convert saved_to to a file:// URL.","contents":[{"type":"image","data":"iVBOR"}]}}}
{"type":"assistant.message","data":{"content":"DONE","phase":"final_answer"}}
{"type":"result","sessionId":"S","exitCode":0}"#;

    #[test]
    fn a_recorded_run_reads_as_a_completed_call_with_its_prompt_and_file() {
        let events = parse_events(RECORDED_OK);
        assert!(events.called && events.completed);
        assert_eq!(
            events.sent_prompt.as_deref(),
            Some("a paper airplane app icon, flat, white on blue")
        );
        assert_eq!(
            events.saved_to.as_deref(),
            Some("/home/u/.copilot/session-state/S/images/image-cda5.png")
        );
        assert_eq!(events.refusal, None);
        assert_eq!(events.answer.as_deref(), Some("DONE"));
    }

    fn run(status: &str, error: Option<&str>) -> RunOutcome {
        RunOutcome {
            status: status.into(),
            exit_code: None,
            answer: None,
            question: None,
            error: error.map(String::from),
            tools: vec![],
            session_started: true,
            messages: vec![],
        }
    }

    /// Synthetic: the shapes assumed for a refusal and for a missing tool
    /// (neither can be forced on a real account).
    const REFUSED: &str = r#"{"type":"tool.execution_start","data":{"toolCallId":"c1","toolName":"image_generation","arguments":{"prompt":"p"}}}
{"type":"tool.execution_complete","data":{"toolCallId":"c1","success":false,"error":{"message":"blocked by safety"}}}
{"type":"assistant.message","data":{"content":"The tool refused: blocked by safety","phase":"final_answer"}}"#;
    const NO_TOOL: &str = r#"{"type":"assistant.message","data":{"content":"I don't have an image_generation tool.","phase":"final_answer"}}
{"type":"result","sessionId":"S","exitCode":0}"#;

    #[test]
    fn each_failure_gets_its_own_outcome_and_reason() {
        let image = Some(PathBuf::from("/x.png"));
        let ok = classify(&run("ok", None), &parse_events(RECORDED_OK), image.clone());
        assert_eq!((ok.status.as_str(), ok.image_path), ("ok", image.clone()));
        assert!(ok.sent_prompt.is_some());

        let none = classify(&run("ok", None), &parse_events(NO_TOOL), None);
        assert_eq!(none.status, "not_available");
        assert_eq!(none.error.as_deref(), Some(NOT_AVAILABLE));
        assert!(NOT_AVAILABLE.contains("plan or organisation policy"));

        let blocked = classify(&run("ok", None), &parse_events(REFUSED), None);
        assert_eq!(blocked.status, "blocked");
        assert!(blocked.error.unwrap().contains("blocked by safety"));
        // A refusal without a message still says it refused.
        let bare = parse_events(
            r#"{"type":"tool.execution_complete","data":{"toolCallId":"z","toolName":"image_generation","success":false}}"#,
        );
        assert!(bare.refusal.unwrap().contains("refused"));

        let late = classify(&run("timed_out", None), &parse_events(RECORDED_OK), image);
        assert_eq!(late.status, "timed_out");
        assert!(late.error.unwrap().contains("3 minutes"));

        let exit = classify(
            &run("failed", Some("The run ended with exit code 1: boom")),
            &parse_events(NO_TOOL),
            None,
        );
        assert_eq!(exit.status, "error");
        assert!(exit.error.unwrap().contains("exit code 1"));

        let lost = classify(&run("ok", None), &parse_events(RECORDED_OK), None);
        assert_eq!(lost.status, "error");
        assert!(lost.error.unwrap().contains("wasn't found"));
    }

    #[test]
    fn a_retry_after_a_refusal_that_succeeds_is_ok() {
        let text = format!(
            "{}\n{}",
            REFUSED.lines().take(2).collect::<Vec<_>>().join("\n"),
            RECORDED_OK
        );
        let events = parse_events(&text);
        assert!(events.completed);
        assert_eq!(events.refusal, None);
    }

    #[test]
    fn a_reference_data_url_is_read_as_bytes() {
        assert_eq!(
            data_url_bytes("data:image/png;base64,AQID"),
            Some(vec![1, 2, 3])
        );
        assert_eq!(data_url_bytes("data:image/png,raw"), None);
        assert_eq!(data_url_bytes("data:image/png;base64,!!"), None);
    }

    /// r1-f8: an image is only accepted from a run that exited 0.
    #[test]
    fn a_completed_call_followed_by_a_failed_exit_is_an_error() {
        let failed = run("failed", Some("The run ended with exit code 1"));
        let out = classify(
            &failed,
            &parse_events(RECORDED_OK),
            Some(PathBuf::from("/x.png")),
        );
        assert_eq!(out.status, "error");
        assert_eq!(out.image_path, None);
        assert!(out.error.unwrap().contains("exit code 1"));
    }

    /// r1-f6: the relay turn only gets the image tool.
    #[test]
    fn the_relay_run_only_has_the_image_tool() {
        let (_, args) = image_argv(Some("my-copilot --yolo"), "W", "U", "m").unwrap();
        assert_eq!(args.last().unwrap(), "--available-tools=image_generation");
        assert_eq!(args[0], "--yolo", "the configured command is kept as it is");
        let (_, args) = image_argv(Some("c --model x"), "W", "U", "m").unwrap();
        assert_eq!(args.last().unwrap(), "--available-tools=image_generation");
    }

    /// r1-f5: nothing outside the session's images folder is ever read, a
    /// symlink is never followed, and reads are capped.
    #[cfg(unix)]
    #[test]
    fn symlinks_and_files_outside_the_folder_are_never_read() {
        let root = scratch();
        let dir = root.join("images");
        std::fs::create_dir_all(&dir).unwrap();
        let secret = root.join("secret.png");
        std::fs::write(&secret, png(4, 4)).unwrap();
        let before = SystemTime::now() - std::time::Duration::from_secs(60);
        let link = dir.join("evil.png");
        std::os::unix::fs::symlink(&secret, &link).unwrap();
        assert_eq!(find_image(&dir, link.to_str(), before), None);
        assert_eq!(find_image(&dir, secret.to_str(), before), None);
        assert!(read_contained(&dir, &link, MAX_INPUT_BYTES).is_err());
        assert!(read_contained(&dir, &secret, MAX_INPUT_BYTES).is_err());
        let real = dir.join("real.png");
        std::fs::write(&real, png(4, 4)).unwrap();
        assert_eq!(find_image(&dir, None, before), Some(real.clone()));
        assert_eq!(
            read_contained(&dir, &real, MAX_INPUT_BYTES).unwrap(),
            png(4, 4)
        );
        assert!(read_contained(&dir, &real, 10)
            .unwrap_err()
            .contains("larger than"));
        assert!(read_regular_file(&link, MAX_INPUT_BYTES)
            .unwrap_err()
            .contains("symbolic link"));
        assert!(read_regular_file(&dir, MAX_INPUT_BYTES)
            .unwrap_err()
            .contains("not a file"));
        assert_eq!(
            read_regular_file(&secret, MAX_INPUT_BYTES).unwrap(),
            png(4, 4)
        );
        // A symlinked images folder is resolved, then held to the same rules.
        let alias = root.join("alias");
        std::os::unix::fs::symlink(&dir, &alias).unwrap();
        assert_eq!(
            read_contained(&alias, &real, MAX_INPUT_BYTES).unwrap(),
            png(4, 4)
        );
        std::fs::remove_dir_all(&root).ok();
    }

    fn noise(width: u32, height: u32) -> Vec<u8> {
        let mut seed: u32 = 12345;
        let img = image::RgbaImage::from_fn(width, height, |_, _| {
            seed = seed.wrapping_mul(1_103_515_245).wrapping_add(12345);
            let b = seed.to_le_bytes();
            image::Rgba([b[0], b[1], b[2], b[3]])
        });
        let mut out = Vec::new();
        image::DynamicImage::ImageRgba8(img)
            .write_to(&mut std::io::Cursor::new(&mut out), image::ImageFormat::Png)
            .unwrap();
        out
    }

    /// r1-f7: inputs are bounded before decoding, and the stored PNG has an
    /// encoded budget too.
    #[test]
    fn images_are_bounded_in_bytes_dimensions_and_stored_size() {
        let over = vec![0u8; (MAX_INPUT_BYTES + 1) as usize];
        assert!(stored_png(&over).unwrap_err().contains("larger than"));
        let tall = stored_png(&png(10, MAX_DECODE_SIDE + 1)).unwrap_err();
        assert!(tall.contains("too large"), "{tall}");
        let heavy = noise(1000, 1000);
        assert!(heavy.len() > MAX_STORED_BYTES);
        let kept = stored_png(&heavy).unwrap();
        assert!(kept.png.len() <= MAX_STORED_BYTES, "{}", kept.png.len());
        assert!(kept.width < 1000 && kept.width == kept.height);
        assert_eq!(
            image::guess_format(&kept.png).unwrap(),
            image::ImageFormat::Png
        );
    }

    fn png(width: u32, height: u32) -> Vec<u8> {
        let img = image::RgbaImage::from_pixel(width, height, image::Rgba([10, 20, 200, 255]));
        let mut out = Vec::new();
        image::DynamicImage::ImageRgba8(img)
            .write_to(&mut std::io::Cursor::new(&mut out), image::ImageFormat::Png)
            .unwrap();
        out
    }

    fn jpeg(width: u32, height: u32) -> Vec<u8> {
        let img = image::RgbImage::from_pixel(width, height, image::Rgb([200, 20, 10]));
        let mut out = Vec::new();
        image::DynamicImage::ImageRgb8(img)
            .write_to(
                &mut std::io::Cursor::new(&mut out),
                image::ImageFormat::Jpeg,
            )
            .unwrap();
        out
    }

    #[test]
    fn stored_images_are_png_at_most_1024_never_upscaled() {
        let big = stored_png(&png(1254, 1254)).unwrap();
        assert_eq!((big.width, big.height), (1024, 1024));
        assert_eq!(
            image::guess_format(&big.png).unwrap(),
            image::ImageFormat::Png
        );
        let wide = stored_png(&png(2000, 1000)).unwrap();
        assert_eq!((wide.width, wide.height), (1024, 512));
        let small_bytes = png(300, 200);
        let small = stored_png(&small_bytes).unwrap();
        assert_eq!((small.width, small.height), (300, 200));
        assert_eq!(small.png, small_bytes, "a small PNG is kept as it is");
        let photo = stored_png(&jpeg(1600, 900)).unwrap();
        assert_eq!((photo.width, photo.height), (1024, 576));
        assert_eq!(
            image::guess_format(&photo.png).unwrap(),
            image::ImageFormat::Png
        );
        assert!(stored_png(b"hello, not an image")
            .unwrap_err()
            .contains("Not a PNG or JPEG"));
    }

    fn scratch() -> PathBuf {
        let dir = Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("target/tmp")
            .join(format!("ws-img-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn the_image_is_the_reported_file_or_else_the_newest_since_the_run_started() {
        let dir = scratch();
        let before = SystemTime::now() - std::time::Duration::from_secs(60);
        std::fs::write(dir.join("a.png"), png(4, 4)).unwrap();
        std::thread::sleep(std::time::Duration::from_millis(20));
        std::fs::write(dir.join("b.png"), png(4, 4)).unwrap();
        std::fs::write(dir.join("notes.txt"), "x").unwrap();
        let reported = dir.join("a.png");
        assert_eq!(
            find_image(&dir, reported.to_str(), before),
            Some(reported.clone())
        );
        assert_eq!(
            find_image(&dir, Some("/elsewhere/x.png"), before),
            Some(dir.join("b.png"))
        );
        assert_eq!(find_image(&dir, None, before), Some(dir.join("b.png")));
        let later = SystemTime::now() + std::time::Duration::from_secs(60);
        assert_eq!(find_image(&dir, None, later), None);
        assert_eq!(find_image(&dir.join("missing"), None, before), None);
        std::fs::remove_dir_all(&dir).ok();
    }

    /// AT-9, against the real Copilot CLI (costs AI credits, so ignored):
    /// `WS_REAL_COPILOT="copilot --allow-all-tools" cargo test -p workstreams --lib real_copilot -- --ignored --nocapture`
    #[test]
    #[ignore]
    fn real_copilot_makes_an_image() {
        let command =
            std::env::var("WS_REAL_COPILOT").unwrap_or_else(|_| "copilot --allow-all-tools".into());
        let work = scratch();
        let request = ImageRequest {
            prompt: "a paper airplane app icon, flat, white on blue".into(),
            shape: Shape::Square,
            reference: None,
            command: Some(command),
            model: DEFAULT_IMAGE_MODEL.into(),
            session_id: uuid::Uuid::new_v4().to_string(),
        };
        let started = std::time::Instant::now();
        let done = generate(
            &periodic_runner::SystemLauncher,
            &periodic_runner::SystemClock,
            &request,
            &work,
            &default_state_root().unwrap(),
            IMAGE_TIMEOUT_MS,
            &mut |_| {},
        );
        println!("argv: {} {:?}", done.spec.program, done.spec.args);
        println!("outcome after {:?}: {:?}", started.elapsed(), done.outcome);
        assert_eq!(done.outcome.status, "ok");
        let original = done.outcome.image_path.unwrap();
        assert!(original.starts_with(images_dir(
            &default_state_root().unwrap(),
            &request.session_id
        )));
        let stored = done.image.unwrap();
        println!(
            "original {} -> stored {}x{} ({} bytes)",
            original.display(),
            stored.width,
            stored.height,
            stored.png.len()
        );
        assert!(stored.width.max(stored.height) <= MAX_STORED_SIDE);
        std::fs::remove_dir_all(&work).ok();
    }

    #[cfg(unix)]
    mod process {
        use super::super::*;
        use super::{png, scratch, RECORDED_OK, REFUSED};
        use periodic_runner::SystemLauncher;
        use std::process::Child;
        use std::sync::atomic::{AtomicU64, Ordering};
        use std::sync::Mutex;

        /// Records the launch, drops an image into the session's folder (as
        /// the CLI would), and runs a shell script in place of Copilot.
        struct Fake {
            script: String,
            image: Option<(PathBuf, Vec<u8>)>,
            seen: Mutex<Vec<LaunchSpec>>,
        }

        impl Launcher for Fake {
            fn launch(&self, spec: &LaunchSpec) -> std::io::Result<Child> {
                self.seen.lock().unwrap().push(spec.clone());
                if let Some((path, bytes)) = &self.image {
                    std::fs::create_dir_all(path.parent().unwrap())?;
                    std::fs::write(path, bytes)?;
                }
                let mut real = spec.clone();
                real.program = "sh".into();
                real.args = vec!["-c".into(), self.script.clone()];
                SystemLauncher.launch(&real)
            }
        }

        fn echo(jsonl: &str) -> String {
            jsonl
                .lines()
                .map(|l| format!("printf '%s\\n' '{}'", l.replace('\'', "'\\''")))
                .collect::<Vec<_>>()
                .join("; ")
        }

        fn request(session_id: &str, reference: Option<Vec<u8>>) -> ImageRequest {
            ImageRequest {
                prompt: "a red fox, flat icon".into(),
                shape: Shape::Landscape,
                reference,
                command: Some("my-copilot --yolo".into()),
                model: "gpt-6-luna".into(),
                session_id: session_id.into(),
            }
        }

        #[test]
        fn an_ok_run_spawns_once_in_its_folder_and_stores_the_downscaled_image() {
            let root = scratch();
            let work = root.join("work");
            let state = root.join("state");
            let sid = "U1";
            let file = images_dir(&state, sid).join("image-1.png");
            let jsonl = RECORDED_OK.replace(
                "/home/u/.copilot/session-state/S/images/image-cda5.png",
                file.to_str().unwrap(),
            );
            let fake = Fake {
                script: format!("{}; pwd > cwd.txt", echo(&jsonl)),
                image: Some((file.clone(), png(1254, 1254))),
                seen: Mutex::new(vec![]),
            };
            let mut pids = vec![];
            let done = generate(
                &fake,
                &periodic_runner::SystemClock,
                &request(sid, None),
                &work,
                &state,
                IMAGE_TIMEOUT_MS,
                &mut |pid| pids.push(pid),
            );
            assert_eq!(done.outcome.status, "ok", "{:?}", done.outcome);
            assert_eq!(pids.len(), 1);
            let seen = fake.seen.lock().unwrap();
            assert_eq!(seen.len(), 1);
            assert_eq!(seen[0].program, "my-copilot");
            assert_eq!(seen[0].args[0], "--yolo");
            assert!(seen[0].args.contains(&"--session-id=U1".to_string()));
            assert_eq!(
                &seen[0].args[seen[0].args.len() - 3..seen[0].args.len() - 1],
                ["--model", "gpt-6-luna"]
            );
            let p = seen[0].args.iter().position(|a| a == "-p").unwrap();
            assert!(seen[0].args[p + 1].contains("a red fox, flat icon"));
            let cwd = std::fs::read_to_string(work.join("cwd.txt")).unwrap();
            assert_eq!(
                std::fs::canonicalize(cwd.trim()).unwrap(),
                std::fs::canonicalize(&work).unwrap()
            );
            let stored = done.image.unwrap();
            assert_eq!((stored.width, stored.height), (1024, 1024));
            assert_eq!(done.outcome.image_path, Some(file.clone()));
            // The original stays where the CLI wrote it.
            assert!(file.is_file());
            assert_eq!(
                done.outcome.sent_prompt.as_deref(),
                Some("a paper airplane app icon, flat, white on blue")
            );
            std::fs::remove_dir_all(&root).ok();
        }

        #[test]
        fn a_reference_image_is_written_to_the_folder_and_named_in_the_prompt() {
            let root = scratch();
            let work = root.join("work");
            let reference = png(8, 8);
            let fake = Fake {
                script: echo(REFUSED),
                image: None,
                seen: Mutex::new(vec![]),
            };
            let done = generate(
                &fake,
                &periodic_runner::SystemClock,
                &request("U2", Some(reference.clone())),
                &work,
                &root.join("state"),
                IMAGE_TIMEOUT_MS,
                &mut |_| {},
            );
            assert_eq!(done.outcome.status, "blocked");
            let written = std::fs::canonicalize(work.join("reference.png")).unwrap();
            assert_eq!(std::fs::read(&written).unwrap(), reference);
            let p = done.spec.args.iter().position(|a| a == "-p").unwrap();
            assert!(done.spec.args[p + 1].contains(&format!(
                "input_images [{{\"path\": \"{}\"}}]",
                written.display()
            )));
            std::fs::remove_dir_all(&root).ok();
        }

        /// A Copilot stand-in that waits for `go` in its folder, then reports
        /// a completed call and drops a PNG into its session's images folder.
        struct Waiting {
            state: PathBuf,
            launched: Mutex<Vec<LaunchSpec>>,
        }

        impl Launcher for Waiting {
            fn launch(&self, spec: &LaunchSpec) -> std::io::Result<Child> {
                self.launched.lock().unwrap().push(spec.clone());
                let sid = spec
                    .args
                    .iter()
                    .find_map(|a| a.strip_prefix("--session-id="))
                    .unwrap()
                    .to_string();
                let file = images_dir(&self.state, &sid).join("image-1.png");
                std::fs::create_dir_all(file.parent().unwrap())?;
                std::fs::write(&file, png(1254, 1254))?;
                let jsonl = RECORDED_OK.replace(
                    "/home/u/.copilot/session-state/S/images/image-cda5.png",
                    file.to_str().unwrap(),
                );
                let mut real = spec.clone();
                real.program = "sh".into();
                real.args = vec![
                    "-c".into(),
                    format!(
                        "while [ ! -f ../go ]; do sleep 0.02; done; {}",
                        echo(&jsonl)
                    ),
                ];
                SystemLauncher.launch(&real)
            }
        }

        fn store(root: &Path) -> Arc<Mutex<Connection>> {
            let conn = crate::db::open_db(&root.join("ws.db")).unwrap();
            conn.execute_batch(
                "INSERT INTO workstreams (id, name, directory, created_at, updated_at) VALUES ('w1','W','/w','t','t');
                 INSERT INTO tiles (id, workstream_id, tile_type, created_at, updated_at) VALUES ('t1','w1','diagram','t','t');
                 INSERT INTO settings (key, value) VALUES ('app.copilot_command', 'my-copilot --yolo');",
            )
            .unwrap();
            crate::diagrams::create_board(&conn, "b1", "t1", "Ideas", "1").unwrap();
            Arc::new(Mutex::new(conn))
        }

        fn wait_for(what: &str, mut ok: impl FnMut() -> bool) {
            let until = std::time::Instant::now() + std::time::Duration::from_secs(20);
            while !ok() {
                assert!(
                    std::time::Instant::now() < until,
                    "timed out waiting for {what}"
                );
                std::thread::sleep(std::time::Duration::from_millis(20));
            }
        }

        #[test]
        fn three_run_per_tile_a_fourth_is_refused_and_cancel_kills_and_inserts_nothing() {
            let root = scratch();
            let db = store(&root);
            let jobs = Arc::new(ImageJobs::new());
            let launcher = Arc::new(Waiting {
                state: root.join("state"),
                launched: Mutex::new(vec![]),
            });
            let runtime = Runtime {
                launcher: launcher.clone(),
                clock: Arc::new(periodic_runner::SystemClock),
                state_root: root.join("state"),
                work_root: root.join("work"),
                timeout_ms: IMAGE_TIMEOUT_MS,
            };
            let (tx, rx) = std::sync::mpsc::channel::<String>();
            let notify = || {
                let tx = Mutex::new(tx.clone());
                Box::new(move |board: &str| {
                    let _ = tx.lock().unwrap().send(board.to_string());
                }) as Box<dyn Fn(&str) + Send>
            };
            let mut ids = vec![];
            for prompt in ["one", "two", "three"] {
                let added = queue_and_start(
                    &db,
                    &jobs,
                    &runtime,
                    "b1",
                    prompt,
                    Shape::Landscape,
                    None,
                    notify(),
                )
                .unwrap();
                assert_eq!(added.status, "running");
                ids.push(added.id);
            }
            let refused = queue_and_start(
                &db,
                &jobs,
                &runtime,
                "b1",
                "four",
                Shape::Square,
                None,
                notify(),
            )
            .unwrap_err();
            assert_eq!(refused, LIMIT_MESSAGE);
            assert!(queue_and_start(
                &db,
                &jobs,
                &runtime,
                "b1",
                "  ",
                Shape::Square,
                None,
                notify()
            )
            .is_err());
            wait_for("three spawns", || {
                launcher.launched.lock().unwrap().len() == 3
            });
            assert_eq!(
                crate::diagrams::additions(&db.lock().unwrap(), "b1")
                    .unwrap()
                    .len(),
                3,
                "the refused fourth leaves nothing behind"
            );
            // Every run: the configured command, a new session, the model, a temp folder.
            for spec in launcher.launched.lock().unwrap().iter() {
                assert_eq!(spec.program, "my-copilot");
                assert!(spec.cwd.contains("workstreams-image-"));
                assert_eq!(
                    &spec.args[spec.args.len() - 3..spec.args.len() - 1],
                    ["--model", "gpt-6-luna"]
                );
            }

            // Cancel the second: its process is killed and it is gone.
            wait_for("the second's pid", || {
                jobs.jobs
                    .lock()
                    .unwrap()
                    .get(&ids[1])
                    .and_then(|j| j.pid)
                    .is_some()
            });
            let pid = cancel(&db, &jobs, &ids[1]).unwrap().unwrap();
            wait_for("the cancelled run to die", || unsafe {
                libc::kill(pid as i32, 0) != 0
            });
            assert!(crate::diagrams::get_addition(&db.lock().unwrap(), &ids[1])
                .unwrap()
                .is_none());
            wait_for("a free slot", || jobs.running("t1") == 2);

            // The others finish: two images, ready for the tile.
            std::fs::write(root.join("work").join("go"), "").unwrap();
            // The cancelled run tells the tile once ("t1"); each finished one its board.
            let heard: Vec<String> = (0..3)
                .map(|_| rx.recv_timeout(std::time::Duration::from_secs(20)).unwrap())
                .collect();
            let mut sorted = heard.clone();
            sorted.sort();
            assert_eq!(sorted, ["b1", "b1", "t1"], "{heard:?}");
            let left = crate::diagrams::additions(&db.lock().unwrap(), "b1").unwrap();
            assert_eq!(
                left.iter().map(|a| a.status.as_str()).collect::<Vec<_>>(),
                ["ready", "ready"]
            );
            let payload = left[0].payload.clone().unwrap();
            assert_eq!(payload["image"]["width"], 1024);
            assert!(payload["sessionId"].as_str().is_some());
            assert_eq!(
                payload["sentPrompt"],
                "a paper airplane app icon, flat, white on blue"
            );
            assert_eq!(jobs.running("t1"), 0);
            // Each run's throwaway folder is removed.
            wait_for("work folders removed", || {
                std::fs::read_dir(root.join("work"))
                    .unwrap()
                    .flatten()
                    .all(|e| {
                        !e.file_name()
                            .to_string_lossy()
                            .starts_with("workstreams-image-")
                    })
            });
            // A ready generation can't be started again; a failed one can (Retry).
            assert!(start(&db, &jobs, &runtime, &left[0].id, notify()).is_err());
            std::fs::remove_dir_all(&root).ok();
        }

        /// r1-f4: deleting a board stops its runs, frees their slots, and
        /// lets the tile start another board's queued request.
        #[test]
        fn deleting_a_board_kills_its_runs_and_frees_their_slots() {
            let root = scratch();
            let db = store(&root);
            crate::diagrams::create_board(&db.lock().unwrap(), "b2", "t1", "Other", "2").unwrap();
            let jobs = Arc::new(ImageJobs::new());
            let launcher = Arc::new(Waiting {
                state: root.join("state"),
                launched: Mutex::new(vec![]),
            });
            let runtime = Runtime {
                launcher: launcher.clone(),
                clock: Arc::new(periodic_runner::SystemClock),
                state_root: root.join("state"),
                work_root: root.join("work"),
                timeout_ms: IMAGE_TIMEOUT_MS,
            };
            let (tx, rx) = std::sync::mpsc::channel::<String>();
            let notify = || {
                let tx = Mutex::new(tx.clone());
                Box::new(move |id: &str| {
                    let _ = tx.lock().unwrap().send(id.to_string());
                }) as Box<dyn Fn(&str) + Send>
            };
            let ids: Vec<String> = ["1", "2", "3"]
                .iter()
                .map(|p| {
                    queue_and_start(&db, &jobs, &runtime, "b1", p, Shape::Square, None, notify())
                        .unwrap()
                        .id
                })
                .collect();
            crate::diagrams::queue_prompt_image(
                &db.lock().unwrap(),
                "waiting",
                "b2",
                "a lighthouse",
                Shape::Portrait,
                None,
                "t",
            )
            .unwrap();
            assert_eq!(
                start(&db, &jobs, &runtime, "waiting", notify()).unwrap_err(),
                LIMIT_MESSAGE
            );
            wait_for("three pids", || {
                ids.iter().all(|id| {
                    jobs.jobs
                        .lock()
                        .unwrap()
                        .get(id)
                        .and_then(|j| j.pid)
                        .is_some()
                })
            });
            let pids: Vec<u32> = ids
                .iter()
                .map(|id| jobs.jobs.lock().unwrap()[id].pid.unwrap())
                .collect();

            delete_board(&db, &jobs, "b1", notify()).unwrap();
            assert_eq!(jobs.running("t1"), 0, "the slots are free at once");
            assert_eq!(
                rx.recv_timeout(std::time::Duration::from_secs(5)).unwrap(),
                "t1"
            );
            for pid in pids {
                wait_for("a killed run", || unsafe { libc::kill(pid as i32, 0) != 0 });
            }
            assert!(crate::diagrams::get_board(&db.lock().unwrap(), "b1")
                .unwrap()
                .is_none());
            let started = start(&db, &jobs, &runtime, "waiting", notify()).unwrap();
            assert_eq!(started.status, "running");
            std::fs::write(root.join("work").join("go"), "").unwrap();
            // Each killed run tells the tile its slot is free; the survivor finishes on b2.
            let mut heard = vec![];
            while let Ok(id) = rx.recv_timeout(std::time::Duration::from_secs(10)) {
                heard.push(id);
                if heard.contains(&"b2".to_string()) {
                    break;
                }
            }
            assert!(heard.contains(&"b2".to_string()), "{heard:?}");
            assert!(heard.iter().all(|id| id == "t1" || id == "b2"), "{heard:?}");
            std::fs::remove_dir_all(&root).ok();
        }

        #[test]
        fn a_job_cancelled_before_it_spawned_is_killed_when_it_does() {
            let jobs = ImageJobs::new();
            jobs.reserve("t", "a").unwrap();
            assert_eq!(jobs.cancel("a"), None);
            assert_eq!(jobs.running("t"), 0);
            let mut child = std::process::Command::new("sleep")
                .arg("30")
                .spawn()
                .unwrap();
            jobs.set_pid("a", child.id());
            assert!(child.wait().is_ok());
            assert!(jobs.release("a"), "it reports it was cancelled");
            assert!(!jobs.release("a"));
            assert!(jobs.reserve("t", "b").is_ok());
            assert!(jobs.reserve("t", "b").is_err());
            jobs.kill_all();
        }

        /// Each reading moves a minute on: 3 minutes pass in 3 polls.
        struct FastClock(AtomicU64);

        impl Clock for FastClock {
            fn now_ms(&self) -> u64 {
                self.0.fetch_add(60_000, Ordering::SeqCst)
            }
            fn poll(&self) -> std::time::Duration {
                std::time::Duration::from_millis(5)
            }
        }

        #[test]
        fn a_run_past_3_minutes_is_killed_and_timed_out_and_exit_1_is_an_error() {
            let root = scratch();
            let fake = Fake {
                script: "sleep 600".into(),
                image: None,
                seen: Mutex::new(vec![]),
            };
            let mut pid = None;
            let done = generate(
                &fake,
                &FastClock(AtomicU64::new(0)),
                &request("U3", None),
                &root.join("work"),
                &root.join("state"),
                IMAGE_TIMEOUT_MS,
                &mut |p| pid = Some(p),
            );
            assert_eq!(done.outcome.status, "timed_out");
            let alive = unsafe { libc::kill(pid.unwrap() as i32, 0) } == 0;
            assert!(!alive, "the timed-out run is still alive");

            let fake = Fake {
                script: "echo 'Error: bad flag' >&2; exit 1".into(),
                image: None,
                seen: Mutex::new(vec![]),
            };
            let done = generate(
                &fake,
                &periodic_runner::SystemClock,
                &request("U4", None),
                &root.join("work2"),
                &root.join("state"),
                IMAGE_TIMEOUT_MS,
                &mut |_| {},
            );
            assert_eq!(done.outcome.status, "error");
            let error = done.outcome.error.unwrap();
            assert!(
                error.contains("exit code 1") && error.contains("bad flag"),
                "{error}"
            );
            std::fs::remove_dir_all(&root).ok();
        }
    }
}
