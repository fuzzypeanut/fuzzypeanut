use crate::{executor,handoff,provision,readiness,repair};
use std::time::Duration;

pub async fn watch(target: &str, organization: &str, activation: bool) -> Result<(), &'static str> {
    if !matches!(target,"compose" | "kubernetes") { return Err("INVALID_TARGET"); }
    let mut pass: u64 = 0;
    let mut repairs = if activation { None } else { repair::Repairs::new(target,organization) };
    loop {
        if !activation {
            provision_pending(target,organization).await;
            // Dropping a purged plugin's database is rare and never urgent: check about once a minute.
            if pass.is_multiple_of(60) { drop_purged(target,organization).await; }
        }
        pass = pass.wrapping_add(1);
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
        if let Some(repairs) = &mut repairs { repairs.pass().await; }
        tokio::time::sleep(Duration::from_secs(1)).await;
    }
}

/// Provisioning step (PRD 0031 increment 4): provisions every queued fence whose handoff carries a provisioning
/// plan. The Registry releases such a fence to the reconcile queue only once its provisioning reported done.
async fn provision_pending(target: &str, organization: &str) {
    match handoff::native_provisioning(organization,target).await {
        Ok(queue) => {
            for pending in queue {
                if let Err(error) = provision_fence(target,organization,&pending.request_id,&pending.fence).await {
                    eprintln!("{error} provisioning native install {}",pending.request_id);
                }
            }
        }
        Err(error) => eprintln!("{error} polling native provisioning"),
    }
}

/// Drops the provisioned database of every plugin no organization holds any more and every organization that held it
/// purged (PRD 0031 increment 6's deferral). The claim stops the plugin's provisioning until the drop is reported.
async fn drop_purged(target: &str, organization: &str) {
    let plugins = match handoff::database_drops(organization,target).await {
        Ok(plugins) => plugins,
        Err(error) => { eprintln!("{error} polling database drops"); return; }
    };
    for plugin in plugins {
        if !executor::identifier(&plugin) { eprintln!("HANDOFF_RESPONSE_INVALID polling database drops"); return; }
        let result = async {
            if !handoff::database_drop(organization,target,"claim",&plugin).await? { return Ok(()); }
            provision::drop_database(&plugin,&provision::names(&plugin).database).await?;
            provision::drop_generated_secrets(&executor::Adapter::new(target)?,organization,&plugin).await?;
            if handoff::database_drop(organization,target,"dropped",&plugin).await? { Ok(()) } else { Err("HANDOFF_DENIED") }
        }.await;
        if let Err(error) = result { eprintln!("{error} dropping the database of {plugin}"); }
    }
}

pub async fn provision_fence(target: &str, organization: &str, request: &str, fence: &str)
    -> Result<(), &'static str>
{
    if ![organization,request,fence].into_iter().all(executor::identifier) { return Err("INVALID_REQUEST"); }
    let snapshot = handoff::inspect(organization,request,fence,Some(target)).await?;
    let mut plan = provision::Plan::from_snapshot(&snapshot)?;
    if plan.organization!=organization || plan.request!=request { return Err("HANDOFF_RESPONSE_INVALID"); }
    plan.fence = fence.to_owned();
    let adapter = executor::Adapter::new(target)?;
    provision::run(&adapter,&plan,&provision::Report::Registry { target }).await
}
