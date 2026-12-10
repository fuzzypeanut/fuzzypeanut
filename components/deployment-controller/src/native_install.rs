use crate::{executor,handoff,provision,readiness};
use std::{collections::BTreeSet,time::Duration};

pub async fn watch(target: &str, organization: &str, activation: bool) -> Result<(), &'static str> {
    if !matches!(target,"compose" | "kubernetes") { return Err("INVALID_TARGET"); }
    loop {
        if !activation {
            provision_pending(target,organization).await;
        }
        match handoff::native_installations(organization,target,activation).await {
            Ok(queue) => {
                for install in queue {
                    let request = install.request_id.as_str();
                    let fence = install.fence.as_str();
                    let result = if activation {
                        readiness::activate_connected(target,organization,request,fence).await
                    } else {
                        executor::reconcile(target,organization,request,fence,false,true).await
                    };
                    if let Err(error) = result {
                        eprintln!("{error} for native install {request}");
                    }
                }
            }
            Err(error) => eprintln!("{error} polling native installs"),
        }
        tokio::time::sleep(Duration::from_secs(1)).await;
    }
}

/// Provisioning step (PRD 0031 increment 4): provisions every queued fence whose handoff carries a provisioning
/// plan. The Registry releases such a fence to the reconcile queue only once its provisioning reported done.
async fn provision_pending(target: &str, organization: &str) {
    match handoff::native_provisioning(organization,target).await {
        Ok(queue) => {
            for pending in queue {
                let completed: BTreeSet<String> = pending.completed.into_iter().collect();
                if let Err(error) = provision_fence(target,organization,&pending.request_id,&pending.fence,&completed).await {
                    eprintln!("{error} provisioning native install {}",pending.request_id);
                }
            }
        }
        Err(error) => eprintln!("{error} polling native provisioning"),
    }
}

pub async fn provision_fence(target: &str, organization: &str, request: &str, fence: &str,
    completed: &BTreeSet<String>) -> Result<(), &'static str>
{
    if ![organization,request,fence].into_iter().all(executor::identifier) { return Err("INVALID_REQUEST"); }
    let snapshot = handoff::inspect(organization,request,fence,Some(target)).await?;
    let mut plan = provision::Plan::from_snapshot(&snapshot)?;
    if plan.organization!=organization || plan.request!=request { return Err("HANDOFF_RESPONSE_INVALID"); }
    plan.fence = fence.to_owned();
    let adapter = executor::Adapter::new(target)?;
    provision::run(&adapter,&plan,completed,&provision::Report::Registry { target }).await
}
