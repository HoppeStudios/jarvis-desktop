//! Opt-in process boundary fixture against the separately maintained AGPL bridge.
use super::*;
use std::process::Stdio;
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};

#[tokio::test]
#[ignore = "requires PI_JARVIS_PHONE_PYTHON and PI_JARVIS_PHONE_REPO (existing fixture environment only)"]
async fn rust_python_native_pairing_user_path() {
    let python = std::env::var("PI_JARVIS_PHONE_PYTHON").expect("existing Python path");
    let repo =
        std::path::PathBuf::from(std::env::var("PI_JARVIS_PHONE_REPO").expect("phone source path"));
    let scratch = std::env::var("PI_SCRATCH_DIR").expect("isolated fixture scratch");
    let root = tempfile::tempdir_in(scratch).unwrap();
    std::fs::write(
        root.path().join("config.json"),
        serde_json::to_vec(&json!({
        "bindAddresses":["127.0.0.1","192.168.50.10"],"port":48732,
        "microphonePlayback":"CABLE Input (VB-Audio Virtual Cable)"}))
        .unwrap(),
    )
    .unwrap();
    let mut child = tokio::process::Command::new(python)
        .arg(repo.join("tests/native_admin_fixture.py"))
        .arg(root.path())
        .env("PYTHONPATH", repo.join("pc"))
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::inherit())
        .kill_on_drop(true)
        .spawn()
        .unwrap();
    let mut output = BufReader::new(child.stdout.take().unwrap());
    let mut input = child.stdin.take().unwrap();
    let mut line = String::new();
    tokio::time::timeout(Duration::from_secs(20), output.read_line(&mut line))
        .await
        .unwrap()
        .unwrap();
    assert_eq!(
        serde_json::from_str::<Value>(&line).unwrap(),
        json!({"ready":true})
    );
    let status = execute(root.path(), Command::Status {}).await.unwrap();
    let owner = status["ownerId"].as_str().unwrap().to_string();
    assert_eq!(status["devices"], json!([]));
    let request = uuid::Uuid::new_v4().to_string();
    let pair = execute(
        root.path(),
        Command::Pair {
            request_id: request.clone(),
            expected_owner_id: owner.clone(),
        },
    )
    .await
    .unwrap();
    let replay = execute(
        root.path(),
        Command::Pair {
            request_id: request.clone(),
            expected_owner_id: owner.clone(),
        },
    )
    .await
    .unwrap();
    assert_eq!(pair, replay);
    let payload = pair["link"]
        .as_str()
        .unwrap()
        .strip_prefix("jarvis-phone://pair?data=")
        .unwrap();
    let decoded = base64::engine::general_purpose::URL_SAFE
        .decode(payload)
        .unwrap();
    let value: Value = serde_json::from_slice(&decoded).unwrap();
    input
        .write_all(format!("{}\n", json!({"action":"enroll","code":value["code"]})).as_bytes())
        .await
        .unwrap();
    line.clear();
    tokio::time::timeout(Duration::from_secs(5), output.read_line(&mut line))
        .await
        .unwrap()
        .unwrap();
    let enrolled: Value = serde_json::from_str(&line).unwrap();
    let device = enrolled["deviceId"].as_str().unwrap().to_string();
    let status = execute(root.path(), Command::Status {}).await.unwrap();
    assert_eq!(status["devices"][0]["id"], device);
    assert_eq!(status["pairingExpiresAt"], Value::Null);
    assert_eq!(
        execute(
            root.path(),
            Command::Pair {
                request_id: request,
                expected_owner_id: owner.clone()
            }
        )
        .await
        .unwrap_err(),
        "JARVIS_PHONE_CONFLICT"
    );
    execute(
        root.path(),
        Command::Revoke {
            request_id: uuid::Uuid::new_v4().to_string(),
            device_id: device,
            expected_owner_id: owner,
        },
    )
    .await
    .unwrap();
    let status = execute(root.path(), Command::Status {}).await.unwrap();
    assert_eq!(status["devices"][0]["revoked"], true);
    input.write_all(b"{\"action\":\"stop\"}\n").await.unwrap();
    drop(input);
    let status = tokio::time::timeout(Duration::from_secs(10), child.wait())
        .await
        .unwrap()
        .unwrap();
    assert!(status.success());
    assert!(!root.path().join("admin-control.json").exists());
}
