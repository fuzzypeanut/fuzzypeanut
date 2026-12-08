use crate::{executor,handoff,readiness};
use std::time::Duration;

pub async fn watch(target: &str, organization: &str, activation: bool) -> Result<(), &'static str> {
    if !matches!(target,"compose" | "kubernetes") { return Err("INVALID_TARGET"); }
    loop {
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
