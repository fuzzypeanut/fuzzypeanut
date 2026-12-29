# FuzzyPeanut Gateway

The Administration origin exposes [server appearance](../../contracts/shell/appearance-v1.openapi.yaml)
at `/api/v1/admin/server-appearance`. GET returns the server revision as an ETag.
PUT takes that ETag in `If-Match`, a UUID in `Idempotency-Key` and a policy or JSON
null to clear it. Both requests require a session and `X-FP-Organization`.
Authorization checks `platform.settings.server.manage` in the installation
administration organization. Identity signs the digest of each write command.

The workspace reads and writes personal appearance and navigation at
`/api/v1/session/personal-appearance`. Both requests require a current session
and membership in the organization named by `X-FP-Organization`. PUT takes the
revision in the body and a UUID in `Idempotency-Key`. A locked palette or font
cannot be changed here. The account-wide endpoint remains available to older clients.

The private gateway listens on HTTPS with a dedicated Registry key, a
dedicated Identity delegation key and no deployment API credentials. Mount
the listener key and certificate at `/run/fp/tls.key` and `/run/fp/tls.crt`.
Set `FP_GATEWAY_CONFIG_FILE` to an operator-controlled JSON file and set
`FP_GATEWAY_LISTEN` to the unified ingress listener address.

The configuration accepts `publicOrigin`, the private HTTPS origins and CA
files for `registry`, `identity` and `authorization`, `registryKey` and
`identityKey` entries with issuer, key ID and PKCS#8 path, and a `workloads`
map indexed by the Registry-bound workload identity. Each destination names
its exact candidate and OCI image digest, HTTPS origin, CA file and gateway
client identity PEM. Keep plugin and caller input out of this file. The
gateway validates both the current Registry binding and a workload
readiness proof that is at most one second old before releasing traffic. The configuration is read at
startup and new endpoints currently require an operator update and restart.

Enable installation account administration on the administrative origin with
an `accountAdministrationKey` signer entry using the same format as
`identityKey`. Mount its dedicated private key in the administrative
Gateway secret for Compose or Helm. Admit the public key in Identity for
`identity:administer-accounts` and provision account administrators through
the protected Identity operator path.

A sign-in at `localAuth` (password, recovery code or passkey) has ten seconds. Every other request to it, and every access check, has two.

The return from an external identity provider has ten seconds as well, for the exchange of the code and Identity's answer. It ends at a page of the Shell. That page says when the provider was too slow, or when no answer came and the result is not known, also after a reload during the wait. Only a return without its own cookies or with an unusable query gets a bare `403` or `400` instead of a page. The start of such a sign-in has two seconds.

The gateway sends at most 16 of these requests at once to the adapters, as many as one adapter serves, and at most eight from one client address (for IPv6, one network of 64 bits). At most 112 more wait for a place, 16 of them from one address. Further ones are refused at once. A return waits at most five seconds and then has its ten, so it ends after 15 at the latest. A start waits within its two seconds. Who gets no place reads that too many sign-ins are waiting and that nothing was changed, or, at the start, that signing in or changing the account is temporarily unavailable. So one address cannot keep everybody else from signing in while the provider is slow, but two together can. Clients behind one proxy share its eight places.

For server sign-in limits, enable authentication policy administration, grant `platform.settings.server.manage` in Authorization's `FP_SETTINGS_ADMIN_ORGANIZATION` and admit the administrative signer for `identity:administer-server-provider-policy`. Identity also checks current installation account administration. Set `localProviderId` alongside `localAuth` on both Gateways to the local provider ID configured in Identity. Without this ID a legacy Gateway skips the local provider check before submitting credentials and refuses to configure a server restriction. Identity still enforces the policy when establishing a session. The complete-suite installer sets this on both deployment targets. Provider enrollment, activation and multi-factor requirements are unchanged.

Enable native organization sign-in policy with `authenticationPolicyAdministration: true` on the administrative origin. Admit the dedicated administrative signer for `identity:administer-provider-policy` and provision the scoped `platform.organizations.authentication.manage` grant in Authorization. The Identity service requires current installation account administration for this workflow.

Use the `__Host-fp_session` cookie and an explicit `X-FP-Organization`
header. Authorization evaluates the route's permission in that organization.
Forwarded requests carry a short-lived route-scoped delegation for
`fp.authorization`. Applications verify it before performing an operation
and enforce their own resource permissions. The gateway drops browser
cookies and caller-supplied identity headers.

A path `/api/v1/capabilities/{capability}/v{major}/...` names a capability
instead of a plugin (PRD 0054). The gateway asks the Registry which provider
the organization binds, appends the rest of the path to that provider's
offered route and then resolves, authorizes and delegates as for a direct
call. The binding is resolved again at every recheck, so a provider change
ends open streams. A route nested below the offered one is refused.

The Administration origin serves `/api/v1/admin/capability-providers` to
holders of `platform.providers.manage`. For a connection test the gateway
resolves the provider's route, connects with its client identity and has
Identity verify the workload's readiness proof. It calls no provider operation.

For an active HTTP/SSE response, the gateway repeats authoritative checks
on a one-second schedule and stops forwarding while a check is pending.
A check without an answer within two seconds is repeated until 4.5 seconds after the
last confirmed one; a refusal ends the stream at once. An unsent queue slot is bounded and
expired chunks are discarded. Closing the stream stops future releases
through that path. Over HTTP/1.1 the gateway then resets the client's
connection, which drops everything the kernel had not sent. An HTTP/2
connection carries other responses too, so only the refused response is reset
there; the kernel holds at most 128 KiB of unsent data for any client, and the gateway
about 16 KiB more for each request. Bytes
already on their way can still arrive, and bytes already delivered cannot be
recalled. This component currently
rejects WebSocket upgrades and caps buffered request bodies at 4 MiB.

An application receives a request only after the gateway has its whole body.
The proof that goes with it is made after the last byte, so access that was
withdrawn during a slow upload is refused. A body can take five minutes, which
is enough for 4 MiB at 14 KB each second, and ends with `408` when the client
sends nothing for 30 seconds. A body that is larger than 256 KiB or takes longer
than 20 ms first needs a session with access to the route. It then leaves
the shared request slots for one of 24 upload slots, at most 6 for each account
and 16 for each organization; more get `503`. Settings writes and package
admission on the administration origin follow the same rules, and so do
CardDAV and CalDAV requests, with at most 256 KiB, once the device's password has
been checked. Contacts takes 200 KB for one contact with its photo.

These uploads are held in memory, so do not lower the container's memory limit of
512 MiB. You can raise it. On Compose, set `mem_limit` of the services `app` and
`admin` in a file that `FP_COMPOSE_OVERRIDE` names. In the Helm chart, set the value
`gateway.memoryLimit`. `suite.sh` does not pass that value on yet.

An application also refuses a proof that expired while the request waited there,
and its answer does not tell the two apart. In a test of the seven applications
on one busy core none refused a member for that reason, so Authorization has no
separate code for it.

The shared request slots are 64, at most 32 for each account. Only requests with
a session or device password that was confirmed in the last 15 minutes take them;
access is still checked for every request, and signing out ends that. All other
requests share 32 slots of their own and wait up to two seconds for one. Open
answers, such as downloads, have 128 slots, at most 32 for each account and 96 for
each organization. A request waits up to a second for one before it gets `503`. An
answer keeps its slot until the connection has sent all of it, or the client takes
nothing for 30 seconds.

An application has five minutes to begin its answer. Then the request ends with
`504`. Once the answer has begun, it ends when the application sends nothing for two
minutes. There is no limit for the whole time of an answer that goes on.

CardDAV and CalDAV answers take the same slots, at most 16 for each device, and go to the device as it reads them,
whatever their size. One ends when the device takes nothing for 30 seconds, when its
password or access is withdrawn, and after ten minutes.

The gateway reads the files of the Shell, together at most 4 MiB, when it starts. All
clients get the same copy, and so do all that load the same application module. An update
of the Shell therefore needs a new container, as the supplied deployments start it. Other
answers of the platform itself, such as lists and settings, are held in memory until the
client has them. Requests for them have 96 slots, at most 16 for each session, as many
as a browser asks for at once, and 32 for each account. An answer above 4 KiB keeps its slot until it is sent.
All these files and answers end when the client takes nothing for 30 seconds. Files also
end after ten minutes, and answers after two, enough for 1 MiB at 9 KB each second. A test keeps 256 clients without a
session that stop reading, on either origin, below 256 MiB with the clients themselves.

An audit export is held in memory, up to 8 MiB, until the browser has all of it.
An account has one at a time and the gateway four. A further one gets `503` with the
code `EXPORT_LIMIT`. Like other downloads, an export ends when the browser takes
nothing for 30 seconds or the account may no longer read the records. It also ends
after ten minutes, which is enough for 8 MiB at 14 KB each second.

The gateway keeps up to 1,024 connections of members, at most 32 for each account,
and 256 others. When there are more others, one gives way: first one that is idle,
then one without a request, and among equals the oldest. An address with more than
16 of them loses its own before any other address does. An IPv6 address counts as
its /64 network. Clients behind one address, such as a proxy or NAT, share its part
until they have signed in. Each connection is an open file. At its start the gateway
raises its limit of open files as far as the container allows, and logs a warning
when that is less than 4,096.

The head of a request has at most 64 fields. HTTP/1 gives it 30 seconds
from its first byte, and 32 KiB. A new connection has 30 seconds for its first
request. Between two requests the gateway keeps an HTTP/1 connection for three
minutes, longer than reverse proxies keep theirs. An HTTP/2 connection has no such
limit, but it ends when the client does not answer a ping, sent every 30 seconds.
An idle connection without a confirmed member can still give way to a new one.
HTTP/2 allows 8 KiB for it, 16 requests at once and 512 KiB that no request has
read yet. A connection without a confirmed member runs four requests at once. The
others on it wait for at most two seconds. These waiting places belong to the
connection, so one busy client does not take those of another. Up to 1,024 requests
wait for the 32 slots above. More get `503` at once. A request whose two seconds in a
queue run out gets it too. When a request finds no slot, the log says
`Gateway refused a request: all of its places are taken`, at most once a second.

A head above these limits gets `431`. A browser may send each cookie as a field of
its own over HTTP/2, so many cookies count as many fields. Cookies that another
site sets for a shared parent domain come along too, and very large ones can lead
to `431`. Then remove them, or give FuzzyPeanut a domain that no other site shares.

The gateway tells fp_auth the client's address, which fp_auth needs for its limit
of failed sign-ins. It is the address of the connection, in a proof signed with
the session key (type `fp-client-address+jwt`, audience `fp.auth`). The gateway
does not read `X-Forwarded-For` or a similar header. It also passes on the cookie
`__Host-fp_browser`, by which fp_auth recognizes a browser that an account has
signed in on. A malformed or repeated one is left out.

The catalog (`GET /api/v1/registry/contributions`) leaves out an application when
one of its checks does not finish, for example while it restarts. A page that has
applications open names them in `X-FP-Open-Applications` (at most 16), and the
gateway lists those that it could not check in `unchecked`. It names only what the
same session could use within the last ten minutes, which it keeps in memory, for
at most 8,192 entries. In every other case, also after a restart of the gateway,
the application is left out without a word, as one that is refused or does not
exist.

When the gateway or Identity has no free place for the catalog or for the list of
organizations, the `503` carries `Retry-After: 1`. So does a catalog for which the
Registry answered `503`, whatever its reason was. The Shell then waits that long, and
up to half a second more at random, and has only one question open. Two late
questions shortly before the end do not wait. This never extends the 4.5 seconds
after which the Shell closes an application that is not confirmed.
A `503` for another reason, also when the Registry gives no answer, has no such header.
A catalog that lacks an open application for this reason says `retryAfter: 1` next to
`unchecked`.

The supplied deployments have no proxy in front of the gateway. If you add one,
let it wait five minutes for a whole request. A shorter limit on the time for
reading a request stops uploads on slow connections. Let the proxy close an idle
connection to the gateway after at most two minutes (nginx does so after one).
If it keeps them for more than three minutes, a request can meet the end of its
connection, and the client gets `502` now and then. All clients then have the
proxy's address, see [the installation guide](../../INSTALL.md#clients-that-share-one-address).

When a check cannot be completed, the client gets the status 503 without
the reason. The gateway's log has one line that names the service, its path
and the time: `Gateway upstream registry/internal/v1/registry/applications
answered 503 after 1802 ms`. When each service was quick enough and all of them
together were not, the line is `Gateway gave up a request: its checks together
took longer than 2000 ms`. It never contains an answer's body, a proof or a
header. Reads of settings on the Administration origin also carry
`{"code": "SETTINGS_UNAVAILABLE"}`.

Closing an upstream request also cannot roll back an operation the application
already accepted. Application services enforce current resource authorization
at their own transaction and subscription boundaries.
