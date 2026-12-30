//! Starts the workload of an active installation again when it is missing. The install queue leaves active installations
//! alone, so nothing else would.
use crate::{executor, handoff};
use std::{collections::HashMap, io::{Read, Write}, os::{linux::net::SocketAddrExt, unix::net::{SocketAddr, UnixListener, UnixStream}},
    sync::Arc, time::{Duration, Instant}};
use tokio::{io::{AsyncReadExt, AsyncWriteExt}, sync::RwLock};

/// An abstract socket, which only processes in the controller's own container can reach.
const SOCKET: &str = "fp-deployment-controller/repairs";
const INTERVAL: Duration = Duration::from_secs(10);
/// After the controller starts, an installer that started it takes its hold and starts the applications itself.
const FIRST: Duration = Duration::from_secs(60);
const LONGEST: Duration = Duration::from_secs(600);
/// An installation that ran this long after its last pause starts anew with short pauses.
const STEADY: Duration = Duration::from_secs(300);
/// No hold lasts longer, whatever became of the command that took it.
const LONGEST_HOLD: Duration = Duration::from_secs(3 * 3600);

/// The pause after attempt number `tries`: 10, 20, 40 seconds and so on, up to ten minutes.
fn pause(tries: u32) -> Duration {
    Duration::from_secs(5 << tries.min(7)).min(LONGEST)
}

struct Attempts {
    tries: u32,
    next: Instant,
    missing: bool,
    failure: Option<&'static str>,
}

impl Attempts {
    fn new(now: Instant) -> Self {
        Self { tries: 0, next: now, missing: false, failure: None }
    }

    /// Records whether the workload is missing. True if that changed.
    fn found(&mut self, missing: bool) -> bool {
        std::mem::replace(&mut self.missing, missing) != missing
    }

    /// Records an attempt that ended at `now`. Returns the pause that follows, if the outcome is a new one. An engine or a
    /// Registry that did not answer in time says nothing about the application, so its pauses do not grow for that. They do
    /// if the attempt `took` as long as the engine may work on a change, because the others wait for it each time.
    fn tried(&mut self, now: Instant, took: Duration, failure: Option<&'static str>) -> Option<Duration> {
        let silent = matches!(failure, Some("ADAPTER_UNAVAILABLE" | "HANDOFF_UNAVAILABLE"));
        let pause = if silent && took < executor::CHANGE_LIMIT {
            INTERVAL
        } else {
            self.tries = self.tries.saturating_add(1);
            pause(self.tries)
        };
        self.next = now + pause;
        let changed = self.failure != failure;
        self.failure = failure;
        changed.then_some(pause)
    }

    fn steady(&self, now: Instant) -> bool {
        !self.missing && now >= self.next + STEADY
    }
}

pub struct Repairs {
    target: String,
    organization: String,
    due: Instant,
    /// Each hold reads; an attempt writes.
    holds: Arc<RwLock<()>>,
    /// By fence. An installation whose workloads never went missing has no entry.
    attempts: HashMap<String, Attempts>,
    /// By fence, why the last look did not tell whether the workload is there.
    unseen: HashMap<String, &'static str>,
    failure: Option<&'static str>,
}

impl Repairs {
    /// None if another controller in this container already does it.
    pub fn new(target: &str, organization: &str) -> Option<Self> {
        let holds = Arc::new(RwLock::new(()));
        let listener = SocketAddr::from_abstract_name(SOCKET).and_then(|address| UnixListener::bind_addr(&address))
            .and_then(|listener| { listener.set_nonblocking(true)?; tokio::net::UnixListener::from_std(listener) });
        let Ok(listener) = listener else {
            eprintln!("REPAIR_UNAVAILABLE: missing workloads of active installations are not started again");
            return None;
        };
        tokio::spawn(answer(listener, holds.clone()));
        Some(Self::with(target, organization, holds))
    }

    fn with(target: &str, organization: &str, holds: Arc<RwLock<()>>) -> Self {
        Self { target: target.into(), organization: organization.into(), due: Instant::now() + FIRST, holds,
            attempts: HashMap::new(), unseen: HashMap::new(), failure: None }
    }

    pub async fn pass(&mut self) {
        if Instant::now() < self.due { return; }
        let result = self.check().await;
        self.due = Instant::now() + INTERVAL;
        if self.failure != result.err() {
            self.failure = result.err();
            if let Some(error) = self.failure { eprintln!("{error} looking for missing workloads of active installations"); }
        }
    }

    async fn check(&mut self) -> Result<(), &'static str> {
        let installs = handoff::active_installations(&self.organization, &self.target).await?;
        let (target, organization) = (self.target.clone(), self.organization.clone());
        self.look_after(installs,
            async |install| executor::missing(&target, &organization, &install.request_id, &install.fence, &install.services).await,
            async |install| executor::restart(&target, &organization, &install.request_id, &install.fence).await).await;
        Ok(())
    }

    /// An error at one installation says nothing about the others, so it never ends the pass.
    async fn look_after(&mut self, installs: Vec<handoff::ActiveInstall>,
        missing: impl AsyncFn(&handoff::ActiveInstall) -> Result<bool, &'static str>,
        restart: impl AsyncFn(&handoff::ActiveInstall) -> Result<(), &'static str>)
    {
        self.attempts.retain(|fence, _| installs.iter().any(|install| install.fence == *fence));
        self.unseen.retain(|fence, _| installs.iter().any(|install| install.fence == *fence));
        for install in &installs {
            let (request, fence, plugin) = (install.request_id.as_str(), install.fence.as_str(), &install.plugin_id);
            let missing = match missing(install).await {
                Ok(missing) => missing,
                Err(error) => {
                    if self.unseen.insert(fence.to_owned(), error) != Some(error) {
                        eprintln!("{error} looking for the workload of {plugin} ({request})");
                    }
                    continue;
                }
            };
            self.unseen.remove(fence);
            if !missing && !self.attempts.contains_key(fence) { continue; }
            // A command holds the repairs: what is missing may be so on purpose, and it says nothing about the workload.
            let Ok(_attempt) = self.holds.try_write() else { return };
            let attempts = self.attempts.entry(fence.to_owned()).or_insert_with(|| Attempts::new(Instant::now()));
            if attempts.found(missing) {
                eprintln!("{plugin} ({request}) is active and its workload {}", if missing { "is missing" } else { "is there again" });
            }
            if !missing {
                if attempts.steady(Instant::now()) { self.attempts.remove(fence); }
                continue;
            }
            if Instant::now() < attempts.next { continue; }
            let began = Instant::now();
            let failure = match restart(install).await {
                Ok(()) => None,
                // The Pods of the removed workload are still ending; nothing was tried.
                Err("ADAPTER_WORKLOAD_DELETING") => continue,
                Err(error) => Some(error),
            };
            if let (Some(pause), Some(error)) = (attempts.tried(Instant::now(), began.elapsed(), failure), failure) {
                eprintln!("{error} starting {plugin} ({request}) again; next attempt in {} seconds", pause.as_secs());
            }
        }
    }
}

/// Grants every hold that asks, once no attempt is under way, until its connection ends.
async fn answer(listener: tokio::net::UnixListener, holds: Arc<RwLock<()>>) {
    loop {
        let Ok((mut stream, _)) = listener.accept().await else {
            tokio::time::sleep(Duration::from_secs(1)).await;
            continue;
        };
        let holds = holds.clone();
        tokio::spawn(async move {
            let _hold = holds.read_owned().await;
            if stream.write_all(b"held\n").await.is_ok() {
                let _ = tokio::time::timeout(LONGEST_HOLD, stream.read(&mut [0; 1])).await;
            }
        });
    }
}

/// `hold-repairs`: keeps the controller that runs in this container from starting anything again, from the line `held`
/// until standard input ends.
pub fn hold() -> Result<(), &'static str> {
    let mut stream = SocketAddr::from_abstract_name(SOCKET).and_then(|address| UnixStream::connect_addr(&address))
        .map_err(|_| "REPAIR_UNAVAILABLE")?;
    let mut line = [0; 5];
    stream.read_exact(&mut line).map_err(|_| "REPAIR_UNAVAILABLE")?;
    std::io::stdout().write_all(&line).map_err(|_| "REPAIR_UNAVAILABLE")?;
    std::io::copy(&mut std::io::stdin(), &mut std::io::sink()).map_err(|_| "REPAIR_UNAVAILABLE")?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::{Attempts, LONGEST, Repairs, STEADY, pause};
    use crate::{executor, handoff::ActiveInstall};
    use std::{cell::RefCell, sync::Arc, time::{Duration, Instant}};

    #[tokio::test]
    async fn an_error_at_one_installation_does_not_keep_the_others_from_being_repaired() {
        let installs = || ["unseen", "failing", "missing"].map(|name| ActiveInstall { request_id: name.into(),
            fence: name.into(), plugin_id: name.into(), services: vec!["api".into()] }).into();
        let mut repairs = Repairs::with("compose", "organization", Arc::default());
        let started = RefCell::new(Vec::new());
        for _ in 0..2 {
            repairs.look_after(installs(),
                async |install| if install.fence == "unseen" { Err("ADAPTER_UNAVAILABLE") } else { Ok(true) },
                async |install| {
                    started.borrow_mut().push(install.fence.clone());
                    if install.fence == "failing" { Err("ADAPTER_START_FAILED") } else { Ok(()) }
                }).await;
        }
        // In the second pass both wait for the end of their pause.
        assert_eq!(*started.borrow(), ["failing", "missing"]);
        assert_eq!(repairs.unseen.get("unseen"), Some(&"ADAPTER_UNAVAILABLE"));
        assert!(!repairs.attempts.contains_key("unseen"));
        repairs.look_after(installs(), async |_| Ok(false), async |_| Ok(())).await;
        assert!(repairs.unseen.is_empty());
    }

    #[test]
    fn the_pause_between_attempts_grows_to_ten_minutes() {
        assert_eq!([1, 2, 3, 6, 7, 8, u32::MAX].map(|tries| pause(tries).as_secs()), [10, 20, 40, 320, 600, 600, 600]);
    }

    #[test]
    fn an_application_that_ends_at_once_is_tried_less_and_less_often() {
        let start = Instant::now();
        let (mut attempts, mut now, mut tries) = (Attempts::new(start), start, 0);
        // It is there right after each start and gone at the next look, for one hour.
        while now < start + Duration::from_secs(3600) {
            assert!(attempts.found(true));
            if now >= attempts.next {
                attempts.tried(now, Duration::ZERO, None);
                tries += 1;
            }
            assert!(attempts.found(false) && !attempts.steady(now));
            now += Duration::from_secs(10);
        }
        assert!(tries <= 12, "{tries} attempts in an hour");
        assert!(attempts.next <= now + LONGEST);
        assert!(attempts.steady(attempts.next + STEADY));
    }

    #[test]
    fn a_failure_is_reported_once_until_it_changes() {
        let (now, brief) = (Instant::now(), Duration::from_secs(3));
        let mut attempts = Attempts::new(now);
        assert_eq!(attempts.tried(now, brief, Some("ADAPTER_START_FAILED")), Some(Duration::from_secs(10)));
        assert_eq!(attempts.tried(now, brief, Some("ADAPTER_START_FAILED")), None);
        // Silence is reported as well, and does not make the pauses longer.
        assert_eq!(attempts.tried(now, brief, Some("ADAPTER_UNAVAILABLE")), Some(Duration::from_secs(10)));
        assert_eq!(attempts.tried(now, brief, Some("ADAPTER_CREATE_FAILED")), Some(Duration::from_secs(40)));
        // Except after a change that the engine did not finish within its limit.
        attempts.tried(now, executor::CHANGE_LIMIT, Some("ADAPTER_UNAVAILABLE"));
        assert_eq!(attempts.next, now + Duration::from_secs(80));
        assert!(attempts.found(true) && !attempts.found(true));
    }
}
