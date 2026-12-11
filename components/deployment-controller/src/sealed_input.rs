//! Administrator-entered plugin secrets (PRD 0031 increment 6).
//!
//! The administrative Gateway seals each value with HPKE (RFC 9180) base mode, DHKEM(X25519, HKDF-SHA256),
//! HKDF-SHA256 and ChaCha20-Poly1305 to this controller's X25519 input key, binding the organization, plugin, secret
//! reference and request (`gateway/src/sealed.rs`). The Registry stores only the ciphertext. While provisioning a
//! source installation's fence, the controller takes the sealed inputs, opens each one with the same binding, writes
//! it as the workload input `secret.<reference>`, and reports them delivered, which deletes them from the Registry.
//!
//! Provisioning's `generated-secrets` step (`provision.rs`) takes, opens and writes them, then reports delivery.
use base64::{Engine, engine::general_purpose::STANDARD};
use hpke::{Deserializable, OpModeR, aead::ChaCha20Poly1305, kdf::HkdfSha256, kem::X25519HkdfSha256};
use serde_json::Value;
use std::{env, fs};

type PrivateKey = <X25519HkdfSha256 as hpke::Kem>::PrivateKey;

const INFO: &[u8] = b"fp.sealed-input.v1";
/// The PKCS#8 encoding of an X25519 private key (RFC 8410) before its 32 raw bytes, as `openssl genpkey
/// -algorithm X25519 -outform DER` writes it.
const PKCS8_PREFIX: [u8; 16] = [0x30, 0x2e, 0x02, 0x01, 0x00, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x6e, 0x04, 0x22, 0x04, 0x20];

/// One opened administrator-entered secret.
pub(crate) struct Input {
    pub(crate) plugin: String,
    pub(crate) reference: String,
    pub(crate) value: Vec<u8>,
}

/// The controller's input key from `FP_CONTROLLER_INPUT_KEY_FILE` (PKCS#8 DER).
pub(crate) fn load_key() -> Result<PrivateKey, &'static str> {
    let path = env::var("FP_CONTROLLER_INPUT_KEY_FILE").map_err(|_| "INPUT_KEY_UNCONFIGURED")?;
    parse_key(&fs::read(path).map_err(|_| "INPUT_KEY_UNCONFIGURED")?)
}

fn parse_key(der: &[u8]) -> Result<PrivateKey, &'static str> {
    let raw = der.strip_prefix(&PKCS8_PREFIX[..]).filter(|raw| raw.len() == 32).ok_or("INPUT_KEY_INVALID")?;
    PrivateKey::from_bytes(raw).map_err(|_| "INPUT_KEY_INVALID")
}

fn binding(organization: &str, plugin: &str, reference: &str, request: &str) -> Option<Vec<u8>> {
    let fields = [organization, plugin, reference, request];
    if fields.iter().any(|field| field.is_empty() || field.contains('\0')) {
        return None;
    }
    let mut aad = INFO.to_vec();
    for field in fields {
        aad.push(0);
        aad.extend_from_slice(field.as_bytes());
    }
    Some(aad)
}

/// Opens one sealed value. Any change to the binding, key, encapsulated key or ciphertext fails.
pub(crate) fn open(key: &PrivateKey, organization: &str, plugin: &str, reference: &str, request: &str,
    encapsulated: &[u8], ciphertext: &[u8]) -> Result<Vec<u8>, &'static str>
{
    let aad = binding(organization, plugin, reference, request).ok_or("INPUT_INVALID")?;
    let encapsulated = <X25519HkdfSha256 as hpke::Kem>::EncappedKey::from_bytes(encapsulated).map_err(|_| "INPUT_INVALID")?;
    hpke::single_shot_open::<ChaCha20Poly1305, HkdfSha256, X25519HkdfSha256>(
        &OpModeR::Base, key, &encapsulated, INFO, ciphertext, &aad).map_err(|_| "INPUT_INVALID")
}

/// Opens every input of a `registry:take-inputs` reply, or of an operator snapshot in the same shape, with the
/// controller's input key.
pub(crate) fn open_inputs(organization: &str, request: &str, target: &str, reply: &Value)
    -> Result<Vec<Input>, &'static str>
{
    open_reply(&load_key()?, organization, request, target, reply)
}

/// Opens every input of a `registry:take-inputs` reply for the operation it was taken for.
fn open_reply(key: &PrivateKey, organization: &str, request: &str, target: &str, reply: &Value)
    -> Result<Vec<Input>, &'static str>
{
    if reply["target"] != target {
        return Err("HANDOFF_RESPONSE_INVALID");
    }
    let inputs = reply["inputs"].as_array().ok_or("HANDOFF_RESPONSE_INVALID")?;
    inputs.iter().map(|item| {
        let text = |name: &str| item[name].as_str().ok_or("HANDOFF_RESPONSE_INVALID");
        let bytes = |name: &str| STANDARD.decode(text(name)?).map_err(|_| "HANDOFF_RESPONSE_INVALID");
        let (plugin, reference) = (text("pluginId")?, text("reference")?);
        let value = open(key, organization, plugin, reference, request, &bytes("encapsulated")?, &bytes("ciphertext")?)?;
        Ok(Input { plugin: plugin.to_owned(), reference: reference.to_owned(), value })
    }).collect()
}

/// Takes and opens the administrator-entered inputs of a source installation's fence.
pub(crate) async fn take(organization: &str, request: &str, fence: &str, target: &str)
    -> Result<Vec<Input>, &'static str>
{
    let reply = crate::handoff::call(organization, request, fence,
        &format!("/internal/v1/registry/execution/inputs/{target}"), &format!("registry:take-inputs:{target}"), None).await?;
    open_inputs(organization, request, target, &reply)
}

/// Reports the inputs written, so that the Registry deletes the ciphertext.
pub(crate) async fn delivered(organization: &str, request: &str, fence: &str, target: &str) -> Result<(), &'static str> {
    let reply = crate::handoff::call(organization, request, fence,
        &format!("/internal/v1/registry/execution/inputs-delivered/{target}"),
        &format!("registry:deliver-inputs:{target}"), None).await?;
    if reply["target"] == target && reply["delivered"].is_u64() { Ok(()) } else { Err("HANDOFF_RESPONSE_INVALID") }
}

#[cfg(test)]
mod tests {
    use super::*;
    use base64::engine::general_purpose::URL_SAFE_NO_PAD;
    use serde_json::json;

    fn vector() -> Value {
        serde_json::from_str(include_str!("../../../contracts/fixtures/sealed-input-vectors.json")).unwrap()
    }

    fn bytes(vector: &Value, name: &str) -> Vec<u8> {
        URL_SAFE_NO_PAD.decode(vector[name].as_str().unwrap()).unwrap()
    }

    #[test]
    fn the_shared_vector_opens_only_with_its_binding() {
        let vector = vector();
        let text = |name: &str| vector[name].as_str().unwrap().to_owned();
        let key = parse_key(&[&PKCS8_PREFIX[..], &bytes(&vector, "privateKey")].concat()).unwrap();
        let (encapsulated, ciphertext) = (bytes(&vector, "encapsulated"), bytes(&vector, "ciphertext"));
        let fields = [text("organization"), text("plugin"), text("reference"), text("request")];
        let opened = open(&key, &fields[0], &fields[1], &fields[2], &fields[3], &encapsulated, &ciphertext);
        assert_eq!(opened, Ok(bytes(&vector, "plaintext")));
        for index in 0..4 {
            let mut other = fields.clone();
            other[index].push('x');
            assert_eq!(open(&key, &other[0], &other[1], &other[2], &other[3], &encapsulated, &ciphertext),
                Err("INPUT_INVALID"), "field {index} is bound");
        }
        let mut tampered = ciphertext.clone();
        tampered[0] ^= 1;
        assert_eq!(open(&key, &fields[0], &fields[1], &fields[2], &fields[3], &encapsulated, &tampered), Err("INPUT_INVALID"));
        assert_eq!(parse_key(&bytes(&vector, "privateKey")).err(), Some("INPUT_KEY_INVALID"), "only PKCS#8 DER");
        // The Registry's reply shape: standard base64 fields, one per reference, for this target.
        let reply = json!({"target": "compose", "inputs": [{"pluginId": fields[1], "reference": fields[2],
            "encapsulated": STANDARD.encode(&encapsulated), "ciphertext": STANDARD.encode(&ciphertext)}]});
        let inputs = open_reply(&key, &fields[0], &fields[3], "compose", &reply).unwrap();
        assert_eq!((inputs[0].plugin.as_str(), inputs[0].reference.as_str()), (fields[1].as_str(), fields[2].as_str()));
        assert_eq!(inputs[0].value, bytes(&vector, "plaintext"));
        assert_eq!(open_reply(&key, &fields[0], &fields[3], "kubernetes", &reply).err(), Some("HANDOFF_RESPONSE_INVALID"));
        assert_eq!(open_reply(&key, &fields[0], "another-request", "compose", &reply).err(), Some("INPUT_INVALID"));
    }
}
