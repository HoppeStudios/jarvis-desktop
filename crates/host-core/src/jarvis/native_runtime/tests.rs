use super::*;
#[test]
fn private_schema_rejects_paths_provider_answers_and_unknown_fields() {
    for value in [
        json!({"operation":"sync","enabled":true,"path":"elsewhere"}),
        json!({"operation":"command","ownerId":"x","action":"pause","answer":"yes"}),
        json!({"operation":"tick","ownerId":"x","pollStarted":10,"status":{},"queue":{"pendingCount":1,"lastInvitation":0,"answered":true}}),
    ] {
        assert!(serde_json::from_value::<Operation>(value).is_err());
    }
}
#[test]
fn restart_and_saved_state_are_owned_by_host_database() {
    let temp = tempfile::tempdir().unwrap();
    let db = crate::db::Database::open_in_dir(temp.path()).unwrap();
    let saved = Saved::default();
    let policy = policy(
        &json!({"notificationsEnabled":true,"activationBehavior":"toggle","minimumConfidence":0.6}),
    )
    .unwrap();
    let mut runtime = Runtime::default();
    runtime.owner = Some(Owner::new(saved.clone(), policy, 42).unwrap());
    runtime.persist(&db).unwrap();
    let read: Saved = serde_json::from_value(db.get_setting(STATE_KEY).unwrap().unwrap()).unwrap();
    assert_eq!(read.intent_id, saved.intent_id);
    assert!(read.paused);
    runtime.shutdown();
    assert_eq!(runtime.packet(vec![])["controls"], json!([]));
    assert!(!runtime.owner.as_ref().unwrap().listening);
}
#[test]
fn invalid_policy_and_oversized_install_fail_closed() {
    assert!(policy(&json!({"minimumConfidence":0.6})).is_err());
    let temp = tempfile::tempdir().unwrap();
    let file = temp.path().join("metadata.json");
    std::fs::write(&file, " ".repeat(50)).unwrap();
    assert!(read_json(&file, 16).is_err());
}

#[test]
fn legacy_fractional_intervals_and_missing_defaults_remain_compatible() {
    let settings=settings_defaults(json!({"minimumConfidence":0.7,"invitationCooldownMinutes":1.5,"invitationTimeoutSeconds":5.25,"returnIdleSeconds":30.5,"pollIntervalSeconds":1.25})).unwrap();
    let parsed = policy(&settings).expect("legacy-valid fractional settings must remain valid");
    assert!(parsed.valid());
    assert_eq!(settings["wakePhrases"], json!(["Hey Jarvis"]));
    assert_eq!(settings["invitationTimeoutSeconds"], json!(5.25));
}
