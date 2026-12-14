//! Host-owned project move intent. Versioned KV data is additive; no schema rewrite.
use crate::db::{now_ms, Database};
use crate::sessions::{get_session, session_has_running_turn, SessionSummary};
use anyhow::{anyhow, Result};
use rusqlite::{params, OptionalExtension};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use uuid::Uuid;

const NS: &str = "session-project-move-v1";

#[cfg(test)]
mod tests;

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PendingMove {
    pub request_id: String,
    pub project_path: Option<String>,
    pub project_id: Option<i64>,
    pub blocking_turn_id: Option<String>,
    pub requested_at: i64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

pub fn pending(db: &Database, id: &str) -> Result<Option<PendingMove>> {
    db.kv_get(NS, id)?
        .map(serde_json::from_value)
        .transpose()
        .map_err(Into::into)
}

fn validate_source(db: &Database, id: &str) -> Result<SessionSummary> {
    if id.starts_with("native-pi:") || id.starts_with("remote:") {
        return Err(anyhow!(
            "PROJECT_MOVE_UNSUPPORTED: native and remote sessions cannot move"
        ));
    }
    let summary = crate::sessions::session_summary(db, id)?
        .ok_or_else(|| anyhow!("NOT_FOUND: session not found"))?;
    if crate::session_worktrees::registry::for_owner(db, id, None)?.is_some() {
        return Err(anyhow!(
            "WORKTREE_MOVE_UNSUPPORTED: an isolated session cannot move to another project"
        ));
    }
    if let Some(path) = summary.project_path.as_deref() {
        if db.remote_workspace_for_path(path)?.is_some() {
            return Err(anyhow!(
                "PROJECT_MOVE_UNSUPPORTED: remote workspaces cannot move"
            ));
        }
    }
    Ok(summary)
}

fn destination(db: &Database, path: Option<&str>) -> Result<(Option<i64>, Option<String>)> {
    let Some(path) = path else {
        return Ok((None, None));
    };
    if path.starts_with(crate::db::REMOTE_PROJECT_PREFIX) {
        return Err(anyhow!(
            "PROJECT_MOVE_UNSUPPORTED: remote destinations cannot move"
        ));
    }
    let root = std::path::Path::new(path);
    if !root.is_absolute() || !root.is_dir() {
        return Err(anyhow!("PROJECT_MOVE_DESTINATION_UNAVAILABLE: destination must be an existing absolute directory"));
    }
    let canonical = crate::db::canonical_project_path(path)
        .ok_or_else(|| anyhow!("INVALID_PARAMS: projectPath required"))?;
    // Only registered roots are move destinations; never recreate deleted projects.
    let project = db
        .list_projects()?
        .into_iter()
        .find(|p| p.path == canonical)
        .ok_or_else(|| {
            anyhow!("PROJECT_MOVE_DESTINATION_UNAVAILABLE: destination project is not registered")
        })?;
    if db.remote_workspace_for_path(&project.path)?.is_some() {
        return Err(anyhow!(
            "PROJECT_MOVE_UNSUPPORTED: remote destinations cannot move"
        ));
    }
    Ok((Some(project.id), Some(project.path)))
}

fn response(db: &Database, id: &str, status: &str) -> Result<Value> {
    Ok(
        json!({ "status": status, "pendingProjectMove": pending(db, id)?,
        "session": crate::sessions::session_summary(db, id)? }),
    )
}

/// Last valid destination wins. Identical retries keep their request identity;
/// choosing the effective project cancels any outstanding request, even while busy.
pub fn request(db: &Database, id: &str, path: Option<&str>) -> Result<Value> {
    let current = validate_source(db, id)?;
    let (project_id, project_path) = destination(db, path)?;
    if current.project_path == project_path {
        db.kv_delete(NS, id)?;
        return response(db, id, "applied");
    }
    let blocking_turn_id: Option<String> = db
        .conn()
        .query_row(
            "SELECT id FROM turns WHERE session_id = ?1 AND status = 'running'",
            params![id],
            |r| r.get(0),
        )
        .optional()?;
    let previous = pending(db, id)?;
    if !previous
        .as_ref()
        .is_some_and(|p| p.project_id == project_id && p.project_path == project_path)
    {
        let intent = PendingMove {
            request_id: Uuid::new_v4().to_string(),
            project_path,
            project_id,
            blocking_turn_id: blocking_turn_id.clone(),
            requested_at: now_ms(),
            error: None,
        };
        db.kv_set(NS, id, &serde_json::to_value(intent)?)?;
    }
    if blocking_turn_id.is_some() {
        response(db, id, "queued")
    } else {
        settle(db, id)?;
        response(db, id, "applied")
    }
}

/// No waiting: a self-request must not await the turn that is executing its tool.
/// The association and intent removal commit atomically. Failed validation keeps
/// the intent and an actionable error, and blocks subsequent launch setup.
pub fn settle(db: &Database, id: &str) -> Result<bool> {
    let Some(mut intent) = pending(db, id)? else {
        return Ok(false);
    };
    if session_has_running_turn(db, id)? {
        return Ok(false);
    }
    let validated = (|| -> Result<()> {
        validate_source(db, id)?;
        if let Some(turn) = intent.blocking_turn_id.as_deref() {
            let terminal: bool = db.conn().query_row(
                "SELECT EXISTS(SELECT 1 FROM turns WHERE id = ?1 AND session_id = ?2 AND status != 'running')",
                params![turn, id], |r| r.get(0))?;
            if !terminal {
                return Err(anyhow!("PROJECT_MOVE_BLOCKING_TURN_UNAVAILABLE"));
            }
        }
        let (project_id, _) = destination(db, intent.project_path.as_deref())?;
        if project_id != intent.project_id {
            return Err(anyhow!(
                "PROJECT_MOVE_DESTINATION_UNAVAILABLE: destination identity changed"
            ));
        }
        Ok(())
    })();
    if let Err(error) = validated {
        intent.error = Some(error.to_string());
        db.kv_set(NS, id, &serde_json::to_value(intent)?)?;
        return Err(error);
    }
    let tx = db.conn().unchecked_transaction()?;
    tx.execute(
        "UPDATE sessions SET project_id = ?1, updated_at = ?2 WHERE id = ?3 AND deleted_at IS NULL",
        params![intent.project_id, now_ms(), id],
    )?;
    tx.execute("DELETE FROM kv WHERE ns = ?1 AND key = ?2", params![NS, id])?;
    tx.commit()?;
    Ok(true)
}

/// Called after Database's startup orphan-turn fence, before RPC is served.
pub fn recover(db: &Database) -> Result<()> {
    let ids = db
        .conn()
        .prepare("SELECT key FROM kv WHERE ns = ?1")?
        .query_map(params![NS], |r| r.get::<_, String>(0))?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    for id in ids {
        if let Err(error) = settle(db, &id) {
            tracing::warn!(session_id = %id, %error, "pending project move recovery failed; intent retained");
        }
    }
    Ok(())
}

/// Outcome of moving a session to a different project.
pub enum MoveSessionProjectResult {
    Moved(Box<SessionSummary>),
    NotFound,
    Busy,
}

/// Move an idle session to another project, or out of any project when
/// `project_path` is `None` (it then joins the temporary group).
///
/// Only the session's project association and `updated_at` change: transcript,
/// revisions, artifacts, notifications, scratch data, and runtime state belong
/// to the session rather than the project and stay untouched. A session with a
/// running turn is rejected so a live agent never switches instruction roots
/// mid-turn.
pub fn move_session_project(
    db: &Database,
    id: &str,
    project_path: Option<&str>,
) -> Result<MoveSessionProjectResult> {
    if get_session(db, id)?.is_none() {
        return Ok(MoveSessionProjectResult::NotFound);
    }
    if session_has_running_turn(db, id)? {
        return Ok(MoveSessionProjectResult::Busy);
    }
    let project_id = match project_path {
        Some(path) => Some(db.ensure_project(path, false)?),
        None => None,
    };
    db.conn()
        .prepare_cached("UPDATE sessions SET project_id = ?1, updated_at = ?2 WHERE id = ?3")?
        .execute(params![project_id, now_ms(), id])?;
    let Some(moved) = get_session(db, id)? else {
        return Ok(MoveSessionProjectResult::NotFound);
    };
    Ok(MoveSessionProjectResult::Moved(Box::new(moved.summary)))
}
