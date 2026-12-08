# Proposed share recipient discovery

The Gateway exposes account lookup and organization membership administration under `/api/v1/admin`. Authorization can check supplied group IDs and provides administrative group management. None of these contracts lets an ordinary document owner search for eligible recipients. Contacts lookup returns address-book records in the caller's authorized scope, which need not correspond to platform accounts or groups.

Add two bounded discovery operations behind each application's existing share-management authorization, using common Identity and Authorization service contracts.

- Search accounts and groups eligible for a particular resource in the active organization. The application verifies the authenticated actor's current share-management permission for that resource. Identity supplies canonical account IDs, names and policy-approved disambiguators for eligible active members. Authorization supplies stable IDs and labels for eligible groups. Group member lists are outside the response.
- Resolve display labels for a bounded subset of the resource's existing grants, with the same permission check. This is limited to actual grants on the resource.

Require a nonempty search of at least two characters, return at most ten results per request, and rate-limit per actor and organization. Do not provide a default directory list. Restrict all results to the current organization and the recipient visibility policy. Do not expose private email addresses by default. Recheck recipient eligibility and resource permissions on grant writes. Use a typed account or group result with a stable ID and display label. Preserve existing application-specific role enforcement, removal and audit.

This capability requires coordinated contract approval before implementation. The authenticated screenshots show the current raw ID flow in Documents.
