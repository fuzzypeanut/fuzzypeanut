//! Settings v1 pure combining rules. These helpers do not authorize or persist values.
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::{BTreeMap, BTreeSet};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Level { Server, Organization, Personal }

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct Layers<T> {
    pub server: Option<T>,
    pub organization: Option<T>,
    pub personal: Option<T>,
}

impl<T> Layers<T> {
    fn ordered(&self) -> [(Level, Option<&T>); 3] {
        [
            (Level::Server, self.server.as_ref()),
            (Level::Organization, self.organization.as_ref()),
            (Level::Personal, self.personal.as_ref()),
        ]
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Sourced<T> {
    pub value: T,
    pub source: Level,
}

/// Ordered union of validated strings. Duplicate entries retain their highest source.
pub fn merge_lists(layers: &Layers<Vec<String>>) -> Vec<Sourced<String>> {
    let mut seen = BTreeSet::new();
    let mut result = Vec::new();
    for (source, entries) in layers.ordered() {
        if let Some(entries) = entries {
            for value in entries {
                if seen.insert(value.as_str()) {
                    result.push(Sourced { value: value.clone(), source });
                }
            }
        }
    }
    result
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct OverrideLayer {
    pub value: Value,
    #[serde(default)]
    pub locked: bool,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct OverrideResult {
    pub value: Value,
    pub source: Level,
    pub locked: bool,
}

/// Select the lowest set value unless an earlier level has locked one.
pub fn resolve_override(layers: &Layers<OverrideLayer>) -> Option<OverrideResult> {
    let mut result = None;
    for (source, layer) in layers.ordered() {
        if let Some(layer) = layer {
            result = Some(OverrideResult { value: layer.value.clone(), source, locked: layer.locked });
            if layer.locked { break; }
        }
    }
    result
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Bounds {
    pub min: Option<f64>,
    pub max: Option<f64>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LimitResult {
    pub min: Option<f64>,
    pub max: Option<f64>,
    pub min_source: Option<Level>,
    pub max_source: Option<Level>,
    pub value: f64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum LimitError { NonFinite, InvertedRange }

type Endpoint = Option<(f64, Level)>;

/// Clamp a finite endpoint against its inherited range, preserving a higher source
/// when an inherited bound determines the clamped value.
fn clamp_endpoint(value: f64, source: Level, min: Endpoint, max: Endpoint) -> (f64, Level) {
    if let Some(bound) = min {
        if value < bound.0 { return bound; }
    }
    if let Some(bound) = max {
        if value > bound.0 { return bound; }
    }
    (value, source)
}

/// Resolve inclusive bounds in server -> organization -> personal order. Never
/// mutate the saved values; the application handles write-time conflicts.
pub fn resolve_limit(layers: &Layers<Bounds>, chosen: f64) -> Result<LimitResult, LimitError> {
    if !chosen.is_finite() { return Err(LimitError::NonFinite); }
    let mut min: Endpoint = None;
    let mut max: Endpoint = None;
    for (source, layer) in layers.ordered() {
        let Some(layer) = layer else { continue };
        layer.validate()?;
        let (prior_min, prior_max) = (min, max);
        if let Some(value) = layer.min {
            let bound = clamp_endpoint(value, source, prior_min, prior_max);
            if min.is_none_or(|old| bound.0 > old.0) { min = Some(bound); }
        }
        if let Some(value) = layer.max {
            let bound = clamp_endpoint(value, source, prior_min, prior_max);
            if max.is_none_or(|old| bound.0 < old.0) { max = Some(bound); }
        }
    }
    Ok(LimitResult {
        min: min.map(|bound| bound.0),
        max: max.map(|bound| bound.0),
        min_source: min.map(|bound| bound.1),
        max_source: max.map(|bound| bound.1),
        value: clamp_endpoint(chosen, Level::Personal, min, max).0,
    })
}

impl Bounds {
    fn validate(&self) -> Result<(), LimitError> {
        if [self.min, self.max].into_iter().flatten().any(|value| !value.is_finite()) {
            return Err(LimitError::NonFinite);
        }
        if matches!((self.min, self.max), (Some(lo), Some(hi)) if lo > hi) {
            return Err(LimitError::InvertedRange);
        }
        Ok(())
    }

    fn excludes(&self, value: f64) -> bool {
        self.min.is_some_and(|lo| value < lo) || self.max.is_some_and(|hi| value > hi)
    }

    fn overrides(&self, lower: &Bounds) -> bool {
        [lower.min, lower.max].into_iter().flatten().any(|value| self.excludes(value))
    }
}

#[derive(Debug, Clone, Deserialize)]
#[serde(untagged)]
pub enum LimitProposal {
    Choice(f64),
    Range(Bounds),
}

#[derive(Debug, PartialEq, Serialize, Deserialize)]
#[serde(tag = "code")]
pub enum LimitConflict {
    #[serde(rename = "LIMIT_CONFLICT")]
    Conflict { min: Option<f64>, max: Option<f64> },
}

/// Check a shape-validated proposal against the inherited range. None clears a local value.
pub fn limit_conflict(
    inherited: &Bounds,
    proposal: Option<&LimitProposal>,
) -> Result<Option<LimitConflict>, LimitError> {
    inherited.validate()?;
    let conflict = match proposal {
        None => false,
        Some(LimitProposal::Choice(value)) => {
            if !value.is_finite() { return Err(LimitError::NonFinite); }
            inherited.excludes(*value)
        }
        Some(LimitProposal::Range(range)) => match range.validate() {
            Err(LimitError::InvertedRange) => true,
            Err(error) => return Err(error),
            Ok(()) => inherited.overrides(range),
        },
    };
    Ok(conflict.then_some(LimitConflict::Conflict { min: inherited.min, max: inherited.max }))
}

/// Determine which stored organization limits require confirmation for a server proposal.
/// The caller enforces permission, confirms the impact and rechecks it at commit.
pub fn affected_organizations<'a>(
    server: &Bounds,
    organizations: &'a BTreeMap<String, Bounds>,
) -> Result<BTreeSet<&'a str>, LimitError> {
    server.validate()?;
    let mut affected = BTreeSet::new();
    for (id, bounds) in organizations {
        bounds.validate()?;
        if server.overrides(bounds) { affected.insert(id.as_str()); }
    }
    Ok(affected)
}

/// Check the declared scope and locks of a validated override proposal. None clears.
pub fn can_write_override(
    declared: &[Level],
    layers: &Layers<OverrideLayer>,
    target: Level,
    proposal: Option<&OverrideLayer>,
) -> bool {
    let mut levels = layers.ordered().into_iter().filter(|(level, _)| declared.contains(level));
    while let Some((level, stored)) = levels.next() {
        if level == target {
            return !proposal.is_some_and(|value| value.locked) || levels.next().is_some();
        }
        if stored.is_some_and(|value| value.locked) {
            return false;
        }
    }
    false
}
