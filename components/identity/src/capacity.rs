use std::time::Duration;
use tokio::{sync::{Semaphore, SemaphorePermit, TryAcquireError}, time::timeout};

/// How many requests Identity works on at once, and how many may wait for a place.
///
/// Pages that open or reload together ask for many checks in one moment, and a refused check can close an application.
/// So the checks behind an open page (session, delegation, workload readiness) wait briefly for a place. All others,
/// the anonymous ones among them, are refused at once as before. A check reads keys, sessions and the clock only after
/// its wait, so a withdrawal takes effect as soon as without one.
pub struct Capacity {
    places: Semaphore,
    waiting: Semaphore,
}

impl Capacity {
    /// Well below the two seconds after which the Gateway gives a check up, so that a place is not spent on a request
    /// nobody waits for.
    const WAIT: Duration = Duration::from_millis(750);

    pub fn new(places: usize, waiting: usize) -> Self {
        Self { places: Semaphore::new(places), waiting: Semaphore::new(waiting) }
    }

    /// A place now or not at all. Those who wait come first.
    pub fn try_acquire(&self) -> Result<SemaphorePermit<'_>, TryAcquireError> {
        self.places.try_acquire()
    }

    /// A place now or, in the order of arrival, within WAIT. `None` when the time is up or too many wait already.
    pub async fn wait(&self) -> Option<SemaphorePermit<'_>> {
        if let Ok(place) = self.places.try_acquire() { return Some(place); }
        let _waiting = self.waiting.try_acquire().ok()?;
        timeout(Self::WAIT, self.places.acquire()).await.ok()?.ok()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Arc;
    use tokio::time::{Instant, sleep};

    #[tokio::test]
    async fn a_check_waits_for_a_place_and_the_number_of_waiting_ones_is_limited() {
        let capacity = Arc::new(Capacity::new(1, 1));
        let held = capacity.wait().await.unwrap();
        let first = tokio::spawn({ let capacity = capacity.clone(); async move { capacity.wait().await.is_some() } });
        sleep(Duration::from_millis(50)).await;

        // The one waiting place is taken: the next check is refused at once, and so is a request that never waits.
        let asked = Instant::now();
        assert!(capacity.wait().await.is_none());
        assert!(capacity.try_acquire().is_err());
        assert!(asked.elapsed() < Duration::from_millis(200));

        drop(held);
        assert!(first.await.unwrap(), "the waiting check gets the place that became free");
        assert!(capacity.wait().await.is_some());
    }

    #[tokio::test]
    async fn a_wait_ends_and_leaves_nothing_behind() {
        let capacity = Capacity::new(1, 1);
        let held = capacity.wait().await.unwrap();
        let asked = Instant::now();
        assert!(capacity.wait().await.is_none());
        assert!((Capacity::WAIT..Duration::from_millis(1500)).contains(&asked.elapsed()));
        // A caller that leaves gives its waiting place back.
        assert!(timeout(Duration::from_millis(20), capacity.wait()).await.is_err());
        assert_eq!(capacity.waiting.available_permits(), 1);
        drop(held);
        assert_eq!(capacity.places.available_permits(), 1);
    }
}
