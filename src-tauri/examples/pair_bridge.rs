//! A headless bridge to the Pair Pilot engine (ADR 051), for the real-Copilot
//! smoke run (`npm run smoke:pair`, AT-16). It speaks JSON lines: requests
//! `{"id", "cmd", "args"}` on stdin, replies `{"id", "ok", "data"|"error"}`
//! and engine events `{"event", "payload"}` on stdout. The TypeScript tool
//! host and controller run on the other side, exactly as in the tile.

use serde_json::{json, Value};
use std::io::{BufRead, Write};
use std::sync::{Arc, Mutex};
use workstreams_lib::pair_pilot::{
    command_key, commit_file, list_files, read_file, snapshot, CommandRunner, Emitter, PairEngine,
    SdkRuntime, TERM_EVENT,
};

struct Stdout(Mutex<std::io::Stdout>);

impl Stdout {
    fn line(&self, value: Value) {
        let mut out = self.0.lock().unwrap();
        let _ = writeln!(out, "{value}");
        let _ = out.flush();
    }
}

impl Emitter for Stdout {
    fn emit(&self, event: &str, payload: Value) {
        self.line(json!({"event": event, "payload": payload}));
    }
}

fn s(args: &Value, key: &str) -> String {
    args.get(key)
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_string()
}

fn main() {
    let path_env = std::env::var("PATH").ok();
    let out = Arc::new(Stdout(Mutex::new(std::io::stdout())));
    let engine = Arc::new(PairEngine::new(
        Arc::new(SdkRuntime::new(path_env.clone())),
        out.clone(),
    ));
    let runner = Arc::new(CommandRunner::default());
    let ops = Arc::new(workstreams_lib::pair_pilot::OpRegistry::default());
    let runtime = tokio::runtime::Builder::new_multi_thread()
        .enable_all()
        .build()
        .expect("tokio runtime");
    let stdin = std::io::stdin();
    for line in stdin.lock().lines() {
        let Ok(line) = line else { break };
        let Ok(request) = serde_json::from_str::<Value>(&line) else {
            continue;
        };
        let id = request["id"].clone();
        let cmd = s(&request, "cmd");
        let args = request["args"].clone();
        let (engine, runner, out, path_env, ops) = (
            engine.clone(),
            runner.clone(),
            out.clone(),
            path_env.clone(),
            ops.clone(),
        );
        runtime.spawn(async move {
            let result: Result<Value, String> = match cmd.as_str() {
                "list_models" => engine
                    .list_models(args.get("cliCommand").and_then(Value::as_str))
                    .await
                    .map(|m| json!(m)),
                "send" => engine
                    .send_as(
                        &s(&args, "tileId"),
                        &s(&args, "mountId"),
                        &s(&args, "cwd"),
                        &s(&args, "model"),
                        args.get("sessionId")
                            .and_then(Value::as_str)
                            .map(str::to_string),
                        &s(&args, "prompt"),
                        args.get("cliCommand")
                            .and_then(Value::as_str)
                            .map(str::to_string),
                        args["review"] == true,
                    )
                    .await
                    .map(|id| json!(id)),
                "tool_result" => engine
                    .tool_result(
                        &s(&args, "tileId"),
                        &s(&args, "mountId"),
                        &s(&args, "callId"),
                        s(&args, "result"),
                    )
                    .map(|_| Value::Null),
                "abort" => engine
                    .abort(&s(&args, "tileId"), &s(&args, "mountId"))
                    .await
                    .map(|g| json!(g)),
                "tool_ack" => engine
                    .tool_ack(
                        &s(&args, "tileId"),
                        &s(&args, "mountId"),
                        &s(&args, "callId"),
                    )
                    .map(|_| Value::Null),
                "close" => Ok(json!(
                    engine
                        .close(&s(&args, "tileId"), &s(&args, "mountId"))
                        .await
                )),
                "release" => Ok(json!(engine.release(&s(&args, "tileId")).await)),
                "read_file" => read_file(&s(&args, "root"), &s(&args, "path")).map(|r| json!(r)),
                "commit_file" => commit_file(
                    &s(&args, "root"),
                    &s(&args, "path"),
                    &s(&args, "content"),
                    args.get("expectedHash").and_then(Value::as_str),
                    &ops,
                    args.get("opId").and_then(Value::as_str),
                )
                .map(|o| json!(o)),
                "cancel_op" => {
                    ops.cancel(&s(&args, "opId"));
                    Ok(Value::Null)
                }
                "list_files" => Ok(json!(list_files(&s(&args, "root"), 2000))),
                "snapshot" => Ok(json!(snapshot(&s(&args, "root"), 5000))),
                "run_command" => {
                    let (tile, run) = (s(&args, "tileId"), s(&args, "runId"));
                    let mount = s(&args, "mountId");
                    let key = command_key(&tile, &mount, &run);
                    let timeout = args["timeoutMs"].as_u64().unwrap_or(120_000);
                    let emit = out.clone();
                    tokio::task::spawn_blocking(move || {
                        runner.run(
                            &key,
                            &s(&args, "cwd"),
                            &s(&args, "command"),
                            std::time::Duration::from_millis(timeout),
                            path_env,
                            &|data| {
                                emit.emit(
                                    TERM_EVENT,
                                    json!({"tileId": tile, "mountId": mount, "runId": run, "data": data}),
                                )
                            },
                        )
                    })
                    .await
                    .map(|r| json!(r))
                    .map_err(|e| e.to_string())
                }
                "kill_command" => Ok(json!(runner.kill(&command_key(
                    &s(&args, "tileId"),
                    &s(&args, "mountId"),
                    &s(&args, "runId")
                )))),
                other => Err(format!("unknown command {other}")),
            };
            out.line(match result {
                Ok(data) => json!({"id": id, "ok": true, "data": data}),
                Err(error) => json!({"id": id, "ok": false, "error": error}),
            });
        });
    }
}
