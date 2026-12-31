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
- `providers` is `many` for every provider of the interface, or `one` for the application that an administrator selects. With `one`, nobody serves the interface until the administrator has selected, also if only one application offers it. See [the rules](../contracts/plugin-manifest.md#selecting-an-application-for-an-interface).
- `optional` is always `true` for an interface. Your application must work without a provider.
- `returnRoute` is the route on which the provider may call you back. Leave it out if the interface has no return operations.
- Your own capability can be called too, without a platform interface. Mark each operation that applications may call in its OpenAPI file with `x-fp-service-call`: `member`, `call` or `return`. Nothing else can be called.

The [manifest reference](../contracts/plugin-manifest.md#interfaces-and-calls-between-applications) has all rules and error codes.

A declaration gives no right. It only opens the way to the Gateway for your workload. Your backend finds the address in `services` of its `application.json`. The entry is absent on an older platform; every call then ends with `Unavailable`.

## Connect two applications

1. In your page, a member with the permission `platform.connections.manage` picks a destination of the provider, such as a queue. The provider lists only destinations that this member may open to other applications.
2. Your page requests the connection with `serviceGrants.request` from `@fuzzypeanut/sdk`. Keep the request ID and use it again if the answer is lost. Store the `grantId` of the answer in your own record. Without the package, send `POST /api/v1/services/grants` yourself, as [the contract](../contracts/services/v1.openapi.json) describes it.
3. An administrator confirms it in the Administrative Shell, on the page "Connections between applications". Your page cannot do that and should say where it happens. A request ends after 7 days.
4. Your backend asks `grant_states` and starts when the grant is `valid`.

Use a grant only while it is `valid`, and compare its target with your own record first. Do not try to repair a withdrawn connection: it never comes back, and a new one has a new ID.

| State | What to do |
| --- | --- |
| `requested` | Wait. Tell the member that a confirmation is missing. A call would get `Refused` with the code `NOT_CONFIRMED`, which means the same. |
| `valid` | Work |
| `paused` | Keep the work and ask again later. `reason` says why. |
| `withdrawn`, `unknown` | Stop, and keep the waiting work for a person. Ask for a new connection. |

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
        if error.code == "NOT_CONFIRMED":
            return job.wait_for_confirmation()
        return job.stop(error.code)
    if answer.status not in (200, 201):  # what the interface names as success
        return job.failed_at_provider(answer.status, answer.retry_after)
    try:
        return job.answered(answer.json())
    except (ValueError, KeyError, TypeError):  # not what the interface says, so it may have arrived
        return job.outcome_unknown(retry_pause(job.failures))
```

The answers of the platform have four kinds, and the kind decides what you do:

| Kind | Did the provider get it? | What to do |
| --- | --- | --- |
| `Retry` | No | Try again, and wait longer each time |
| `Unavailable` | No | Try again later |
| `Refused` | No | Stop. The same request will not work. Only `NOT_CONFIRMED` means: wait for the administrator. |
| `Unknown` | Perhaps | Repeat only if the interface allows it, with the same operation ID. Otherwise show a person that the outcome is unknown. |

Every other answer comes from the provider, with the status that it chose, also 404 or 503. Look at the status before you read the body. The interface says which statuses may be repeated. If the provider names a time in `Retry-After`, wait at least that long, up to a limit of your own. A success with a body that is not what the interface says is an unknown outcome.

**To stop does not mean to delete.** Keep the stored work and show it to a person, who can try again or discard it. Never send waiting work through a new connection by yourself: a person may have chosen another destination for a reason.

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
        return store(call.organization_id, call.caller_plugin_id, call.grant.destination_id, request.body)
```

`store` is your own function. In one transaction, it first looks for the operation ID and gives a repeat its first result. Only for a new one does it check the destination, and then it stores the work.

`request.operation` is the path below your offered route, with its query, and `request.body` is the body. Pass both exactly as they arrived. A path that your framework has decoded and put together again does not fit the token, and the answer is `Refused`.

- **The verified answer is the only source** for the organization, the calling application, the member and the destination. A destination in the body or path decides nothing.
- Every operation for applications needs the token. Without a token that is accepted, answer 401 or 403.
- With a member, `call.member_id` is set and there is no grant. Check the member's delegation as in every other request.
- Everything in the body comes from outside, also when the caller is known. Check it like the input of a stranger.
- Check before every new effect that the destination is still open to applications. A grant does not say so, because the people who manage the destination can close it without the administrator. A repeat of something that you have stored still gets its first result, also when the destination is closed or gone now. The interface names the answers: `fp.mail.receiver` has 503 `DESTINATION_UNAVAILABLE` for a closed destination and 404 for one that is gone.
- Store the caller's operation ID together with the effect, in one transaction, **for the organization and the calling application of the verified answer**. Two applications can send the same ID, and neither may get the result of the other. A repeat with the same ID and content gives the first result and has no second effect. The same ID with other content is a conflict.
- Answer quickly and do long work afterwards. Do not call back while you answer if you can avoid it: that needs a second place, and there may be none.
- `handling` names this call as the reason of the calls that you make inside it, so that two applications cannot call each other without end. A chain ends after three calls. It reaches a function that you start with `asyncio.to_thread`, but not a thread of your own; use `handling` again there. Work that you store and do later needs a rule of its own against loops.

### Effects that take longer

The verified answer holds for 4 seconds, and `call.current` says whether it still does. Finish the lasting effect within this time. If you cannot:

- **By grant:** ask `grant_states` just before the effect and go on only if `allows` is true.
- **For a member:** there is no grant to ask about. Check the member's access again just before the effect, as for any long work of a member, or do not have the effect.

The verified answer does not say whether an application is disabled. If an effect must not follow a disabling, ask `grant_states` before it in any case, also within the 4 seconds. By grant, `allows` is false when either application is disabled. For a member, ask with an empty list: `application_active` then speaks for your own application only.

### Destinations

If you offer an interface that is used by grant, you also answer `GET /destinations` and `GET /destinations/{destinationId}`, as [Destinations](../contracts/services/v1.md#destinations) describes. Return only what this member may open to other applications, and give each destination an ID that is never used again. Answer the second one without a call to another application, because the member's delegation of this request cannot be used for one. Let the people who manage a destination close it for applications in your own settings.

### Your return route

If your application is the consumer and offers return operations, `returnRoute` is a door of its own, with the same check of the token. The grant proves only that this provider may call you, not that it may read what it names. So:

- accept only the direction `return` and the interface that you declared;
- look the record up with the organization, the grant, the calling application and the destination, all from the verified answer;
- answer everything else with 404, whether the record exists or not.

For a delivery, this means that a provider can read the parts of the messages that you delivered to it through this grant, and nothing else.

## From your page

```ts
if (context.services) {
  const providers = await context.services.providers('fp.mail.receiver', 1)
  const answer = await context.services.request(providers[0].pluginId, 'fp.mail.receiver', 1, '/destinations')
}
```

`context.services` is absent on an older Shell, and the list can be empty. You name an application and an operation, never an address. Only operations without `x-fp-service-call` can be used here. Show names and labels of other applications as text, never as HTML.

## Let a member rewrite text with AI

> Part of [PRD 0103](../prds/Todo/0103-ai-capability.md), also a draft. The [contract of the window](../contracts/text-assistant-v1.md) decides.

You need no model, key or address, and no server code. Declare the interface as optional, with `"providers": "one"`, and open the window from your page:

```ts
const [provider] = await context.services?.providers('fp.ai.text-generation', 1) ?? []
// Show the command only if context.textAssistant and provider exist.
button.onclick = async () => {
  const place = rememberSelection()
  const result = await context.textAssistant.open(provider.pluginId, {text: selectedText(), use: 'replace'})
  if (result) replaceIfUnchanged(place, result.text)
}
```

- Call `open` directly in the click. One window is open at a time.
- Hand over only what the member selected. The window shows it and sends nothing before the member says so.
- The answer is untrusted text. Insert it as plain text, as an ordinary change that can be undone. If the place has changed meanwhile, offer the text for copying instead.
- `null` means that there is nothing to do. The other application may be missing at any time.

Your page cannot generate text without this window: the operations for it are marked `x-fp-browser: provider`, and `context.services.request` refuses them.

**Without a member**, for example to suggest a queue for a message, your backend uses `/jobs` of the interface by grant. An administrator confirms the grant for one connection of the organization. Send only what the task needs, check the answer against the labels that you sent, and show it as a suggestion that a person confirms.

## Delete a secret when its member loses access

> Part of [PRD 0103](../prds/Todo/0103-ai-capability.md), also a draft. The operations are in [Authorization](../contracts/authorization/v1.openapi.json).

If your application keeps something that a member entered for themselves, such as a key for another service, it must not outlive that member's access:

1. When it is saved, call `openAccessHolds` and store the `holdId` with it.
2. Before each use, call `checkAccessHolds`. The answer is usable for 4 seconds. Without an answer, do not use the secret.
3. At the start and regularly, at least once an hour, check all holds, at most 100 in a question. Delete what belongs to a hold that is `ended`, also if the member has access again.
4. For `unknown`, an error or no answer: do not use the secret, and do not delete it.

A release of your application that replaces the permission or changes the version of the route ends the holds too.

Also call `readDataMark` at each start. If the mark differs from the one that you stored, somebody put an older backup back, so your data can hold a secret that a member has deleted since. Decide what must then be deleted or confirmed again, and store the new mark in the same transaction. Without an answer, do not start work that depends on this.

## Logs and records

Write IDs, codes and times to your log. Leave out bodies, labels, tokens and addresses. The platform records connections and refused calls for Audit, also without content.

## Test it

- [Conformance kit for `fp.mail.receiver`](../contracts/services/conformance/README.md): checks both sides of the interface in the build of your application, with a stand-in for Authorization. Copy it unchanged.
- [Test vectors](../contracts/fixtures/service-call-vectors.json): only needed if you do not use an SDK.
- Test yourself: the other application is missing, a connection is withdrawn while a call runs, an answer is lost, the same delivery arrives twice, and your application starts again in the middle of the work.
