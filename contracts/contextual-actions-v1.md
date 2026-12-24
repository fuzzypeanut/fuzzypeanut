# Contextual actions 1.0.0

An application (the *host*) declares an extension point it owns. Another application (the *provider*) contributes an
action to it. The Shell shows the action inside the host to every member who may use the provider, and removes it when
the provider is uninstalled, disabled or the member loses access. Neither application depends on the other.
[PRD 0042](../prds/Done/0042-cross-app-contextual-actions.md) records the decision and the acceptance evidence.

## Declarations

The host declares the point in `registrations.extensionPoints` of manifest 1.0.0. The point ID is in the host's
namespace. Its `contract` is a JSON Schema artifact, signed with the host package, that keeps to this profile:

- a JSON object with `"type": "object"`, `"additionalProperties": false` and `properties`. Only `$schema` (draft
  2020-12), `title` and `description` may also appear;
- 1 to 16 properties. A name starts with a lower-case letter and has only letters and digits, at most 64 characters;
- each property has `"type": "string"` and `maxLength` from 1 to 1024. It may have `format` `uuid` or `email`, and
  `title` and `description`. Nothing else is allowed, so there are no references, remote or local.

```json
{"$schema": "https://json-schema.org/draft/2020-12/schema", "type": "object", "additionalProperties": false,
 "properties": {"id": {"type": "string", "format": "uuid", "maxLength": 36},
                "email": {"type": "string", "format": "email", "maxLength": 254},
                "displayName": {"type": "string", "maxLength": 200}}}
```

The provider declares one `registrations.contributions` entry per action. `context` is optional: at most 16 property
names of the point contract. They are the only values the provider receives; without `context` it receives none.

```json
{"id": "create-meeting", "point": "org.fuzzypeanut.contacts.contact-actions", "version": "1.0.0",
 "handler": "create-meeting", "label": "Create meeting", "order": 100,
 "permission": "org.fuzzypeanut.calendar.personal", "context": ["email", "displayName"]}
```

- `permission` must be the permission of one of the provider's own routes.
- `handler` is a key that only the provider's frontend interprets, never a path or URL.
- A contribution adds no dependency or capability edge.

Installations must support `context` before admitting a package that uses it.

## Registry

| Refusal | When |
|---|---|
| `INVALID_MANIFEST` | `context` is not a list of at most 16 unique property names. |
| `REFERENCE_UNKNOWN` | `permission` is not the permission of one of the provider's routes. |
| `CONTRACT_MISMATCH` | At admission, an extension point contract is outside the profile above. |

The Registry serves a contribution of an active provider whose point an active host declares. The point version must
have the contribution's major version and at least its minor version, every `context` name must be a property of the
point contract, and the provider route that carries the permission must be approved. The operator diagnostic
`fp-registry catalog optional-capabilities ORGANIZATION` lists each contribution under `actions` with its status:
`served`, `unknown-point`, `incompatible`, `unknown-field` or `permission-unavailable`.

## Gateway and browser catalog

For each request and member, the Gateway keeps an action only when the host and the provider are both in the member's
authorized catalog at the candidates the Registry resolved, both are launchable, and the member passes authorization of
the provider route that carries the permission. The checks run concurrently with the optional capability checks under
the same 650 ms bound. A failed, denied or slow check drops the action, never the catalog.

`GET /api/v1/registry/contributions` carries the result in two additive fields (Shell v1 OpenAPI):

- `actions`: `id` (`<providerPluginId>/<contributionId>`), `host`, `point`, `pointVersion`, `provider`, `label`,
  `order`, `handler`, `context`;
- `points`: for each point with an action, its `fields` with `maxLength` and optional `format`.

## Shell

The mount context gains `actions.mount(element, {point, values})`, which returns the function that removes the menu.
The Shell draws a design-system menu into `element`, which must be inside the host's own container. It lists only
actions for points the mounted host declares, ordered by `order` and then by ID, and draws nothing when none applies.
It redraws the menu on every catalog refresh (every 2 s).

A host can also call `actions.subscribeProviders(point, listener)` to follow the authorized contributors to one of
its points. The listener receives an immutable list of provider IDs immediately and on changes, in menu order without
duplicates. Points owned by another host, missing points and unavailable actions contribute nothing. The returned
function stops delivery, as does unmounting. This carries no context and grants no permission. Calls to a provider
still require its authorized route.

When the member chooses an action, the Shell fetches the catalog again and looks the action up there. If the action is
gone it shows "This action is no longer available." and stays in the host. Otherwise it calls `values()`, keeps only
the contribution's `context` fields and checks each against the point's constraints; any invalid value refuses the
whole action. It then navigates to `/apps/{organization}/{provider}/` and mounts the provider with a one-shot
`action: {handler, values}` in the mount context. The values stay in memory; they never reach the address bar, history
or a log, and a reload drops them.

The provider treats the values as untrusted input. A handler only pre-fills the provider's own interface; the action
that follows, such as saving an event, is authorized and audited by the provider as usual.
