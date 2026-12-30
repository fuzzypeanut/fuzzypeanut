//! The signed HTTPS channel over which the serving Registry delivers what it recorded for another platform service.
use jsonwebtoken::{Algorithm, EncodingKey, Header, encode};
use reqwest::{Certificate, Client, StatusCode, Url, header};
use ring::rand::{SecureRandom, SystemRandom};
use serde_json::{Map, Value, json};
use std::{
    env, fs,
    time::{Duration, SystemTime, UNIX_EPOCH},
};

pub struct Channel {
    client: Client,
    url: Url,
    audience: &'static str,
    pub issuer: String,
    key: EncodingKey,
}

impl Channel {
    /// Reads <PREFIX>_ORIGIN, _CA_FILE, _ISSUER and _KEY_FILE (Ed25519 PKCS#8 PEM). None of them set means no channel;
    /// some of them, or an unusable one, is the error CODE.
    pub fn from_env(prefix: &str, path: &str, audience: &'static str, code: &'static str)
        -> Result<Option<Self>, &'static str>
    {
        let values = ["ORIGIN", "CA_FILE", "ISSUER", "KEY_FILE"].map(|name| env::var(format!("{prefix}_{name}")).ok());
        if values.iter().all(Option::is_none) {
            return Ok(None);
        }
        let [Some(origin), Some(ca), Some(issuer), Some(key)] = values else { return Err(code) };
        crate::catalog::id(&issuer).map_err(|_| code)?;
        let ca = Certificate::from_pem(&fs::read(ca).map_err(|_| code)?).map_err(|_| code)?;
        let client = Client::builder()
            .tls_built_in_root_certs(false)
            .add_root_certificate(ca)
            .https_only(true)
            .no_proxy()
            .redirect(reqwest::redirect::Policy::none())
            .timeout(Duration::from_secs(5))
            .build()
            .map_err(|_| code)?;
        let url = Url::parse(&origin).and_then(|url| url.join(path)).map_err(|_| code)?;
        let key = EncodingKey::from_ed_pem(&fs::read(key).map_err(|_| code)?).map_err(|_| code)?;
        Ok(Some(Self { client, url, audience, issuer, key }))
    }

    /// Posts the JSON BODY with a fresh five-second proof that carries CLAIMS. None: no answer.
    pub async fn post(&self, claims: Value, body: Vec<u8>) -> Option<StatusCode> {
        let now = SystemTime::now().duration_since(UNIX_EPOCH).ok()?.as_secs();
        let mut nonce = [0u8; 16];
        SystemRandom::new().fill(&mut nonce).ok()?;
        let jti: String = nonce.iter().map(|byte| format!("{byte:02x}")).collect();
        let mut all: Map<String, Value> = claims.as_object()?.clone();
        for (name, value) in [("iss", json!(self.issuer)), ("aud", json!(self.audience)), ("iat", json!(now)),
            ("nbf", json!(now)), ("exp", json!(now + 5)), ("jti", json!(jti))] {
            all.insert(name.into(), value);
        }
        let mut jwt = Header::new(Algorithm::EdDSA);
        jwt.kid = Some("default".into());
        let proof = encode(&jwt, &all, &self.key).ok()?;
        let answer = self.client.post(self.url.clone()).bearer_auth(proof)
            .header(header::CONTENT_TYPE, "application/json").body(body).send().await.ok()?;
        Some(answer.status())
    }
}
