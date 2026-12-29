//! Answers that the Gateway holds whole until the client has them. Their number is limited, and a client that takes
//! nothing does not keep one for long.
use super::*;
use axum::{body::{HttpBody, to_bytes}, middleware::Next};
use std::path::Path;

/// A smaller answer goes out as it is, without a slot of its own.
const SMALL: u64 = 4 * 1024;
/// Requests to the platform itself with their answers for one member, such as lists and settings. Most answers are below
/// 300 KiB, and none is above 4 MiB. A browser has one connection for all its pages, with at most 16 requests at once.
/// On a slow line it keeps them for a while, so another browser of the same member has as many. Exports have limits of
/// their own.
pub(crate) const HELD: Limits = Limits { all: 96, organization: 96, account: 32, device: 16 };
/// How long a client can take for such an answer in all.
const TIME: Duration = Duration::from_secs(120);
/// All files of the Shell, and one module, are not larger than this.
const FILES: u64 = 4 * 1024 * 1024;

/// Marks an answer whose bytes are the same for all clients, so that it goes out without a copy, or a slot, for each.
#[derive(Clone)]
pub(crate) struct Shared;

/// Around every request to the platform itself. Applications and exports stream, with slots of their own.
pub(crate) async fn bounded(State(app): State<Arc<App>>, request: Request, next: Next) -> Response {
    // Signing in and out needs no slot. Its answers are small.
    let path = request.uri().path();
    let member = path.starts_with("/api/") && !path.starts_with("/api/v1/auth/");
    let secret = member.then(|| places::secret(request.headers())).flatten();
    let refusal = (request.version() < axum::http::Version::HTTP_2).then(|| request.extensions().get().cloned()).flatten();
    let browser = secret.as_deref().map(places::id);
    let account = || secret.as_deref().and_then(|secret| app.places.account(secret));
    let refused = || (UNAVAILABLE, [(header::CACHE_CONTROL, "no-store")]).into_response();
    let mut held = Vec::new();
    if let Some(account) = account() {
        let Ok(slots) = app.held.wait(browser, account, "").await else { return refused() };
        held = slots;
    }
    let (mut parts, body) = next.run(request).await.into_parts();
    let Some(size) = body.size_hint().exact().filter(|size| *size > SMALL) else { return Response::from_parts(parts, body) };
    let shared = parts.extensions.remove::<Shared>().is_some();
    if shared {
        held.clear();
    } else if member && held.is_empty() {
        // The first request of a session is what makes its account known.
        let Ok(slots) = app.held.wait(browser, account().unwrap_or_default(), "").await else { return refused() };
        held = slots;
    }
    let Ok(data) = to_bytes(body, usize::MAX).await else { return refused() };
    parts.headers.insert(header::CONTENT_LENGTH, size.into());
    let now = Instant::now();
    let until = now + if shared { app.pace.held } else { TIME };
    Response::from_parts(parts, stream_body(Transfer { authority: Authority::Held { until, shared },
        binding: Value::Null, upstream: axum::http::Response::new("").into(), confirmed: Confirmation::new(now), buffered: data,
        refusal, slots: held }))
}

/// The files of the Shell, read once when the Gateway starts. An update of the Shell comes with a new container.
#[derive(Default)]
pub(crate) struct Pages(BTreeMap<String, (&'static str, Bytes)>);

impl Pages {
    /// Only files that the Shell can ask for. More than FILES of them together would not be a Shell.
    pub(crate) fn load(root: &Path) -> io::Result<Self> {
        let (mut pages, mut left) = (BTreeMap::new(), FILES);
        let mut add = |path: String, mime| -> io::Result<()> {
            use io::Read;
            let mut data = Vec::new();
            fs::File::open(root.join(&path[1..]))?.take(left + 1).read_to_end(&mut data)?;
            left = left.checked_sub(data.len() as u64).ok_or_else(|| io::Error::other("the files of the Shell are too large"))?;
            pages.insert(path, (mime, data.into()));
            Ok(())
        };
        add("/index.html".into(), "text/html; charset=utf-8")?;
        for entry in fs::read_dir(root.join("assets"))? {
            let entry = entry?;
            let Ok(name) = entry.file_name().into_string() else { continue };
            if !entry.file_type()?.is_file() || name.len() > 128
                || !name.bytes().all(|byte| byte.is_ascii_alphanumeric() || b"._-".contains(&byte)) { continue; }
            let mime = match name.rsplit_once('.').map(|(_, extension)| extension) {
                Some("js") => "text/javascript; charset=utf-8",
                Some("css") => "text/css; charset=utf-8",
                Some("png") => "image/png",
                _ => continue,
            };
            add(format!("/assets/{name}"), mime)?;
        }
        Ok(Self(pages))
    }

    /// The type and the bytes that every client gets.
    pub(crate) fn get(&self, path: &str) -> Option<(&'static str, Bytes)> { self.0.get(path).cloned() }
}

struct Module(Arc<Vec<u8>>);

impl AsRef<[u8]> for Module {
    fn as_ref(&self) -> &[u8] { &self.0 }
}

/// Modules that some client is loading now, by their digest. They have one copy, however many clients there are.
#[derive(Default)]
pub(crate) struct Modules(tokio::sync::Mutex<BTreeMap<String, Weak<Vec<u8>>>>);

impl Modules {
    /// The module with the SHA-256 digest HASH from the folder ROOT. One is read at a time.
    pub(crate) async fn get(&self, root: &Path, hash: &str) -> Result<Bytes> {
        use tokio::io::AsyncReadExt;
        let mut modules = self.0.lock().await;
        if let Some(module) = modules.get(hash).and_then(Weak::upgrade) { return Ok(Bytes::from_owner(Module(module))); }
        let path = root.join(hash);
        let metadata = tokio::fs::symlink_metadata(&path).await.map_err(|_| StatusCode::NOT_FOUND)?;
        if !metadata.is_file() || metadata.len() > FILES { return Err(StatusCode::NOT_FOUND); }
        let file = tokio::fs::File::open(path).await.map_err(|_| StatusCode::NOT_FOUND)?;
        let mut bytes = Vec::with_capacity(metadata.len() as usize);
        file.take(FILES + 1).read_to_end(&mut bytes).await.map_err(|_| UNAVAILABLE)?;
        let observed: String = digest(&SHA256, &bytes).as_ref().iter().map(|byte| format!("{byte:02x}")).collect();
        if observed != hash { return Err(UNAVAILABLE); }
        let module = Arc::new(bytes);
        modules.retain(|_, module| module.strong_count() > 0);
        modules.insert(hash.to_owned(), Arc::downgrade(&module));
        Ok(Bytes::from_owner(Module(module)))
    }
}
