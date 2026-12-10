# Follow-up PRD — OIDC profile and binding administration

Owner-approved transfer from [PRD 0004](../Done/0004-shell-design-sdks.md#controlled-development-integration).

## Dependencies

PRD 0002 canonical ownership, generic OIDC adapter and PRD 0004 approved-reference and pre-activation workflows.

## Acceptance and traceability

- Implement native administration of authentication provider presets, generic configuration, test before enable, discovery, organization policy, linking, migration and supported account actions. Hide unsupported controls. Verify that neither SDK nor loaded plugin contexts receive upstream tokens or provider-specific identifiers.
- Complete browser selection and editing of deployment-approved endpoint and isolated credential references. Reject unapproved, HTTP and arbitrary destinations and inline secret values. Preserve origin and session binding, separate activation authorization, tested revision, attributed journaling and replay protection.
- Verify browser binding migration with proof of ownership, rejection of a claimed destination, old session withdrawal and preserved actor, grants and audit history. PRD 0005 retains the actual provider migration exercise through the protected operator operation.

## Verification status

Dex discovery, pre-activation testing, activation of a deployment-managed profile, organization policy, linking and unlinking passed browser verification. Profile selection and editing and browser migration remain open. [Original acceptance](../Done/0004-shell-design-sdks.md) · [Verification record](../../docs/verification-prd-0004.md)
