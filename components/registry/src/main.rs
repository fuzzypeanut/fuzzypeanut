mod routing;
mod artifact;
mod catalog;
mod catalog_admin;
mod purge;
mod handoff;
mod dependency;
mod manifest;
mod signature;
mod strict_json;
mod version;

use semver::Version;
use std::{env, fs::File, io::Read, path::Path, process::ExitCode};

const SCHEMA: &str = include_str!(env!("FP_MANIFEST_SCHEMA"));

fn read_json(path: &str) -> Result<serde_json::Value, &'static str> {
    let mut bytes = Vec::new();
    File::open(path).map_err(|_| "MANIFEST_UNAVAILABLE")?
        .take((strict_json::MAX_BYTES + 1) as u64).read_to_end(&mut bytes)
        .map_err(|_| "MANIFEST_UNAVAILABLE")?;
    strict_json::parse(&bytes)
}

fn validate(validator: &jsonschema::Validator, path: &str) -> Result<serde_json::Value, &'static str> {
    let manifest = read_json(path)?;
    validate_manifest(validator,manifest)
}

fn validate_manifest(validator: &jsonschema::Validator, manifest: serde_json::Value) -> Result<serde_json::Value, &'static str> {
    if !validator.is_valid(&manifest) {
        return Err("INVALID_MANIFEST");
    }
    manifest::validate(&manifest)?;
    Ok(manifest)
}

fn validator() -> Result<jsonschema::Validator, &'static str> {
    let schema = serde_json::from_str(SCHEMA).map_err(|_| "SCHEMA_UNAVAILABLE")?;
    jsonschema::draft202012::options().should_validate_formats(true)
        .build(&schema).map_err(|_| "SCHEMA_UNAVAILABLE")
}

async fn run(args: &[String]) -> Result<(), &'static str> {
    match args.iter().map(String::as_str).collect::<Vec<_>>().as_slice() {
        ["serve-handoff"] => handoff::serve().await,
        ["catalog", rest @ ..] => {
            println!("{}", catalog::run(rest).await?);
            Ok(())
        }
        ["validate-local", path] => validate(&validator()?, path).map(|_| ()),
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
            artifact::verify(&manifest, Path::new(blobs), target)?;
            println!("{digest}");
            Ok(())
        }
        ["version-matches", range, selected] => {
            let selected = Version::parse(selected).map_err(|_| "INVALID_VERSION")?;
            if !version::matches(range, &selected)? {
                return Err("VERSION_INCOMPATIBLE");
            }
            Ok(())
        }
        _ => Err("USAGE: fp-registry validate-local MANIFEST | resolve-dependencies MANIFEST... | verify-signature MANIFEST TRUST_STORE | verify-package MANIFEST TRUST_STORE BLOBS ARCH | version-matches RANGE VERSION"),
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
