mod connections;
mod routing;
mod actions;
mod artifact;
mod audit;
mod catalog;
mod catalog_admin;
mod provider_admin;
mod purge;
mod handoff;
mod dependency;
mod fetch;
mod manifest;
mod outbox;
mod permission_events;
mod services;
mod signature;
mod source;
mod source_admin;
mod source_install;
mod staging;
mod strict_json;
mod validation;
mod version;

use semver::Version;
use validation::{validate_manifest, validator};
use std::{env, fs::File, io::Read, path::Path, process::ExitCode};

fn read_json(path: &str) -> Result<serde_json::Value, &'static str> {
    let mut bytes = Vec::new();
    File::open(path).map_err(|_| "MANIFEST_UNAVAILABLE")?
        .take((strict_json::MAX_BYTES + 1) as u64).read_to_end(&mut bytes)
        .map_err(|_| "MANIFEST_UNAVAILABLE")?;
    strict_json::parse(&bytes)
}

fn read_index(path: &str) -> Result<Vec<u8>, &'static str> {
    let mut bytes = Vec::new();
    File::open(path).map_err(|_| "INDEX_UNAVAILABLE")?
        .take((source::MAX_BYTES + 1) as u64).read_to_end(&mut bytes)
        .map_err(|_| "INDEX_UNAVAILABLE")?;
    Ok(bytes)
}

/// `verify-index INDEX FINGERPRINT [--local] [--last-serial N] [--select PLUGIN VERSION]`.
/// Expiry is enforced unless `--local` marks the index as read from a local directory
/// source. `--select` also requires that version to be listed and not revoked.
fn verify_index(path: &str, fingerprint: &str, options: &[&str]) -> Result<(), &'static str> {
    const USAGE: &str = "USAGE: fp-registry verify-index INDEX FINGERPRINT [--local] [--last-serial N] [--select PLUGIN VERSION]";
    let (mut kind, mut last_serial, mut selection) = (source::Kind::Https, None, None);
    let mut options = options.iter();
    while let Some(option) = options.next() {
        match *option {
            "--local" if kind == source::Kind::Https => kind = source::Kind::Local,
            "--last-serial" if last_serial.is_none() => {
                last_serial = Some(options.next().and_then(|value| value.parse::<u64>().ok()).ok_or(USAGE)?);
            }
            "--select" if selection.is_none() => {
                selection = Some((*options.next().ok_or(USAGE)?, *options.next().ok_or(USAGE)?));
            }
            _ => return Err(USAGE),
        }
    }
    let now = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH)
        .map_err(|_| "CLOCK_UNAVAILABLE")?.as_secs();
    let expected = source::Expected {
        fingerprint, last_serial, kind, now: i64::try_from(now).map_err(|_| "CLOCK_UNAVAILABLE")?,
    };
    let verified = source::verify(&read_index(path)?, &expected)?;
    if verified.expired {
        eprintln!("WARNING INDEX_EXPIRED: accepted from a local directory source");
    }
    let mut summary = serde_json::json!({
        "serial": verified.serial, "digest": verified.digest, "expired": verified.expired,
    });
    if let Some((plugin, version)) = selection {
        summary["version"] = source::select(&verified.index, plugin, version)?.clone();
    }
    println!("{summary}");
    Ok(())
}

fn sign_index(path: &str, key: &str) -> Result<(), &'static str> {
    let mut material = Vec::new();
    File::open(key).map_err(|_| "INVALID_SIGNING_KEY")?.take(16 * 1024).read_to_end(&mut material)
        .map_err(|_| "INVALID_SIGNING_KEY")?;
    let key = source::signing_key(&material)?;
    let bytes = read_index(path)?;
    if bytes.len() > source::MAX_BYTES {
        return Err("INDEX_TOO_LARGE");
    }
    let index = strict_json::parse_strict(&bytes).map_err(|_| "INDEX_INVALID")?;
    let signed = source::sign(index, &key)?;
    let canonical = serde_json_canonicalizer::to_string(&signed).map_err(|_| "ENCODING_FAILED")?;
    println!("{canonical}");
    Ok(())
}

fn validate(validator: &jsonschema::Validator, path: &str) -> Result<serde_json::Value, &'static str> {
    let manifest = read_json(path)?;
    validate_manifest(validator,manifest)
}

async fn run(args: &[String]) -> Result<(), &'static str> {
    match args.iter().map(String::as_str).collect::<Vec<_>>().as_slice() {
        ["serve-handoff"] => handoff::serve().await,
        ["watch-fetches"] => staging::watch().await,
        ["catalog", rest @ ..] => {
            println!("{}", catalog::run(rest).await?);
            Ok(())
        }
        ["validate-local", path] => manifest::check_settings(&validate(&validator()?, path)?),
        // For the plan of an update, before it stops anything. `catalog carried-permissions` decides by the same rule.
        ["carried-permissions", running, grants, release] => {
            let grants = serde_json::from_str(grants).map_err(|_| "INVALID_REQUEST")?;
            println!("{}", manifest::carry_over(&read_json(running)?, &grants, &read_json(release)?));
            Ok(())
        }
        ["resolve-dependencies", paths @ ..] if (1..=128).contains(&paths.len()) => {
            let validator = validator()?;
            let manifests = paths.iter().map(|path| validate(&validator, path)).collect::<Result<Vec<_>, _>>()?;
            let resolution = dependency::resolve(&manifests)?;
            println!("{}", serde_json::to_string(&resolution).map_err(|_| "ENCODING_FAILED")?);
            Ok(())
        }
        ["verify-signature", path, trust] => {
            let manifest = validate(&validator()?, path)?;
            let trust = read_json(trust).map_err(|_| "INVALID_TRUST_STORE")?;
            println!("{}", signature::verify(manifest, trust)?);
            Ok(())
        }
        ["verify-package", path, trust, blobs, target] => {
            let manifest = validate(&validator()?, path)?;
            let trust = read_json(trust).map_err(|_| "INVALID_TRUST_STORE")?;
            let digest = signature::verify(manifest.clone(), trust)?;
            version::check_sdks(&manifest)?;
            manifest::check_settings(&manifest)?;
            artifact::verify(&manifest, Path::new(blobs), target)?;
            println!("{digest}");
            Ok(())
        }
        ["verify-index", path, fingerprint, options @ ..] => verify_index(path, fingerprint, options),
        ["sign-index", path, key] => sign_index(path, key),
        ["version-matches", range, selected] => {
            let selected = Version::parse(selected).map_err(|_| "INVALID_VERSION")?;
            if !version::matches(range, &selected)? {
                return Err("VERSION_INCOMPATIBLE");
            }
            Ok(())
        }
        _ => Err("USAGE: fp-registry serve-handoff | watch-fetches | catalog ... | validate-local MANIFEST | carried-permissions RUNNING GRANTS_JSON RELEASE | resolve-dependencies MANIFEST... | verify-signature MANIFEST TRUST_STORE | verify-package MANIFEST TRUST_STORE BLOBS ARCH | version-matches RANGE VERSION | verify-index INDEX FINGERPRINT [--local] [--last-serial N] [--select PLUGIN VERSION] | sign-index INDEX KEY"),
    }
}

#[tokio::main(worker_threads = 2)]
async fn main() -> ExitCode {
    match run(&env::args().skip(1).collect::<Vec<_>>()).await {
        Ok(()) => ExitCode::SUCCESS,
        Err(code) => {
            eprintln!("{code}");
            ExitCode::FAILURE
        }
    }
}

#[cfg(test)]
mod interface_tests {
    use super::{validate_manifest, validator};
    use serde_json::{Value, json};

    /// Every rule of contracts/plugin-manifest.md, "Interfaces and calls between applications".
    #[test]
    fn offers_and_uses_of_interfaces_carry_the_published_contract() {
        let published: Value = serde_json::from_str(include_str!(env!("FP_SERVICE_INTERFACES"))).unwrap();
        let known = &published["interfaces"][0];
        let contract = json!({"path":"/receiver.json","digest":known["versions"][0]["digest"]});
        let base: Value = serde_json::from_str(include_str!("../../../contracts/fixtures/application.json")).unwrap();
        let (plugin, route) = (base["id"].as_str().unwrap(), base["registrations"]["routes"][0]["id"].clone());
        let offer = json!({"id":format!("{plugin}.receiver"),"version":known["versions"][0]["version"],"contract":contract,
            "route":route,"interface":known["id"]});
        let used = json!({"id":known["id"],"range":">=1.0.0 <2.0.0","contract":contract,"optional":true,"providers":"many",
            "returnRoute":route});
        let schema = validator().unwrap();
        let check = |list: &str, entry: Value| {
            let mut manifest = base.clone();
            manifest["capabilities"][list].as_array_mut().unwrap().push(entry);
            validate_manifest(&schema, manifest).err()
        };
        let with = |entry: &Value, changes: Value| {
            let mut entry = entry.clone();
            for (key, value) in changes.as_object().unwrap() { entry[key] = value.clone(); }
            entry
        };
        let other = json!({"path":"/receiver.json","digest":format!("sha256:{}", "1".repeat(64))});
        assert_eq!(check("provided", offer.clone()), None);
        assert_eq!(check("provided", with(&offer, json!({"interface":"fp.unknown"}))), Some("INTERFACE_UNKNOWN"));
        assert_eq!(check("provided", with(&offer, json!({"version":"1.0.1"}))), Some("CONTRACT_MISMATCH"));
        assert_eq!(check("provided", with(&offer, json!({"contract":other}))), Some("CONTRACT_MISMATCH"));
        let mut twice = base.clone();
        let list = twice["capabilities"]["provided"].as_array_mut().unwrap();
        list.push(offer.clone());
        list.push(with(&offer, json!({"id":format!("{plugin}.second")})));
        assert_eq!(validate_manifest(&schema, twice).err(), Some("DUPLICATE_ID"));

        assert_eq!(check("consumed", used.clone()), None);
        assert_eq!(check("consumed", with(&used, json!({"providers":"one"}))), None);
        // An application works without the provider of an interface, so no use of one can be required.
        for providers in ["one", "many"] {
            assert_eq!(check("consumed", with(&used, json!({"providers":providers,"optional":false}))), Some("INVALID_MANIFEST"));
        }
        assert_eq!(check("consumed", with(&used, json!({"id":"fp.unknown"}))), Some("INTERFACE_UNKNOWN"));
        assert_eq!(check("consumed", with(&used, json!({"id":"org.example.mail.submission"}))), Some("INTERFACE_UNKNOWN"));
        assert_eq!(check("consumed", with(&used, json!({"contract":other}))), Some("CONTRACT_MISMATCH"));
        assert_eq!(check("consumed", with(&used, json!({"range":">=2.0.0"}))), Some("CONTRACT_MISMATCH"));
        assert_eq!(check("consumed", with(&used, json!({"returnRoute":"absent"}))), Some("REFERENCE_UNKNOWN"));
        // Another application's capability has one provider and no published file to compare with.
        let foreign = json!({"id":"org.example.mail.submission","range":">=1.0.0","contract":other,"optional":true,"providers":"one"});
        assert_eq!(check("consumed", foreign.clone()), None);
        assert_eq!(check("consumed", with(&foreign, json!({"returnRoute":route}))), Some("CONTRACT_MISMATCH"));
        // Without the new fields an entry means what it meant before.
        let mut plain = with(&foreign, json!({"id":"fp.unknown"}));
        plain.as_object_mut().unwrap().remove("providers");
        assert_eq!(check("consumed", plain), None);
    }
}

#[cfg(test)]
mod audit_declaration_tests {
    use super::{validate_manifest, validator};

    #[test]
    fn services_may_declare_only_audit_true() {
        let validator = validator().expect("schema");
        let fixture: serde_json::Value =
            serde_json::from_str(include_str!("../../../contracts/fixtures/connector.json")).expect("fixture");
        assert!(validate_manifest(&validator, fixture.clone()).is_ok());
        let mut declared = fixture.clone();
        declared["services"][0]["audit"] = serde_json::json!(true);
        assert!(validate_manifest(&validator, declared).is_ok());
        for value in [serde_json::json!(false), serde_json::json!("true"), serde_json::json!(1)] {
            let mut invalid = fixture.clone();
            invalid["services"][0]["audit"] = value;
            assert_eq!(validate_manifest(&validator, invalid).err(), Some("INVALID_MANIFEST"));
        }
    }
}

#[cfg(test)]
mod settings_declaration_tests {
    use super::{manifest::check_settings, validate_manifest, validator};
    use serde_json::{Value, json};

    #[test]
    fn admission_requires_a_declaration_and_every_declaration_is_checked() {
        let schema = validator().expect("schema");
        let mut app: Value = serde_json::from_str(include_str!("../../../contracts/fixtures/application.json")).unwrap();
        let settings: Value = serde_json::from_str(include_str!("../../../contracts/fixtures/settings-declarations.json")).unwrap();
        app.as_object_mut().unwrap().remove("settings");
        // An omission is refused for a new package only. An admitted one stays readable.
        assert!(validate_manifest(&schema, app.clone()).is_ok());
        assert_eq!(check_settings(&app), Err("SETTINGS_DECLARATION_REQUIRED"));
        for declaration in [json!([]), settings.clone()] {
            app["settings"] = declaration;
            assert!(validate_manifest(&schema, app.clone()).is_ok());
            assert_eq!(check_settings(&app), Ok(()));
        }
        // An infrastructure provider has no members of its own, and nobody publishes the withdrawn contract any more.
        let mut provider = app.clone();
        provider["category"] = json!("infrastructure-provider");
        assert_eq!(check_settings(&provider), Err("PROVIDER_PERSONAL_SETTING"));
        provider["settings"] = json!([{"id":"org.fuzzypeanut.calendar.limit","title":"Limit","description":"Limit",
            "levels":["server","organization"],"rule":"limit","type":"number"}]);
        assert_eq!(check_settings(&provider), Ok(()));
        for mut package in [provider, app.clone()] {
            package["registrations"]["routes"][0]["contract"]["path"] =
                json!("/contracts/plugin-configuration/v1.openapi.yaml");
            assert_eq!(check_settings(&package), Err("CONFIGURATION_CONTRACT_WITHDRAWN"));
        }
        let mut earlier = app.clone();
        earlier["registrations"]["routes"][0]["contract"]["path"] =
            json!("/contracts/plugin-configuration/v1.openapi.yaml");
        assert!(validate_manifest(&schema, earlier).is_ok(), "a package admitted earlier stays valid");
        for (index, key, value) in [
            (0, "levels", json!(["personal"])),
            (0, "rule", json!("merge")),
            (1, "type", json!("boolean")),
            (2, "levels", json!(["server", "server"])),
            (3, "private", json!("true")),
            (3, "choices", json!(["week", "week"])),
            (4, "value", json!(false)),
            (5, "type", json!("number")),
            (6, "levels", json!(["organization"])),
            (7, "perResource", json!("not a type")),
            (8, "levels", json!(["server", "organization"])),
            (8, "rule", json!("override")),
            (9, "readOnly", json!(false)),
            (9, "type", json!("text")),
            (9, "levels", json!(["server"])),
            (9, "perResource", json!("org.fuzzypeanut.calendar.collection")),
            (9, "private", json!(true)),
            (9, "value", json!(1)),
            (10, "editor", json!("platform")),
            (10, "levels", json!(["personal"])),
            (10, "levels", json!(["server"])),
            (10, "type", json!("list")),
            (10, "private", json!(false)),
            (10, "referenceType", json!("org.fuzzypeanut.calendar.item")),
            (11, "perResource", json!("org.fuzzypeanut.calendar.item")),
            (11, "type", json!("number")),
            (11, "readOnly", json!(true)),
            (2, "private", json!(true)),
            (2, "test", json!({"title":"Check","description":"Check a date."})),
            (2, "test", json!({"title":"Check","description":"Check a date.","inputs":[]})),
            (2, "test", json!({"title":"Check","description":"Check a date.","inputs":[{"id":"Date","title":"Date","maxLength":10}]})),
            (2, "test", json!({"title":"Check","description":"Check a date.","inputs":[{"id":"date","title":"Date","maxLength":1001}]})),
            (2, "test", json!({"title":"Check","description":"Check a date.","path":"/other","inputs":[{"id":"date","title":"Date","maxLength":10}]})),
        ] {
            let mut invalid = app.clone();
            invalid["settings"][index][key] = value;
            assert_eq!(validate_manifest(&schema, invalid).err(), Some("INVALID_MANIFEST"), "{index} {key}");
        }
        for key in ["referenceType", "perResource"] {
            let mut foreign = app.clone();
            foreign["settings"][7][key] = json!("org.fuzzypeanut.calendarx.other");
            assert_eq!(validate_manifest(&schema, foreign).err(), Some("NAMESPACE_VIOLATION"), "{key}");
        }
        let mut repeated = app.clone();
        repeated["settings"][2]["test"]["inputs"][1]["id"] = json!("date");
        assert_eq!(validate_manifest(&schema, repeated).err(), Some("DUPLICATE_ID"));
        let mut duplicate = app.clone();
        duplicate["settings"][1]["id"] = settings[0]["id"].clone();
        assert_eq!(validate_manifest(&schema, duplicate).err(), Some("DUPLICATE_ID"));
        app["settings"][0]["id"] = json!("org.fuzzypeanut.other.hours");
        assert_eq!(validate_manifest(&schema, app).err(), Some("NAMESPACE_VIOLATION"));
    }
}
