//! Process-local invitation ownership. Never restores cleanup authority after restart.
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Request {
    pub request_id: String,
    pub action: String,
    pub intent_id: String,
    pub intent_sequence: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub expected_call_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cleanup_unanswered: Option<bool>,
}

impl Request {
    fn valid(&self) -> bool {
        uuid::Uuid::parse_str(&self.request_id).is_ok()
            && uuid::Uuid::parse_str(&self.intent_id).is_ok()
            && (1..9_007_199_254_740_991).contains(&self.intent_sequence)
            && ["start", "wake", "toggle", "new-chat", "end"].contains(&self.action.as_str())
            && self
                .expected_call_id
                .as_ref()
                .is_none_or(|id| uuid::Uuid::parse_str(id).is_ok())
    }
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Invitation {
    pub call_id: String,
    pub session_id: String,
    pub finished: Option<i64>,
    pub timeout_seconds: f64,
    pub intent_id: String,
    pub intent_sequence: u64,
    pub in_flight_request_id: Option<String>,
    pub verify_after: i64,
}

impl Invitation {
    fn current(&self, request: &Request, last_speech: Option<i64>, paused: bool) -> bool {
        !paused
            && self.intent_id == request.intent_id
            && self.intent_sequence == request.intent_sequence
            && !self
                .finished
                .zip(last_speech)
                .is_some_and(|(finished, speech)| speech >= finished.saturating_add(400))
    }

    fn silent_call(&self, call: &Value) -> bool {
        call.get("callId").and_then(Value::as_str) == Some(self.call_id.as_str())
            && call.get("phase").and_then(Value::as_str) == Some("connected")
            && call.get("userTurnCount").and_then(Value::as_u64) == Some(0)
            && call.get("userSpeaking").and_then(Value::as_bool) == Some(false)
            && call.get("lastUserSpeechAt").is_none_or(Value::is_null)
            && call.get("lastUserTurnAt").is_none_or(Value::is_null)
            && call
                .get("workOperations")
                .is_none_or(|v| v.is_null() || v.as_array().is_some_and(Vec::is_empty))
            && call
                .pointer("/workBinding/workSessionId")
                .and_then(Value::as_str)
                == Some(self.session_id.as_str())
    }
}

#[derive(Default)]
pub struct Coordinator {
    token: Option<String>,
    current: Option<Request>,
    invitation: Option<Invitation>,
    completed_start: bool,
}

#[derive(Deserialize)]
#[serde(tag = "operation", rename_all = "camelCase", deny_unknown_fields)]
pub enum Operation {
    Begin {
        request: Request,
    },
    Connected {
        token: String,
        request: Request,
        result: Value,
        now: i64,
        #[serde(rename = "timeoutSeconds")]
        timeout_seconds: f64,
    },
    Poll {
        token: String,
        call: Value,
        now: i64,
        #[serde(rename = "pollStarted")]
        poll_started: i64,
        #[serde(rename = "pollSequence")]
        poll_sequence: u64,
        #[serde(rename = "lastSpeech")]
        last_speech: Option<i64>,
        paused: bool,
        #[serde(rename = "voicePending")]
        voice_pending: bool,
    },
    Receipt {
        token: String,
        request: Request,
        response: Value,
        now: i64,
        #[serde(rename = "lastSpeech")]
        last_speech: Option<i64>,
        paused: bool,
    },
    Cancel {
        token: String,
    },
}

impl Coordinator {
    pub fn apply(&mut self, operation: Operation) -> Result<Value, &'static str> {
        match operation {
            Operation::Begin { request } => {
                if !request.valid() {
                    return Err("invalid invitation request");
                }
                let token = uuid::Uuid::new_v4().to_string();
                self.token = Some(token.clone());
                self.current = Some(request);
                self.invitation = None;
                self.completed_start = false;
                Ok(json!({"token": token}))
            }
            Operation::Cancel { token } => {
                if self.owns(&token) {
                    *self = Self::default();
                }
                Ok(self.snapshot(None))
            }
            Operation::Connected {
                token,
                request,
                result,
                now,
                timeout_seconds,
            } => {
                if !(5.0..=60.0).contains(&timeout_seconds) || now <= 0 || !request.valid() {
                    return Err("invalid invitation start");
                }
                if !self.owns(&token) {
                    return Ok(json!({"invitation": null, "request": null}));
                }
                if self.current.as_ref() != Some(&request) {
                    return Ok(self.snapshot(None));
                }
                // A completion is single-use, even when it lacks usable evidence.
                if self.completed_start {
                    return Ok(self.snapshot(None));
                }
                self.completed_start = true;
                let call_id = result.get("callId").and_then(Value::as_str);
                let session_id = result.get("coordinatorSessionId").and_then(Value::as_str);
                let finished =
                    if result.get("greetingPlayed").and_then(Value::as_bool) == Some(true) {
                        result
                            .get("greetingFinishedAt")
                            .and_then(Value::as_i64)
                            .filter(|at| *at > 0 && *at <= now)
                    } else {
                        None
                    };
                if result.get("state").and_then(Value::as_str) == Some("connected")
                    && result.get("requestId").and_then(Value::as_str)
                        == Some(request.request_id.as_str())
                    && call_id.is_some_and(|id| uuid::Uuid::parse_str(id).is_ok())
                    && session_id.is_some_and(|id| uuid::Uuid::parse_str(id).is_ok())
                    && (result.get("greetingPlayed").and_then(Value::as_bool) != Some(true)
                        || finished.is_some())
                {
                    self.invitation = Some(Invitation {
                        call_id: call_id.unwrap_or_default().to_string(),
                        session_id: session_id.unwrap_or_default().to_string(),
                        finished,
                        timeout_seconds,
                        intent_id: request.intent_id,
                        intent_sequence: request.intent_sequence,
                        in_flight_request_id: None,
                        verify_after: now,
                    });
                } else {
                    self.current = None;
                }
                Ok(self.snapshot(None))
            }
            Operation::Poll {
                token,
                call,
                now,
                poll_started,
                poll_sequence,
                last_speech,
                paused,
                voice_pending,
            } => {
                if now <= 0 || poll_started <= 0 || poll_started > now {
                    return Err("invalid invitation clock");
                }
                if !self.owns(&token) {
                    return Ok(json!({"invitation": null, "request": null}));
                }
                let Some(invitation) = self.invitation.as_mut() else {
                    return Ok(self.snapshot(None));
                };
                let Some(current) = self.current.as_ref() else {
                    self.invitation = None;
                    return Ok(self.snapshot(None));
                };
                if !invitation.current(current, last_speech, paused) {
                    self.invitation = None;
                    return Ok(self.snapshot(None));
                }
                if poll_sequence != invitation.intent_sequence
                    || poll_started <= invitation.verify_after
                {
                    return Ok(self.snapshot(None));
                }
                if !invitation.silent_call(&call) {
                    self.invitation = None;
                    return Ok(self.snapshot(None));
                }
                let due = invitation.finished.is_none_or(|at| {
                    now >= at.saturating_add((invitation.timeout_seconds * 1000.0).ceil() as i64)
                });
                if invitation.in_flight_request_id.is_some() || voice_pending || !due {
                    return Ok(self.snapshot(None));
                }
                let request = Request {
                    request_id: uuid::Uuid::new_v4().to_string(),
                    action: "end".to_string(),
                    intent_id: invitation.intent_id.clone(),
                    intent_sequence: invitation.intent_sequence + 1,
                    expected_call_id: Some(invitation.call_id.clone()),
                    cleanup_unanswered: Some(true),
                };
                if !request.valid() {
                    self.invitation = None;
                    return Ok(self.snapshot(None));
                }
                invitation.intent_sequence = request.intent_sequence;
                invitation.in_flight_request_id = Some(request.request_id.clone());
                self.current = Some(request.clone());
                Ok(self.snapshot(Some(request)))
            }
            Operation::Receipt {
                token,
                request,
                response,
                now,
                last_speech,
                paused,
            } => {
                if now <= 0 || !request.valid() {
                    return Err("invalid invitation receipt");
                }
                if !self.owns(&token) {
                    return Ok(json!({"invitation": null, "request": null}));
                }
                let Some(invitation) = self.invitation.as_mut() else {
                    return Ok(self.snapshot(None));
                };
                let Some(current) = self.current.as_ref() else {
                    self.invitation = None;
                    return Ok(self.snapshot(None));
                };
                if !invitation.current(current, last_speech, paused) {
                    self.invitation = None;
                    return Ok(self.snapshot(None));
                }
                if invitation.in_flight_request_id.as_deref() != Some(request.request_id.as_str()) {
                    return Ok(self.snapshot(None));
                }
                let result = response.get("result").unwrap_or(&Value::Null);
                if request != *current
                    || request.action != "end"
                    || request.cleanup_unanswered != Some(true)
                    || request.expected_call_id.as_deref() != Some(invitation.call_id.as_str())
                    || response.get("ok").and_then(Value::as_bool) != Some(true)
                    || result.get("requestId").and_then(Value::as_str)
                        != Some(request.request_id.as_str())
                    || result.get("callId").and_then(Value::as_str)
                        != Some(invitation.call_id.as_str())
                    || result.get("state").and_then(Value::as_str) != Some("already-on")
                    || result.get("coordinatorCleanup").and_then(Value::as_str) != Some("deferred")
                    || result
                        .get("invitationDeadlinePending")
                        .and_then(Value::as_bool)
                        != Some(true)
                    || invitation.finished.is_none()
                    || now < invitation.verify_after
                {
                    self.invitation = None;
                } else {
                    invitation.in_flight_request_id = None;
                    invitation.verify_after = now;
                }
                Ok(self.snapshot(None))
            }
        }
    }

    fn owns(&self, token: &str) -> bool {
        self.token.as_deref() == Some(token)
    }

    fn snapshot(&self, request: Option<Request>) -> Value {
        json!({ "invitation": self.invitation, "request": request })
    }
}

#[cfg(test)]
mod tests;
