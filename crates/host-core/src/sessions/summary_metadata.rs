//! Derived sidebar recency and worktree metadata; transcript contents stay on disk.
use super::SessionSummary;
use crate::db::{ms_to_ts, Database};
use anyhow::Result;
use rusqlite::params;

pub(super) fn attach(db: &Database, summaries: &mut [SessionSummary]) -> Result<()> {
    let mut worktrees = crate::session_worktrees::lifecycle::summaries(db)?;
    let mut recency = db.conn().prepare_cached(
        "SELECT MAX(s.created_at,
           COALESCE((SELECT MAX(m.created_at) FROM messages m
                     WHERE m.session_id = s.id AND m.role = 'user'), s.created_at),
           COALESCE((SELECT MAX(t.ended_at) FROM turns t
                     WHERE t.session_id = s.id AND t.status = 'completed'), s.created_at))
         FROM sessions s WHERE s.id = ?1",
    )?;
    for summary in summaries {
        summary.conversation_at = Some(ms_to_ts(
            recency.query_row(params![summary.id], |row| row.get(0))?,
        ));
        summary.worktree = worktrees.remove(&summary.id);
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{db::ts_to_ms, sessions};
    use serde_json::json;
    use uuid::Uuid;

    #[test]
    fn conversation_recency_survives_reload_and_ignores_background_activity() {
        let dir = std::env::temp_dir().join(format!("pi-recency-{}", Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("test.sqlite");
        let db = Database::open(&path).unwrap();
        let session = sessions::create_session(&db, None, None, None, None, None).unwrap();
        db.conn()
            .execute(
                "UPDATE sessions SET created_at = 1000 WHERE id = ?1",
                params![session.id],
            )
            .unwrap();
        let read = |db: &Database| {
            ts_to_ms(
                &sessions::session_summary(db, &session.id)
                    .unwrap()
                    .unwrap()
                    .conversation_at
                    .unwrap(),
            )
        };
        assert_eq!(read(&db), 1000);
        let message = |id: &str, role: &str, ms: i64| {
            serde_json::from_value(json!({
            "id": id, "role": role, "content": "message", "createdAt": ms_to_ts(ms), "status": "complete"
        })).unwrap()
        };
        sessions::append_message(&db, &session.id, &message("prompt", "user", 2000), None).unwrap();
        assert_eq!(read(&db), 2000);
        let turn = sessions::begin_turn(&db, &session.id, None, None).unwrap();
        sessions::append_message(
            &db,
            &session.id,
            &message("tool", "tool", 9000),
            Some(&turn),
        )
        .unwrap();
        sessions::append_message(
            &db,
            &session.id,
            &message("commentary", "assistant", 10000),
            Some(&turn),
        )
        .unwrap();
        assert_eq!(read(&db), 2000);
        sessions::end_turn(&db, &turn, "completed", None, None, false).unwrap();
        db.conn()
            .execute(
                "UPDATE turns SET ended_at = 11000 WHERE id = ?1",
                params![turn],
            )
            .unwrap();
        assert_eq!(read(&db), 11000);
        db.conn()
            .execute(
                "UPDATE sessions SET updated_at = 20000 WHERE id = ?1",
                params![session.id],
            )
            .unwrap();
        let aborted = sessions::begin_turn(&db, &session.id, None, None).unwrap();
        sessions::end_turn(&db, &aborted, "aborted", None, None, false).unwrap();
        assert_eq!(read(&db), 11000);
        drop(db);
        let db = Database::open(&path).unwrap();
        assert_eq!(read(&db), 11000);
        assert_eq!(
            sessions::list_sessions(&db).unwrap()[0]
                .conversation_at
                .as_deref(),
            Some(ms_to_ts(11000).as_str())
        );
        drop(db);
        std::fs::remove_dir_all(dir).unwrap();
    }
}
