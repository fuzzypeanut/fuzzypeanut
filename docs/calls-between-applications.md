# Applications that work together

> **Draft.** This guide belongs to [PRD 0100](../prds/Todo/0100-application-services.md), which is in development and in no release. Names and limits can still change. The contract, [Calls between applications](../contracts/services/v1.md), decides where the two differ.

An application can offer operations to other applications. The mail application can hand a message to a help desk, for example. The platform finds the provider, checks the right and carries the call, so you store no address and no password of another application.

## Which way do you need?

| You want to | Use | Right | SDK |
| --- | --- | --- | --- |
| Show or change something of another application in your page | `context.services` in your module | The member's own access | TypeScript, browser |
| Do so in your backend while you handle a member's request | A call for a member | The member's own access, for at most 5 seconds | `call_for_member` |
| Do something when nobody is there, such as handing on new mail | A call by grant | A connection that an administrator confirmed | `call` |

Use a member's right wherever there is a member. A connection does not depend on what one person may see, so people have to decide about it with care.

Your application must work without the other one. It can be missing, disabled or older than yours at any time.

## Declare it in the manifest

A **provider** offers a platform interface with a capability in its own namespace:

```json
"provided": [{
  "id": "org.example.desk.receiver",
  "interface": "fp.mail.receiver",
  "version": "1.0.0",
  "contract": {"path": "/fp.mail.receiver-1.0.0.openapi.json", "digest": "sha256:…"},
  "route": "receiver"
}]
```

A **consumer** says that it uses the interface:

```json
"consumed": [{
  "id": "fp.mail.receiver",
  "range": ">=1.0.0 <2.0.0",
  "contract": {"path": "/fp.mail.receiver-1.0.0.openapi.json", "digest": "sha256:…"},
  "optional": true,
  "providers": "many",
  "returnRoute": "parts"
}]
```

- `contract` is the published file, byte for byte. [interfaces.json](../contracts/services/interfaces.json) lists the files and their digests.
- `providers` is `many` for every provider of the interface, or `one` for the provider that an administrator selects.
- `returnRoute` is the route on which the provider may call you back. Leave it out if the interface has no return operations.
- Your own capability can be called too, without a platform interface. Mark each operation that applications may call in its OpenAPI file with `x-fp-service-call`: `member`, `call` or `return`. Nothing else can be called.

The [manifest reference](../contracts/plugin-manifest.md#interfaces-and-calls-between-applications) has all rules and error codes.

A declaration gives no right. It only opens the way to the Gateway for your workload. Your backend finds the address in `services` of its `application.json`. The entry is absent on an older platform; every call then ends with `Unavailable`.

## Connect two applications

1. In your page, a member with the permission `platform.connections.manage` picks a destination of the provider, such as a queue. The provider lists only destinations that this member may open to other applications.
2. Your page requests the connection with `serviceGrants.request` from `@fuzzypeanut/sdk`. Keep the request ID and use it again if the answer is lost. Store the `grantId` of the answer in your own record.
3. An administrator confirms it in the Administrative Shell, on the page "Connections between applications". Your page cannot do that and should say where it happens. A request ends after 7 days.
4. Your backend asks `grant_states` and starts when the grant is `valid`.

Compare the target of the grant with your own record before you use it. Do not try to repair a withdrawn connection: it never comes back, and a new one has a new ID.

| State | What to do |
| --- | --- |
| `requested` | Wait. Tell the member that a confirmation is missing. |
| `valid` | Work |
| `paused` | Keep the work and ask again later. `reason` says why. |
| `withdrawn`, `unknown` | Stop. Ask for a new connection. |

If the question itself fails, you know nothing about the state. Keep the work and ask again. Never treat a failure as a withdrawal.

## Call

```python
import json
from pathlib import Path

from fuzzypeanut_sdk.services import Refused, Retry, Services, Unavailable, Unknown, retry_pause

application = json.loads(Path("/run/fp/workload/application.json").read_text())
services = Services.from_application(application, sign, cafile="/run/fp/workload/gateway-ca.crt")


def deliver(job):
    """`sign` signs bytes with the workload's Ed25519 key. `job` is a stored record of your application."""
    try:
        answer = services.call(job.grant_id, "POST", "/deliveries", body=job.body, content_type="application/json")
    except (Retry, Unavailable) as error:
        return job.again_in(retry_pause(job.failures, error))  # the provider did not get it
    except Unknown as error:
        return job.outcome_unknown(retry_pause(job.failures, error))  # it may have arrived
    except Refused as error:
        return job.stop(error.code)
    return job.answered(answer.status, answer.json())
```

The answers of the platform have four kinds, and the kind decides what you do:

| Kind | Did the provider get it? | What to do |
| --- | --- | --- |
| `Retry` | No | Try again, and wait longer each time |
| `Unavailable` | No | Try again later |
| `Refused` | No | Stop. The same request will not work. |
| `Unknown` | Perhaps | Repeat only if the interface allows it, with the same operation ID. Otherwise show a person that the outcome is unknown. |

Every other answer comes from the provider, with the status that it chose, also 404 or 503.

- Store the work and its ID **before** you call. A restart must not create a second ID for the same work.
- The platform and the SDK repeat nothing.
- A request and an answer have at most 4 MiB. A call by grant has 20 seconds in all.
- In Python the functions block. Call them from a thread in an asynchronous server. The Rust and TypeScript SDKs have the same functions as `async`.

## Be called

Ask who is calling **before** you read or write anything:

```python
from fuzzypeanut_sdk.services import Refused, Retry, handling


def receive(request):
    try:
        call = services.verify(request.headers.get("X-FP-Service-Call"), request.method, request.operation,
                               request.body, request.headers.get("Authorization"))
    except Refused:
        return 403, None
    except Retry:
        return 503, None  # nothing was decided
    if call.interface != "fp.mail.receiver" or call.major != 1 or call.grant is None or call.grant.direction != "call":
        return 403, None
    with handling(call):
        return store(call.organization_id, call.grant.destination_id, request.body)
```

`request.operation` is the path below your offered route, with its query. `request.body` has the bytes exactly as they arrived.

- **The verified answer is the only source** for the organization, the calling application, the member and the destination. A destination in the body or path decides nothing.
- Every operation for applications needs the token. A member's ordinary request at such an operation gets 403.
- With a member, `call.member_id` is set and there is no grant. Check the member's delegation as in every other request.
- Everything in the body comes from outside, also when the caller is known. Check it like the input of a stranger.
- The answer holds for 4 seconds. Before a lasting effect that comes later, ask `grant_states` and check `allows`.
- Store the caller's operation ID together with the effect, in one transaction. A repeat with the same ID gives the first result and has no second effect.
- Answer quickly and do long work afterwards. Do not call back while you answer if you can avoid it: that needs a second place, and there may be none.
- `handling` names this call as the reason of the calls that you make inside it, so that two applications cannot call each other without end. A chain ends after three calls. Work that you store and do later needs a rule of its own against loops.

If you offer an interface that is used by grant, you also answer `GET /destinations` and `GET /destinations/{destinationId}`, as [Destinations](../contracts/services/v1.md#destinations) describes. Return only what this member may open to other applications, and give each destination an ID that is never used again. Let the people who manage a destination close it for applications in your own settings.

## From your page

```ts
if (context.services) {
  const providers = await context.services.providers('fp.mail.receiver', 1)
  const answer = await context.services.request(providers[0].pluginId, 'fp.mail.receiver', 1, '/destinations')
}
```

`context.services` is absent on an older Shell, and the list can be empty. You name an application and an operation, never an address. Only operations without `x-fp-service-call` can be used here. Show names and labels of other applications as text, never as HTML.

## Logs and records

Write IDs, codes and times to your log. Leave out bodies, labels, tokens and addresses. The platform records connections and refused calls for Audit, also without content.

## Test it

- [Conformance kit for `fp.mail.receiver`](../contracts/services/conformance/README.md): checks both sides of the interface in the build of your application, with a stand-in for Authorization. Copy it unchanged.
- [Test vectors](../contracts/fixtures/service-call-vectors.json): only needed if you do not use an SDK.
- Test yourself: the other application is missing, a connection is withdrawn while a call runs, an answer is lost, the same delivery arrives twice, and your application starts again in the middle of the work.
