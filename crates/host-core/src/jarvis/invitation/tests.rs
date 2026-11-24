use super::*;
const NOW: i64 = 1_800_000_000_000;
fn id() -> String {
    uuid::Uuid::new_v4().to_string()
}
fn apply(c: &mut Coordinator, value: Value) -> Value {
    c.apply(serde_json::from_value(value).unwrap()).unwrap()
}
fn fixture() -> (Coordinator, String, Value, Value, Value) {
    let mut c = Coordinator::default();
    let request = json!({"requestId":id(),"intentId":id(),"intentSequence":1,"action":"wake"});
    let token = apply(&mut c, json!({"operation":"begin","request":request}))["token"]
        .as_str()
        .unwrap()
        .to_string();
    let call = json!({"callId":id(),"phase":"connected","userSpeaking":false,"userTurnCount":0,"workBinding":{"workSessionId":id()}});
    let result = json!({"requestId":request["requestId"],"state":"connected","callId":call["callId"],
        "coordinatorSessionId":call["workBinding"]["workSessionId"],"greetingPlayed":true,"greetingFinishedAt":NOW-200});
    let connected = json!({"operation":"connected","token":token,"request":request,"result":result,"now":NOW,"timeoutSeconds":10});
    let state = apply(&mut c, connected.clone());
    assert_eq!(state["invitation"]["finished"], NOW - 200);
    (c, token, request, call, connected)
}
fn poll(c: &mut Coordinator, token: &str, call: &Value, seq: u64, at: i64) -> Value {
    apply(
        c,
        json!({"operation":"poll","token":token,"call":call,"now":at,"pollStarted":at,
        "pollSequence":seq,"lastSpeech":null,"paused":false,"voicePending":false}),
    )
}
fn receipt(c: &mut Coordinator, token: &str, request: &Value, result: Value) -> Value {
    apply(
        c,
        json!({"operation":"receipt","token":token,"request":request,"response":{"ok":true,"result":result},
        "now":NOW+10000,"lastSpeech":null,"paused":false}),
    )
}
fn pending(request: &Value) -> Value {
    json!({"requestId":request["requestId"],"callId":request["expectedCallId"],"state":"already-on",
        "coordinatorCleanup":"deferred","invitationDeadlinePending":true})
}

#[test]
fn measured_deadline_single_flight_correlated_receipt_and_new_poll() {
    let (mut c, token, _, call, _) = fixture();
    assert!(poll(&mut c, &token, &call, 1, NOW + 9799)["request"].is_null());
    let end = poll(&mut c, &token, &call, 1, NOW + 9800)["request"].clone();
    assert_eq!(end["intentSequence"], 2);
    assert_eq!(end["expectedCallId"], call["callId"]);
    assert_eq!(end["cleanupUnanswered"], true);
    assert!(poll(&mut c, &token, &call, 2, NOW + 9900)["request"].is_null());
    let state = receipt(&mut c, &token, &end, pending(&end));
    assert_eq!(state["invitation"]["finished"], NOW - 200);
    assert!(state["invitation"]["inFlightRequestId"].is_null());
    // An older status response cannot cancel or authorize another attempt.
    let old = apply(
        &mut c,
        json!({"operation":"poll","token":token,"call":null,"now":NOW+10001,
        "pollStarted":NOW+9999,"pollSequence":2,"lastSpeech":null,"paused":false,"voicePending":false}),
    );
    assert!(!old["invitation"].is_null());
    assert!(old["request"].is_null());
    let end2 = poll(&mut c, &token, &call, 2, NOW + 10002)["request"].clone();
    assert_ne!(end["requestId"], end2["requestId"]);
    assert_eq!(end2["intentSequence"], 3);
    let done = receipt(&mut c, &token, &end2, json!({"state":"ended"}));
    assert!(done["invitation"].is_null());
}

#[test]
fn speech_work_unknown_and_changed_call_are_terminal() {
    for patch in [
        json!({"userSpeaking":true}),
        json!({"userSpeaking":null}),
        json!({"userTurnCount":null}),
        json!({"userTurnCount":1}),
        json!({"lastUserSpeechAt":1}),
        json!({"lastUserTurnAt":1}),
        json!({"phase":"ended"}),
        json!({"callId":id()}),
        json!({"workOperations":[{"id":"work"}]}),
        json!({"workOperations":false}),
        json!({"workBinding":null}),
    ] {
        let (mut c, token, _, mut call, connected) = fixture();
        call.as_object_mut()
            .unwrap()
            .extend(patch.as_object().unwrap().clone());
        assert!(poll(&mut c, &token, &call, 1, NOW + 10000)["invitation"].is_null());
        assert!(
            apply(&mut c, connected)["invitation"].is_null(),
            "late start must not resurrect cancelled state"
        );
    }
}

#[test]
fn echo_gate_pause_and_busy_worker() {
    for (speech, paused, cancel) in [
        (NOW + 199, false, false),
        (NOW + 200, false, true),
        (NOW + 201, false, true),
        (NOW - 300, true, true),
    ] {
        let (mut c, token, _, call, _) = fixture();
        let state = apply(
            &mut c,
            json!({"operation":"poll","token":token,"call":call,"now":NOW+10000,
            "pollStarted":NOW+10000,"pollSequence":1,"lastSpeech":speech,"paused":paused,"voicePending":false}),
        );
        assert_eq!(state["invitation"].is_null(), cancel);
    }
    let (mut c, token, _, call, _) = fixture();
    let busy = apply(
        &mut c,
        json!({"operation":"poll","token":token,"call":call,"now":NOW+10000,
        "pollStarted":NOW+10000,"pollSequence":1,"lastSpeech":null,"paused":false,"voicePending":true}),
    );
    assert!(busy["request"].is_null());
    assert!(!busy["invitation"].is_null());
}

#[test]
fn no_retry_for_generic_refusal_error_or_inexact_receipt() {
    for patch in [
        json!({"invitationDeadlinePending":null}),
        json!({"invitationDeadlinePending":"true"}),
        json!({"requestId":id()}),
        json!({"callId":id()}),
        json!({"state":"superseded"}),
        json!({"coordinatorCleanup":"deleted"}),
    ] {
        let (mut c, token, _, call, _) = fixture();
        let end = poll(&mut c, &token, &call, 1, NOW + 10000)["request"].clone();
        let mut result = pending(&end);
        result
            .as_object_mut()
            .unwrap()
            .extend(patch.as_object().unwrap().clone());
        assert!(receipt(&mut c, &token, &end, result)["invitation"].is_null());
    }
    let (mut c, token, _, call, _) = fixture();
    let end = poll(&mut c, &token, &call, 1, NOW + 10000)["request"].clone();
    let state = apply(
        &mut c,
        json!({"operation":"receipt","token":token,"request":end,
        "response":{"ok":false},"now":NOW+10000,"lastSpeech":null,"paused":false}),
    );
    assert!(state["invitation"].is_null());
}

#[test]
fn stale_tokens_cancel_restart_and_new_intents_cannot_adopt() {
    let (mut c, token, request, call, connected) = fixture();
    let new_request = json!({"requestId":id(),"intentId":id(),"intentSequence":1,"action":"end"});
    let next_token = apply(&mut c, json!({"operation":"begin","request":new_request}))["token"]
        .as_str()
        .unwrap()
        .to_string();
    assert_ne!(token, next_token);
    assert!(apply(&mut c, connected.clone())["invitation"].is_null());
    apply(&mut c, json!({"operation":"cancel","token":token}));
    assert_eq!(c.token.as_deref(), Some(next_token.as_str()));
    assert!(poll(&mut c, &token, &call, 1, NOW + 10000)["request"].is_null());
    apply(&mut c, json!({"operation":"cancel","token":next_token}));
    assert!(c.token.is_none());
    assert!(apply(&mut Coordinator::default(), connected)["invitation"].is_null());
    let mut invalid = request.clone();
    invalid["intentSequence"] = json!(9_007_199_254_740_991u64);
    assert!(c
        .apply(serde_json::from_value(json!({"operation":"begin","request":invalid})).unwrap())
        .is_err());
}

#[test]
fn strict_input_schema_and_malformed_clock() {
    assert!(serde_json::from_value::<Operation>(
        json!({"operation":"cancel","token":id(),"answer":"invented"})
    )
    .is_err());
    let (mut c, token, _, call, _) = fixture();
    assert!(c
        .apply(
            serde_json::from_value(
                json!({"operation":"poll","token":token,"call":call,"now":NOW,
        "pollStarted":NOW+1,"pollSequence":1,"lastSpeech":null,"paused":false,"voicePending":false})
            )
            .unwrap()
        )
        .is_err());
}
