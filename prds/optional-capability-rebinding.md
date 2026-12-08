# Follow-up: optional capability binding reconciliation

Status: follow-up requirement, not scheduled. Recorded from the Mail, Files and Office interoperability qualification. Do not redesign the Registry as part of application work.

## Problem

The Registry resolves a consumer's optional capability bindings once, when the consumer's install intent is recorded, from providers that are already eligible for activation (`registry_eligible_activation`). A provider activated later is not discovered by a consumer that is already installed. The qualifications therefore activate providers first: Documents, Spreadsheets and Presentations, then Files, then Mail. Installing in any other order leaves Mail without Attach from Files or Office copies, and Files without its Office view, until the consumer is reinstalled.

## Requirement

An installed consumer discovers a newly activated compatible provider of an optional capability it declares, and loses a binding whose provider is deactivated, without reinstalling or restarting the consumer.

- **Non-disruptive.** Running consumer workloads, their sessions and their data are untouched. Only the binding set and the Shell's optional capability subscription change.
- **Approval boundaries preserved.** A binding is added only for a capability the consumer's approved manifest declares as optional, from a provider whose own candidate is approved and active in the same organization, within the declared version range. Reconciliation never widens a consumer's permissions, network access or secrets, and never binds across organizations.
- **Deterministic and auditable.** The same approved state always yields the same bindings. Each change is attributed and recorded like other lifecycle changes.
- **Provider replacement.** When an active provider candidate is replaced, dependent bindings move to the exact successor, or are removed if it no longer qualifies.

## Acceptance

- A consumer installed before its provider gains the binding when the provider activates. Its browser module receives it through `subscribeOptionalCapabilities` without a reload of other applications.
- Deactivating or uninstalling the provider removes the binding, and the consumer hides the dependent features.
- An unapproved or out-of-range provider, or one in another organization, is never bound.
- Restricted K3s and Compose behave the same.

## Current workaround

Activate providers before consumers. The signed qualification at `components/mail/tests/signed/files-interop.sh` does this and asserts each intent's bindings.

An existing consumer also needs a refresh after a provider replacement. For example, the unified owner-dev Calendar consumes Mail scheduling through a binding pinned to the former Mail candidate. A Mail replacement needs a verified reconciliation or a retained-data reinstall of the same Calendar release after Mail activation to keep meeting delivery available. Check the resulting Registry binding against the successor candidate and verify scheduling end to end. Leave unrelated Calendar organizations and Contacts activations intact.
