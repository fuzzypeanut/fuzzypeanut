use fuzzypeanut_sdk::ResourceReference;
use serde_json::Value;

#[test]
fn event_envelope_wire_shape() {
    let fixture: Value =
        serde_json::from_str(include_str!("../../../contracts/shell/sdk-fixtures.json")).unwrap();
    for event in fixture["eventEnvelopes"].as_array().unwrap() {
        let envelope: fuzzypeanut_sdk::EventEnvelope = serde_json::from_value(event.clone()).unwrap();
        assert_eq!(&serde_json::to_value(envelope).unwrap(),event);
    }
}

#[test]
fn resource_wire_shape() {
    let fixture: Value =
        serde_json::from_str(include_str!("../../../contracts/shell/sdk-fixtures.json")).unwrap();
    let resource: ResourceReference = serde_json::from_value(fixture["resource"].clone()).unwrap();
    assert_eq!(resource.organization_id, "org-household");
    assert_eq!(serde_json::to_value(resource).unwrap(), fixture["request"]["resource"]);
}

#[test]
fn canonical_api_paths() {
    let fixture: Value =
        serde_json::from_str(include_str!("../../../contracts/shell/sdk-fixtures.json")).unwrap();
    for (field, expected) in [("validApiPaths", true), ("invalidApiPaths", false)] {
        for path in fixture[field].as_array().unwrap() {
            let path = path.as_str().unwrap();
            assert_eq!(fuzzypeanut_sdk::is_canonical_api_path(path), expected, "{path:?}");
        }
    }
}

#[test]
fn optional_capability_decisions() {
    use fuzzypeanut_sdk::{CapabilityStatus, allows_optional_contribution};

    let fixture: Value =
        serde_json::from_str(include_str!("../../../contracts/shell/sdk-fixtures.json")).unwrap();
    for case in fixture["optionalCapabilityCases"].as_array().unwrap() {
        let required: Vec<&str> = case["required"].as_array().unwrap().iter()
            .map(|item| item.as_str().unwrap()).collect();
        let effective: Vec<CapabilityStatus> = serde_json::from_value(case["effective"].clone()).unwrap();
        assert_eq!(allows_optional_contribution(&required, &effective),
            case["allowed"].as_bool().unwrap());
    }
}
