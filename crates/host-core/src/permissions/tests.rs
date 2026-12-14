use super::*;

fn no_grants() -> HashMap<String, Vec<String>> {
    HashMap::new()
}

#[test]
fn pending_requests_lists_open_requests_until_resolved() {
    let mut pm = PermissionManager::default();
    let (first, _rx1) = pm.create_request(
        "session-a",
        "call-1",
        "Bash",
        serde_json::json!({ "command": "ls" }),
        "high risk",
    );
    let (second, _rx2) = pm.create_request(
        "session-b",
        "call-2",
        "Write",
        serde_json::json!({ "path": "x" }),
        "high risk",
    );
    let all = pm.pending_requests(None);
    assert_eq!(all.len(), 2);
    assert_eq!(all[0].request.request_id, first.request_id);
    assert_eq!(all[0].request.tool_name, "Bash");
    let scoped = pm.pending_requests(Some("session-b"));
    assert_eq!(scoped.len(), 1);
    assert_eq!(scoped[0].request.request_id, second.request_id);
    pm.resolve(&first.request_id, PermissionDecision::Deny)
        .unwrap();
    assert_eq!(pm.pending_requests(None).len(), 1);
    pm.cancel(&second.request_id);
    assert!(pm.pending_requests(None).is_empty());
}

#[test]
fn pending_permissions_remain_resolvable_without_deadline() {
    let mut pm = PermissionManager::default();
    let (request, _rx) = pm.create_request(
        "session-a",
        "call-1",
        "Bash",
        serde_json::json!({ "command": "ls" }),
        "high risk",
    );
    let pending = pm
        .pending
        .get_mut(&request.request_id)
        .expect("request is pending");
    pending.created_at_ms = pending.created_at_ms.saturating_sub(121_000);

    assert_eq!(pm.pending_requests(None).len(), 1);
    assert!(pm
        .resolve(&request.request_id, PermissionDecision::AllowOnce)
        .is_ok());
}

#[test]
fn ask_mode_prompts_for_high_risk() {
    let pm = PermissionManager::default();
    for tool in ["Write", "Edit", "Bash"] {
        let d = pm.evaluate_auto_with_permission_mode("s", tool, "agent", "ask", &no_grants());
        assert!(d.is_none(), "{tool} should prompt under ask");
    }
}

#[test]
fn accept_edits_allows_file_tools_only() {
    let pm = PermissionManager::default();
    for tool in ["Write", "Edit"] {
        let d =
            pm.evaluate_auto_with_permission_mode("s", tool, "agent", "accept-edits", &no_grants());
        assert_eq!(d, Some(PermissionDecision::AllowOnce), "{tool}");
    }
    let bash =
        pm.evaluate_auto_with_permission_mode("s", "Bash", "agent", "accept-edits", &no_grants());
    assert!(bash.is_none(), "Bash still prompts under accept-edits");
}

#[test]
fn auto_allows_all_high_risk_in_agent_mode() {
    let pm = PermissionManager::default();
    for tool in ["Write", "Edit", "Bash", "plugin_x_run"] {
        let d = pm.evaluate_auto_with_permission_mode("s", tool, "agent", "auto", &no_grants());
        assert!(
            matches!(d, Some(PermissionDecision::AllowOnce)),
            "{tool} should auto-allow"
        );
    }
}

#[test]
fn plugin_risk_preserves_valid_declarations_and_defaults_to_medium() {
    assert!(matches!(
        PermissionManager::tool_risk_with_declared("plugin_x_run", Some("low")),
        Risk::Low
    ));
    assert!(matches!(
        PermissionManager::tool_risk_with_declared("plugin_x_run", Some("medium")),
        Risk::Medium
    ));
    assert!(matches!(
        PermissionManager::tool_risk_with_declared("plugin_x_run", Some("high")),
        Risk::High
    ));
    assert!(matches!(
        PermissionManager::tool_risk_with_declared("plugin_x_run", None),
        Risk::Medium
    ));
    assert!(matches!(
        PermissionManager::tool_risk_with_declared("plugin_x_run", Some("invalid")),
        Risk::Medium
    ));
}

#[test]
fn plan_mode_denies_unavailable_tools_regardless_of_permission_mode() {
    let pm = PermissionManager::default();
    for mode in ["ask", "accept-edits", "auto"] {
        let d = pm.evaluate_auto_with_permission_mode("s", "Write", "plan", mode, &no_grants());
        assert_eq!(d, Some(PermissionDecision::Deny), "plan + {mode}");
    }
}

#[test]
fn plan_bash_follows_permission_mode() {
    let pm = PermissionManager::default();
    assert_eq!(
        pm.evaluate_auto_with_permission_mode("s", "Bash", "plan", "ask", &no_grants()),
        None
    );
    assert_eq!(
        pm.evaluate_auto_with_permission_mode("s", "Bash", "plan", "auto", &no_grants()),
        Some(PermissionDecision::AllowOnce)
    );
}

#[test]
fn plan_denial_wins_over_grants_and_scratch_exceptions() {
    let pm = PermissionManager::default();
    let mut grants = HashMap::new();
    grants.insert(
        "s".to_string(),
        vec!["Write".to_string(), "plugin_x_run".to_string()],
    );
    for tool in ["Write", "Edit", "plugin_x_run", "unknown"] {
        assert_eq!(
            pm.evaluate_auto_with_permission_mode("s", tool, "plan", "auto", &grants),
            Some(PermissionDecision::Deny),
            "{tool} must be denied in plan"
        );
    }
}

#[test]
fn goal_mode_shares_plans_hard_deny_and_bash_semantics() {
    let pm = PermissionManager::default();
    let mut grants = HashMap::new();
    grants.insert(
        "s".to_string(),
        vec!["Write".to_string(), "plugin_x_run".to_string()],
    );
    for tool in ["Write", "Edit", "plugin_x_run", "unknown"] {
        for mode in ["ask", "accept-edits", "auto"] {
            assert_eq!(
                pm.evaluate_auto_with_permission_mode("s", tool, "goal", mode, &grants),
                Some(PermissionDecision::Deny),
                "{tool} must be denied in goal + {mode}"
            );
        }
    }
    assert_eq!(
        pm.evaluate_auto_with_permission_mode("s", "Bash", "goal", "ask", &no_grants()),
        None
    );
    assert_eq!(
        pm.evaluate_auto_with_permission_mode("s", "Bash", "goal", "auto", &no_grants()),
        Some(PermissionDecision::AllowOnce)
    );
}

/// `allow-everything` is the deliberate opt-in that also lifts the
/// contract modes' tool allowlist (D115 / ADR 0052). Every other mode
/// keeps the hard deny, so this test pins both halves.
#[test]
fn allow_everything_lifts_the_contract_allowlist_in_plan_and_goal() {
    let pm = PermissionManager::default();
    let mut grants = HashMap::new();
    grants.insert(
        "s".to_string(),
        vec!["Write".to_string(), "plugin_x_run".to_string()],
    );
    for contract in ["plan", "goal"] {
        for tool in [
            "Write",
            "Edit",
            "TodoWrite",
            "mcp_srv_tool",
            "plugin_x_run",
            "unknown",
        ] {
            assert_eq!(
                pm.evaluate_auto_with_permission_mode_and_risk_and_path(
                    PermissionEvaluationParams {
                        session_id: "s",
                        tool_name: tool,
                        mode: contract,
                        permission_mode: "allow-everything",
                        session_grants: &grants,
                        declared_risk: None,
                        requires_external_path_permission: false,
                        plan_safe_actions: None,
                    },
                ),
                Some(PermissionDecision::AllowOnce),
                "{contract} + allow-everything must admit {tool}"
            );
            for mode in ["ask", "accept-edits", "auto"] {
                assert_eq!(
                    pm.evaluate_auto_with_permission_mode_and_risk_and_path(
                        PermissionEvaluationParams {
                            session_id: "s",
                            tool_name: tool,
                            mode: contract,
                            permission_mode: mode,
                            session_grants: &grants,
                            declared_risk: None,
                            requires_external_path_permission: false,
                            plan_safe_actions: None,
                        },
                    ),
                    Some(PermissionDecision::Deny),
                    "{contract} + {mode} must still deny {tool}"
                );
            }
        }
    }
}

/// The allowlist lift does not narrow the outside-path rule: a contract
/// session in `allow-everything` may also reach a path outside the
/// workspace without a card, exactly as in Agent mode.
#[test]
fn allow_everything_admits_external_paths_in_contract_modes() {
    let pm = PermissionManager::default();
    for contract in ["plan", "goal"] {
        for mode in ["allow-everything", "auto"] {
            assert_eq!(
                pm.evaluate_auto_with_permission_mode_and_risk_and_path(
                    PermissionEvaluationParams {
                        session_id: "s",
                        tool_name: "Read",
                        mode: contract,
                        permission_mode: mode,
                        session_grants: &no_grants(),
                        declared_risk: None,
                        requires_external_path_permission: true,
                        plan_safe_actions: None,
                    },
                ),
                Some(PermissionDecision::AllowOnce),
                "{contract} + {mode} outside the workspace"
            );
        }
    }
}

#[test]
fn low_risk_auto_allows_in_every_mode() {
    let pm = PermissionManager::default();
    for mode in ["ask", "accept-edits", "auto"] {
        let d = pm.evaluate_auto_with_permission_mode("s", "Read", "agent", mode, &no_grants());
        assert_eq!(d, Some(PermissionDecision::AllowOnce), "Read + {mode}");
    }
}

/// TodoWrite is the session checklist: low risk, so the normal permission
/// modes never prompt for it inside Agent mode, and part of the contract
/// modes' hard deny — a Plan/Goal checklist is negotiated through the
/// proposal instead of written directly.
#[test]
fn todo_write_is_low_risk_in_agent_and_denied_in_contract_modes() {
    let pm = PermissionManager::default();
    assert!(matches!(
        PermissionManager::tool_risk_with_declared("TodoWrite", None),
        Risk::Low
    ));
    for mode in ["ask", "accept-edits", "auto"] {
        assert_eq!(
            pm.evaluate_auto_with_permission_mode("s", "TodoWrite", "agent", mode, &no_grants()),
            Some(PermissionDecision::AllowOnce),
            "agent + {mode}"
        );
    }
    let mut grants = HashMap::new();
    grants.insert("s".to_string(), vec!["TodoWrite".to_string()]);
    for contract in ["plan", "goal"] {
        for mode in ["ask", "accept-edits", "auto"] {
            assert_eq!(
                pm.evaluate_auto_with_permission_mode("s", "TodoWrite", contract, mode, &grants),
                Some(PermissionDecision::Deny),
                "{contract} + {mode} denies even with a session grant"
            );
        }
    }
    assert!(!PermissionManager::plan_mode_allows("TodoWrite"));
}

#[test]
fn external_paths_prompt_for_low_risk_tools_outside_auto() {
    let pm = PermissionManager::default();
    for mode in ["ask", "accept-edits"] {
        let decision =
            pm.evaluate_auto_with_permission_mode_and_risk_and_path(PermissionEvaluationParams {
                session_id: "s",
                tool_name: "Read",
                mode: "agent",
                permission_mode: mode,
                session_grants: &no_grants(),
                declared_risk: None,
                requires_external_path_permission: true,
                plan_safe_actions: None,
            });
        assert_eq!(
            decision, None,
            "Read outside workspace must prompt in {mode}"
        );
    }
    let auto =
        pm.evaluate_auto_with_permission_mode_and_risk_and_path(PermissionEvaluationParams {
            session_id: "s",
            tool_name: "Read",
            mode: "agent",
            permission_mode: "auto",
            session_grants: &no_grants(),
            declared_risk: None,
            requires_external_path_permission: true,
            plan_safe_actions: None,
        });
    assert_eq!(auto, Some(PermissionDecision::AllowOnce));
}

#[test]
fn external_path_session_grant_still_applies() {
    let pm = PermissionManager::default();
    let mut grants = HashMap::new();
    grants.insert("s".to_string(), vec!["Grep".to_string()]);
    let decision =
        pm.evaluate_auto_with_permission_mode_and_risk_and_path(PermissionEvaluationParams {
            session_id: "s",
            tool_name: "Grep",
            mode: "plan",
            permission_mode: "ask",
            session_grants: &grants,
            declared_risk: None,
            requires_external_path_permission: true,
            plan_safe_actions: None,
        });
    assert_eq!(decision, Some(PermissionDecision::AllowSession));
}

#[test]
fn session_grants_still_apply_under_ask() {
    let pm = PermissionManager::default();
    let mut grants = HashMap::new();
    grants.insert("s".to_string(), vec!["Bash".to_string()]);
    let d = pm.evaluate_auto_with_permission_mode("s", "Bash", "agent", "ask", &grants);
    assert_eq!(d, Some(PermissionDecision::AllowSession));
}

#[test]
fn mcp_tools_default_to_medium_and_ignore_declared_risk() {
    for declared in [
        None,
        Some("low"),
        Some("medium"),
        Some("high"),
        Some("bogus"),
    ] {
        assert!(
            matches!(
                PermissionManager::tool_risk_with_declared("mcp_srv_tool", declared),
                Risk::Medium
            ),
            "mcp tool with declared {declared:?} must be medium"
        );
    }
}

#[test]
fn mcp_tools_prompt_under_ask_and_accept_edits() {
    let pm = PermissionManager::default();
    for mode in ["ask", "accept-edits"] {
        for declared in [None, Some("low")] {
            let d = pm.evaluate_auto_with_permission_mode_and_risk(PermissionEvaluationParams {
                session_id: "s",
                tool_name: "mcp_srv_tool",
                mode: "agent",
                permission_mode: mode,
                session_grants: &no_grants(),
                declared_risk: declared,
                requires_external_path_permission: false,
                plan_safe_actions: None,
            });
            assert!(
                d.is_none(),
                "mcp tool must prompt under {mode} ({declared:?})"
            );
        }
    }
}

#[test]
fn mcp_tools_auto_allow_under_auto() {
    let pm = PermissionManager::default();
    let d =
        pm.evaluate_auto_with_permission_mode("s", "mcp_srv_tool", "agent", "auto", &no_grants());
    assert_eq!(d, Some(PermissionDecision::AllowOnce));
}

#[test]
fn mcp_session_grant_skips_prompt() {
    let pm = PermissionManager::default();
    let mut grants = HashMap::new();
    grants.insert("s".to_string(), vec!["mcp_srv_tool".to_string()]);
    let d = pm.evaluate_auto_with_permission_mode("s", "mcp_srv_tool", "agent", "ask", &grants);
    assert_eq!(d, Some(PermissionDecision::AllowSession));
    let other =
        pm.evaluate_auto_with_permission_mode("s", "mcp_srv_other", "agent", "ask", &grants);
    assert!(other.is_none(), "grant is scoped to the exact tool name");
}

#[test]
fn mcp_tools_denied_in_contract_modes() {
    let pm = PermissionManager::default();
    let mut grants = HashMap::new();
    grants.insert("s".to_string(), vec!["mcp_srv_tool".to_string()]);
    for contract in ["plan", "goal"] {
        for mode in ["ask", "accept-edits", "auto"] {
            assert_eq!(
                pm.evaluate_auto_with_permission_mode("s", "mcp_srv_tool", contract, mode, &grants),
                Some(PermissionDecision::Deny),
                "mcp tool must be denied in {contract} + {mode}"
            );
        }
    }
}

#[test]
fn contract_mode_admits_plugin_tools_only_with_plan_safe_actions() {
    let pm = PermissionManager::default();
    let denied =
        pm.evaluate_auto_with_permission_mode_and_risk_and_path(PermissionEvaluationParams {
            session_id: "s",
            tool_name: "plugin_x_run",
            mode: "plan",
            permission_mode: "auto",
            session_grants: &no_grants(),
            declared_risk: None,
            requires_external_path_permission: false,
            plan_safe_actions: None,
        });
    assert_eq!(denied, Some(PermissionDecision::Deny));

    let empty: [String; 0] = [];
    let empty_denied =
        pm.evaluate_auto_with_permission_mode_and_risk_and_path(PermissionEvaluationParams {
            session_id: "s",
            tool_name: "plugin_x_run",
            mode: "goal",
            permission_mode: "auto",
            session_grants: &no_grants(),
            declared_risk: None,
            requires_external_path_permission: false,
            plan_safe_actions: Some(&empty),
        });
    assert_eq!(empty_denied, Some(PermissionDecision::Deny));

    let actions = ["navigate".to_string()];
    let admitted =
        pm.evaluate_auto_with_permission_mode_and_risk_and_path(PermissionEvaluationParams {
            session_id: "s",
            tool_name: "plugin_x_run",
            mode: "plan",
            permission_mode: "auto",
            session_grants: &no_grants(),
            declared_risk: None,
            requires_external_path_permission: false,
            plan_safe_actions: Some(&actions),
        });
    assert_eq!(admitted, Some(PermissionDecision::AllowOnce));
}

#[test]
fn args_preview_truncates_long_strings() {
    let mut pm = PermissionManager::default();
    let content = "x".repeat(50_000);
    let args = serde_json::json!({ "path": "a.txt", "content": content });
    let (req, _rx) = pm.create_request("s", "tc1", "Write", args, "reason");
    let preview = req.args_preview.get("content").unwrap().as_str().unwrap();
    assert!(
        preview.chars().count() < 2_100,
        "content capped: {}",
        preview.len()
    );
    assert!(preview.ends_with("… (+48000 chars)"));
    assert_eq!(
        req.args_preview.get("path").unwrap().as_str().unwrap(),
        "a.txt"
    );
}
