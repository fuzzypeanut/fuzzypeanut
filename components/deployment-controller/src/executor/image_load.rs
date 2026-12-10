//! Loads a verified workload image from the package store into the Docker Engine (PRD 0031 owner decision Q5).
//!
//! The controller streams an OCI image layout of exactly the approved blobs to `POST /images/load`. The layout's
//! single descriptor names the image `repository:fp-<12 hex>`, so the engine records `repository@<top digest>` among
//! its repository digests. The caller then inspects the image and applies the usual approval check; nothing here is
//! trusted on its own. The engine verifies every blob against its digest while importing it.

use super::Result;
use crate::Workload;
use futures_util::stream;
use reqwest::{Body, Client, redirect::Policy};
use ring::digest::{SHA256, digest};
use serde_json::{Value, json};
use std::{
    collections::BTreeSet,
    fs,
    io::{self, BufWriter, Read, Write},
    path::{Path, PathBuf},
    time::Duration,
};
use tokio::sync::mpsc;

const INDEX: &str = "application/vnd.oci.image.index.v1+json";
const IMAGE: &str = "application/vnd.oci.image.manifest.v1+json";
const DOCKER_IMAGE: &str = "application/vnd.docker.distribution.manifest.v2+json";
const MAX_DOCUMENT: u64 = 4 * 1024 * 1024;

fn hex_digest(value: &str) -> Result<&str> {
    value
        .strip_prefix("sha256:")
        .filter(|hex| {
            hex.len() == 64
                && hex
                    .bytes()
                    .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
        })
        .ok_or("ADAPTER_IMAGE_UNAVAILABLE")
}

fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

/// A stored blob's path, which must be a regular file.
fn blob(store: &Path, digest: &str) -> Result<PathBuf> {
    let path = store.join(hex_digest(digest)?);
    if !fs::symlink_metadata(&path).is_ok_and(|entry| entry.is_file()) {
        return Err("ADAPTER_IMAGE_UNAVAILABLE");
    }
    Ok(path)
}

/// A stored JSON document whose bytes match its digest.
fn document(store: &Path, digest: &str) -> Result<(Vec<u8>, Value)> {
    let mut bytes = Vec::new();
    fs::File::open(blob(store, digest)?)
        .and_then(|file| file.take(MAX_DOCUMENT + 1).read_to_end(&mut bytes))
        .map_err(|_| "ADAPTER_IMAGE_UNAVAILABLE")?;
    if bytes.len() as u64 > MAX_DOCUMENT || hex(digest_of(&bytes).as_ref()) != hex_digest(digest)? {
        return Err("ADAPTER_IMAGE_UNAVAILABLE");
    }
    let value = serde_json::from_slice(&bytes).map_err(|_| "ADAPTER_IMAGE_UNAVAILABLE")?;
    Ok((bytes, value))
}

fn digest_of(bytes: &[u8]) -> ring::digest::Digest {
    digest(&SHA256, bytes)
}

/// The layout of one approved image: its `index.json` and the blobs it needs, in write order.
pub(super) struct Layout {
    index: Vec<u8>,
    blobs: Vec<(String, PathBuf)>,
}

impl Layout {
    /// Collects the approved image's top document, the platform manifest it selects, its configuration and layers.
    pub(super) fn new(store: &Path, workload: &Workload, architecture: &str) -> Result<Self> {
        let reference = workload.engine_image();
        let (repository, top) = reference
            .rsplit_once('@')
            .ok_or("ADAPTER_IMAGE_UNAVAILABLE")?;
        let (top_bytes, top_document) = document(store, top)?;
        let media_type = top_document["mediaType"]
            .as_str()
            .ok_or("ADAPTER_IMAGE_UNAVAILABLE")?
            .to_owned();
        let mut needed = vec![top.to_owned()];
        let manifest = if media_type == INDEX {
            let approved = workload.platform_digest();
            let mut matching = top_document["manifests"]
                .as_array()
                .into_iter()
                .flatten()
                .filter(|child| {
                    child["platform"]["os"] == "linux"
                        && child["platform"]["architecture"] == architecture
                });
            match (matching.next(), matching.next()) {
                (Some(child), None) if child["digest"] == approved => {}
                _ => return Err("ADAPTER_IMAGE_UNAVAILABLE"),
            }
            needed.push(approved.to_owned());
            document(store, approved)?.1
        } else if workload.index.is_none() {
            top_document
        } else {
            return Err("ADAPTER_IMAGE_UNAVAILABLE");
        };
        if !matches!(manifest["mediaType"].as_str(), Some(IMAGE | DOCKER_IMAGE)) {
            return Err("ADAPTER_IMAGE_UNAVAILABLE");
        }
        for descriptor in std::iter::once(&manifest["config"])
            .chain(manifest["layers"].as_array().into_iter().flatten())
        {
            needed.push(
                descriptor["digest"]
                    .as_str()
                    .ok_or("ADAPTER_IMAGE_UNAVAILABLE")?
                    .to_owned(),
            );
        }
        let mut seen = BTreeSet::new();
        let mut blobs = Vec::new();
        for digest in needed {
            if seen.insert(digest.clone()) {
                blobs.push((hex_digest(&digest)?.to_owned(), blob(store, &digest)?));
            }
        }
        let tag = format!("fp-{}", &hex_digest(top)?[..12]);
        let index = json!({"schemaVersion":2,"mediaType":INDEX,"manifests":[{
            "mediaType":media_type,"digest":top,"size":top_bytes.len(),
            "annotations":{"io.containerd.image.name":format!("{repository}:{tag}"),
                           "org.opencontainers.image.ref.name":tag}
        }]});
        Ok(Self {
            index: serde_json::to_vec(&index).map_err(|_| "ADAPTER_IMAGE_UNAVAILABLE")?,
            blobs,
        })
    }

    /// Writes the layout as a tar archive.
    pub(super) fn write(&self, output: impl Write) -> io::Result<()> {
        let mut archive = tar::Builder::new(output);
        let entry =
            |archive: &mut tar::Builder<_>, path: &str, size: u64, reader: &mut dyn Read| {
                let mut header = tar::Header::new_ustar();
                header.set_path(path)?;
                header.set_size(size);
                header.set_mode(0o444);
                header.set_mtime(0);
                header.set_entry_type(tar::EntryType::Regular);
                header.set_cksum();
                archive.append(&header, reader)
            };
        entry(
            &mut archive,
            "oci-layout",
            30,
            &mut &br#"{"imageLayoutVersion":"1.0.0"}"#[..],
        )?;
        entry(
            &mut archive,
            "index.json",
            self.index.len() as u64,
            &mut self.index.as_slice(),
        )?;
        for (hex, path) in &self.blobs {
            let file = fs::File::open(path)?;
            let size = file.metadata()?.len();
            // A blob that changes size while streaming fails the archive rather than truncating it.
            let mut limited = file.take(size);
            entry(
                &mut archive,
                &format!("blobs/sha256/{hex}"),
                size,
                &mut limited,
            )?;
        }
        archive.into_inner()?.flush()
    }
}

/// Sends written chunks to the request body without holding the archive in memory.
struct Channel(mpsc::Sender<io::Result<Vec<u8>>>);

impl Write for Channel {
    fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
        self.0
            .blocking_send(Ok(buf.to_vec()))
            .map_err(|_| io::Error::from(io::ErrorKind::BrokenPipe))?;
        Ok(buf.len())
    }

    fn flush(&mut self) -> io::Result<()> {
        Ok(())
    }
}

/// Streams the approved image from the package store into the engine.
pub(super) async fn load(
    socket: &str,
    store: &Path,
    workload: &Workload,
    architecture: &str,
) -> Result<()> {
    let layout = Layout::new(store, workload, architecture)?;
    let client = Client::builder()
        .no_proxy()
        .redirect(Policy::none())
        .unix_socket(socket)
        .timeout(Duration::from_secs(900))
        .build()
        .map_err(|_| "ADAPTER_CONFIGURATION")?;
    let (sender, receiver) = mpsc::channel::<io::Result<Vec<u8>>>(8);
    let writer = tokio::task::spawn_blocking(move || {
        let failure = sender.clone();
        if let Err(error) = layout.write(BufWriter::with_capacity(256 * 1024, Channel(sender))) {
            let _ = failure.blocking_send(Err(error));
            return Err("ADAPTER_IMAGE_UNAVAILABLE");
        }
        Ok(())
    });
    let body = Body::wrap_stream(stream::unfold(receiver, |mut receiver| async move {
        receiver.recv().await.map(|chunk| (chunk, receiver))
    }));
    let response = client
        .post("http://localhost/images/load")
        .query(&[("quiet", "1")])
        .header("content-type", "application/x-tar")
        .body(body)
        .send()
        .await;
    let written = writer.await.map_err(|_| "ADAPTER_IMAGE_UNAVAILABLE")?;
    let mut response = response.map_err(|_| "ADAPTER_IMAGE_UNAVAILABLE")?;
    if !response.status().is_success() {
        return Err("ADAPTER_IMAGE_UNAVAILABLE");
    }
    written?;
    // The engine reports import failures inside a successful response's message stream.
    let mut messages = Vec::new();
    while let Some(chunk) = response
        .chunk()
        .await
        .map_err(|_| "ADAPTER_IMAGE_UNAVAILABLE")?
    {
        if messages.len() + chunk.len() > 1024 * 1024 {
            return Err("ADAPTER_RESPONSE_INVALID");
        }
        messages.extend_from_slice(&chunk);
    }
    let failed = serde_json::Deserializer::from_slice(&messages)
        .into_iter::<Value>()
        .any(|message| {
            message.map_or(true, |message| {
                !message["error"].is_null() || !message["errorDetail"].is_null()
            })
        });
    if failed {
        return Err("ADAPTER_IMAGE_UNAVAILABLE");
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    struct Store(PathBuf);

    impl Store {
        fn new(name: &str) -> Self {
            let path =
                std::env::temp_dir().join(format!("fp-image-load-{name}-{}", std::process::id()));
            let _ = fs::remove_dir_all(&path);
            fs::create_dir_all(&path).unwrap();
            Self(path)
        }

        fn put(&self, bytes: &[u8]) -> (String, usize) {
            let hex = hex(digest_of(bytes).as_ref());
            fs::write(self.0.join(&hex), bytes).unwrap();
            (format!("sha256:{hex}"), bytes.len())
        }
    }

    impl Drop for Store {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    fn workload(image: String, index: Option<String>) -> Workload {
        Workload {
            namespace: "fuzzypeanut".into(),
            name: "fp-a".into(),
            image,
            cpu_millis: 100,
            memory_mib: 64,
            connected: None,
            index,
        }
    }

    fn entries(archive: &[u8]) -> Vec<(String, Vec<u8>)> {
        tar::Archive::new(archive)
            .entries()
            .unwrap()
            .map(|entry| {
                let mut entry = entry.unwrap();
                let path = entry.path().unwrap().to_string_lossy().into_owned();
                let mut bytes = Vec::new();
                entry.read_to_end(&mut bytes).unwrap();
                (path, bytes)
            })
            .collect()
    }

    #[test]
    fn layout_holds_exactly_the_approved_platform_blobs_under_their_digests() {
        let store = Store::new("index");
        let (layer, layer_size) = store.put(b"layer bytes");
        let (config, config_size) = store.put(br#"{"os":"linux","architecture":"amd64"}"#);
        let manifest = json!({"schemaVersion":2,"mediaType":IMAGE,
            "config":{"mediaType":"application/vnd.oci.image.config.v1+json","digest":config,"size":config_size},
            "layers":[{"mediaType":"application/vnd.oci.image.layer.v1.tar","digest":layer,"size":layer_size}]});
        let (manifest, manifest_size) = store.put(manifest.to_string().as_bytes());
        // The other platform's manifest is not in the store and must not be needed.
        let other = format!("sha256:{}", "e".repeat(64));
        let index = json!({"schemaVersion":2,"mediaType":INDEX,"manifests":[
            {"mediaType":IMAGE,"digest":manifest,"size":manifest_size,"platform":{"os":"linux","architecture":"amd64"}},
            {"mediaType":IMAGE,"digest":other,"size":1,"platform":{"os":"linux","architecture":"arm64"}}]});
        let index_bytes = index.to_string().into_bytes();
        let (index_digest, index_size) = store.put(&index_bytes);
        let workload = workload(
            format!("registry.example/acme/app@{manifest}"),
            Some(index_digest.clone()),
        );
        let layout = Layout::new(&store.0, &workload, "amd64").unwrap();
        let mut archive = Vec::new();
        layout.write(&mut archive).unwrap();
        let entries = entries(&archive);
        let names: Vec<_> = entries.iter().map(|(name, _)| name.as_str()).collect();
        let blob_name = |digest: &str| format!("blobs/sha256/{}", &digest[7..]);
        assert_eq!(
            names,
            [
                "oci-layout",
                "index.json",
                &blob_name(&index_digest),
                &blob_name(&manifest),
                &blob_name(&config),
                &blob_name(&layer)
            ]
        );
        assert_eq!(
            serde_json::from_slice::<Value>(&entries[0].1).unwrap(),
            json!({"imageLayoutVersion":"1.0.0"})
        );
        let tag = format!("fp-{}", &index_digest[7..19]);
        assert_eq!(
            serde_json::from_slice::<Value>(&entries[1].1).unwrap(),
            json!({"schemaVersion":2,"mediaType":INDEX,
            "manifests":[{"mediaType":INDEX,"digest":index_digest,"size":index_size,"annotations":{
                "io.containerd.image.name":format!("registry.example/acme/app:{tag}"),
                "org.opencontainers.image.ref.name":tag}}]})
        );
        assert_eq!(entries[2].1, index_bytes);
        assert_eq!(entries[5].1, b"layer bytes");
        // Another platform, or a manifest the index does not select, is refused.
        assert!(Layout::new(&store.0, &workload, "arm64").is_err());
        let wrong = super::tests::workload(
            format!("registry.example/acme/app@{other}"),
            Some(index_digest),
        );
        assert!(Layout::new(&store.0, &wrong, "amd64").is_err());
    }

    #[test]
    fn single_manifest_images_load_without_an_index_and_missing_or_altered_blobs_fail() {
        let store = Store::new("single");
        let (config, size) = store.put(b"{}");
        let manifest = json!({"schemaVersion":2,"mediaType":DOCKER_IMAGE,
            "config":{"mediaType":"application/vnd.docker.container.image.v1+json","digest":config,"size":size},
            "layers":[{"mediaType":"application/vnd.docker.image.rootfs.diff.tar.gzip",
                "digest":format!("sha256:{}", "a".repeat(64)),"size":1}]});
        let (manifest, _) = store.put(manifest.to_string().as_bytes());
        let workload = workload(format!("registry.example/acme/app@{manifest}"), None);
        assert_eq!(
            Layout::new(&store.0, &workload, "amd64").err(),
            Some("ADAPTER_IMAGE_UNAVAILABLE"),
            "missing layer"
        );
        fs::write(store.0.join("a".repeat(64)), b"x").unwrap();
        let layout = Layout::new(&store.0, &workload, "amd64").unwrap();
        assert_eq!(layout.blobs.len(), 3);
        fs::write(store.0.join(&manifest[7..]), b"{}").unwrap();
        assert_eq!(
            Layout::new(&store.0, &workload, "amd64").err(),
            Some("ADAPTER_IMAGE_UNAVAILABLE"),
            "altered manifest"
        );
    }
}
