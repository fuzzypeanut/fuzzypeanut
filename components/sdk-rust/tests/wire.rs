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
fn capability_paths() {
    for case in fixture()["capabilityPathCases"].as_array().unwrap() {
        let path = fuzzypeanut_sdk::capability_path(case["capability"].as_str().unwrap(),
            u32::try_from(case["major"].as_u64().unwrap()).unwrap(), case["suffix"].as_str().unwrap());
        assert_eq!(path.ok().as_deref(), case["path"].as_str(), "{case}");
    }
}

#[test]
fn capability_availability_decisions() {
    use fuzzypeanut_sdk::{CapabilityAvailability, CapabilityStatus, capability_availability};

    for case in fixture()["availabilityCases"].as_array().unwrap() {
        let mut reports = vec![CapabilityStatus {
            capability: "other".into(), availability: CapabilityAvailability::Unavailable,
        }];
        for report in case["reports"].as_array().unwrap() {
            reports.push(CapabilityStatus {
                capability: "search".into(), availability: serde_json::from_value(report.clone()).unwrap(),
            });
        }
        assert_eq!(serde_json::to_value(capability_availability("search", &reports)).unwrap(), case["expected"]);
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

fn fixture() -> Value {
    serde_json::from_str(include_str!("../../../contracts/shell/sdk-fixtures.json")).unwrap()
}

#[test]
fn error_envelope_parity() {
    use fuzzypeanut_sdk::{Error, api_error};
    for case in fixture()["errorCases"].as_array().unwrap() {
        let mutation = case["method"] != "GET";
        let status = case["status"].as_u64().unwrap() as u16;
        let Error::Api { status: got, code, request_id } = api_error(status, case["body"].as_str().unwrap().as_bytes(), mutation)
        else { panic!("{case}") };
        let expected = &case["expected"];
        assert_eq!(got as u64, expected["status"].as_u64().unwrap(), "{case}");
        assert_eq!(code.as_deref(), expected["code"].as_str(), "{case}");
        assert_eq!(request_id.as_deref(), expected["requestId"].as_str(), "{case}");
    }
    let replay = &fixture()["idempotencyCases"]["replayConflict"];
    let Error::Api { status, code, request_id } = api_error(409, replay["body"].as_str().unwrap().as_bytes(), true)
    else { panic!() };
    assert_eq!((status, code.as_deref(), request_id.as_deref()), (409, Some("IDEMPOTENCY_CONFLICT"), Some("request-replay")));
}

#[test]
fn cursor_parity() {
    use fuzzypeanut_sdk::{collect_pages, office_resources::ListOfficeResourcesResponse};
    let runtime = tokio::runtime::Builder::new_current_thread().build().unwrap();
    for case in fixture()["cursorCases"].as_array().unwrap() {
        let mut seen = Vec::new();
        let result = runtime.block_on(collect_pages(|cursor: Option<String>| {
            seen.push(cursor.clone());
            let page = case["pages"][cursor.as_deref().unwrap_or("")].clone();
            async move {
                let page: ListOfficeResourcesResponse = serde_json::from_value(page)
                    .map_err(|_| fuzzypeanut_sdk::Error::InvalidResponse)?;
                Ok((page.items, page.next_cursor))
            }
        }));
        if case["error"] == true {
            assert!(matches!(result, Err(fuzzypeanut_sdk::Error::InvalidResponse)), "{}", case["name"]);
            continue;
        }
        let ids: Vec<String> = result.unwrap().into_iter().map(|item| item.reference.id).collect();
        assert_eq!(serde_json::to_value(ids).unwrap(), case["ids"], "{}", case["name"]);
        assert_eq!(serde_json::to_value(seen).unwrap(), case["cursors"], "{}", case["name"]);
    }
    for limit in fixture()["invalidLimits"].as_array().unwrap() {
        assert!(fuzzypeanut_sdk::page_limit(Some(limit.as_u64().unwrap())).is_err());
    }
    for limit in fixture()["validLimits"].as_array().unwrap() {
        let limit = limit.as_u64().unwrap();
        assert_eq!(fuzzypeanut_sdk::page_limit(Some(limit)).unwrap(), Some(limit));
    }
    assert_eq!(fuzzypeanut_sdk::page_limit(None).unwrap(), None);
}

#[test]
fn idempotency_keys_are_required() {
    let cases = &fixture()["idempotencyCases"];
    assert!(fuzzypeanut_sdk::check_idempotency_key("").is_err());
    assert!(fuzzypeanut_sdk::check_idempotency_key(cases["key"].as_str().unwrap()).is_ok());
}

#[test]
fn capability_route_prefixes() {
    for (prefix, expected) in [("/api/v1/plugins/org.fuzzypeanut.documents", true), ("/api/v1/plugins/org.fuzzypeanut.documents/", false),
        ("/api/v1/plugins/x?y=1", false), ("//other.example/api/v1/plugins/x", false), ("/api/v1/../x", false),
        ("https://other.example/api/v1/plugins/x", false)] {
        assert_eq!(fuzzypeanut_sdk::is_route_prefix(prefix), expected, "{prefix}");
    }
}

#[test]
fn generated_contract_models() {
    use fuzzypeanut_sdk::{office_resources::Resource, recipient_discovery::{Page, RecipientKind}};
    let resource: Resource = serde_json::from_value(fixture()["officeResource"].clone()).unwrap();
    assert_eq!(serde_json::to_value(&resource).unwrap(), fixture()["officeResource"]);
    let page: Page = serde_json::from_value(serde_json::json!({"items": [
        {"kind": "group", "id": "family", "displayName": "Family"}], "nextCursor": "c"})).unwrap();
    assert_eq!(page.items[0].kind, RecipientKind::Group);
    assert_eq!(fuzzypeanut_sdk::office_resources::OPERATIONS.len(), 11);
    assert_eq!(fuzzypeanut_sdk::authorization::OPERATIONS,
        &["openAccessHolds", "checkAccessHolds", "readDataMark", "checkApplicationAccess", "checkCurrentGroupMembership", "checkSettingsPermission", "checkDiagnosisGroupAccess", "checkAuthorization"]);
}

#[test]
fn settings_combining_vectors() {
    use fuzzypeanut_sdk::settings::{self, Bounds, Layers, LimitResult, OverrideResult, Sourced};
    let vectors: Value = serde_json::from_str(include_str!(
        "../../../contracts/settings/combining-v1.json"
    )).unwrap();
    for case in vectors["merge"].as_array().unwrap() {
        let layers = serde_json::from_value(case["levels"].clone()).unwrap();
        let expected: Vec<Sourced<String>> = serde_json::from_value(case["expected"].clone()).unwrap();
        assert_eq!(settings::merge_lists(&layers), expected, "{case}");
    }
    for case in vectors["override"].as_array().unwrap() {
        let layers = serde_json::from_value(case["levels"].clone()).unwrap();
        let expected: Option<OverrideResult> = serde_json::from_value(case["expected"].clone()).unwrap();
        assert_eq!(settings::resolve_override(&layers), expected, "{case}");
    }
    for case in vectors["limit"].as_array().unwrap() {
        let layers: Layers<Bounds> = serde_json::from_value(case["levels"].clone()).unwrap();
        let actual = settings::resolve_limit(&layers, case["chosen"].as_f64().unwrap());
        if case["error"] == true {
            assert!(actual.is_err(), "{case}");
        } else {
            let expected: LimitResult = serde_json::from_value(case["expected"].clone()).unwrap();
            assert_eq!(actual.unwrap(), expected, "{case}");
        }
    }
    let empty = Layers { server: None, organization: None, personal: None };
    assert_eq!(settings::resolve_limit(&empty, f64::NAN), Err(settings::LimitError::NonFinite));
    let nonfinite = Layers { server: Some(Bounds { min: Some(f64::INFINITY), max: None }),
        organization: None, personal: None };
    assert_eq!(settings::resolve_limit(&nonfinite, 0.0), Err(settings::LimitError::NonFinite));
}

#[test]
fn settings_write_vectors() {
    use fuzzypeanut_sdk::settings::{self, Bounds, LimitError, LimitProposal};
    let vectors: Value = serde_json::from_str(include_str!(
        "../../../contracts/settings/limit-writes-v1.json"
    )).unwrap();
    for case in vectors["conflict"].as_array().unwrap() {
        let inherited = serde_json::from_value(case["inherited"].clone()).unwrap();
        let proposal: Option<LimitProposal> = serde_json::from_value(case["proposal"].clone()).unwrap();
        let actual = settings::limit_conflict(&inherited, proposal.as_ref());
        if case["error"] == true {
            assert_eq!(actual, Err(LimitError::InvertedRange), "{case}");
        } else {
            let expected = serde_json::from_value(case["expected"].clone()).unwrap();
            assert_eq!(actual.unwrap(), expected, "{case}");
        }
    }
    for case in vectors["impact"].as_array().unwrap() {
        let server = serde_json::from_value(case["server"].clone()).unwrap();
        let organizations = serde_json::from_value(case["organizations"].clone()).unwrap();
        let actual = settings::affected_organizations(&server, &organizations);
        if case["error"] == true {
            assert_eq!(actual, Err(LimitError::InvertedRange), "{case}");
        } else {
            assert_eq!(serde_json::to_value(actual.unwrap()).unwrap(), case["expected"], "{case}");
        }
    }
    let inherited = Bounds { min: None, max: None };
    for proposal in [LimitProposal::Choice(f64::NAN),
                     LimitProposal::Range(Bounds { min: None, max: Some(f64::INFINITY) })] {
        assert_eq!(settings::limit_conflict(&inherited, Some(&proposal)), Err(LimitError::NonFinite));
    }
}

#[test]
fn settings_override_writes() {
    use fuzzypeanut_sdk::settings::{self, Level, OverrideLayer};
    let vectors: Vec<Value> = serde_json::from_str(include_str!(
        "../../../contracts/settings/override-writes-v1.json"
    )).unwrap();
    for case in vectors {
        let declared: Vec<Level> = serde_json::from_value(case["declared"].clone()).unwrap();
        let layers = serde_json::from_value(case["levels"].clone()).unwrap();
        let target = serde_json::from_value(case["target"].clone()).unwrap();
        let proposal: Option<OverrideLayer> = serde_json::from_value(case["proposal"].clone()).unwrap();
        assert_eq!(settings::can_write_override(&declared, &layers, target, proposal.as_ref()),
                   case["expected"].as_bool().unwrap(), "{case}");
    }
}
