use serde_json::Value;
use std::collections::BTreeSet;

pub fn items(value: &Value) -> impl Iterator<Item = &Value> {
    value.as_array().into_iter().flatten()
}

fn text<'a>(value: &'a Value, field: &str) -> &'a str {
    value[field].as_str().unwrap_or_default()
}

fn unique<'a>(values: &'a Value, field: &str) -> Result<BTreeSet<&'a str>, &'static str> {
    let mut identifiers = BTreeSet::new();
    for item in items(values) {
        if !identifiers.insert(text(item, field)) {
            return Err("DUPLICATE_ID");
        }
    }
    Ok(identifiers)
}

fn nested(path: &str, base: &str) -> bool {
    path == base || path.strip_prefix(base).is_some_and(|suffix| suffix.starts_with('/'))
}

pub(crate) fn canonical_path(path: &str) -> bool {
    path.starts_with('/') && path[1..].split('/').all(|segment| {
        !segment.is_empty() && !matches!(segment, "." | "..")
            && segment.bytes().all(|byte| byte.is_ascii_alphanumeric() || b"-._~".contains(&byte))
    })
}

fn methods(route: &Value) -> BTreeSet<&str> {
    let mut methods: BTreeSet<_> = items(&route["methods"]).filter_map(Value::as_str).collect();
    if methods.contains("GET") {
        methods.insert("HEAD");
    }
    methods
}

/// Projects signed route declarations onto a pending, separately approved
/// operation. Destinations stay logical service IDs until runtime activation.
pub fn approved_routes(value: &Value, grants: &BTreeSet<String>) -> Vec<Value> {
    items(&value["registrations"]["routes"])
        .filter(|route| grants.contains(text(route, "permission")))
        .map(|route| serde_json::json!({
            "pluginId": text(value, "id"),
            "routeId": text(route, "id"),
            "prefix": text(route, "prefix"),
            "methods": methods(route),
            "destinationId": text(route, "service"),
            "permission": text(route, "permission")
        }))
        .collect()
}

/// PRD 0102: the replacements that an update by the installer carries over without an administrator. Each names the earlier
/// permission and its route, and the new permission and its route: `from`, `fromRouteId`, `action`, `routeId`. None if
/// RELEASE replaces a permission of RUNNING in a way that could allow more than before. Then nothing is carried over: once a
/// part is confirmed, the Shell does not propose the rest.
///
/// A new permission takes the place of an earlier one if RUNNING does not know it, so nobody decided about it yet, and if one
/// route with the earlier one served all that each of its routes accepts. Only approved routes count, because only they are
/// served. What the application itself does with a permission is not visible here.
fn carried_replacements(running: &Value, grants: &BTreeSet<String>, release: &Value, next: &BTreeSet<String>) -> Option<Vec<Value>> {
    let (before, after) = (approved_routes(running, grants), approved_routes(release, next));
    let accepts = |route: &Value, method: &Value| items(&route["methods"]).any(|accepted| accepted == method);
    let defined: BTreeSet<_> = items(&running["permissions"]["definitions"]).map(|definition| text(definition, "id")).collect();
    let mut carried = Vec::new();
    for definition in items(&release["permissions"]["definitions"]) {
        let action = text(definition, "id");
        // An earlier one that RUNNING does not have either was a matter for the update to RUNNING.
        for from in items(&definition["replaces"]).filter_map(Value::as_str).filter(|from| defined.contains(from)) {
            let opened: Vec<_> = after.iter().filter(|route| text(route, "permission") == action).collect();
            if defined.contains(action) || opened.is_empty() || !named_alike(running, from, release, action) {
                return None;
            }
            for route in opened {
                let prefix = text(route, "prefix");
                let mut source = None;
                for method in items(&route["methods"]) {
                    // The Registry resolves a request to the longest matching prefix.
                    let served = before.iter().filter(|other| accepts(other, method) && nested(prefix, text(other, "prefix")))
                        .max_by_key(|other| text(other, "prefix").len())?;
                    let id = text(served, "routeId");
                    // A rule can be for one route, so two of them do not become one.
                    if text(served, "permission") != from || source.is_some_and(|source| source != id) {
                        return None;
                    }
                    source = Some(id);
                    // A route below must still be there, or this one would take its requests.
                    if before.iter().any(|other| accepts(other, method) && text(other, "routeId") != id
                        && nested(text(other, "prefix"), prefix)
                        && !after.iter().any(|now| accepts(now, method) && text(now, "prefix") == text(other, "prefix")))
                    {
                        return None;
                    }
                }
                carried.push(serde_json::json!({"from":from, "fromRouteId":source?, "action":action, "routeId":text(route, "routeId")}));
            }
        }
    }
    Some(carried)
}

/// Whether everything else in RELEASE that names the permission ACTION, such as an AI tool or a provider, named FROM in RUNNING.
fn named_alike(running: &Value, from: &str, release: &Value, action: &str) -> bool {
    fn entries(manifest: &Value) -> impl Iterator<Item = (&str, &Value)> {
        manifest["registrations"].as_object().into_iter().flatten().filter(|(list, _)| *list != "routes")
            .map(|(list, entries)| (list.as_str(), entries))
            .chain([("providerDeclarations", &manifest["providerDeclarations"])])
            .flat_map(|(list, entries)| items(entries).map(move |entry| (list, entry)))
    }
    let names = |entry: &Value, permission: &str|
        entry["permission"] == permission || items(&entry["permissions"]).any(|named| named == permission);
    entries(release).filter(|(_, entry)| names(entry, action)).all(|(list, entry)| entries(running)
        .any(|(earlier, known)| earlier == list && known["id"] == entry["id"] && names(known, from)))
}

/// That decision as the installer reads it, with the approval GRANTS of RUNNING. `review`: the release replaces a permission
/// and an administrator has to decide.
pub fn carry_over(running: &Value, grants: &BTreeSet<String>, release: &Value) -> Value {
    let carried = carried_replacements(running, grants, release, &succeeding_grants(running, release, grants));
    serde_json::json!({"review":carried.is_none(), "replacements":carried.unwrap_or_default()})
}

/// What an update approves of RELEASE: the requests that were APPROVED before, and those for a permission of the plugin itself
/// that replaces an approved one. That opens its routes and gives nobody access: Authorization decides that for each person.
/// One that RUNNING defines already is not new: if it was not approved, an administrator left it out, and people may have it.
pub fn succeeding_grants(running: &Value, release: &Value, approved: &BTreeSet<String>) -> BTreeSet<String> {
    let known = |id: &str| items(&running["permissions"]["definitions"]).any(|definition| text(definition, "id") == id);
    let replaces = |id: &str| !known(id) && items(&release["permissions"]["definitions"]).filter(|definition| text(definition, "id") == id)
        .any(|definition| items(&definition["replaces"]).filter_map(Value::as_str).any(|earlier| approved.contains(earlier)));
    items(&release["permissions"]["requests"]).map(|request| text(request, "id"))
        .filter(|id| approved.contains(*id) || replaces(id)).map(str::to_owned).collect()
}

/// PRD 0066 S-2 and S-3: a package newly verified for admission declares its settings, `[]` if it has none, does not
/// use the withdrawn configuration contract, and as an infrastructure provider has no personal settings. `validate`
/// accepts all three so that packages admitted earlier keep running and can be upgraded or removed.
pub fn check_settings(value: &Value) -> Result<(), &'static str> {
    if items(&value["registrations"]["routes"])
        .any(|route| route["contract"]["path"] == "/contracts/plugin-configuration/v1.openapi.yaml")
    {
        return Err("CONFIGURATION_CONTRACT_WITHDRAWN");
    }
    if text(value, "category") == "infrastructure-provider"
        && items(&value["settings"]).any(|setting| items(&setting["levels"]).any(|level| level == "personal"))
    {
        return Err("PROVIDER_PERSONAL_SETTING");
    }
    if value["settings"].is_array() { Ok(()) } else { Err("SETTINGS_DECLARATION_REQUIRED") }
}

pub fn validate(value: &Value) -> Result<(), &'static str> {
    let id = text(value, "id");
    let owned = format!("{id}.");
    let registration = &value["registrations"];
    if let Some(navigation) = registration.get("navigation")
        && (text(navigation, "parent") == id || text(value, "category") != "application"
            || value["frontend"]["entrypoint"].as_str().is_none())
    {
        return Err("INVALID_NAVIGATION_PARENT");
    }
    let permissions = &value["permissions"];
    let capabilities = &value["capabilities"];
    let services = unique(&value["services"], "id")?;
    let routes = unique(&registration["routes"], "id")?;
    let grants = unique(&permissions["requests"], "id")?;
    unique(&capabilities["consumed"], "id")?;
    unique(&value["dependencies"], "id")?;
    unique(&registration["contributions"], "id")?;
    for definitions in [
        &permissions["definitions"], &capabilities["provided"], &registration["resourceTypes"],
        &registration["extensionPoints"], &registration["aiTools"], &value["providerDeclarations"],
        &value["settings"],
    ] {
        if unique(definitions, "id")?.iter().any(|name| !name.starts_with(&owned)) {
            return Err("NAMESPACE_VIOLATION");
        }
    }
    // A permission can take the place of earlier ones of this plugin. One that the package still defines is not replaced.
    let defined = unique(&permissions["definitions"], "id")?;
    for replaced in items(&permissions["definitions"]).flat_map(|definition| items(&definition["replaces"])) {
        let replaced = replaced.as_str().unwrap_or_default();
        if !replaced.starts_with(&owned) {
            return Err("NAMESPACE_VIOLATION");
        }
        if defined.contains(replaced) {
            return Err("DUPLICATE_ID");
        }
    }
    // Authorization takes at most 64 replacements, one for each route that a replacing permission opens, in one change.
    let replacements: usize = items(&permissions["definitions"]).map(|definition| items(&definition["replaces"]).count()
        * items(&value["registrations"]["routes"]).filter(|route| route["permission"] == definition["id"]).count()).sum();
    if replacements > 64 {
        return Err("REPLACEMENT_LIMIT");
    }
    // Settings can refer to private application records without publishing a resource capability.
    for setting in items(&value["settings"]) {
        unique(&setting["test"]["inputs"], "id")?;
        for field in ["perResource", "referenceType"] {
            if setting.get(field).is_some() && !text(setting, field).starts_with(&owned) {
                return Err("NAMESPACE_VIOLATION");
            }
        }
    }
    for direction in ["published", "subscribed"] {
        let mut names = BTreeSet::new();
        for event in items(&value["events"][direction]) {
            let name = text(event, "id");
            let version = semver::Version::parse(text(event, "version")).map_err(|_| "INVALID_VERSION_RANGE")?;
            if direction == "published" && !name.starts_with(&owned) {
                return Err("NAMESPACE_VIOLATION");
            }
            if !names.insert((name, version.major, version.minor, version.patch, version.pre)) {
                return Err("DUPLICATE_ID");
            }
            if !services.contains(text(event, "service")) {
                return Err("REFERENCE_UNKNOWN");
            }
        }
    }
    for service in items(&value["services"]) {
        if !service["migration"].is_null() && service["storage"]["database"].as_bool() != Some(true) {
            return Err("MIGRATION_POLICY");
        }
        // The platform may generate only secrets the service also references.
        let references: BTreeSet<_> = items(&service["secretRefs"]).filter_map(Value::as_str).collect();
        if items(&service["generatedSecrets"]).any(|name| name.as_str().is_none_or(|name| !references.contains(name))) {
            return Err("REFERENCE_UNKNOWN");
        }
    }
    if let Some(entry) = value["frontend"]["entrypoint"].as_str()
        && !unique(&value["frontend"]["assets"], "path")?.contains(entry)
    {
        return Err("REFERENCE_UNKNOWN");
    }
    for (index, route) in items(&registration["routes"]).enumerate() {
        let prefix = text(route, "prefix");
        let valid_namespace = prefix.strip_prefix("/api/v")
            .and_then(|tail| tail.split_once('/'))
            .is_some_and(|(major, route)| {
                major.parse::<u32>().is_ok_and(|value| value > 0 && value.to_string() == major)
                    && nested(route, &format!("plugins/{id}"))
            });
        if !canonical_path(prefix) || !valid_namespace {
            return Err("ROUTE_CONFLICT");
        }
        if !services.contains(text(route, "service")) || !grants.contains(text(route, "permission")) {
            return Err("REFERENCE_UNKNOWN");
        }
        // A route may sit beneath another route of the same plugin (for example a separately permissioned
        // administrative route); the Registry resolves a request to the longest matching prefix. Equal prefixes
        // with intersecting methods stay ambiguous.
        for previous in items(&registration["routes"]).take(index) {
            if prefix == text(previous, "prefix") && !methods(route).is_disjoint(&methods(previous)) {
                return Err("ROUTE_CONFLICT");
            }
        }
    }
    // A contribution is authorized like the provider route that carries its permission (contextual actions 1.0.0).
    let route_permissions: BTreeSet<_> = items(&registration["routes"]).map(|route| text(route, "permission")).collect();
    if items(&registration["contributions"]).any(|contribution| !route_permissions.contains(text(contribution, "permission"))) {
        return Err("REFERENCE_UNKNOWN");
    }
    for capability in items(&capabilities["provided"]) {
        if !routes.contains(text(capability, "route")) {
            return Err("REFERENCE_UNKNOWN");
        }
    }
    for tool in items(&registration["aiTools"]) {
        if !routes.contains(text(tool, "route"))
            || items(&tool["permissions"]).any(|p| p.as_str().is_none_or(|permission| !grants.contains(permission)))
        {
            return Err("REFERENCE_UNKNOWN");
        }
    }
    let (mut implemented, mut declared) = (BTreeSet::new(), BTreeSet::new());
    for provider in items(&value["providerDeclarations"]) {
        // One declaration states the limits, and any claim, of an offered capability. A second would contradict it.
        if !declared.insert(text(provider, "capability")) {
            return Err("DUPLICATE_ID");
        }
        // A claim to implement another package's capability. It binds nothing until an administrator selects it.
        if let Some(foreign) = provider["implements"].as_str() {
            if foreign.starts_with(&owned) {
                return Err("NAMESPACE_VIOLATION");
            }
            if !implemented.insert(foreign) {
                return Err("DUPLICATE_ID");
            }
        }
        let offer = items(&capabilities["provided"])
            .find(|item| text(item, "id") == text(provider, "capability"))
            .ok_or("REFERENCE_UNKNOWN")?;
        if !services.contains(text(provider, "service"))
            || items(&provider["permissions"]).any(|p| p.as_str().is_none_or(|permission| !grants.contains(permission)))
        {
            return Err("REFERENCE_UNKNOWN");
        }
        let version = semver::Version::parse(text(offer, "version")).map_err(|_| "INVALID_VERSION_RANGE")?;
        if !crate::version::matches(text(provider, "contractRange"), &version)? {
            return Err("CONTRACT_MISMATCH");
        }
        let supported: BTreeSet<_> = items(&provider["supportedFeatures"]).filter_map(Value::as_str).collect();
        if items(&provider["unsupportedFeatures"]).filter_map(Value::as_str).any(|feature| supported.contains(feature)) {
            return Err("CONTRACT_MISMATCH");
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::{carry_over, succeeding_grants, validate};
    use serde_json::json;
    use std::collections::BTreeSet;

    #[test]
    fn provider_range_applies_to_the_named_capability() {
        let mut manifest = json!({
            "id":"org.example.plugin",
            "services":[{"id":"api"}],
            "permissions":{"requests":[{"id":"org.example.plugin.read"}]},
            "registrations":{"routes":[{"id":"read","prefix":"/api/v1/plugins/org.example.plugin",
                "methods":["GET"],"service":"api","permission":"org.example.plugin.read"}]},
            "capabilities":{"provided":[
                {"id":"org.example.plugin.other","version":"2.1.0","route":"read"},
                {"id":"org.example.plugin.data","version":"1.0.0","route":"read"}]},
            "providerDeclarations":[{"id":"org.example.plugin.provider","service":"api",
                "capability":"org.example.plugin.data","contractRange":">=1.0.0 <2.0.0"}]
        });
        assert_eq!(validate(&manifest), Ok(()));
        manifest["providerDeclarations"][0]["contractRange"] = json!(">=2.0.0 <3.0.0");
        assert_eq!(validate(&manifest), Err("CONTRACT_MISMATCH"));
        manifest["providerDeclarations"][0]["capability"] = json!("org.example.plugin.other");
        assert_eq!(validate(&manifest), Ok(()));
        manifest["providerDeclarations"][0]["capability"] = json!("org.example.plugin.missing");
        assert_eq!(validate(&manifest), Err("REFERENCE_UNKNOWN"));
    }

    #[test]
    fn a_provider_may_claim_one_foreign_capability_once() {
        let manifest = |declarations: serde_json::Value| json!({
            "id":"org.example.plugin","services":[{"id":"api"}],
            "permissions":{"requests":[{"id":"org.example.plugin.read"}]},
            "registrations":{"routes":[{"id":"read","prefix":"/api/v1/plugins/org.example.plugin",
                "methods":["GET"],"service":"api","permission":"org.example.plugin.read"}]},
            "capabilities":{"provided":[{"id":"org.example.plugin.data","version":"1.0.0","route":"read"}]},
            "providerDeclarations":declarations});
        let declaration = |id: &str, implements: &str| json!({"id":id,"service":"api","implements":implements,
            "capability":"org.example.plugin.data","contractRange":">=1.0.0 <2.0.0"});
        let first = declaration("org.example.plugin.one", "org.other.files.store");
        assert_eq!(validate(&manifest(json!([first]))), Ok(()));
        assert_eq!(validate(&manifest(json!([declaration("org.example.plugin.one", "org.example.plugin.data")]))),
            Err("NAMESPACE_VIOLATION"));
        // The same offer declared twice, with the same or another claim.
        for implements in ["org.other.files.store", "org.other.files.archive"] {
            assert_eq!(validate(&manifest(json!([first, declaration("org.example.plugin.two", implements)]))),
                Err("DUPLICATE_ID"), "{implements}");
        }
        // Two offers claiming the same capability, then different ones.
        for (implements, expected) in [("org.other.files.store", Err("DUPLICATE_ID")), ("org.other.files.archive", Ok(()))] {
            let mut second = declaration("org.example.plugin.two", implements);
            second["capability"] = json!("org.example.plugin.more");
            let mut both = manifest(json!([first, second]));
            both["capabilities"]["provided"].as_array_mut().unwrap()
                .push(json!({"id":"org.example.plugin.more","version":"1.0.0","route":"read"}));
            assert_eq!(validate(&both), expected, "{implements}");
        }
    }

    #[test]
    fn nested_routes_are_allowed_and_equal_prefixes_conflict() {
        let manifest = |second: &str, methods: serde_json::Value| json!({"id":"org.example.app",
            "services":[{"id":"api","storage":{"database":false}}],
            "permissions":{"definitions":[{"id":"org.example.app.open"},{"id":"org.example.app.administer"}],
                "requests":[{"id":"org.example.app.open"},{"id":"org.example.app.administer"}]},
            "registrations":{"routes":[
                {"id":"workspace","prefix":"/api/v1/plugins/org.example.app","service":"api","methods":["GET","PUT"],
                 "permission":"org.example.app.open"},
                {"id":"administration","prefix":second,"service":"api","methods":methods,
                 "permission":"org.example.app.administer"}]}});
        assert_eq!(validate(&manifest("/api/v1/plugins/org.example.app/admin", json!(["GET","PUT"]))), Ok(()));
        assert_eq!(validate(&manifest("/api/v1/plugins/org.example.app", json!(["HEAD"]))), Err("ROUTE_CONFLICT"));
        assert_eq!(validate(&manifest("/api/v1/plugins/org.example.app", json!(["POST"]))), Ok(()));
        assert_eq!(validate(&manifest("/api/v1/plugins/org.example.other/admin", json!(["GET"]))), Err("ROUTE_CONFLICT"));
    }

    #[test]
    fn a_permission_replaces_only_earlier_ones_of_its_plugin() {
        let manifest = |replaced: &str| json!({"id":"org.example.app","permissions":{"definitions":[
            {"id":"org.example.app.read","replaces":[replaced]},{"id":"org.example.app.send","replaces":[replaced]}]}});
        assert_eq!(validate(&manifest("org.example.app.use")), Ok(()));
        assert_eq!(validate(&manifest("org.example.other.use")), Err("NAMESPACE_VIOLATION"));
        assert_eq!(validate(&manifest("org.example.app.send")), Err("DUPLICATE_ID"));
    }

    #[test]
    fn a_release_replaces_at_most_64_permissions() {
        let manifest = |count: usize| json!({"id":"org.example.app","permissions":{"definitions":[{"id":"org.example.app.read",
                "replaces":(0..count).map(|number| format!("org.example.app.old{number}")).collect::<Vec<_>>()}]},
            "registrations":{"routes":[{"id":"main","prefix":"/api/v1/plugins/org.example.app","methods":["GET"],
                "permission":"org.example.app.read"}]}});
        assert_ne!(validate(&manifest(64)), Err("REPLACEMENT_LIMIT"));
        assert_eq!(validate(&manifest(65)), Err("REPLACEMENT_LIMIT"));
    }

    #[test]
    fn an_update_carries_over_only_what_the_earlier_permission_opened() {
        const BASE: &str = "/api/v1/plugins/org.example.mail";
        type Permissions<'a> = &'a [(&'a str, &'a [&'a str])];
        type Route<'a> = (&'a str, &'a [&'a str], &'a str);
        fn id(name: &str) -> String { format!("org.example.mail.{name}") }
        // Permissions as (name, the ones it replaces), routes as (path below BASE, methods, permission).
        fn release(permissions: Permissions, routes: &[Route]) -> serde_json::Value {
            json!({"id":"org.example.mail",
                "permissions":{"requests":permissions.iter().map(|(name, _)| json!({"id":id(name)})).collect::<Vec<_>>(),
                    "definitions":permissions.iter().map(|(name, replaces)|
                        json!({"id":id(name),"replaces":replaces.iter().map(|name| id(name)).collect::<Vec<_>>()})).collect::<Vec<_>>()},
                "registrations":{"routes":routes.iter().enumerate().map(|(number, (path, methods, permission))|
                    json!({"id":format!("route{number}"),"prefix":format!("{BASE}{path}"),"methods":methods,
                        "permission":id(permission)})).collect::<Vec<_>>()}})
        }
        fn grants(names: &[&str]) -> BTreeSet<String> { names.iter().map(|name| id(name)).collect() }
        // The replacements as (the earlier route, the new permission, its route), all of `use`.
        fn decision(running: &serde_json::Value, approved: &[&str], release: &serde_json::Value) -> Option<Vec<[String; 3]>> {
            let answer = carry_over(running, &grants(approved), release);
            (answer["review"] == false).then(|| answer["replacements"].as_array().unwrap().iter().map(|item| {
                assert_eq!(item["from"], id("use"));
                ["fromRouteId", "action", "routeId"].map(|field| item[field].as_str().unwrap().replace("org.example.mail.", ""))
            }).collect())
        }
        const ALL: &[&str] = &["GET", "POST"];
        const OLD: &[&str] = &["use"];
        const SPLIT: Permissions = &[("read", OLD), ("send", OLD), ("administer", &[])];
        const ADMIN: Route = ("/admin", ALL, "administer");
        const APPROVED: &[&str] = &["use", "administer"];
        let running = release(&[("use", &[]), ("administer", &[])], &[("", ALL, "use"), ADMIN]);
        let carried = |permissions: Permissions, routes: &[Route]| decision(&running, APPROVED, &release(permissions, routes));
        let split = Some(vec![["route0", "read", "route0"].map(String::from), ["route0", "send", "route1"].map(String::from)]);
        assert_eq!(carried(SPLIT, &[("", ALL, "read"), ("/send", &["POST"], "send"), ADMIN]), split);
        // HEAD belongs to GET.
        assert_eq!(carried(SPLIT, &[("", &["HEAD"], "read"), ("/send", &["POST"], "send"), ADMIN]), split);
        assert_eq!(carried(&[("use", &[]), ("administer", &[]), ("more", &[])], &[("", ALL, "use")]), Some(vec![]));
        // The running release does not have the replaced one.
        assert_eq!(carried(&[("use", &["before"])], &[("", ALL, "use"), ADMIN]), Some(vec![]));
        let refused: &[(&str, Permissions, &[Route])] = &[
            ("a method that was closed", SPLIT, &[("", &["GET", "DELETE"], "read"), ("/send", ALL, "send"), ADMIN]),
            ("a path of another permission", SPLIT, &[("", ALL, "read"), ("/admin/log", ALL, "send"), ADMIN]),
            ("the route of another permission is gone", SPLIT, &[("", ALL, "read"), ("/send", ALL, "send")]),
            ("it is gone for one method", SPLIT, &[("", ALL, "read"), ("/send", ALL, "send"), ("/admin", &["GET"], "administer")]),
            ("one of the new ones opens nothing", SPLIT, &[("", ALL, "read"), ADMIN]),
            ("the new one existed", &[("administer", OLD)], &[("", ALL, "administer")]),
            ("two become one", &[("all", &["use", "administer"])], &[("", ALL, "all"), ("/admin", ALL, "all")]),
        ];
        for (reason, permissions, routes) in refused {
            assert_eq!(carried(permissions, routes), None, "{reason}");
        }
        // Only what was approved is served. The new route would take over the path of one that is not.
        let next = release(SPLIT, &[("", ALL, "read"), ("/send", ALL, "send"), ADMIN]);
        assert_eq!(decision(&running, &["administer"], &next), None, "the earlier one was not approved");
        let withdrawn = release(&[("read", OLD), ("log", &[])], &[("", ALL, "read"), ("/admin", ALL, "log")]);
        assert_eq!(decision(&running, APPROVED, &withdrawn), None, "the route below is not approved any more");
        let from = |routes: &[Route], next: &[Route]| decision(&release(&[("use", &[]), ("write", &[])], routes), &["use", "write"],
            &release(&[("read", OLD)], next));
        assert_eq!(from(&[("/a", ALL, "use")], &[("", ALL, "read")]), None, "a wider path");
        assert_eq!(from(&[("", &["GET"], "use"), ("", &["POST"], "write")], &[("", ALL, "read")]), None, "another one's method");
        assert_eq!(from(&[("/mail", ALL, "use")], &[("/mailing", ALL, "read")]), None, "a name that only begins alike");
        // Somebody can have the earlier permission for one of its routes only.
        let two: &[Route] = &[("", ALL, "use"), ("/lists", ALL, "use")];
        assert_eq!(from(two, &[("", ALL, "read"), ("/lists/new", ALL, "read"), ("/lists", ALL, "read")]), Some(vec![
            ["route0", "read", "route0"].map(String::from), ["route1", "read", "route1"].map(String::from),
            ["route1", "read", "route2"].map(String::from)]));
        assert_eq!(from(two, &[("", ALL, "read")]), None, "one route takes the place of two");
        assert_eq!(from(&[("", &["GET"], "use"), ("", &["POST"], "use")], &[("", ALL, "read")]), None, "one for each method");
        // What else names a permission must have named the earlier one.
        let tool = |mut manifest: serde_json::Value, name: &str, permission: &str| {
            manifest["registrations"]["aiTools"] = json!([{"id":id(name),"route":"route0","permissions":[id(permission)]}]);
            manifest
        };
        let provider = |mut manifest: serde_json::Value, permission: &str| {
            manifest["providerDeclarations"] = json!([{"id":id("provider"),"permissions":[id(permission)]}]);
            manifest
        };
        let known = tool(running.clone(), "summary", "use");
        assert!(decision(&known, APPROVED, &tool(next.clone(), "summary", "read")).is_some());
        assert_eq!(decision(&known, APPROVED, &tool(next.clone(), "other", "read")), None);
        assert_eq!(decision(&tool(running.clone(), "summary", "administer"), APPROVED, &tool(next.clone(), "summary", "read")), None);
        assert!(decision(&provider(running.clone(), "use"), APPROVED, &provider(next.clone(), "send")).is_some());
        assert_eq!(decision(&running, APPROVED, &provider(next.clone(), "send")), None);
    }

    #[test]
    fn an_update_approves_the_successors_of_approved_permissions_only() {
        let release = json!({"id":"org.example.mail","permissions":{
            "requests":[{"id":"org.example.mail.read"},{"id":"org.example.mail.log"},{"id":"org.example.mail.new"},{"id":"org.example.files.use"}],
            "definitions":[{"id":"org.example.mail.read","replaces":["org.example.mail.use"]},
                {"id":"org.example.mail.log","replaces":["org.example.mail.audit"]},{"id":"org.example.mail.new"}]}});
        let running = |defined: &str| json!({"permissions":{"definitions":[{"id":"org.example.mail.use"},{"id":defined}]}});
        let approved = ["org.example.mail.use", "org.example.files.use", "org.example.gone.use"].map(String::from).into();
        assert_eq!(succeeding_grants(&running("org.example.mail.audit"), &release, &approved),
            ["org.example.mail.read", "org.example.files.use"].map(String::from).into());
        // The administrator left it out of the approval of the running release.
        assert_eq!(succeeding_grants(&running("org.example.mail.read"), &release, &approved), ["org.example.files.use"].map(String::from).into());
    }

    #[test]
    fn a_contribution_permission_names_a_provider_route_permission() {
        let manifest = |permission: &str| json!({"id":"org.example.app",
            "services":[{"id":"api","storage":{"database":false}}],
            "permissions":{"definitions":[{"id":"org.example.app.open"},{"id":"org.example.app.other"}],
                "requests":[{"id":"org.example.app.open"},{"id":"org.example.app.other"}]},
            "registrations":{"routes":[{"id":"workspace","prefix":"/api/v1/plugins/org.example.app","service":"api",
                "methods":["GET"],"permission":"org.example.app.open"}],
                "contributions":[{"id":"open","point":"org.example.host.item-actions","version":"1.0.0",
                    "handler":"open","label":"Open","order":1,"permission":permission,"context":["email"]}]}});
        assert_eq!(validate(&manifest("org.example.app.open")), Ok(()));
        assert_eq!(validate(&manifest("org.example.app.other")), Err("REFERENCE_UNKNOWN"));
        assert_eq!(validate(&manifest("org.example.host.read")), Err("REFERENCE_UNKNOWN"));
    }

    #[test]
    fn generated_secrets_are_a_subset_of_the_service_references() {
        let manifest = |generated: serde_json::Value| json!({"id":"org.example.app","services":[
            {"id":"api","storage":{"database":false},"secretRefs":["sealing-key"],"generatedSecrets":generated}]});
        assert_eq!(validate(&manifest(json!(["sealing-key"]))), Ok(()));
        assert_eq!(validate(&manifest(json!(["other-key"]))), Err("REFERENCE_UNKNOWN"));
    }
}
