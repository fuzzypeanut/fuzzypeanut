//! Deletes the rows of one-time proofs that have expired. Every check behind an open page stores one.
use anyhow::Result;
use sqlx::PgPool;
use std::time::Duration;
use tokio::time::{sleep, timeout};

const INTERVAL: Duration = Duration::from_secs(60);
/// For all batches of one run. What is left waits for the next one.
const RUN: Duration = Duration::from_secs(30);
/// Between two batches, so that the requests of members come first.
const PAUSE: Duration = Duration::from_millis(100);
/// The most that `delete_expired_proofs` deletes at once.
const BATCH: i32 = 5000;

pub async fn run(db: PgPool) {
    loop {
        match timeout(RUN, delete(&db)).await {
            Ok(Ok(())) => {}
            Ok(Err(_)) => eprintln!("Expired proofs were not deleted: the database refused or gave no answer."),
            Err(_) => eprintln!("Not all expired proofs were deleted in {} s; the next run goes on.", RUN.as_secs()),
        }
        sleep(INTERVAL).await;
    }
}

/// Each batch takes a connection of its own, so that the requests of members can use it in the pauses.
async fn delete(db: &PgPool) -> Result<()> {
    while sqlx::query_scalar::<_, i32>("SELECT delete_expired_proofs()").fetch_one(db).await? >= BATCH {
        sleep(PAUSE).await;
    }
    Ok(())
}
