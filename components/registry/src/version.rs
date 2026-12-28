use semver::Version;
use std::cmp::Ordering;

/// A prerelease is accepted only by a range that names one (PRD 0095 R-3): then every prerelease between the bounds is,
/// except those of an excluded stable upper bound: `<2.0.0` refuses 2.0.0-dev.1.
pub fn matches(range: &str, selected: &Version) -> Result<bool, &'static str> {
    let parts: Vec<_> = range.split(' ').collect();
    if parts.is_empty() || parts.len() > 8 {
        return Err("INVALID_VERSION_RANGE");
    }
    let mut allowed = true;
    let prerelease = !selected.pre.is_empty();
    let mut prerelease_named = false;
    for part in parts {
        let (operator, version) = [">=", "<=", ">", "<", "="].into_iter()
            .find_map(|prefix| part.strip_prefix(prefix).map(|tail| (prefix, tail)))
            .unwrap_or(("=", part));
        let expected = Version::parse(version).map_err(|_| "INVALID_VERSION_RANGE")?;
        prerelease_named |= !expected.pre.is_empty();
        if prerelease && operator == "<" && expected.pre.is_empty()
            && (expected.major, expected.minor, expected.patch) == (selected.major, selected.minor, selected.patch)
        {
            allowed = false;
        }
        let ordering = selected.cmp_precedence(&expected);
        allowed &= match operator {
            ">=" => ordering != Ordering::Less,
            "<=" => ordering != Ordering::Greater,
            ">" => ordering == Ordering::Greater,
            "<" => ordering == Ordering::Less,
            _ => ordering == Ordering::Equal,
        };
    }
    Ok(allowed && (!prerelease || prerelease_named))
}

/// Check the manifest against the SDK releases shipped with this Registry.
pub fn check_sdks(manifest: &serde_json::Value) -> Result<(), &'static str> {
    static RELEASES: std::sync::LazyLock<Result<std::collections::BTreeMap<String, String>, serde_json::Error>> =
        std::sync::LazyLock::new(|| serde_json::from_str(include_str!(env!("FP_SDK_RELEASES"))));

    let releases = RELEASES.as_ref().map_err(|_| "SDK_METADATA_UNAVAILABLE")?;
    let declarations = manifest["sdks"].as_object().ok_or("INVALID_MANIFEST")?;
    for (sdk, range) in declarations {
        let released = releases.get(sdk).ok_or("SDK_INCOMPATIBLE")?;
        let released = Version::parse(released).map_err(|_| "SDK_METADATA_UNAVAILABLE")?;
        if !matches(range.as_str().ok_or("INVALID_MANIFEST")?, &released)? {
            return Err("SDK_INCOMPATIBLE");
        }
    }
    Ok(())
}
