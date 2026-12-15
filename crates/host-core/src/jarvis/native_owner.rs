//! Authoritative native wake policy. I/O lives in `native_runtime`.
use super::invitation::{Coordinator, Operation as InvitationOp, Request};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

pub const STATE_KEY: &str = "jarvis.native.state.v1";
const MAX_SEQUENCE: u64 = 9_007_199_254_740_000;

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Saved {
    pub version: u32,
    pub paused: bool,
    pub intent_id: String,
    pub intent_sequence: u64,
    pub last_invitation: i64,
}
impl Saved {
    pub fn valid(&self) -> bool {
        self.version == 1
            && uuid::Uuid::parse_str(&self.intent_id).is_ok()
            && self.intent_sequence < MAX_SEQUENCE
            && self.last_invitation >= 0
    }
}
impl Default for Saved {
    fn default() -> Self {
        Self {
            version: 1,
            paused: true,
            intent_id: uuid::Uuid::new_v4().to_string(),
            intent_sequence: 0,
            last_invitation: 0,
        }
    }
}

#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Policy {
    pub notifications_enabled: bool,
    pub activation_behavior: String,
    pub invitation_cooldown_minutes: f64,
    pub invitation_timeout_seconds: f64,
    pub return_idle_seconds: f64,
    pub minimum_confidence: f64,
    #[serde(default = "default_poll")]
    pub poll_interval_seconds: f64,
}
fn default_poll() -> f64 {
    2.0
}
impl Policy {
    pub fn valid(&self) -> bool {
        ["toggle", "wake"].contains(&self.activation_behavior.as_str())
            && (1.0..=1440.0).contains(&self.invitation_cooldown_minutes)
            && (5.0..=60.0).contains(&self.invitation_timeout_seconds)
            && (30.0..=3600.0).contains(&self.return_idle_seconds)
            && self.poll_interval_seconds.is_finite()
            && (1.0..=30.0).contains(&self.poll_interval_seconds)
            && self.minimum_confidence.is_finite()
            && (0.3..=0.95).contains(&self.minimum_confidence)
    }
}

#[derive(Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct QueueEvidence {
    pub pending_count: u32,
    pub last_invitation: i64,
}
#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Presence {
    pub unlocked: bool,
    pub idle_seconds: f64,
    pub capture_pids: Vec<u32>,
}

pub struct Owner {
    pub saved: Saved,
    pub policy: Policy,
    pub owner_id: String,
    pub listening: bool,
    pub desired: bool,
    pub error: Option<&'static str>,
    owned_request: Option<Value>,
    current_request: Option<Value>,
    invitation: Coordinator,
    invitation_token: Option<String>,
    last_speech: Option<i64>,
    presence: Option<(i64, Presence)>,
    adapter_pid: u32,
    restart_after_end: bool,
    settled: bool,
    verify_after: i64,
}
impl Owner {
    pub fn new(saved: Saved, policy: Policy, adapter_pid: u32) -> Result<Self, &'static str> {
        if !saved.valid() || !policy.valid() || adapter_pid == 0 {
            return Err("JARVIS_NATIVE_INVALID_STATE");
        }
        Ok(Self {
            saved,
            policy,
            adapter_pid,
            owner_id: uuid::Uuid::new_v4().to_string(),
            listening: false,
            desired: false,
            error: None,
            owned_request: None,
            current_request: None,
            invitation: Coordinator::default(),
            invitation_token: None,
            last_speech: None,
            presence: None,
            restart_after_end: false,
            settled: false,
            verify_after: 0,
        })
    }
    pub fn snapshot(&self) -> Value {
        json!({"ownerId":self.owner_id,"paused":self.saved.paused,"listening":self.listening,
            "desired":self.desired,"intentSequence":self.saved.intent_sequence,"error":self.error,"pollIntervalSeconds":self.policy.poll_interval_seconds})
    }
    pub fn set_adapter_pid(&mut self, pid: u32) {
        self.adapter_pid = pid;
    }
    pub fn observe_presence(&mut self, now: i64, presence: Presence) -> Result<(), &'static str> {
        if !presence.idle_seconds.is_finite()
            || presence.idle_seconds < 0.0
            || presence.capture_pids.len() > 1024
        {
            self.presence = None;
            return Err("JARVIS_NATIVE_INVALID_PRESENCE");
        }
        self.presence = Some((now, presence));
        Ok(())
    }
    pub fn speech(&mut self, now: i64) {
        self.last_speech = Some(now);
    }
    pub fn clear_presence(&mut self) {
        self.presence = None;
    }
    pub fn fault(&mut self, code: &'static str) {
        self.error = Some(code);
        self.listening = false;
        self.presence = None;
        self.cancel_invitation();
    }
    pub fn cancel_invitation(&mut self) {
        self.invitation = Coordinator::default();
        self.invitation_token = None;
    }
    fn next(&mut self, action: &str) -> Result<Value, &'static str> {
        if self.saved.intent_sequence >= MAX_SEQUENCE {
            return Err("JARVIS_NATIVE_INTENT_EXHAUSTED");
        }
        self.saved.intent_sequence += 1;
        Ok(
            json!({"requestId":uuid::Uuid::new_v4().to_string(),"action":action,
            "intentId":self.saved.intent_id,"intentSequence":self.saved.intent_sequence}),
        )
    }
    /// Never issue an unscoped End. A lost start reply remains cancellable by its request.
    fn end(&mut self) -> Result<Option<Value>, &'static str> {
        let Some(owned) = self.owned_request.clone() else {
            return Ok(None);
        };
        let mut request = self.next("end")?;
        request["expectedRequestId"] = owned["requestId"].clone();
        self.current_request = Some(request.clone());
        Ok(Some(request))
    }
    fn start(&mut self, action: &str, automatic: bool, now: i64) -> Result<Value, &'static str> {
        let mut request = self.next(action)?;
        request["freshCoordinator"] = json!(true);
        request["initialMuted"] = json!(false);
        request["presenceGreeting"] = json!(automatic);
        if automatic {
            request["presenceTimeoutSeconds"] = json!(self.policy.invitation_timeout_seconds);
            let result = self.invitation.apply(InvitationOp::Begin {
                request: identity(&request)?,
            })?;
            self.invitation_token = result["token"].as_str().map(str::to_string);
        }
        self.saved.last_invitation = now;
        self.settled = false;
        self.verify_after = now;
        self.desired = true;
        self.owned_request = Some(request.clone());
        self.current_request = Some(request.clone());
        Ok(request)
    }
    pub fn command(&mut self, action: &str, now: i64) -> Result<Vec<Value>, &'static str> {
        if now <= 0 {
            return Err("JARVIS_NATIVE_INVALID_CLOCK");
        }
        if ![
            "resume", "disable", "pause", "end", "toggle", "wake", "new-chat",
        ]
        .contains(&action)
        {
            return Err("JARVIS_NATIVE_INVALID_COMMAND");
        }
        self.verify_after = now;
        self.cancel_invitation();
        self.restart_after_end = false;
        if action == "resume" {
            self.saved.paused = false;
            self.error = None;
            return Ok(vec![]);
        }
        if action == "disable" || action == "pause" {
            self.saved.paused = true;
            self.desired = false;
            return Ok(self.end()?.into_iter().collect());
        }
        if action == "end" {
            self.desired = false;
            return Ok(self.end()?.into_iter().collect());
        }
        if !["toggle", "wake", "new-chat"].contains(&action) {
            return Err("JARVIS_NATIVE_INVALID_COMMAND");
        }
        if self.saved.paused || !self.listening || self.error.is_some() {
            return Err("JARVIS_NATIVE_PAUSED");
        }
        if action == "toggle" && self.policy.activation_behavior == "toggle" && self.desired {
            self.desired = false;
            return Ok(self.end()?.into_iter().collect());
        }
        if self.desired && action != "new-chat" {
            return Ok(vec![]);
        }
        // Restart only after an exact End receipt and a fresh media-release observation.
        if action == "new-chat" && self.desired {
            self.restart_after_end = true;
            self.desired = false;
            return Ok(self.end()?.into_iter().collect());
        }
        Ok(vec![self.start("start", false, now)?])
    }
    pub fn receipt(
        &mut self,
        request: &Value,
        response: Value,
        now: i64,
    ) -> Result<(), &'static str> {
        if self
            .current_request
            .as_ref()
            .is_none_or(|current| !same_control(current, request))
        {
            return Ok(());
        }
        if let Some(token) = self.invitation_token.clone() {
            let op = if request["action"] == "end" {
                InvitationOp::Receipt {
                    token,
                    request: identity(request)?,
                    response: response.clone(),
                    now,
                    last_speech: self.last_speech,
                    paused: self.saved.paused,
                }
            } else {
                InvitationOp::Connected {
                    token,
                    request: identity(request)?,
                    result: response["result"].clone(),
                    now,
                    timeout_seconds: self.policy.invitation_timeout_seconds,
                }
            };
            self.invitation.apply(op)?;
        }
        self.settled = true;
        self.verify_after = now;
        let result = &response["result"];
        if response["ok"] != true || result["requestId"] != request["requestId"] {
            self.desired = false;
            self.cancel_invitation();
            self.error = Some("JARVIS_NATIVE_CONTROL_FAILED");
        } else if ["ended", "already-ended", "cancelled", "superseded"]
            .iter()
            .any(|state| result["state"] == *state)
        {
            self.desired = false;
            self.owned_request = None;
        }
        Ok(())
    }
    pub fn tick(
        &mut self,
        now: i64,
        poll_started: i64,
        status: &Value,
        queue: Option<QueueEvidence>,
    ) -> Result<Vec<Value>, &'static str> {
        if now <= 0 || poll_started <= 0 || poll_started > now {
            return Err("JARVIS_NATIVE_INVALID_CLOCK");
        }
        if poll_started <= self.verify_after {
            return Ok(vec![]);
        }
        let known = status.get("call").is_some()
            && status.get("pendingRequestId").is_some()
            && status["controlEnabled"] == true
            && status["enabled"] == true;
        if !known {
            self.cancel_invitation();
            return Ok(vec![]);
        }
        if let Some(token) = self.invitation_token.clone() {
            if !self.settled {
                return Ok(vec![]);
            }
            let decision = self.invitation.apply(InvitationOp::Poll {
                token,
                call: status["call"].clone(),
                now,
                poll_started,
                poll_sequence: self.saved.intent_sequence,
                last_speech: self.last_speech,
                paused: self.saved.paused,
                voice_pending: !status["pendingRequestId"].is_null(),
            })?;
            if let Some(request) = decision.get("request").filter(|v| !v.is_null()) {
                self.saved.intent_sequence = request["intentSequence"]
                    .as_u64()
                    .ok_or("JARVIS_NATIVE_INVALID_STATE")?;
                self.current_request = Some(request.clone());
                return Ok(vec![request.clone()]);
            }
            if decision["invitation"].is_null() {
                self.cancel_invitation();
            }
            return Ok(vec![]);
        }
        // Reconcile only proven ended state; never adopt another call or pending start.
        let idle = status["pendingRequestId"].is_null()
            && (status["call"].is_null()
                || (["ended", "failed"]
                    .iter()
                    .any(|phase| status["call"]["phase"] == *phase)
                    && status["call"]["mediaRelease"] == "confirmed"));
        if idle && self.settled {
            self.desired = false;
            self.owned_request = None;
        }
        if idle
            && self.restart_after_end
            && !self.desired
            && !self.saved.paused
            && self.listening
            && self.error.is_none()
            && (status["call"].is_null() || status["call"]["mediaRelease"] == "confirmed")
        {
            self.restart_after_end = false;
            return Ok(vec![self.start("start", false, now)?]);
        }
        if !idle
            || self.desired
            || self.saved.paused
            || !self.listening
            || self.error.is_some()
            || !self.policy.notifications_enabled
        {
            return Ok(vec![]);
        }
        let Some(queue) = queue else {
            return Ok(vec![]);
        };
        let Some((observed, presence)) = &self.presence else {
            return Ok(vec![]);
        };
        if queue.pending_count == 0
            || queue.last_invitation < 0
            || now < *observed
            || now - observed > 3000
            || !presence.unlocked
            || presence.idle_seconds >= self.policy.return_idle_seconds
            || presence
                .capture_pids
                .iter()
                .any(|pid| *pid != self.adapter_pid)
            || now
                < self
                    .saved
                    .last_invitation
                    .max(queue.last_invitation)
                    .saturating_add(
                        (self.policy.invitation_cooldown_minutes * 60_000.0).ceil() as i64
                    )
        {
            return Ok(vec![]);
        }
        Ok(vec![self.start("start", true, now)?])
    }
}
// JSON numbers cross JavaScript: 5.0 becomes 5. Preserve typed numeric equality
// only for the bounded timeout; all other fields and the complete key set match.
fn same_control(a: &Value, b: &Value) -> bool {
    a.as_object().zip(b.as_object()).is_some_and(|(a, b)| {
        a.len() == b.len()
            && a.iter().all(|(key, value)| {
                if key == "presenceTimeoutSeconds" {
                    value
                        .as_f64()
                        .zip(b.get(key).and_then(Value::as_f64))
                        .is_some_and(|(a, b)| a == b)
                } else {
                    b.get(key) == Some(value)
                }
            })
    })
}
fn identity(value: &Value) -> Result<Request, &'static str> {
    let fields = [
        "requestId",
        "action",
        "intentId",
        "intentSequence",
        "expectedCallId",
        "cleanupUnanswered",
    ];
    let mut object = serde_json::Map::new();
    for key in fields {
        if let Some(value) = value.get(key) {
            object.insert(key.to_string(), value.clone());
        }
    }
    serde_json::from_value(Value::Object(object)).map_err(|_| "JARVIS_NATIVE_INVALID_REQUEST")
}

#[cfg(test)]
mod tests;
