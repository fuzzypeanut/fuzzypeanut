# DAV capability 1.0

The Gateway serves CardDAV at `/dav/carddav/` and CalDAV at `/dav/caldav/` for connected devices. It names no
application. In each organization it forwards to the application that provides the protocol's capability, which the
Registry resolves ([handoff 1.14](../registry/handoff-v1.md)).

## Declaration

An application provides a protocol by declaring, in its own namespace, the capability `<plugin ID>.carddav` or
`<plugin ID>.caldav`, version `1.0.0`. The capability names the route that serves it and that route's contract:

```json
{"id": "org.fuzzypeanut.contacts.carddav", "version": "1.0.0", "route": "personal",
 "contract": {"path": "/contacts.openapi.json", "digest": "sha256:..."}}
```

Contacts provides `carddav` and Calendar provides `caldav`. If no active application provides a protocol, its
requests fail. If several do, the Registry refuses to choose and the requests fail. An administrator removes one.

## Served paths

Below the route prefix `P` that the Registry returns, the provider serves:

| Protocol | DAV namespace | Device issue: collections | Device issue: scope check |
| --- | --- | --- | --- |
| `carddav` | `P/dav/` (RFC 6352) | `GET P/books` | `POST P/device-books` |
| `caldav` | `P/dav/` (RFC 4791) | `GET P/calendars` | `POST P/device-calendars` |

The Gateway maps `/dav/<protocol>/<suffix>` to `P/dav/<suffix>`. It resolves and authorizes every request path
through route resolution, which must name the same plugin and candidate as the provider.

## Connected-device proofs

A device presents a connected-device credential, not a session. The Gateway asks Identity for the credential's
organization, resolves the provider there, and then asks Identity again with the resolved route's owner, permission and
route ID. Identity binds the delegated proof to that route and to the credential's protocol and books. A provider must
refuse a device proof whose protocol is not its own.
