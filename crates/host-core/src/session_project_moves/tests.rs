use super::*;
use crate::sessions::{begin_turn, create_session, end_turn, session_summary};

struct Fixture {
    dir: tempfile::TempDir,
    db: Database,
    id: String,
    source: String,
    target: String,
}
impl Fixture {
    fn new() -> Self {
        let dir = tempfile::tempdir().unwrap();
        let source = dir.path().join("source");
        let target = dir.path().join("target");
        std::fs::create_dir(&source).unwrap();
        std::fs::create_dir(&target).unwrap();
        let db = Database::open(&dir.path().join("test.sqlite")).unwrap();
        let source = source.to_string_lossy().to_string();
        let target = target.to_string_lossy().to_string();
        db.ensure_project(&target, false).unwrap();
        let session = create_session(
            &db,
            Some("Keep title".into()),
            Some("agent".into()),
            Some("provider".into()),
            Some("model".into()),
            Some(source.clone()),
        )
        .unwrap();
        Self {
            dir,
            db,
            id: session.id,
            source,
            target,
        }
    }
    fn project(&self) -> Option<String> {
        session_summary(&self.db, &self.id)
            .unwrap()
            .unwrap()
            .project_path
    }
}

#[test]
fn terminal_statuses_apply_once_and_stale_identity_cannot_release_another_request() {
    for status in ["completed", "aborted", "error"] {
        let f = Fixture::new();
        let turn = begin_turn(&f.db, &f.id, None, None).unwrap();
        assert!(matches!(
            move_session_project(&f.db, &f.id, Some(&f.target)).unwrap(),
            MoveSessionProjectResult::Busy
        ));
        let first = request(&f.db, &f.id, Some(&f.target)).unwrap();
        assert_eq!(first["status"], "queued");
        assert_eq!(first["pendingProjectMove"]["blockingTurnId"], turn);
        assert_eq!(
            f.project().as_deref(),
            crate::db::canonical_project_path(&f.source).as_deref()
        );
        assert!(!settle(&f.db, &f.id).unwrap());
        assert_eq!(
            request(&f.db, &f.id, Some(&f.target)).unwrap()["pendingProjectMove"]["requestId"],
            first["pendingProjectMove"]["requestId"]
        );
        end_turn(&f.db, &turn, status, None, None, false).unwrap();
        assert_eq!(
            f.project().as_deref(),
            crate::db::canonical_project_path(&f.target).as_deref()
        );
        assert!(pending(&f.db, &f.id).unwrap().is_none());
        assert!(!settle(&f.db, &f.id).unwrap());
        let next = begin_turn(&f.db, &f.id, None, None).unwrap();
        request(&f.db, &f.id, None).unwrap();
        assert!(
            !end_turn(&f.db, &turn, "error", None, None, false)
                .unwrap()
                .updated
        );
        assert!(f.project().is_some());
        assert_eq!(
            pending(&f.db, &f.id)
                .unwrap()
                .unwrap()
                .blocking_turn_id
                .as_deref(),
            Some(next.as_str())
        );
        end_turn(&f.db, &next, "completed", None, None, false).unwrap();
        assert!(f.project().is_none());
        let kept = session_summary(&f.db, &f.id).unwrap().unwrap();
        assert_eq!(kept.title, "Keep title");
        assert_eq!(kept.provider_id.as_deref(), Some("provider"));
        assert_eq!(kept.model_id.as_deref(), Some("model"));
    }
}

#[test]
fn replacement_cancel_and_invalid_target_preserve_intent() {
    let f = Fixture::new();
    let turn = begin_turn(&f.db, &f.id, None, None).unwrap();
    let first = request(&f.db, &f.id, Some(&f.target)).unwrap();
    assert!(request(&f.db, &f.id, Some("relative/missing")).is_err());
    assert_eq!(
        pending(&f.db, &f.id).unwrap().unwrap().request_id,
        first["pendingProjectMove"]["requestId"]
    );
    let detached = request(&f.db, &f.id, None).unwrap();
    assert!(detached["pendingProjectMove"]["projectPath"].is_null());
    assert_ne!(
        detached["pendingProjectMove"]["requestId"],
        first["pendingProjectMove"]["requestId"]
    );
    assert_eq!(
        request(&f.db, &f.id, Some(&f.source)).unwrap()["status"],
        "applied"
    );
    assert!(pending(&f.db, &f.id).unwrap().is_none());
    end_turn(&f.db, &turn, "completed", None, None, false).unwrap();
    assert_eq!(
        f.project().as_deref(),
        crate::db::canonical_project_path(&f.source).as_deref()
    );
}

#[test]
fn unavailable_target_keeps_actionable_intent_and_blocks_launch() {
    let f = Fixture::new();
    let turn = begin_turn(&f.db, &f.id, None, None).unwrap();
    request(&f.db, &f.id, Some(&f.target)).unwrap();
    std::fs::remove_dir(&f.target).unwrap();
    end_turn(&f.db, &turn, "completed", None, None, false).unwrap();
    assert!(pending(&f.db, &f.id)
        .unwrap()
        .unwrap()
        .error
        .unwrap()
        .contains("DESTINATION_UNAVAILABLE"));
    assert!(begin_turn(&f.db, &f.id, None, None).is_err());
    request(&f.db, &f.id, Some(&f.source)).unwrap();
    assert!(begin_turn(&f.db, &f.id, None, None).is_ok());
}

#[test]
fn restart_fences_orphan_turn_then_applies_before_any_launch_snapshot() {
    let f = Fixture::new();
    begin_turn(&f.db, &f.id, None, None).unwrap();
    request(&f.db, &f.id, Some(&f.target)).unwrap();
    let path = f.dir.path().join("test.sqlite");
    let id = f.id.clone();
    let target = f.target.clone();
    drop(f.db);
    let db = Database::open(&path).unwrap();
    recover(&db).unwrap();
    recover(&db).unwrap();
    assert_eq!(
        session_summary(&db, &id).unwrap().unwrap().project_path,
        crate::db::canonical_project_path(&target)
    );
    assert!(pending(&db, &id).unwrap().is_none());
}

#[test]
fn deleted_destination_is_not_recreated_and_native_remote_ids_are_refused() {
    let f = Fixture::new();
    let turn = begin_turn(&f.db, &f.id, None, None).unwrap();
    request(&f.db, &f.id, Some(&f.target)).unwrap();
    f.db.delete_project(&f.target).unwrap();
    end_turn(&f.db, &turn, "completed", None, None, false).unwrap();
    assert!(pending(&f.db, &f.id).unwrap().is_some());
    assert!(settle(&f.db, &f.id).is_err());
    for id in ["native-pi:fixture", "remote:fixture"] {
        assert!(request(&f.db, id, None).is_err());
    }
}

#[test]
fn isolated_and_remote_bound_sources_are_refused_without_storing_intent() {
    use crate::session_worktrees::registry::{insert, NewWorktree};
    let f = Fixture::new();
    insert(
        &f.db,
        &NewWorktree {
            session_id: &f.id,
            delegation_id: None,
            path: &f.source,
            common_dir: &f.source,
            prefix: "",
            branch: "fixture",
            owner_branch: "main",
            port_base: None,
        },
    )
    .unwrap();
    assert!(request(&f.db, &f.id, Some(&f.target))
        .unwrap_err()
        .to_string()
        .starts_with("WORKTREE_MOVE_UNSUPPORTED"));
    assert!(pending(&f.db, &f.id).unwrap().is_none());
    let remote =
        f.db.create_remote_project_group(
            "Remote fixture",
            crate::db::RemoteWorkspace {
                host_key: "fixture".into(),
                path: "/workspace".into(),
            },
        )
        .unwrap();
    let session = create_session(
        &f.db,
        None,
        None,
        None,
        None,
        Some(remote.primary_path.clone()),
    )
    .unwrap();
    assert!(request(&f.db, &session.id, Some(&f.target))
        .unwrap_err()
        .to_string()
        .starts_with("PROJECT_MOVE_UNSUPPORTED"));
    assert!(pending(&f.db, &session.id).unwrap().is_none());
    assert!(request(&f.db, &f.id, Some(&remote.primary_path)).is_err());
}
