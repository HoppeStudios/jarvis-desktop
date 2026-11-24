//! Narrow client for the separately licensed audio transport. No audio or credential DB ownership.
use base64::Engine;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::path::Path;
use std::time::Duration;
use tokio::io::AsyncReadExt;

#[derive(Deserialize)]
#[serde(tag = "action", rename_all = "camelCase", deny_unknown_fields)]
pub enum Command {
    Status {},
    Pair {
        #[serde(rename = "requestId")]
        request_id: String,
        #[serde(rename = "expectedOwnerId")]
        expected_owner_id: String,
    },
    Revoke {
        #[serde(rename = "requestId")]
        request_id: String,
        #[serde(rename = "deviceId")]
        device_id: String,
        #[serde(rename = "expectedOwnerId")]
        expected_owner_id: String,
    },
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Metadata {
    version: u32,
    url: String,
    token: String,
}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct Device {
    id: String,
    name: String,
    revoked: bool,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Status {
    version: u32,
    active: bool,
    devices: Vec<Device>,
    pairing_expires_at: Option<u64>,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Pair {
    request_id: String,
    link: String,
    qr_data_url: String,
    expires_at: u64,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Revoked {
    request_id: String,
    revoked: bool,
}

fn uuid(value: &str) -> bool {
    uuid::Uuid::parse_str(value).is_ok()
}
fn url_safe(value: &str) -> bool {
    value
        .bytes()
        .all(|b| b.is_ascii_alphanumeric() || b"_-=".contains(&b))
}
const LIMIT: usize = 512 * 1024;

fn metadata(bytes: &[u8]) -> Result<Metadata, &'static str> {
    let value: Metadata =
        serde_json::from_slice(bytes).map_err(|_| "JARVIS_PHONE_METADATA_INVALID")?;
    let url = reqwest::Url::parse(&value.url).map_err(|_| "JARVIS_PHONE_METADATA_INVALID")?;
    if value.version != 1
        || url.scheme() != "http"
        || url.host_str() != Some("127.0.0.1")
        || url.port().is_none_or(|p| p == 0)
        || !url.username().is_empty()
        || url.password().is_some()
        || url.path() != "/v1"
        || url.query().is_some()
        || url.fragment().is_some()
        || !(32..=128).contains(&value.token.len())
        || !url_safe(&value.token)
        || value.token.contains('=')
    {
        return Err("JARVIS_PHONE_METADATA_INVALID");
    }
    Ok(value)
}

fn validate_pair(pair: &Pair, request_id: &str) -> bool {
    let Some(encoded) = pair.link.strip_prefix("jarvis-phone://pair?data=") else {
        return false;
    };
    let Some(png) = pair.qr_data_url.strip_prefix("data:image/png;base64,") else {
        return false;
    };
    if pair.request_id != request_id
        || !uuid(&pair.request_id)
        || pair.expires_at == 0
        || encoded.is_empty()
        || encoded.len() > 16 * 1024
        || !url_safe(encoded)
        || png.len() > 240 * 1024
    {
        return false;
    }
    let Ok(bytes) = base64::engine::general_purpose::STANDARD.decode(png) else {
        return false;
    };
    if bytes.len() < 33 || &bytes[..8] != b"\x89PNG\r\n\x1a\n" || &bytes[12..16] != b"IHDR" {
        return false;
    }
    let width = u32::from_be_bytes([bytes[16], bytes[17], bytes[18], bytes[19]]);
    let height = u32::from_be_bytes([bytes[20], bytes[21], bytes[22], bytes[23]]);
    (1..=2048).contains(&width) && (1..=2048).contains(&height)
}

pub async fn execute(root: &Path, command: Command) -> Result<Value, &'static str> {
    let (route, request_id, body) = match &command {
        Command::Status {} => ("status", None, None),
        Command::Pair { request_id, .. } => {
            if !uuid(request_id) {
                return Err("INVALID_PARAMS");
            }
            (
                "pair",
                Some(request_id.as_str()),
                Some(json!({"requestId":request_id})),
            )
        }
        Command::Revoke {
            request_id,
            device_id,
            ..
        } => {
            if !uuid(request_id) || !uuid(device_id) {
                return Err("INVALID_PARAMS");
            }
            (
                "revoke",
                Some(request_id.as_str()),
                Some(json!({"requestId":request_id,"deviceId":device_id})),
            )
        }
    };
    let file = tokio::fs::File::open(root.join("admin-control.json"))
        .await
        .map_err(|_| "JARVIS_PHONE_UNAVAILABLE")?;
    let mut bytes = Vec::new();
    file.take(16_385)
        .read_to_end(&mut bytes)
        .await
        .map_err(|_| "JARVIS_PHONE_METADATA_INVALID")?;
    if bytes.len() > 16_384 {
        return Err("JARVIS_PHONE_METADATA_INVALID");
    }
    let metadata = metadata(&bytes)?;
    let owner_id = hex::encode(Sha256::digest(metadata.token.as_bytes()));
    let expected_owner = match &command {
        Command::Status {} => None,
        Command::Pair {
            expected_owner_id, ..
        }
        | Command::Revoke {
            expected_owner_id, ..
        } => Some(expected_owner_id),
    };
    if expected_owner.is_some_and(|expected| expected != &owner_id) {
        return Err("JARVIS_PHONE_OWNER_CHANGED");
    }
    let client = reqwest::Client::builder()
        .no_proxy()
        .redirect(reqwest::redirect::Policy::none())
        .connect_timeout(Duration::from_secs(2))
        .timeout(Duration::from_secs(5))
        .build()
        .map_err(|_| "JARVIS_PHONE_UNAVAILABLE")?;
    let url = format!("{}/{route}", metadata.url);
    let mut request = if body.is_some() {
        client.post(url)
    } else {
        client.get(url)
    };
    request = request.bearer_auth(&metadata.token);
    if let Some(body) = body {
        request = request
            .header(reqwest::header::CONTENT_TYPE, "application/json")
            .body(serde_json::to_vec(&body).map_err(|_| "INVALID_PARAMS")?);
    }
    let mut response = request
        .send()
        .await
        .map_err(|_| "JARVIS_PHONE_UNAVAILABLE")?;
    if !response.status().is_success() {
        return Err(match response.status().as_u16() {
            401 | 403 => "JARVIS_PHONE_AUTH_REFUSED",
            409 => "JARVIS_PHONE_CONFLICT",
            _ => "JARVIS_PHONE_UNAVAILABLE",
        });
    }
    if response
        .headers()
        .get(reqwest::header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .is_none_or(|v| v.split(';').next() != Some("application/json"))
    {
        return Err("JARVIS_PHONE_RESPONSE_INVALID");
    }
    if response
        .content_length()
        .is_some_and(|size| size > LIMIT as u64)
    {
        return Err("JARVIS_PHONE_RESPONSE_INVALID");
    }
    let mut bytes = Vec::new();
    while let Some(chunk) = response
        .chunk()
        .await
        .map_err(|_| "JARVIS_PHONE_RESPONSE_INVALID")?
    {
        if bytes.len().saturating_add(chunk.len()) > LIMIT {
            return Err("JARVIS_PHONE_RESPONSE_INVALID");
        }
        bytes.extend_from_slice(&chunk);
    }
    let invalid = || "JARVIS_PHONE_RESPONSE_INVALID";
    match command {
        Command::Status {} => {
            let mut status: Status = serde_json::from_slice(&bytes).map_err(|_| invalid())?;
            if status.version != 1
                || status.devices.len() > 1024
                || status
                    .devices
                    .iter()
                    .any(|d| !uuid(&d.id) || d.name.chars().count() > 80)
            {
                return Err(invalid());
            }
            for device in &mut status.devices {
                device.name = device.name.chars().map(|c| if c.is_control() || matches!(c,
                    '\u{061c}' | '\u{200e}' | '\u{200f}' | '\u{202a}'..='\u{202e}' | '\u{2066}'..='\u{2069}') { '\u{fffd}' } else { c }).collect();
            }
            let mut value = serde_json::to_value(status).map_err(|_| invalid())?;
            value["ownerId"] = json!(owner_id);
            Ok(value)
        }
        Command::Pair { .. } => {
            let pair: Pair = serde_json::from_slice(&bytes).map_err(|_| invalid())?;
            if !validate_pair(&pair, request_id.unwrap_or_default()) {
                return Err(invalid());
            }
            serde_json::to_value(pair).map_err(|_| invalid())
        }
        Command::Revoke { .. } => {
            let result: Revoked = serde_json::from_slice(&bytes).map_err(|_| invalid())?;
            if !result.revoked || Some(result.request_id.as_str()) != request_id {
                return Err(invalid());
            }
            serde_json::to_value(result).map_err(|_| invalid())
        }
    }
}

pub async fn installed(command: Command) -> Result<Value, &'static str> {
    if !cfg!(windows) {
        return Err("JARVIS_PHONE_UNSUPPORTED");
    }
    let root = dirs::data_local_dir()
        .ok_or("JARVIS_PHONE_UNAVAILABLE")?
        .join("JarvisPhoneBridge");
    execute(&root, command).await
}

#[cfg(test)]
mod tests;

#[cfg(test)]
mod interop_tests;
