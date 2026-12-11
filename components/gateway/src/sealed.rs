//! Seals administrator-entered plugin secrets to the deployment controller (PRD 0031 increment 6).
//!
//! HPKE (RFC 9180) base mode with DHKEM(X25519, HKDF-SHA256), HKDF-SHA256 and ChaCha20-Poly1305, to the controller's
//! X25519 input key. The associated data binds the organization, plugin, secret reference and request, so the
//! Registry, which stores only the ciphertext, cannot move a value to another installation. The deployment
//! controller opens it with the same binding (`deployment-controller/src/sealed_input.rs`); the shared vector is
//! `contracts/fixtures/sealed-input-vectors.json`.
use hpke::{Deserializable, OpModeS, Serializable, aead::ChaCha20Poly1305, kdf::HkdfSha256, kem::X25519HkdfSha256};

pub const INFO: &[u8] = b"fp.sealed-input.v1";

/// The associated data of one sealed value. No field may contain NUL, so the encoding is unambiguous.
pub fn binding(organization: &str, plugin: &str, reference: &str, request: &str) -> Option<Vec<u8>> {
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

/// Seals VALUE to the controller's raw 32-byte X25519 public key: (encapsulated key, ciphertext with tag).
pub fn seal(public_key: &[u8], aad: &[u8], value: &[u8]) -> Option<(Vec<u8>, Vec<u8>)> {
    let recipient = <X25519HkdfSha256 as hpke::Kem>::PublicKey::from_bytes(public_key).ok()?;
    let (encapsulated, ciphertext) = hpke::single_shot_seal::<ChaCha20Poly1305, HkdfSha256, X25519HkdfSha256>(
        &OpModeS::Base, &recipient, INFO, value, aad).ok()?;
    Some((encapsulated.to_bytes().to_vec(), ciphertext))
}

#[cfg(test)]
mod tests {
    use super::*;
    use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
    use hpke::{Kem, OpModeR};

    fn open(private: &<X25519HkdfSha256 as Kem>::PrivateKey, encapsulated: &[u8], ciphertext: &[u8], aad: &[u8])
        -> Option<Vec<u8>>
    {
        let encapsulated = <X25519HkdfSha256 as Kem>::EncappedKey::from_bytes(encapsulated).ok()?;
        hpke::single_shot_open::<ChaCha20Poly1305, HkdfSha256, X25519HkdfSha256>(
            &OpModeR::Base, private, &encapsulated, INFO, ciphertext, aad).ok()
    }

    #[test]
    fn sealed_inputs_open_only_with_their_binding() {
        let (private, public) = X25519HkdfSha256::gen_keypair();
        let aad = binding("org-household", "org.example.notes", "api-token", "4f9c").unwrap();
        let (encapsulated, ciphertext) = seal(&public.to_bytes(), &aad, b"s3cret").unwrap();
        assert_eq!((encapsulated.len(), ciphertext.len()), (32, 6 + 16));
        assert_eq!(open(&private, &encapsulated, &ciphertext, &aad).as_deref(), Some(&b"s3cret"[..]));
        for other in [binding("org-other", "org.example.notes", "api-token", "4f9c"),
            binding("org-household", "org.example.other", "api-token", "4f9c"),
            binding("org-household", "org.example.notes", "storage", "4f9c"),
            binding("org-household", "org.example.notes", "api-token", "5e0d")]
        {
            assert_eq!(open(&private, &encapsulated, &ciphertext, &other.unwrap()), None);
        }
        let (stranger, _) = X25519HkdfSha256::gen_keypair();
        assert_eq!(open(&stranger, &encapsulated, &ciphertext, &aad), None);
        assert_eq!(binding("org\0x", "p", "r", "q"), None);
        assert_eq!(binding("", "p", "r", "q"), None);
        assert!(seal(&[0; 31], &aad, b"x").is_none());
    }

    #[test]
    fn the_shared_vector_uses_this_binding() {
        let vector: serde_json::Value =
            serde_json::from_str(include_str!("../../../contracts/fixtures/sealed-input-vectors.json")).unwrap();
        let bytes = |name: &str| URL_SAFE_NO_PAD.decode(vector[name].as_str().unwrap()).unwrap();
        let text = |name: &str| vector[name].as_str().unwrap();
        let aad = binding(text("organization"), text("plugin"), text("reference"), text("request")).unwrap();
        let private = <X25519HkdfSha256 as Kem>::PrivateKey::from_bytes(&bytes("privateKey")).unwrap();
        assert_eq!(X25519HkdfSha256::sk_to_pk(&private).to_bytes().to_vec(), bytes("publicKey"));
        assert_eq!(open(&private, &bytes("encapsulated"), &bytes("ciphertext"), &aad), Some(bytes("plaintext")));
        // A fresh seal to the vector's key opens the same way.
        let (encapsulated, ciphertext) = seal(&bytes("publicKey"), &aad, &bytes("plaintext")).unwrap();
        assert_eq!(open(&private, &encapsulated, &ciphertext, &aad), Some(bytes("plaintext")));
    }
}

