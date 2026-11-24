use super::*;
fn policy() -> Policy {
    serde_json::from_value(json!({"notificationsEnabled":true,"activationBehavior":"toggle","invitationCooldownMinutes":30,"invitationTimeoutSeconds":10,"returnIdleSeconds":120,"minimumConfidence":0.6})).unwrap()
}
fn owner() -> Owner {
    let mut o = Owner::new(
        Saved {
            paused: false,
            ..Saved::default()
        },
        policy(),
        42,
    )
    .unwrap();
    o.listening = true;
    o
}
fn idle() -> Value {
    json!({"enabled":true,"controlEnabled":true,"call":null,"pendingRequestId":null})
}
fn queue() -> Option<QueueEvidence> {
    Some(QueueEvidence {
        pending_count: 1,
        last_invitation: 0,
    })
}
fn presence(o: &mut Owner, at: i64) {
    o.observe_presence(
        at,
        Presence {
            unlocked: true,
            idle_seconds: 1.0,
            capture_pids: vec![42],
        },
    )
    .unwrap();
}
#[test]
fn rapid_toggle_and_pause_cancel_exact_start_and_ignore_late_success() {
    let mut o = owner();
    let start = o.command("toggle", 100).unwrap().remove(0);
    assert_eq!(start["action"], "start");
    let end = o.command("toggle", 101).unwrap().remove(0);
    assert_eq!(end["expectedRequestId"], start["requestId"]);
    assert_eq!(end["intentSequence"], 2);
    let next = o.command("toggle", 102).unwrap().remove(0);
    assert_eq!(next["intentSequence"], 3);
    let pause = o.command("disable", 103).unwrap().remove(0);
    assert_eq!(pause["expectedRequestId"], next["requestId"]);
    o.receipt(
        &next,
        json!({"ok":true,"result":{"requestId":next["requestId"],"state":"connected"}}),
        104,
    )
    .unwrap();
    assert!(o.saved.paused);
    assert!(!o.desired);
    assert!(o.command("wake", 105).is_err());
}
#[test]
fn restart_preserves_pause_cooldown_sequence_but_not_call_authority() {
    let mut o = owner();
    o.command("wake", 100).unwrap();
    o.command("pause", 101).unwrap();
    let restored = serde_json::from_value(serde_json::to_value(&o.saved).unwrap()).unwrap();
    let mut n = Owner::new(restored, policy(), 42).unwrap();
    assert_ne!(o.owner_id, n.owner_id);
    assert!(n.saved.paused);
    assert!(!n.desired);
    assert!(n.command("end", 102).unwrap().is_empty());
    assert_eq!(n.saved.last_invitation, 100);
}
#[test]
fn automatic_invitation_requires_fresh_positive_presence_queue_idle_and_cooldown() {
    let mut o = owner();
    let now = 2_000_000;
    assert!(o.tick(now, now, &idle(), queue()).unwrap().is_empty());
    presence(&mut o, now);
    assert!(o
        .tick(now, now, &json!({"enabled":true}), queue())
        .unwrap()
        .is_empty());
    assert!(o.tick(now, now, &idle(), None).unwrap().is_empty());
    o.observe_presence(
        now,
        Presence {
            unlocked: true,
            idle_seconds: 0.0,
            capture_pids: vec![42, 99],
        },
    )
    .unwrap();
    assert!(o.tick(now, now, &idle(), queue()).unwrap().is_empty());
    o.observe_presence(
        now,
        Presence {
            unlocked: false,
            idle_seconds: 0.0,
            capture_pids: vec![42],
        },
    )
    .unwrap();
    assert!(o.tick(now, now, &idle(), queue()).unwrap().is_empty());
    presence(&mut o, now - 3001);
    assert!(o.tick(now, now, &idle(), queue()).unwrap().is_empty());
    presence(&mut o, now);
    let r = o.tick(now, now, &idle(), queue()).unwrap().remove(0);
    assert_eq!(r["presenceGreeting"], true);
    assert_eq!(r["freshCoordinator"], true);
    assert!(o
        .tick(now + 1, now + 1, &idle(), queue())
        .unwrap()
        .is_empty());
}
#[test]
fn invitation_real_receipts_wait_for_measured_greeting_and_speech_cancels() {
    let mut o = owner();
    let now = 2_000_000;
    presence(&mut o, now);
    let r = o.tick(now, now, &idle(), queue()).unwrap().remove(0);
    let call = uuid::Uuid::new_v4().to_string();
    let session = uuid::Uuid::new_v4().to_string();
    let mut wire = r.clone();
    wire["presenceTimeoutSeconds"] = json!(10);
    o.receipt(&wire,json!({"ok":true,"result":{"requestId":r["requestId"],"state":"connected","callId":call,"coordinatorSessionId":session,"greetingPlayed":true,"greetingFinishedAt":now}}),now+1).unwrap();
    let status = json!({"enabled":true,"controlEnabled":true,"pendingRequestId":null,"call":{"callId":call,"phase":"connected","userTurnCount":0,"userSpeaking":false,"workBinding":{"workSessionId":session}}});
    assert!(o
        .tick(now + 9999, now + 9999, &status, queue())
        .unwrap()
        .is_empty());
    let end = o
        .tick(now + 10000, now + 10000, &status, queue())
        .unwrap()
        .remove(0);
    assert_eq!(end["expectedCallId"], call);
    assert_eq!(end["cleanupUnanswered"], true);
    assert!(o
        .tick(now + 10001, now + 10001, &status, queue())
        .unwrap()
        .is_empty());
    o.receipt(&end,json!({"ok":true,"result":{"requestId":end["requestId"],"callId":call,"state":"already-on","coordinatorCleanup":"deferred","invitationDeadlinePending":true}}),now+10002).unwrap();
    o.speech(now + 10003);
    assert!(o
        .tick(now + 10004, now + 10004, &status, queue())
        .unwrap()
        .is_empty());
}
#[test]
fn new_chat_waits_for_exact_end_receipt_fresh_poll_and_confirmed_media() {
    let mut o = owner();
    let start = o.command("wake", 100).unwrap().remove(0);
    o.receipt(
        &start,
        json!({"ok":true,"result":{"requestId":start["requestId"],"state":"connected"}}),
        101,
    )
    .unwrap();
    let end = o.command("new-chat", 102).unwrap().remove(0);
    assert_eq!(end["expectedRequestId"], start["requestId"]);
    assert!(o.tick(103, 101, &idle(), None).unwrap().is_empty());
    o.receipt(
        &end,
        json!({"ok":true,"result":{"requestId":end["requestId"],"state":"ended"}}),
        104,
    )
    .unwrap();
    let mut unknown = idle();
    unknown["call"] = json!({"phase":"ended","mediaRelease":"unconfirmed"});
    assert!(o.tick(105, 105, &unknown, None).unwrap().is_empty());
    unknown["call"]["mediaRelease"] = json!("confirmed");
    let r = o.tick(106, 106, &unknown, None).unwrap().remove(0);
    assert_eq!(r["action"], "start");
    assert_eq!(r["presenceGreeting"], false);
}
#[test]
fn no_unscoped_end_foreign_call_adoption_or_unknown_clock() {
    let mut o = owner();
    assert!(o.command("end", 100).unwrap().is_empty());
    let mut foreign = idle();
    foreign["call"] = json!({"phase":"connected"});
    presence(&mut o, 2_000_000);
    assert!(o
        .tick(2_000_000, 2_000_000, &foreign, queue())
        .unwrap()
        .is_empty());
    assert!(o.tick(10, 11, &idle(), queue()).is_err());
    assert!(o.command("invented", 100).is_err());
}
