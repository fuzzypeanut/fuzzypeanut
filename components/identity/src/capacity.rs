use std::time::Duration;
use tokio::{sync::{Semaphore, SemaphorePermit, TryAcquireError}, time::{sleep, timeout}};

/// How many requests Identity works on at once, and how many may wait for a place.
///
/// Pages that open or reload together ask for many checks in one moment, and a refused check can close an application.
/// So the checks behind an open page (session, delegation, workload readiness), and those that repeat for an open
/// transfer of a device, wait briefly for a place. All others, the anonymous ones among them, are refused at once as
/// before. A check reads keys, sessions and the clock only after
/// its wait, so a withdrawal takes effect as soon as without one.
///
/// The checks can take only a part of the places, and they queue for that part alone. Tokio gives a freed place to the
/// first one in the queue, so a queue at all places would refuse signing in, signing out and suspending an account for
/// as long as any check waits.
pub struct Capacity {
    places: Semaphore,
    checks: Semaphore,
    waiting: Semaphore,
}

/// A check's share of the places and its place.
type Check<'a> = (SemaphorePermit<'a>, SemaphorePermit<'a>);

impl Capacity {
    /// Well below the two seconds after which the Gateway gives a check up, so that a place is not spent on a request
    /// nobody waits for.
    const WAIT: Duration = Duration::from_millis(750);
    /// How often a check whose turn has come looks for a place while the others hold more than theirs.
    const LOOK: Duration = Duration::from_millis(5);

    /// PLACES in all, of which the checks can hold at most CHECKS.
    pub fn new(places: usize, checks: usize, waiting: usize) -> Self {
        Self { places: Semaphore::new(places), checks: Semaphore::new(checks), waiting: Semaphore::new(waiting) }
    }

    /// A place now or not at all. Nobody queues here, so whoever finds a free place gets it.
    pub fn try_acquire(&self) -> Result<SemaphorePermit<'_>, TryAcquireError> {
        self.places.try_acquire()
    }

    /// A place now or within WAIT. `None` when the time is up or too many wait already.
    pub async fn wait(&self) -> Option<Check<'_>> {
        if let Ok(check) = self.checks.try_acquire() && let Ok(place) = self.places.try_acquire() {
            return Some((check, place));
        }
        let _waiting = self.waiting.try_acquire().ok()?;
        timeout(Self::WAIT, async {
            let check = self.checks.acquire().await.ok()?;
            loop {
                if let Ok(place) = self.places.try_acquire() { return Some((check, place)); }
                sleep(Self::LOOK).await;
            }
        }).await.ok()?
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Arc;
    use tokio::time::Instant;

    #[tokio::test]
    async fn a_check_waits_for_a_place_and_the_number_of_waiting_ones_is_limited() {
        let capacity = Arc::new(Capacity::new(2, 1, 1));
        let held = capacity.wait().await.unwrap();
        let first = tokio::spawn({ let capacity = capacity.clone(); async move { capacity.wait().await.is_some() } });
        sleep(Duration::from_millis(50)).await;

        // The one waiting place is taken: the next check is refused at once.
        let asked = Instant::now();
        assert!(capacity.wait().await.is_none());
        assert!(asked.elapsed() < Duration::from_millis(200));

        drop(held);
        assert!(first.await.unwrap(), "the waiting check gets the place that became free");
        assert!(capacity.wait().await.is_some());
    }

    #[tokio::test]
    async fn a_wait_ends_and_leaves_nothing_behind() {
        let capacity = Capacity::new(2, 1, 1);
        let held = capacity.wait().await.unwrap();
        let asked = Instant::now();
        assert!(capacity.wait().await.is_none());
        assert!((Capacity::WAIT..Duration::from_millis(1500)).contains(&asked.elapsed()));
        // A caller that leaves gives its waiting place back.
        assert!(timeout(Duration::from_millis(20), capacity.wait()).await.is_err());
        assert_eq!(capacity.waiting.available_permits(), 1);
        drop(held);
        assert_eq!((capacity.places.available_permits(), capacity.checks.available_permits()), (2, 1));
    }

    #[tokio::test]
    async fn waiting_checks_leave_the_other_places_to_the_others() {
        let capacity = Arc::new(Capacity::new(64, 56, 256));
        let mut held = Vec::new();
        for _ in 0..56 { held.push(capacity.wait().await.unwrap()); }
        let waiting: Vec<_> = (0..256).map(|_| { let capacity = capacity.clone(); tokio::spawn(async move { capacity.wait().await.is_some() }) }).collect();
        sleep(Duration::from_millis(50)).await;
        assert_eq!(capacity.waiting.available_permits(), 0);
        // Again and again: a place that one of the others gives back is free for the next of them.
        for _ in 0..3 {
            let others: Vec<_> = (0..8).map(|_| capacity.try_acquire().unwrap()).collect();
            assert!(capacity.try_acquire().is_err(), "64 in all");
            drop(others);
        }
        drop(held);
        for check in waiting { assert!(check.await.unwrap()); }
    }

    #[tokio::test]
    async fn a_check_whose_turn_has_come_waits_while_the_others_hold_every_place() {
        let capacity = Arc::new(Capacity::new(3, 2, 4));
        let others: Vec<_> = (0..3).map(|_| capacity.try_acquire().unwrap()).collect();
        let check = tokio::spawn({ let capacity = capacity.clone(); async move { capacity.wait().await.is_some() } });
        sleep(Duration::from_millis(50)).await;
        assert!(!check.is_finished());
        drop(others);
        assert!(check.await.unwrap());
    }
}
