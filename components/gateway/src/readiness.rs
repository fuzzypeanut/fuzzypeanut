//! Whether an application's workload still answers with its own identity.
//!
//! Every request, every open transfer and every page's question for the catalog needs this, and each check stores a
//! one-time proof in Identity's database. Readiness is nobody's right, so all of them share one check of the same
//! workload, for at most [`KEPT`] after that check began. Sessions, permissions and routes are never shared.
use super::*;

/// The application took the question and has not answered. Only `Checks::ready_by` says this, and only a page's catalog
/// tells it from UNAVAILABLE.
pub(crate) const SILENT: StatusCode = StatusCode::GATEWAY_TIMEOUT;
/// How old, from its beginning, a shared check may be when a request starts to use it.
const KEPT: Duration = Duration::from_secs(1);
/// How old, from its beginning, the last answer may be with which a page's catalog bridges a check that still runs.
const RECENT: Duration = Duration::from_secs(5);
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

/// Whether the workload itself has answered the check, whatever it said. Until then a check without an end tells nothing
/// against the workload's identity: it hangs.
#[derive(Clone, Default)]
pub(crate) struct Heard(Arc<std::sync::atomic::AtomicBool>);

impl Heard {
    pub(crate) fn set(&self) { self.0.store(true, std::sync::atomic::Ordering::Release); }

    /// What a check without an end means for those who wait for it.
    fn unfinished(&self) -> StatusCode {
        if self.0.load(std::sync::atomic::Ordering::Acquire) { UNAVAILABLE } else { SILENT }
    }
}

struct Check {
    started: Instant,
    heard: Heard,
    outcome: Outcome,
}

type Outcome = watch::Receiver<Option<Result<()>>>;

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

/// The check of each workload that began last among those that ended: when it began, and whether it succeeded.
type Answered = Arc<Mutex<BTreeMap<Subject, (Instant, bool)>>>;

#[derive(Default)]
pub(crate) struct Checks {
    running: Mutex<BTreeMap<Subject, Check>>,
    answered: Answered,
}

fn note(answered: &Answered, subject: Subject, started: Instant, result: Result<()>) {
    let Ok(mut answered) = answered.lock() else { return };
    answered.retain(|_, (began, _)| began.elapsed() <= RECENT);
    let known = answered.get(&subject).map(|(began, _)| *began);
    if known.is_some_and(|began| began > started) || known.is_none() && answered.len() >= WORKLOADS { return; }
    answered.insert(subject, (started, result.is_ok()));
}

impl Checks {
    /// Like `ready`, but waits only until UNTIL. If the check still runs then, the last answer of the same SUBJECT
    /// counts, if it is recent. Only for a page's catalog: one application that hangs must not hold up the others, and a
    /// busy one stays in the list. An answer that refuses or fails is never bridged. SILENT if there is no such answer and
    /// the workload has not answered this check at all.
    pub(crate) async fn ready_by<F>(&self, until: Instant, subject: Subject, check: impl FnOnce(Heard) -> F) -> Result<Instant>
    where F: Future<Output = Result<()>> + Send + 'static
    {
        let (started, outcome, heard) = self.join(subject.clone(), check)?;
        if let Ok(answer) = tokio::time::timeout_at(until, ended(started, outcome)).await { return answer; }
        let answered = self.answered.lock().map_err(|_| UNAVAILABLE)?;
        answered.get(&subject).filter(|(began, succeeded)| *succeeded && began.elapsed() <= RECENT)
            .map(|(began, _)| *began).ok_or_else(|| heard.unfinished())
    }

    /// Waits for a check of SUBJECT that began at most KEPT ago, or for a new one, and returns when it began. CHECK runs
    /// as a task of its own with its own limit, so a request that ends does not take the answer from the others.
    pub(crate) async fn ready<F>(&self, subject: Subject, check: impl FnOnce(Heard) -> F) -> Result<Instant>
    where F: Future<Output = Result<()>> + Send + 'static
    {
        let (started, outcome, _) = self.join(subject, check)?;
        ended(started, outcome).await.map_err(|error| if error == SILENT { UNAVAILABLE } else { error })
    }

    fn join<F>(&self, subject: Subject, check: impl FnOnce(Heard) -> F) -> Result<(Instant, Outcome, Heard)>
    where F: Future<Output = Result<()>> + Send + 'static
    {
        let mut checks = self.running.lock().map_err(|_| UNAVAILABLE)?;
        let now = Instant::now();
        checks.retain(|_, check| check.usable(now));
        if let Some(check) = checks.get(&subject) { return Ok((check.started, check.outcome.clone(), check.heard.clone())); }
        let (sender, outcome) = watch::channel(None);
        let heard = Heard::default();
        let check = check(heard.clone());
        let (answered, checked, asked) = (self.answered.clone(), subject.clone(), heard.clone());
        tokio::spawn(async move {
            let result = timeout(CHECK_TIMEOUT, check).await.unwrap_or_else(|_| Err(asked.unfinished()));
            note(&answered, checked, now, result);
            sender.send_replace(Some(result));
        });
        if checks.len() < WORKLOADS {
            checks.insert(subject, Check { started: now, heard: heard.clone(), outcome: outcome.clone() });
        }
        Ok((now, outcome, heard))
    }
}

async fn ended(started: Instant, mut outcome: Outcome) -> Result<Instant> {
    let result = *outcome.wait_for(Option::is_some).await.map_err(|_| UNAVAILABLE)?;
    result.unwrap_or(Err(UNAVAILABLE)).map(|()| started)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicUsize, Ordering::SeqCst};

    fn subject(name: &str) -> Subject {
        Subject { identity: "one".into(), origin: "https://one:8443/".into(), candidate: name.into(), image: "one".into() }
    }

    /// A check that takes TIME and counts itself in MADE. The workload has answered at once, and the rest takes that long.
    fn check(made: &Arc<AtomicUsize>, time: u64, result: Result<()>) -> impl FnOnce(Heard) -> std::pin::Pin<Box<dyn Future<Output = Result<()>> + Send>> + use<> {
        let made = made.clone();
        move |heard: Heard| Box::pin(async move {
            made.fetch_add(1, SeqCst);
            heard.set();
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
        let broken = checks.ready(subject("a"), |_| async { panic!("no answer") }).await;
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
        assert_eq!((made.load(SeqCst), checks.running.lock().unwrap().len()), (6 + WORKLOADS * 2, WORKLOADS));
        tokio::time::sleep(KEPT * 2).await;
        checks.ready(subject("a"), check(&made, 0, Ok(()))).await.unwrap();
        assert_eq!(checks.running.lock().unwrap().len(), 1);
    }

    /// One question of a catalog: it waits 800 ms for a check that takes TIME.
    async fn soon(checks: &Checks, name: &str, time: u64, result: Result<()>) -> Result<Instant> {
        checks.ready_by(Instant::now() + Duration::from_millis(800), subject(name), check(&Arc::default(), time, result)).await
    }

    #[tokio::test(start_paused = true)]
    async fn a_catalog_bridges_a_slow_check_with_the_last_answer_of_the_same_workload() {
        let checks = Checks::default();
        let start = Instant::now();
        assert_eq!(soon(&checks, "a", 1500, Ok(())).await, Err(UNAVAILABLE), "it never answered before");
        assert_eq!(start.elapsed().as_millis(), 800);
        // The check went on. An application that always needs that long stays, however many ask.
        tokio::time::sleep(Duration::from_millis(1000)).await;
        for _ in 0..20 {
            assert!(soon(&checks, "a", 1500, Ok(())).await.is_ok());
            tokio::time::sleep(Duration::from_millis(400)).await;
        }
        assert_eq!(soon(&checks, "b", 1500, Ok(())).await, Err(UNAVAILABLE), "another workload does not inherit it");
        // Everything else waits for the check itself.
        tokio::time::sleep(KEPT * 2).await;
        let asked = Instant::now();
        assert_eq!(checks.ready(subject("a"), check(&Arc::default(), 9000, Ok(()))).await, Err(UNAVAILABLE));
        assert_eq!(asked.elapsed(), CHECK_TIMEOUT);
    }

    #[tokio::test(start_paused = true)]
    async fn a_failure_is_never_bridged_and_ends_the_last_answer() {
        for refused in [DENIED, UNAVAILABLE] {
            let checks = Checks::default();
            assert!(soon(&checks, "a", 0, Ok(())).await.is_ok());
            tokio::time::sleep(KEPT * 2).await;
            assert_eq!(soon(&checks, "a", 100, Err(refused)).await, Err(refused));
            assert_eq!(soon(&checks, "a", 9000, Ok(())).await, Err(UNAVAILABLE));
        }
        // No answer within the limit of the check is a failure too.
        let checks = Checks::default();
        assert!(soon(&checks, "a", 0, Ok(())).await.is_ok());
        tokio::time::sleep(KEPT + Duration::from_millis(100)).await;
        assert!(soon(&checks, "a", 9000, Ok(())).await.is_ok());
        tokio::time::sleep(CHECK_TIMEOUT).await;
        assert_eq!(soon(&checks, "a", 9000, Ok(())).await, Err(UNAVAILABLE));
    }

    #[tokio::test(start_paused = true)]
    async fn an_old_answer_does_not_count_and_the_check_that_began_last_decides() {
        let checks = Checks::default();
        assert!(soon(&checks, "a", 0, Ok(())).await.is_ok());
        tokio::time::sleep(RECENT).await;
        assert_eq!(soon(&checks, "a", 9000, Ok(())).await, Err(UNAVAILABLE));

        let checks = Checks::default();
        let old = Instant::now();
        tokio::time::sleep(Duration::from_millis(10)).await;
        assert!(soon(&checks, "a", 0, Ok(())).await.is_ok());
        note(&checks.answered, subject("a"), old, Err(UNAVAILABLE));
        tokio::time::sleep(KEPT * 2).await;
        assert!(soon(&checks, "a", 9000, Ok(())).await.is_ok());

        let checks = Checks::default();
        let old = Instant::now();
        tokio::time::sleep(Duration::from_millis(10)).await;
        assert_eq!(soon(&checks, "a", 0, Err(UNAVAILABLE)).await, Err(UNAVAILABLE));
        note(&checks.answered, subject("a"), old, Ok(()));
        assert_eq!(soon(&checks, "a", 9000, Ok(())).await, Err(UNAVAILABLE));
    }

    #[tokio::test(start_paused = true)]
    async fn only_a_check_that_the_workload_has_not_answered_is_silent_and_only_for_a_catalog() {
        let silent = |heard_after: Option<u64>| move |heard: Heard| async move {
            if let Some(after) = heard_after { tokio::time::sleep(Duration::from_millis(after)).await; heard.set(); }
            std::future::pending::<Result<()>>().await
        };
        let soon = |checks: Arc<Checks>, after| async move {
            checks.ready_by(Instant::now() + Duration::from_millis(800), subject("a"), silent(after)).await
        };
        assert_eq!(soon(Arc::default(), None).await, Err(SILENT));
        // It answered, and then somebody else did not, such as Identity.
        assert_eq!(soon(Arc::default(), Some(100)).await, Err(UNAVAILABLE));
        // Everybody else learns only that there is no answer, also from a check that a catalog began.
        let checks = Arc::<Checks>::default();
        assert_eq!(soon(checks.clone(), None).await, Err(SILENT));
        assert_eq!(checks.ready(subject("a"), silent(None)).await, Err(UNAVAILABLE));
        // A catalog that waits until such a check ends hears the same as one whose time is up before.
        let long = |checks: Arc<Checks>, after| async move {
            checks.ready_by(Instant::now() + CHECK_TIMEOUT * 2, subject("a"), silent(after)).await
        };
        assert_eq!(long(Arc::default(), None).await, Err(SILENT));
        assert_eq!(long(Arc::default(), Some(100)).await, Err(UNAVAILABLE));
    }
}
