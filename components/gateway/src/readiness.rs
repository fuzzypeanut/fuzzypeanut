//! Whether an application's workload still answers with its own identity.
//!
//! Every request, every open transfer and every page's question for the catalog needs this, and each check stores a
//! one-time proof in Identity's database. Readiness is nobody's right, so all of them share one check of the same
//! workload, for at most [`KEPT`] after that check began. Sessions, permissions and routes are never shared.
use super::*;

/// How old, from its beginning, a shared check may be when a request starts to use it.
const KEPT: Duration = Duration::from_secs(1);
/// Workloads with a shared check. A check of any other workload is made for its own request only.
const WORKLOADS: usize = 256;

/// Everything that decides who answers. A replaced workload or another address is another subject.
#[derive(Clone, PartialEq, Eq, PartialOrd, Ord)]
pub(crate) struct Subject {
    identity: String,
    origin: String,
    candidate: String,
    image: String,
}

impl Subject {
    pub(crate) fn new(identity: &str, workload: &Workload) -> Self {
        Self { identity: identity.into(), origin: workload.peer.origin.to_string(), candidate: workload.candidate.clone(),
            image: workload.image.clone() }
    }
}

struct Check {
    started: Instant,
    outcome: watch::Receiver<Option<Result<()>>>,
}

impl Check {
    /// A failure is for those who already wait for it, never for a later request.
    fn usable(&self, now: Instant) -> bool {
        let outcome = *self.outcome.borrow();
        now.duration_since(self.started) <= KEPT && match outcome {
            Some(result) => result.is_ok(),
            None => self.outcome.has_changed().is_ok(),
        }
    }
}

#[derive(Default)]
pub(crate) struct Checks(Mutex<BTreeMap<Subject, Check>>);

impl Checks {
    /// Waits for a check of SUBJECT that began at most KEPT ago, or for a new one, and returns when it began. CHECK runs
    /// as a task of its own with its own limit, so a request that ends does not take the answer from the others.
    pub(crate) async fn ready<F>(&self, subject: Subject, check: impl FnOnce() -> F) -> Result<Instant>
    where F: Future<Output = Result<()>> + Send + 'static
    {
        let (started, mut outcome) = {
            let mut checks = self.0.lock().map_err(|_| UNAVAILABLE)?;
            let now = Instant::now();
            checks.retain(|_, check| check.usable(now));
            if let Some(check) = checks.get(&subject) {
                (check.started, check.outcome.clone())
            } else {
                let (sender, outcome) = watch::channel(None);
                let check = check();
                tokio::spawn(async move {
                    let result = timeout(CHECK_TIMEOUT, check).await.unwrap_or(Err(UNAVAILABLE));
                    sender.send_replace(Some(result));
                });
                if checks.len() < WORKLOADS { checks.insert(subject, Check { started: now, outcome: outcome.clone() }); }
                (now, outcome)
            }
        };
        let result = *outcome.wait_for(Option::is_some).await.map_err(|_| UNAVAILABLE)?;
        result.unwrap_or(Err(UNAVAILABLE)).map(|()| started)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicUsize, Ordering::SeqCst};

    fn subject(name: &str) -> Subject {
        Subject { identity: "one".into(), origin: "https://one:8443/".into(), candidate: name.into(), image: "one".into() }
    }

    /// A check that takes TIME and counts itself in MADE.
    fn check(made: &Arc<AtomicUsize>, time: u64, result: Result<()>) -> impl FnOnce() -> std::pin::Pin<Box<dyn Future<Output = Result<()>> + Send>> + use<> {
        let made = made.clone();
        move || Box::pin(async move {
            made.fetch_add(1, SeqCst);
            tokio::time::sleep(Duration::from_millis(time)).await;
            result
        })
    }

    #[tokio::test(start_paused = true)]
    async fn many_requests_share_one_check_for_a_second_from_its_beginning() {
        let (checks, made) = (Checks::default(), Arc::new(AtomicUsize::new(0)));
        let start = Instant::now();
        let all = futures_util::future::join_all((0..100).map(|_| checks.ready(subject("a"), check(&made, 400, Ok(()))))).await;
        assert!(all.iter().all(|ready| *ready == Ok(start)));
        tokio::time::sleep(Duration::from_millis(590)).await;
        assert_eq!((checks.ready(subject("a"), check(&made, 0, Ok(()))).await, made.load(SeqCst)), (Ok(start), 1));
        tokio::time::sleep(Duration::from_millis(20)).await;
        assert!(checks.ready(subject("a"), check(&made, 0, Ok(()))).await.unwrap() > start + KEPT);
        assert_eq!(made.load(SeqCst), 2);
    }

    #[tokio::test(start_paused = true)]
    async fn the_request_that_began_the_check_can_end_while_others_wait() {
        let (checks, made) = (Arc::new(Checks::default()), Arc::new(AtomicUsize::new(0)));
        let leading = tokio::spawn({ let (checks, check) = (checks.clone(), check(&made, 500, Ok(()))); async move { checks.ready(subject("a"), check).await } });
        tokio::time::sleep(Duration::from_millis(100)).await;
        let waiting = tokio::spawn({ let (checks, check) = (checks.clone(), check(&made, 500, Ok(()))); async move { checks.ready(subject("a"), check).await } });
        tokio::time::sleep(Duration::from_millis(100)).await;
        leading.abort();
        assert!(leading.await.unwrap_err().is_cancelled());
        assert!(waiting.await.unwrap().is_ok());
        assert_eq!(made.load(SeqCst), 1);
    }

    #[tokio::test(start_paused = true)]
    async fn a_failure_reaches_those_who_wait_and_is_not_kept() {
        let (checks, made) = (Checks::default(), Arc::new(AtomicUsize::new(0)));
        for refused in [DENIED, UNAVAILABLE] {
            made.store(0, SeqCst);
            let both = tokio::join!(checks.ready(subject("a"), check(&made, 100, Err(refused))),
                checks.ready(subject("a"), check(&made, 100, Ok(()))));
            assert_eq!((both, made.load(SeqCst)), ((Err(refused), Err(refused)), 1));
            assert!(checks.ready(subject("a"), check(&made, 0, Ok(()))).await.is_ok());
            assert_eq!(made.load(SeqCst), 2);
            tokio::time::sleep(KEPT * 2).await;
        }
        // A check that ends without an answer, here by a panic, is a failure too.
        let broken = checks.ready(subject("a"), || async { panic!("no answer") }).await;
        assert_eq!(broken, Err(UNAVAILABLE));
        assert!(checks.ready(subject("a"), check(&made, 0, Ok(()))).await.is_ok());
    }

    #[tokio::test(start_paused = true)]
    async fn a_running_check_is_joined_only_in_its_first_second_and_ends_after_two() {
        let (checks, made) = (Arc::new(Checks::default()), Arc::new(AtomicUsize::new(0)));
        let start = Instant::now();
        let ask = |time| { let (checks, check) = (checks.clone(), check(&made, time, Ok(()))); tokio::spawn(async move { checks.ready(subject("a"), check).await }) };
        let first = ask(10_000);
        tokio::time::sleep(Duration::from_millis(900)).await;
        let joined = ask(0);
        tokio::time::sleep(Duration::from_millis(200)).await;
        let later = ask(0).await.unwrap();
        assert_eq!((later, made.load(SeqCst)), (Ok(start + Duration::from_millis(1100)), 2));
        assert_eq!((first.await.unwrap(), joined.await.unwrap()), (Err(UNAVAILABLE), Err(UNAVAILABLE)));
        assert_eq!(start.elapsed().as_secs(), CHECK_TIMEOUT.as_secs());
    }

    #[tokio::test(start_paused = true)]
    async fn another_candidate_image_or_address_is_checked_itself_and_the_number_is_limited() {
        let (checks, made) = (Checks::default(), Arc::new(AtomicUsize::new(0)));
        let one = subject("a");
        for other in [one.clone(), Subject { identity: "two".into(), ..one.clone() }, Subject { origin: "https://one:8444/".into(), ..one.clone() },
            Subject { origin: "https://two:8443/".into(), ..one.clone() }, Subject { candidate: "b".into(), ..one.clone() },
            Subject { image: "two".into(), ..one }] {
            checks.ready(other, check(&made, 0, Ok(()))).await.unwrap();
        }
        assert_eq!(made.load(SeqCst), 6);
        for number in 0..WORKLOADS * 2 { checks.ready(subject(&number.to_string()), check(&made, 0, Ok(()))).await.unwrap(); }
        assert_eq!((made.load(SeqCst), checks.0.lock().unwrap().len()), (6 + WORKLOADS * 2, WORKLOADS));
        tokio::time::sleep(KEPT * 2).await;
        checks.ready(subject("a"), check(&made, 0, Ok(()))).await.unwrap();
        assert_eq!(checks.0.lock().unwrap().len(), 1);
    }
}
