# Native Shell

Build the TypeScript/Svelte assets with the Shell Dockerfile and an approved, digest-pinned build of the FuzzyPeanut Gateway. The final image keeps the Gateway’s scratch and non-root runtime and adds only the compiled assets.

The browser uses the normal unified ingress. Configure the Gateway public origin, the pinned HTTPS native authentication peer, and separate scoped session inspection and organization membership signers. Grant the inspection signer only `identity:inspect` and the membership signer only `authorization:list-organizations`. Configure the existing route verification peers and keys separately. Use a separately admitted `sessionRevocationKey` with only `identity:revoke` when identity directly handles browser logout. Keep their files in workload secrets. The browser never receives these credentials.

Set `FP_FRONTEND_BLOBS` to a read-only view of the verified, content-addressed artifacts. Only trusted modules approved for the organization, compatible with Shell ABI 1.0.0, and associated with a currently authorized live route are served. This version serves a single JavaScript ES module per application. Bundle dependencies into that module. Use the TypeScript `ApplicationModule` and `MountContext` interfaces. Mount into the supplied container, bind asynchronous work and listeners to the signal, and release resources from `unmount()`. Store tenant state under the supplied organization rather than in persistent browser storage. Trusted modules share the Shell origin. Execute untrusted code only after its separate isolation qualification.

A module reaches another application only through `context.services` ([contract](../../contracts/services/v1.md#in-the-members-browser)). An administrator confirms and withdraws calls without a member under "Connections between applications" in the Administrative Shell.

The component catalog is available from the authenticated Shell. CSS tokens and the shared Svelte components are versioned independently. Use the public [browser contract](../../contracts/shell/v1.openapi.yaml) and the SDK mount types as the integration boundary.

For browser federation, list each independently deployable OIDC wrapper in `federation.providers` as `{"id", "origin", "caFile", "authorizationOrigin"}`: its provider ID, private HTTPS origin, pinned CA and approved HTTPS identity-provider origin. Up to 16 adapters are accepted, one per approved catalog profile. Register `/api/v1/auth/oidc/callback` on the public ingress with each provider. The browser selects an adapter only by provider ID, and the sign-in page offers only the adapters whose provider Identity has enabled. A Gateway-set `__Host-fp_oidc_provider` cookie routes the fixed callback to the adapter that started the flow; a tampered value reaches at most another configured adapter, which has no matching flow state. `federation.accountLinking`, `accountUnlinking`, `accountMigration` and `providerAdministration` apply to every listed adapter. Federation can coexist with native sign-in. Organization policies still decide whether the established platform session can access each tenant. Browser logout revokes the platform session independently from any upstream provider session.

For read-only audit administration, configure the private `audit` peer with its own CA and signer admitted solely for `audit:read`. Grant `platform.audit.read` only to intended principals for the organization’s `fp.audit` / `platform.audit` / `records` resource. The Gateway checks the current grant before and after reading a page from Audit, which keeps its own database and ledger. Audit retention and purge stay with their independent authorities.

For browser group administration, run the same Shell/Gateway image on a dedicated HTTPS hostname with `administrationOnly: true`, the administrative hostname as `publicOrigin`, and the ordinary application hostname as `applicationOrigin`. The administrative Gateway refuses application routes and module assets. Use a host-only session established on that hostname. Route both hostnames through the installation's existing ingress. Never route the ordinary plugin Shell under the administrative hostname. Configure the native authentication peer for the administrative browser origin, or use a separately configured federation callback and platform session-revocation signer.

Authorization owns the group transaction. An operator may grant `platform.groups.create` for the organization's `fp.authorization` / `platform.organization` resource with the organization ID as resource ID. The initial write creates an empty group only. It journals the actor and revision with the operation receipt, and preserves all existing grants and membership.

The application Shell lists eligible installed modules as links. A mounted module fills the workspace and owns the contents of its container. It may use the optional SDK `location` and `navigate` hooks to implement internal views, toolbar actions and secondary navigation. The Shell validates every address against current organization and module eligibility before mounting. Browser history and reloads preserve the destination. The shell reserves `/apps/` on the application hostname and denies it on the administrative hostname.

Application access lists the permissions of the installed plugins by name, for each group and member. The names come from the signed packages through the Registry. While the Registry does not answer, access can be withdrawn but not given.

Operators can separately grant `platform.groups.remove` on the same organization resource. The Groups page offers removal for groups with no members or permission rules. The Shell confirms the selected group, and Authorization checks the exact policy revision and group eligibility inside the journaled removal transaction. Group removal leaves canonical identities, memberships and permission rules in place.

## Official artwork

The repository-root `logo.png` is the untouched artwork. The workspace and administrative Shells use the same transparent PNG and sized favicon assets under `public/assets`. Both themes use the original black-and-white artwork on transparency. The header uses the same artwork in both themes. The crop preserves artwork proportions.

To regenerate with pinned Pillow, run from the repository root:

```bash
docker run --rm -u "$(id -u):$(id -g)" -v "$PWD:/work" -w /work \
  python@sha256:168d3a5d10f2152f8e8d77b6843ac82c22a846cfefeef7afdf9aa630404e82a7 \
  sh -ec 'pip install --disable-pip-version-check --target /tmp/pillow Pillow==12.2.0 && PYTHONPATH=/tmp/pillow python components/shell/derive-logo.py'
```

The renderer removes edge-connected near-white background and unmattes only its immediate antialiasing fringe. Enclosed whites and drawn detail retain their original colors. The favicon canvases are transparent.
