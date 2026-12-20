use super::execute_tool;
use serde_json::{json, Value};
use std::path::Path;

const MIB: u64 = 1024 * 1024;

async fn grep(root: &Path, args: Value) -> Value {
    let result = execute_tool(Some(root), None, "Grep", &args, 10000).await;
    assert!(result.ok, "{}", result.content);
    result.content
}

#[tokio::test]
async fn grep_skips_bulk_data_reports_incomplete_and_preserves_tags() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    let src = "allowed_score_dates\r\n";
    std::fs::write(root.join("config.py"), src).unwrap();
    std::fs::File::create(root.join("ticks.txt"))
        .unwrap()
        .set_len(128 * MIB)
        .unwrap();
    std::fs::write(root.join(".env"), src).unwrap();
    std::fs::write(root.join(".rgignore"), "raw/\n").unwrap();
    std::fs::create_dir(root.join("raw")).unwrap();
    std::fs::write(root.join("raw/x"), src).unwrap();
    for mode in ["content", "filesWithMatches", "count"] {
        let v = grep(root, json!({"path": ".", "pattern":"ALLOWED_score_dates", "caseInsensitive":true, "outputMode": mode})).await;
        assert_eq!(v["count"], 1, "{v}");
        assert_eq!(v["skippedLargeFiles"], 1);
        assert!(v["tags"]["config.py"].is_string());
        assert_eq!(v["bytesRead"], src.len() + 5);
        assert_eq!(v["truncated"], true);
        let notice = v["notice"].as_str().unwrap();
        assert!(notice.contains("Contents not searched") && notice.contains("ticks.txt"));
    }
    let v = grep(root, json!({"path":"ticks.txt","pattern":"absent"})).await;
    assert_eq!(v["bytesRead"], 0);
    assert_eq!(v["count"], 0);
    assert!(v["notice"].as_str().unwrap().contains("32 MiB"));
}

#[tokio::test]
async fn grep_total_budget_and_head_limit_stop_reads_even_on_misses() {
    let dir = tempfile::tempdir().unwrap();
    for i in 0..18 {
        let path = dir.path().join(format!("{i}.txt"));
        std::fs::File::create(path)
            .unwrap()
            .set_len(2 * MIB)
            .unwrap();
    }
    let v = grep(dir.path(), json!({"pattern":"absent"})).await;
    assert_eq!(v["bytesRead"], 32 * MIB);
    assert_eq!(v["truncated"], true);
    assert!(v["notice"].as_str().unwrap().contains("read budget"));
    for i in 0..18 {
        std::fs::write(dir.path().join(format!("{i}.txt")), "abc").unwrap();
    }
    let v = grep(
        dir.path(),
        json!({"pattern":"abc","headLimit":1,"outputMode":"filesWithMatches"}),
    )
    .await;
    assert_eq!(v["bytesRead"], 3);
    assert_eq!(v["count"], 1);
}

#[tokio::test]
async fn grep_explicit_single_file_matches_beyond_display_clip() {
    let dir = tempfile::tempdir().unwrap();
    let body = format!("{}needle\n", "x".repeat(2 * MIB as usize));
    std::fs::write(dir.path().join("big.txt"), &body).unwrap();
    let v = grep(dir.path(), json!({"pattern":"needle"})).await;
    assert_eq!(v["bytesRead"], 0);
    assert_eq!(v["skippedLargeFiles"], 1);
    let v = grep(dir.path(), json!({"path":"big.txt","pattern":"needle"})).await;
    assert_eq!(v["bytesRead"], body.len());
    assert_eq!(v["count"], 1);
    assert!(v["notice"].as_str().unwrap().contains("cut"));
}

#[test]
fn grep_stops_when_the_request_is_abandoned() {
    let (progress, receiver) = tokio::sync::oneshot::channel();
    let clock = super::content_search::Clock::new(&progress);
    assert!(!clock.stopped());
    drop(receiver);
    assert!(clock.stopped());
}
