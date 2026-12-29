# DAV capability 1.1

The Gateway serves CardDAV at `/dav/carddav/`, CalDAV at `/dav/caldav/` and, since 1.1, WebDAV at `/dav/webdav/` for
connected devices. It names no application. In each organization it forwards to the application that provides the
protocol's capability, which the Registry resolves ([handoff 1.14](../registry/handoff-v1.md)).

## Declaration

An application provides a protocol by declaring, in its own namespace, the capability `<plugin ID>.carddav`,
`<plugin ID>.caldav` or `<plugin ID>.webdav`, version `1.0.0`. The capability names the route that serves it and that
route's contract:

```json
{"id": "org.fuzzypeanut.contacts.carddav", "version": "1.0.0", "route": "personal",
 "contract": {"path": "/contacts.openapi.json", "digest": "sha256:..."}}
```

Contacts provides `carddav`, Calendar provides `caldav` and Files provides `webdav`. If no active application provides
a protocol, its requests fail. If several do, the Registry refuses to choose and the requests fail. An administrator
removes one.

An administrator can [select another provider](../plugin-manifest.md#implementing-another-packages-capability) for the
capability. That provider then serves the protocol, and the application that owns the capability does not. It must serve
the paths below, and members need access to its route. An application cannot declare that it holds no data, so such a
selection is possible only while the application has never run or after its data was purged. The Registry must know the
application's signed package, which it does once the package was fetched for an installation. Otherwise the selected
provider does not serve the protocol, and the Capability providers page says so.

## Served paths

Below the route prefix `P` that the Registry returns, the provider serves:

| Protocol | DAV namespace | Device issue: collections | Device issue: scope check |
| --- | --- | --- | --- |
| `carddav` | `P/dav/` (RFC 6352) | `GET P/books` | `POST P/device-books` |
| `caldav` | `P/dav/` (RFC 4791) | `GET P/calendars` | `POST P/device-calendars` |
| `webdav` | `P/dav/` (RFC 4918) | `GET P/usage` | `POST P/device-scope` |

The Gateway maps `/dav/<protocol>/<suffix>` to `P/dav/<suffix>`. It resolves and authorizes every request path
through route resolution, which must name the same plugin and candidate as the provider. The provider writes hrefs in
the public namespace `/dav/<protocol>/`.

## WebDAV (1.1)

- **Scope.** A WebDAV credential has the one scope `personal`: the member's own files. The scope check answers
  `{"allowed": true}` only for `{"books": ["personal"]}`.
- **Paths.** Each path segment is percent-encoded UTF-8 that decodes to a valid name: not empty, `.` or `..`, and
  without `/`, `\` or control characters, at most 255 bytes. The Gateway refuses anything else before any lookup and
  forwards the suffix as sent. A `Destination` must name `/dav/webdav/` on the same origin (otherwise `502`).
- **Methods and headers.** OPTIONS, PROPFIND, PROPPATCH, GET, HEAD, PUT, DELETE, MKCOL, COPY, MOVE, LOCK and UNLOCK.
  The Gateway forwards `Depth`, `Content-Type`, `Content-Length`, `If`, `If-Match`, `If-None-Match`, `Destination`,
  `Overwrite`, `Timeout`, `Lock-Token` and `Range`. It returns `Content-Type`, `Content-Length`, `ETag`,
  `Last-Modified`, `DAV`, `Allow`, `Location`, `Lock-Token`, `Content-Range` and `Accept-Ranges`.
- **Bodies stream** in both directions without the 4 MiB API limit. The provider bounds requests by its own quota and
  size limits. While a body is open, the Gateway checks the credential, the member's policy and the provider's route
  again every second, and ends the transfer when any of them no longer holds. It repeats a check that gets no answer
  for up to 4.5 seconds. A provider must store nothing from an upload that ends early. Identity records one use of
  the credential for each request, and a refusal if a withdrawn credential, policy or route ends the transfer. The
  transfer does not wait for a record of a policy or route refusal, so that one is missing if Identity does not answer.
- **Slots.** A Gateway carries at most 16 WebDAV requests of one credential at a time, 32 of one account, 48 of one
  organization and 64 in all; more get `503`. An upload whose device sends nothing for 30 seconds ends with `408`, and a
  download whose device takes nothing for 30 seconds is closed.
- **Locks** are answered so desktop clients mount read-write (`DAV: 1, 2`). A provider may answer them without
  excluding other writers, and must say so. Files does.

## Connected-device proofs

A device presents a connected-device credential, not a session. The Gateway asks Identity for the credential's
organization, resolves the provider there, and then asks Identity again with the resolved route's owner, permission and
route ID. Identity binds the delegated proof to that route and to the credential's protocol and books. A provider must
refuse a device proof whose protocol is not its own, and must refuse device proofs on every other endpoint it serves.
