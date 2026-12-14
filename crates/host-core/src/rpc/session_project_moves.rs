use super::*;
use crate::db::Database;

pub(super) fn handle(db: &Database, method: &str, params: &Value) -> Result<Value, JsonRpcError> {
    let id = params
        .get("sessionId")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| rpc_err(1002, "sessionId required", "INVALID_PARAMS"))?;
    let result = if method == "session.settleProjectMove" {
        crate::session_project_moves::settle(db, id).map(|applied| json!({ "applied": applied }))
    } else {
        let path = match params.get("projectPath") {
            Some(Value::Null) => None,
            Some(Value::String(path)) if !path.trim().is_empty() => Some(path.trim()),
            _ => {
                return Err(rpc_err(
                    1002,
                    "projectPath required (explicit null detaches)",
                    "INVALID_PARAMS",
                ))
            }
        };
        crate::session_project_moves::request(db, id, path)
    };
    let mut result = result.map_err(|error| {
        let message = error.to_string();
        let code = [
            "NOT_FOUND",
            "INVALID_PARAMS",
            "PROJECT_MOVE_UNSUPPORTED",
            "WORKTREE_MOVE_UNSUPPORTED",
            "PROJECT_MOVE_DESTINATION_UNAVAILABLE",
            "PROJECT_MOVE_BLOCKING_TURN_UNAVAILABLE",
        ]
        .into_iter()
        .find(|code| message.starts_with(code))
        .unwrap_or("INTERNAL");
        rpc_err(
            match code {
                "NOT_FOUND" => 1007,
                "INTERNAL" => 1000,
                _ => 1002,
            },
            &message,
            code,
        )
    })?;
    if let Some(session) = result.get_mut("session") {
        *session = remote_tools::decorate_session(db, session.clone())?;
    }
    Ok(result)
}
