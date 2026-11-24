use super::*;
use tokio::io::AsyncWriteExt;
const TOKEN: &str = "synthetic_private_transport_token_123456789";
fn id() -> String {
    uuid::Uuid::new_v4().to_string()
}
fn owner() -> String {
    hex::encode(Sha256::digest(TOKEN.as_bytes()))
}
async fn server(
    status: &str,
    headers: &str,
    body: String,
) -> (tempfile::TempDir, tokio::task::JoinHandle<String>) {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap();
    let root = tempfile::tempdir().unwrap();
    std::fs::write(
        root.path().join("admin-control.json"),
        serde_json::to_vec(&json!({"version":1,
        "url":format!("http://127.0.0.1:{}/v1",address.port()),"token":TOKEN}))
        .unwrap(),
    )
    .unwrap();
    let response = format!("HTTP/1.1 {status}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n{headers}\r\n{body}",body.len());
    let task = tokio::spawn(async move {
        let (mut socket, _) = listener.accept().await.unwrap();
        let mut bytes = Vec::new();
        loop {
            let mut chunk = [0u8; 4096];
            let n = socket.read(&mut chunk).await.unwrap();
            if n == 0 {
                break;
            }
            bytes.extend_from_slice(&chunk[..n]);
            if let Some(end) = bytes.windows(4).position(|w| w == b"\r\n\r\n") {
                let header = String::from_utf8_lossy(&bytes[..end]).to_lowercase();
                let length = header
                    .lines()
                    .find_map(|line| line.strip_prefix("content-length: "))
                    .unwrap_or("0")
                    .parse::<usize>()
                    .unwrap();
                if bytes.len() >= end + 4 + length {
                    break;
                }
            }
        }
        socket.write_all(response.as_bytes()).await.ok();
        String::from_utf8(bytes).unwrap()
    });
    (root, task)
}
#[test]
fn metadata_is_exact_bounded_local_authenticated_protocol() {
    for url in [
        "https://127.0.0.1:123/v1",
        "http://localhost:123/v1",
        "http://192.168.0.1:123/v1",
        "http://[::1]:123/v1",
        "http://user@127.0.0.1:123/v1",
        "http://127.0.0.1:123/v1?token=secret",
        "http://127.0.0.1:123/v1#x",
        "http://127.0.0.1:123/mcp",
    ] {
        let bytes = serde_json::to_vec(&json!({"version":1,"url":url,"token":TOKEN})).unwrap();
        assert!(metadata(&bytes).is_err(), "{url}");
    }
    assert!(metadata(
        &serde_json::to_vec(&json!({"version":1,"url":"http://127.0.0.1:123/v1","token":"x\r\ny"}))
            .unwrap()
    )
    .is_err());
    assert!(
        serde_json::from_value::<Command>(json!({"action":"status","root":"arbitrary"})).is_err()
    );
}
#[tokio::test]
async fn status_has_header_auth_not_url_and_preserves_device_identity() {
    let device = id();
    let value = json!({"version":1,"active":false,"devices":[{"id":device,"name":"Test phone","revoked":false}],"pairingExpiresAt":null});
    let (root, task) = server("200 OK", "", value.to_string()).await;
    let mut expected = value.clone();
    expected["ownerId"] = json!(owner());
    assert_eq!(
        execute(root.path(), Command::Status {}).await.unwrap(),
        expected
    );
    let request = task.await.unwrap();
    assert!(request.starts_with("GET /v1/status HTTP/1.1\r\n"));
    assert!(request
        .to_lowercase()
        .contains(&format!("authorization: bearer {}", TOKEN.to_lowercase())));
    assert!(!request.lines().next().unwrap().contains(TOKEN));
}
#[tokio::test]
async fn exact_pair_and_revoke_receipts() {
    let request_id = id();
    // Real 1x1 PNG; no external asset/file is loaded by the client.
    let png="iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Wl2n1sAAAAASUVORK5CYII=";
    let value = json!({"requestId":request_id,"link":"jarvis-phone://pair?data=Zml4dHVyZQ==",
        "qrDataUrl":format!("data:image/png;base64,{png}"),"expiresAt":1_800_000_120_000u64});
    let (root, task) = server("200 OK", "", value.to_string()).await;
    assert_eq!(
        execute(
            root.path(),
            Command::Pair {
                request_id: request_id.clone(),
                expected_owner_id: owner()
            }
        )
        .await
        .unwrap(),
        value
    );
    let sent = task.await.unwrap();
    assert!(sent.starts_with("POST /v1/pair "));
    assert!(sent.contains(&request_id));
    let (root, task) = server(
        "200 OK",
        "",
        json!({"requestId":request_id,"revoked":true}).to_string(),
    )
    .await;
    execute(
        root.path(),
        Command::Revoke {
            request_id: request_id.clone(),
            device_id: id(),
            expected_owner_id: owner(),
        },
    )
    .await
    .unwrap();
    assert!(task.await.unwrap().starts_with("POST /v1/revoke "));
}
#[tokio::test]
async fn refusal_redirect_and_oversized_responses_do_not_fallback() {
    for (status,headers,body,error) in [
        ("403 Forbidden","","{\"token\":\"do not expose\"}".to_string(),"JARVIS_PHONE_AUTH_REFUSED"),
        ("302 Found","Location: http://127.0.0.1:1/steal\r\n","{}".to_string(),"JARVIS_PHONE_UNAVAILABLE"),
        ("200 OK","","x".repeat(LIMIT+1),"JARVIS_PHONE_RESPONSE_INVALID"),
        ("200 OK","",json!({"version":1,"active":false,"devices":[{"id":id(),"name":"x".repeat(81),"revoked":false}]}).to_string(),"JARVIS_PHONE_RESPONSE_INVALID"),
    ] {
        let (root,task)=server(status,headers,body).await;
        assert_eq!(execute(root.path(),Command::Status {}).await.unwrap_err(),error);
        task.await.unwrap();
    }
}
#[tokio::test]
async fn missing_and_oversized_metadata_and_bad_pair_fail_closed() {
    let root = tempfile::tempdir().unwrap();
    assert_eq!(
        execute(root.path(), Command::Status {}).await.unwrap_err(),
        "JARVIS_PHONE_UNAVAILABLE"
    );
    std::fs::write(root.path().join("admin-control.json"), vec![b' '; 16_385]).unwrap();
    assert_eq!(
        execute(root.path(), Command::Status {}).await.unwrap_err(),
        "JARVIS_PHONE_METADATA_INVALID"
    );
    let request_id = id();
    let (root, task) = server(
        "200 OK",
        "",
        json!({"requestId":request_id,"link":"https://evil.invalid",
        "qrDataUrl":"data:image/svg+xml,<svg/>","expiresAt":123})
        .to_string(),
    )
    .await;
    assert_eq!(
        execute(
            root.path(),
            Command::Pair {
                request_id,
                expected_owner_id: owner()
            }
        )
        .await
        .unwrap_err(),
        "JARVIS_PHONE_RESPONSE_INVALID"
    );
    task.await.unwrap();
}

#[tokio::test]
async fn owner_change_cannot_replay_a_pairing_and_names_remain_revocable() {
    let root = tempfile::tempdir().unwrap();
    // Unreachable listener: mismatch must be rejected before any network request.
    std::fs::write(
        root.path().join("admin-control.json"),
        serde_json::to_vec(&json!({"version":1,
        "url":"http://127.0.0.1:1/v1","token":"different_listener_token_1234567890123456789"}))
        .unwrap(),
    )
    .unwrap();
    assert_eq!(
        execute(
            root.path(),
            Command::Pair {
                request_id: id(),
                expected_owner_id: owner()
            }
        )
        .await
        .unwrap_err(),
        "JARVIS_PHONE_OWNER_CHANGED"
    );
    let device = id();
    let value = json!({"version":1,"active":false,"devices":[{"id":device,"name":"phone\n\u{202e}x","revoked":false}],"pairingExpiresAt":null});
    let (root, task) = server("200 OK", "", value.to_string()).await;
    let result = execute(root.path(), Command::Status {}).await.unwrap();
    assert_eq!(result["devices"][0]["id"], device);
    assert_eq!(result["devices"][0]["name"], "phone\u{fffd}\u{fffd}x");
    task.await.unwrap();
}
