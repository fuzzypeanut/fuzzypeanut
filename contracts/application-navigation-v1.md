# Application navigation declaration 1.0.0

A signed application package with a frontend may add an optional declaration to its existing manifest 1.0.0 registrations.

```json
{
  "registrations": {
    "navigation": {
      "version": "1.0.0",
      "parent": "org.fuzzypeanut.files"
    }
  }
}
```

The value of `parent` is a canonical plugin ID. Registry rejects a malformed ID, unsupported declaration version, self-reference, or declaration by a package without an application frontend. The declaration is signed with the rest of the manifest. Existing packages without a declaration continue to appear at the top level. Installations must support this optional field before admitting packages that use it.

The Gateway resolves relationships independently for each authenticated organization catalog. Both applications must be authorized and have approved, launchable frontend entries. A missing or inaccessible parent leaves the child at the top level and its ID is omitted from the browser projection. Edges in or leading into a cycle are discarded. The optional `navigationParent` field in the browser contributions response carries only a resolved relationship. It has no effect on authorization, dependency resolution, capability bindings, routes, upgrades, or application data.

The Shell uses ordinary links and separate disclosure buttons. Expanded groups are stored in the browser per account and organization. Deep links and history navigation reveal the active descendant's ancestors. The launcher continues to list independent applications.
