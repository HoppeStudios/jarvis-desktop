//! Fixed-installation Windows adapter lifecycle; no renderer-controlled executable paths.
use super::native_owner::{Owner, Policy, Presence, QueueEvidence, Saved, STATE_KEY};
use crate::state::AppState;
use serde::Deserialize;
use serde_json::{json, Value};
use std::io::{BufRead, BufReader, Read, Write};
use std::path::{Path, PathBuf};
use std::process::{Child, ChildStdin, Command, Stdio};
use std::sync::mpsc::{self, Receiver};

#[derive(Deserialize)]
#[serde(tag = "operation", rename_all = "camelCase", deny_unknown_fields)]
pub enum Operation {
    Sync {
        enabled: bool,
    },
    Command {
        #[serde(rename = "ownerId")]
        owner_id: String,
        action: String,
    },
    Tick {
        #[serde(rename = "ownerId")]
        owner_id: String,
        #[serde(rename = "pollStarted")]
        poll_started: i64,
        status: Value,
        queue: Option<QueueEvidence>,
    },
    Receipt {
        #[serde(rename = "ownerId")]
        owner_id: String,
        request: Value,
        response: Value,
    },
    Shutdown,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Manifest {
    version: u32,
    backend: String,
    pwsh: PathBuf,
    host_path: PathBuf,
    data_dir: PathBuf,
}

struct Adapter {
    child: Child,
    stdin: ChildStdin,
    events: Receiver<Value>,
    started: i64,
    ready: bool,
    start_sent: bool,
    last_event: i64,
    seen: std::collections::HashSet<String>,
}
impl Adapter {
    fn spawn(executable: &Path, script: &Path, fixture: bool) -> Result<Self, &'static str> {
        let mut command = Command::new(executable);
        command
            .args(["-NoProfile", "-NonInteractive", "-File"])
            .arg(script)
            .arg("-ParentPid")
            .arg(std::process::id().to_string());
        if fixture {
            command
                .arg("-Fixture")
                .arg("-FixtureMutexName")
                .arg(format!(
                    "Local\\JarvisWakeWord.Fixture-{}",
                    uuid::Uuid::new_v4().simple()
                ));
        }
        command
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null());
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            command.creation_flags(0x08000000);
        }
        let mut child = command
            .spawn()
            .map_err(|_| "JARVIS_NATIVE_ADAPTER_UNAVAILABLE")?;
        let stdin = match child.stdin.take() {
            Some(v) => v,
            None => {
                let _ = child.kill();
                let _ = child.wait();
                return Err("JARVIS_NATIVE_ADAPTER_UNAVAILABLE");
            }
        };
        let stdout = match child.stdout.take() {
            Some(v) => v,
            None => {
                let _ = child.kill();
                let _ = child.wait();
                return Err("JARVIS_NATIVE_ADAPTER_UNAVAILABLE");
            }
        };
        let (tx, events) = mpsc::sync_channel(128);
        if std::thread::Builder::new()
            .name("jarvis-speech-events".into())
            .spawn(move || {
                let mut reader = BufReader::new(stdout);
                loop {
                    let mut bytes = Vec::new();
                    let result = reader.by_ref().take(8193).read_until(b'\n', &mut bytes);
                    if !matches!(result, Ok(1..=8192)) || bytes.last() != Some(&b'\n') {
                        break;
                    }
                    let Ok(value) = serde_json::from_slice::<Value>(&bytes) else {
                        break;
                    };
                    if tx.try_send(value).is_err() {
                        break;
                    }
                }
            })
            .is_err()
        {
            let _ = child.kill();
            let _ = child.wait();
            return Err("JARVIS_NATIVE_ADAPTER_UNAVAILABLE");
        }
        let now = chrono::Utc::now().timestamp_millis();
        Ok(Self {
            child,
            stdin,
            events,
            started: now,
            ready: false,
            start_sent: false,
            last_event: now,
            seen: std::collections::HashSet::new(),
        })
    }
    fn send(&mut self, command: Value) -> Result<(), &'static str> {
        let bytes = serde_json::to_vec(&command).map_err(|_| "JARVIS_NATIVE_ADAPTER_PROTOCOL")?;
        if bytes.len() > 32768 {
            return Err("JARVIS_NATIVE_ADAPTER_PROTOCOL");
        }
        self.stdin
            .write_all(&bytes)
            .and_then(|_| self.stdin.write_all(b"\n"))
            .and_then(|_| self.stdin.flush())
            .map_err(|_| "JARVIS_NATIVE_ADAPTER_LOST")
    }
}
impl Drop for Adapter {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

#[derive(Default)]
pub struct Runtime {
    owner: Option<Owner>,
    adapter: Option<Adapter>,
    settings: Value,
    executable: PathBuf,
    script: PathBuf,
    attempted: bool,
    error: Option<&'static str>,
}
impl Runtime {
    pub fn shutdown(&mut self) {
        self.adapter = None;
        if let Some(owner) = self.owner.as_mut() {
            owner.listening = false;
            owner.cancel_invitation();
        }
    }
    fn packet(&self, controls: Vec<Value>) -> Value {
        json!({"status":self.owner.as_ref().map(Owner::snapshot),"configured":self.owner.is_some(),
            "error":self.error,"controls":controls})
    }
    fn boot(&mut self, db: &crate::db::Database, data_dir: &Path) -> Result<(), &'static str> {
        self.attempted = true;
        #[cfg(not(windows))]
        return Ok(());
        #[cfg(windows)]
        {
            let root = std::env::var_os("LOCALAPPDATA")
                .map(PathBuf::from)
                .ok_or("JARVIS_NATIVE_INSTALL_UNAVAILABLE")?
                .join("JarvisWake");
            let marker = root.join("native-owner.json");
            if !marker.exists() {
                return Ok(());
            }
            let manifest: Manifest = serde_json::from_value(read_json(&marker, 16384)?)
                .map_err(|_| "JARVIS_NATIVE_INVALID_INSTALL")?;
            if manifest.version != 1
                || manifest.backend != "pi-native"
                || !manifest.pwsh.is_absolute()
                || manifest
                    .pwsh
                    .file_name()
                    .is_none_or(|name| !name.eq_ignore_ascii_case("pwsh.exe"))
            {
                return Err("JARVIS_NATIVE_INVALID_INSTALL");
            }
            let canonical = |path: &Path| {
                std::fs::canonicalize(path).map_err(|_| "JARVIS_NATIVE_INVALID_INSTALL")
            };
            let host = std::env::current_exe().map_err(|_| "JARVIS_NATIVE_INVALID_INSTALL")?;
            if canonical(&manifest.host_path)? != canonical(&host)?
                || canonical(&manifest.data_dir)? != canonical(data_dir)?
            {
                return Err("JARVIS_NATIVE_WRONG_PROFILE");
            }
            self.executable = manifest.pwsh;
            self.script = root.join("Pi/native/speech-adapter.ps1");
            self.settings = settings_defaults(read_json(&root.join("settings.json"), 32768)?)?;
            let policy = policy(&self.settings)?;
            let saved = match db
                .get_setting(STATE_KEY)
                .map_err(|_| "JARVIS_NATIVE_STORAGE_FAILED")?
            {
                Some(value) => {
                    serde_json::from_value(value).map_err(|_| "JARVIS_NATIVE_INVALID_STATE")?
                }
                None => {
                    // A missing/uncertain legacy paused state never becomes implicit permission.
                    let legacy = read_json(&root.join("data/pi-state.json"), 16384)?;
                    Saved {
                        version: 1,
                        paused: legacy["paused"]
                            .as_bool()
                            .ok_or("JARVIS_NATIVE_INVALID_STATE")?,
                        intent_id: legacy["intentId"]
                            .as_str()
                            .ok_or("JARVIS_NATIVE_INVALID_STATE")?
                            .into(),
                        intent_sequence: legacy["intentSequence"]
                            .as_u64()
                            .ok_or("JARVIS_NATIVE_INVALID_STATE")?,
                        last_invitation: legacy["lastInvitation"]
                            .as_i64()
                            .ok_or("JARVIS_NATIVE_INVALID_STATE")?,
                    }
                }
            };
            self.owner = Some(Owner::new(saved, policy, 1)?);
            self.persist(db)?;
            if !self.owner.as_ref().is_none_or(|o| o.saved.paused) {
                self.start_adapter()?;
            }
            Ok(())
        }
    }
    fn persist(&mut self, db: &crate::db::Database) -> Result<(), &'static str> {
        if let Some(owner) = self.owner.as_ref() {
            let saved =
                serde_json::to_value(&owner.saved).map_err(|_| "JARVIS_NATIVE_STORAGE_FAILED")?;
            if db
                .get_setting(STATE_KEY)
                .map_err(|_| "JARVIS_NATIVE_STORAGE_FAILED")?
                .as_ref()
                != Some(&saved)
            {
                db.set_setting(STATE_KEY, &saved)
                    .map_err(|_| "JARVIS_NATIVE_STORAGE_FAILED")?;
            }
        }
        Ok(())
    }
    fn start_adapter(&mut self) -> Result<(), &'static str> {
        self.adapter = None;
        let adapter = Adapter::spawn(&self.executable, &self.script, false)?;
        if let Some(owner) = self.owner.as_mut() {
            owner.set_adapter_pid(adapter.child.id());
        }
        self.adapter = Some(adapter);
        Ok(())
    }
    fn drain(&mut self, now: i64) -> Result<Vec<Value>, &'static str> {
        let mut controls = Vec::new();
        let (Some(adapter), Some(owner)) = (self.adapter.as_mut(), self.owner.as_mut()) else {
            return Ok(controls);
        };
        loop {
            let event = match adapter.events.try_recv() {
                Ok(event) => event,
                Err(mpsc::TryRecvError::Empty) => break,
                Err(mpsc::TryRecvError::Disconnected) => return Err("JARVIS_NATIVE_ADAPTER_LOST"),
            };
            adapter.last_event = now;
            let kind = event["event"]
                .as_str()
                .ok_or("JARVIS_NATIVE_ADAPTER_PROTOCOL")?;
            let keys: &[&str] = match kind {
                "ready" => &["event", "pid"],
                "listening" => &["event", "listening"],
                "presence" => &["event", "unlocked", "idleSeconds", "capturePids"],
                "speech" => &["event"],
                "recognized" => &["event", "action", "confidence", "eventId"],
                "error" => &["event", "code"],
                _ => return Err("JARVIS_NATIVE_ADAPTER_PROTOCOL"),
            };
            if event
                .as_object()
                .is_none_or(|v| v.len() != keys.len() || keys.iter().any(|k| !v.contains_key(*k)))
            {
                return Err("JARVIS_NATIVE_ADAPTER_PROTOCOL");
            }
            match kind {
                "ready"
                    if !adapter.ready
                        && event["pid"].as_u64() == Some(u64::from(adapter.child.id())) =>
                {
                    adapter.ready = true;
                    if !owner.saved.paused {
                        adapter.send(json!({"operation":"start","settings":self.settings}))?;
                        adapter.start_sent = true;
                    }
                }
                "listening" if adapter.ready && event["listening"].as_bool().is_some() => {
                    owner.listening =
                        event["listening"] == true && !owner.saved.paused && adapter.start_sent;
                }
                "presence" if adapter.ready => {
                    let presence: Presence =
                        serde_json::from_value(json!({"unlocked":event["unlocked"],
                        "idleSeconds":event["idleSeconds"],"capturePids":event["capturePids"]}))
                        .map_err(|_| "JARVIS_NATIVE_ADAPTER_PROTOCOL")?;
                    owner.observe_presence(now, presence)?;
                }
                "speech" if adapter.ready => owner.speech(now),
                "recognized" if adapter.ready && owner.listening && !owner.saved.paused => {
                    let confidence = event["confidence"]
                        .as_f64()
                        .ok_or("JARVIS_NATIVE_ADAPTER_PROTOCOL")?;
                    let action = event["action"]
                        .as_str()
                        .ok_or("JARVIS_NATIVE_ADAPTER_PROTOCOL")?;
                    let event_id = event["eventId"]
                        .as_str()
                        .ok_or("JARVIS_NATIVE_ADAPTER_PROTOCOL")?;
                    if event_id.len() > 128
                        || event_id.is_empty()
                        || !confidence.is_finite()
                        || !(0.0..=1.0).contains(&confidence)
                    {
                        return Err("JARVIS_NATIVE_ADAPTER_PROTOCOL");
                    }
                    if adapter.seen.contains(event_id) {
                        continue;
                    }
                    if adapter.seen.len() >= 4096 {
                        return Err("JARVIS_NATIVE_EVENT_CAPACITY");
                    }
                    adapter.seen.insert(event_id.to_string());
                    owner.speech(now);
                    if confidence < owner.policy.minimum_confidence {
                        continue;
                    }
                    let (action, count) = match action {
                        "toggle-2" => ("toggle", 2),
                        "toggle-3" => ("toggle", 3),
                        "toggle-4" => ("toggle", 4),
                        other => (other, 1),
                    };
                    for _ in 0..count {
                        controls.extend(owner.command(action, now)?);
                    }
                    if controls.len() > 16 {
                        return Err("JARVIS_NATIVE_EVENT_CAPACITY");
                    }
                    if owner.saved.paused {
                        break;
                    }
                }
                "error" if event["code"] == "presence-unavailable" => owner.clear_presence(),
                "error" => return Err("JARVIS_NATIVE_ADAPTER_FAILED"),
                _ => return Err("JARVIS_NATIVE_ADAPTER_PROTOCOL"),
            }
        }
        if (!adapter.ready && now - adapter.started > 10000)
            || now - adapter.last_event > 10000
            || adapter
                .child
                .try_wait()
                .map_err(|_| "JARVIS_NATIVE_ADAPTER_LOST")?
                .is_some()
        {
            return Err("JARVIS_NATIVE_ADAPTER_LOST");
        }
        if adapter.ready {
            adapter.send(json!({"operation":"observe"}))?;
        }
        Ok(controls)
    }
    fn apply(
        &mut self,
        db: &crate::db::Database,
        data_dir: &Path,
        operation: Operation,
    ) -> Result<Value, &'static str> {
        let now = chrono::Utc::now().timestamp_millis();
        let mut controls = Vec::new();
        if let Operation::Sync { enabled } = operation {
            if !enabled {
                if let Some(owner) = self.owner.as_mut() {
                    if !owner.saved.paused || owner.desired {
                        controls.extend(owner.command("disable", now)?);
                    }
                }
                self.shutdown();
                self.persist(db)?;
                return Ok(self.packet(controls));
            }
            if !self.attempted {
                self.boot(db, data_dir)?;
            }
            return Ok(self.packet(controls));
        }
        if matches!(operation, Operation::Shutdown) {
            self.shutdown();
            return Ok(self.packet(controls));
        }
        let owner_id = match &operation {
            Operation::Command { owner_id, .. }
            | Operation::Tick { owner_id, .. }
            | Operation::Receipt { owner_id, .. } => owner_id,
            _ => return Err("JARVIS_NATIVE_INVALID_COMMAND"),
        };
        if self
            .owner
            .as_ref()
            .is_none_or(|owner| owner.owner_id != *owner_id)
        {
            return Err("JARVIS_NATIVE_STALE_OWNER");
        }
        match operation {
            Operation::Command { action, .. } => {
                controls.extend(
                    self.owner
                        .as_mut()
                        .ok_or("JARVIS_NATIVE_UNAVAILABLE")?
                        .command(&action, now)?,
                );
                // Pause kills the owned adapter immediately: no delayed start can reacquire media.
                if ["pause", "disable"].contains(&action.as_str()) {
                    self.shutdown();
                }
                self.persist(db)?;
                if action == "resume" && self.adapter.is_none() {
                    self.start_adapter()?;
                }
            }
            Operation::Tick {
                poll_started,
                status,
                queue,
                ..
            } => {
                controls.extend(self.drain(now)?);
                if self.owner.as_ref().is_some_and(|o| o.saved.paused) {
                    self.shutdown();
                }
                controls.extend(
                    self.owner
                        .as_mut()
                        .ok_or("JARVIS_NATIVE_UNAVAILABLE")?
                        .tick(now, poll_started, &status, queue)?,
                );
                self.persist(db)?;
            }
            Operation::Receipt {
                request, response, ..
            } => {
                self.owner
                    .as_mut()
                    .ok_or("JARVIS_NATIVE_UNAVAILABLE")?
                    .receipt(&request, response, now)?;
                self.persist(db)?;
            }
            _ => return Err("JARVIS_NATIVE_INVALID_COMMAND"),
        }
        Ok(self.packet(controls))
    }
}
impl Drop for Runtime {
    fn drop(&mut self) {
        self.shutdown();
    }
}

pub fn handle(state: &mut AppState, operation: Operation) -> Result<Value, &'static str> {
    let result = state
        .jarvis_native
        .apply(&state.db, &state.data_dir, operation);
    if let Err(code) = &result {
        let code = *code;
        if code == "JARVIS_NATIVE_STALE_OWNER" {
            return result;
        }
        state.jarvis_native.error = Some(code);
        if let Some(owner) = state.jarvis_native.owner.as_mut() {
            owner.fault(code);
        }
        state.jarvis_native.shutdown();
    }
    result
}
fn read_json(path: &Path, limit: u64) -> Result<Value, &'static str> {
    let file = std::fs::File::open(path).map_err(|_| "JARVIS_NATIVE_INSTALL_UNAVAILABLE")?;
    let mut bytes = Vec::new();
    file.take(limit + 1)
        .read_to_end(&mut bytes)
        .map_err(|_| "JARVIS_NATIVE_INSTALL_UNAVAILABLE")?;
    if bytes.len() as u64 > limit {
        return Err("JARVIS_NATIVE_INVALID_INSTALL");
    }
    serde_json::from_slice(&bytes).map_err(|_| "JARVIS_NATIVE_INVALID_INSTALL")
}
fn settings_defaults(mut settings: Value) -> Result<Value, &'static str> {
    let object = settings
        .as_object_mut()
        .ok_or("JARVIS_NATIVE_INVALID_STATE")?;
    let defaults = json!({"wakePhrases":["Hey Jarvis"],"pollIntervalSeconds":2,"notificationsEnabled":true,
        "notificationVoice":"","notificationRate":0,"notificationVolume":85,"announcementMaxChars":900,
        "announcementTimeoutSeconds":90,"endSilenceMilliseconds":350,"ambiguousSilenceMilliseconds":600,
        "activationBehavior":"toggle","recognizerCulture":"en-GB","commandOverrides":{},
        "invitationCooldownMinutes":30,"invitationTimeoutSeconds":10,"returnIdleSeconds":120});
    if let Some(defaults) = defaults.as_object() {
        for (key, value) in defaults {
            object.entry(key.clone()).or_insert_with(|| value.clone());
        }
    }
    Ok(settings)
}
fn policy(settings: &Value) -> Result<Policy, &'static str> {
    let policy: Policy = serde_json::from_value(json!({
        "notificationsEnabled":settings["notificationsEnabled"],"activationBehavior":settings["activationBehavior"],"pollIntervalSeconds":settings.get("pollIntervalSeconds").unwrap_or(&json!(2)),
        "invitationCooldownMinutes":settings.get("invitationCooldownMinutes").unwrap_or(&json!(30)),
        "invitationTimeoutSeconds":settings.get("invitationTimeoutSeconds").unwrap_or(&json!(10)),
        "returnIdleSeconds":settings.get("returnIdleSeconds").unwrap_or(&json!(120)),
        "minimumConfidence":settings["minimumConfidence"]
    })).map_err(|_| "JARVIS_NATIVE_INVALID_STATE")?;
    if !policy.valid() {
        return Err("JARVIS_NATIVE_INVALID_STATE");
    }
    Ok(policy)
}

#[cfg(test)]
mod tests;
