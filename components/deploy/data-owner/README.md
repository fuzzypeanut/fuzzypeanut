# Retained application data purge

This is an operator-managed maintenance path for PostgreSQL application
owners using the provided scoped collection. Install `retained-store.sql`
as the application's database migration owner. The collection stores
application rows under immutable, installation-specific scope IDs. A fresh
installation receives a fresh scope ID. A retired scope remains a tombstone
and rejects new records. Providers with additional stores qualify their own
deletion operation and receipt before reporting purge for those stores.

The application owner grants the maintenance login only database CONNECT,
schema USAGE and EXECUTE on `fp_retained.purge(text,text,text,text)`. Keep
table mutation, retention holds and insertion of approval records under
separate owner administration. Store the Ed25519 receipt private key with
the independent maintenance operator. Registry receives only the verified
public key. Never mount the application database credentials or signing key
into Registry, Gateway or the controller.

## Operator sequence

1. Complete the retained uninstall and confirm its exact retained scope with
   the data owner. On Registry, use the protected catalog operator path.
   Run `catalog purge bind-owner ORG REGISTRATION PLUGIN SCOPE PUBLIC_KEY`
   with the independently verified raw Ed25519 public key in unpadded
   base64url. A scope binding cannot be changed by a purge request.
2. Run `catalog purge prepare ORG REQUEST PLUGIN UNINSTALL SCOPE`. Save the
   result privately. Review the complete plan, including the organization,
   plugin, scope, uninstall request and owner key, before confirming.
3. Run `catalog purge confirm ORG REQUEST CONFIRMATION_FILE`, using the
   reviewed output. The confirmation expires after ten minutes and can be
   consumed once. The Registry then blocks reapproval for this plugin and
   organization until verified completion.
4. Transfer the confirmed plan over the trusted operator channel. The
   independent owner checks Registry status through its authorized
   operator and explicitly inserts `plan_hash`, `organization`, `plugin`
   and `scope_id` into its own `fp_retained.purge_grant` table. This is a
   second authorization. The maintenance login cannot create it or
   release a hold.
5. Invoke `sh purge.sh PLAN_HASH ORG PLUGIN SCOPE` with standard PostgreSQL
   connection credentials, a pinned TLS root and
   `FP_PURGE_RECEIPT_KEY_FILE`. The script runs using existing PostgreSQL
   and OpenSSL tooling on an isolated maintenance workload or operator
   host. An application with content outside its database answers `waiting`
   until that content is removed: the script then signs nothing and exits
   with 3 and says how much is left. (An SQL error also ends with 3.)
   Remove the content as the application's guide says and run it again.
   An active hold prevents deletion. Deletion, verification, scope
   retirement and the count of removed rows commit atomically. No ordinary
   app is started and no routes or grants are published.
6. Submit the signed result with `catalog purge complete ORG REQUEST RECEIPT_FILE`.
   Registry verifies the exact plan hash and the bound owner signer.
   `catalog purge status ORG REQUEST` distinguishes prepared, confirmed
   and purged operations. After an interruption, re-run the same owner
   request and deliver the verified receipt. Retry does not perform another
   deletion. Retain the owner grant record and Registry journal for audit.

This deletes logical rows from active storage. Backups, archives, WAL and
storage snapshots follow their independently authorized retention and expiry
policies. Restore procedures must reapply recorded purges before returning
a restored installation to service. These checks establish active-storage
deletion and do not establish physical media erasure or backup expiration.
