use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};
use uuid::Uuid;

/// Upper bound on member and entitlement pairs re-evaluated for one assigned-role rule edit. Larger edits are
/// refused rather than evaluated partially.
const MAX_REEVALUATED: usize = 100_000;

pub fn bounded(value: &str, length: usize) -> bool {
    !value.is_empty() && value.len() <= length && !value.chars().any(char::is_control)
}

fn permission(value: &str) -> bool {
    bounded(value, 128) && value.contains(['.', '-'])
        && value.split(['.', '-']).all(|part| !part.is_empty()
            && part.bytes().all(|byte| byte.is_ascii_lowercase() || byte.is_ascii_digit()))
}

#[derive(Clone, Deserialize, Serialize, PartialEq)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct Resource {
    pub organization_id: String,
    pub owner: String,
    pub r#type: String,
    pub id: String,
    pub capability_version: String,
}

impl Resource {
    fn valid(&self) -> bool {
        bounded(&self.organization_id, 128) && permission(&self.owner) && permission(&self.r#type)
            && bounded(&self.id, 256) && bounded(&self.capability_version, 128)
    }
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct Check {
    pub organization_id: String,
    pub action: String,
    pub resource: Resource,
}

impl Check {
    pub fn valid(&self) -> bool {
        bounded(&self.organization_id, 128) && permission(&self.action) && self.resource.valid()
    }
}

#[derive(Clone, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct Scope {
    #[serde(default)]
    allow: HashSet<String>,
    #[serde(default)]
    deny: HashSet<String>,
}

impl Scope {
    pub fn valid(&self) -> bool {
        self.allow.len() <= 1024 && self.deny.len() <= 1024
            && self.allow.iter().chain(&self.deny).all(|value| permission(value))
    }
}

#[derive(Clone, Deserialize, Serialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct Membership {
    #[serde(default)]
    group_ids: HashSet<String>,
    scopes: Scope,
}

#[derive(Deserialize, Serialize)]
#[serde(tag="kind",rename_all="camelCase",rename_all_fields="camelCase",deny_unknown_fields)]
pub enum AccessChange {
    Role { member_id: Uuid, group_id: String, assigned: bool },
    Grant { member_id: Uuid, action: String, resource: Resource, assigned: bool },
    Rule { group_id: String, action: String, effect: Effect, assigned: bool },
}

#[derive(Deserialize, Serialize, PartialEq)]
#[serde(rename_all = "lowercase")]
pub enum Effect {
    Allow,
    Deny,
}

/// An exact resource rule for one account, or for the current members of one group. Group rules are
/// installed only through the operator policy path and never carry `platform.` actions.
#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct Entitlement {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    actor_id: Option<Uuid>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    group_id: Option<String>,
    effect: Effect,
    action: String,
    resource: Resource,
}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct Policy {
    organization: Scope,
    members: HashMap<Uuid, Membership>,
    groups: HashMap<String, Scope>,
    entitlements: Vec<Entitlement>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) sharing_directory: Option<SharingDirectory>,
}

/// Organization-owned directory visibility applied in addition to resource authorization.
#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub(crate) struct SharingDirectory {
    #[serde(default)]
    pub(crate) visible_accounts: HashSet<Uuid>,
    #[serde(default)]
    pub(crate) visible_groups: HashMap<String, String>,
    /// Groups whose current members are listed as individual accounts.
    #[serde(default)]
    pub(crate) visible_member_groups: HashSet<String>,
    #[serde(default)]
    pub(crate) show_email: bool,
    #[serde(default)]
    pub(crate) show_username: bool,
}

impl SharingDirectory {
    fn valid(&self) -> bool {
        self.visible_accounts.len() <= 5000
            && !self.visible_accounts.contains(&Uuid::nil())
            && self.visible_member_groups.len() <= 500
            && self.visible_groups.len() <= 500
            && self.visible_groups.iter().all(|(id, name)| {
                bounded(id, 128) && bounded(name, 160) && name.trim() == name
            })
    }
}

impl Policy {
    pub(crate) fn sharing_account_visible(&self, actor: Uuid, recipient: Uuid) -> bool {
        let (Some(member), Some(directory)) = (self.members.get(&recipient), &self.sharing_directory) else {
            return false;
        };
        actor != recipient && (directory.visible_accounts.contains(&recipient)
            || member.group_ids.iter().any(|group| directory.visible_member_groups.contains(group)))
    }

    pub(crate) fn sharing_accounts(&self, actor: Uuid) -> Vec<Uuid> {
        let mut accounts: Vec<_> = self.members.keys().copied()
            .filter(|id| self.sharing_account_visible(actor, *id)).collect();
        accounts.sort_unstable();
        accounts
    }

    fn entitled_groups(&self) -> HashSet<&str> {
        self.entitlements.iter().filter_map(|rule| rule.group_id.as_deref()).collect()
    }

    pub(crate) fn sharing_group_name(&self, group: &str) -> Option<&str> {
        self.application_scope(group)?;
        self.sharing_directory.as_ref()?.visible_groups.get(group).map(String::as_str)
    }

    fn application_scope(&self, id: &str) -> Option<&Scope> {
        self.groups.get(id).filter(|scope| scope.allow.iter().chain(&scope.deny)
            .all(|action| !action.starts_with("platform.")))
    }

    pub fn application_roles(&self) -> Vec<&str> {
        self.group_ids().into_iter().filter(|id| self.application_scope(id)
            .is_some_and(|scope| !scope.allow.is_empty() || !scope.deny.is_empty())).collect()
    }

    /// Application roles whose rules the actor may edit: every role without reserved rules that the actor
    /// does not hold. Edits to assigned roles are further guarded by `allows_access_change`.
    pub fn editable_roles(&self, actor: Uuid) -> Vec<&str> {
        let held = self.members.get(&actor).map(|member| &member.group_ids);
        self.group_ids().into_iter().filter(|id| self.application_scope(id).is_some()
            && held.is_none_or(|groups| !groups.contains(*id))).collect()
    }

    /// Editable roles that at least one member currently holds.
    pub fn assigned_roles(&self, actor: Uuid) -> Vec<&str> {
        let used: HashSet<_> = self.members.values().flat_map(|member| member.group_ids.iter().map(String::as_str)).collect();
        self.editable_roles(actor).into_iter().filter(|id| used.contains(id)).collect()
    }

    pub fn allows_access_change(&mut self, actor: Uuid, org: &str, change: &AccessChange, ceiling: &Scope) -> bool {
        match change {
            AccessChange::Rule {group_id,action,effect,assigned} => {
                let Some(scope) = self.application_scope(group_id) else { return false; };
                if !permission(action) || action.starts_with("platform.") { return false; }
                let list = match effect { Effect::Allow => &scope.allow, Effect::Deny => &scope.deny };
                if *assigned && !(list.len()<1024 && ceiling.allow.contains(action) && self.organization.allow.contains(action)
                    && !ceiling.deny.contains(action) && !self.organization.deny.contains(action)) { return false; }
                let holders: Vec<Uuid> = self.members.iter()
                    .filter(|(_, member)| member.group_ids.contains(group_id)).map(|(id, _)| *id).collect();
                if holders.is_empty() { return true; }
                // An assigned role changes its holders' access at once: the actor must not hold it, must hold
                // any action it widens, and must not expose an entitlement no holder or the actor could reach.
                if holders.contains(&actor) { return false; }
                let widening = (*effect == Effect::Allow) == *assigned;
                if widening && self.members.get(&actor).and_then(|member| self.action_grant(member, action, ceiling)) != Some(true) {
                    return false;
                }
                let relevant: Vec<usize> = self.entitlements.iter().enumerate()
                    .filter(|(_, rule)| rule.action == *action).map(|(index, _)| index).collect();
                if holders.len().saturating_mul(relevant.len()) > MAX_REEVALUATED { return false; }
                let mut before = Vec::new();
                for holder in &holders {
                    let groups = &self.members[holder].group_ids;
                    for index in &relevant {
                        let rule = &self.entitlements[*index];
                        if rule.actor_id != Some(*holder) && !rule.group_id.as_ref().is_some_and(|group| groups.contains(group)) {
                            continue;
                        }
                        let check = Check {organization_id:org.into(),action:action.clone(),resource:rule.resource.clone()};
                        if !self.permits(*holder,&check,ceiling) && !self.permits(actor,&check,ceiling) {
                            before.push((*holder, check));
                        }
                    }
                }
                let Some(current) = self.groups.get(group_id).cloned() else { return false; };
                let Some(edited) = self.groups.get_mut(group_id) else { return false; };
                let rules = match effect { Effect::Allow => &mut edited.allow, Effect::Deny => &mut edited.deny };
                if *assigned { rules.insert(action.clone()); } else { rules.remove(action); }
                let safe = !before.iter().any(|(holder, check)| self.permits(*holder, check, ceiling));
                self.groups.insert(group_id.clone(), current);
                safe
            }
            AccessChange::Role {member_id,group_id,assigned} => {
                if actor==*member_id || !self.application_roles().contains(&group_id.as_str()) { return false; }
                let Some(current) = self.members.get(member_id).cloned() else { return false; };
                let before: Vec<_> = self.entitlements.iter().filter(|entry| entry.actor_id==Some(*member_id))
                    .map(|entry| Check {organization_id:org.into(),action:entry.action.clone(),resource:entry.resource.clone()})
                    .filter(|check| !self.permits(*member_id,check,ceiling) && !self.permits(actor,check,ceiling))
                    .collect();
                let Some(member) = self.members.get_mut(member_id) else { return false; };
                if *assigned { member.group_ids.insert(group_id.clone()); }
                else { member.group_ids.remove(group_id); }
                let safe = member.group_ids.len()<=128 && !before.iter().any(|check| self.permits(*member_id,check,ceiling));
                self.members.insert(*member_id,current);
                safe
            }
            AccessChange::Grant {member_id,action,resource,assigned} => {
                if actor==*member_id || !self.members.contains_key(member_id) || action.starts_with("platform.")
                    || resource.organization_id!=org { return false; }
                let check = Check {organization_id:org.into(),action:action.clone(),resource:resource.clone()};
                if !check.valid() { return false; }
                !assigned || (self.entitlements.len()<20000 && self.permits(actor,&check,ceiling))
            }
        }
    }
    pub fn group_rules(&self, id: &str) -> Option<(Vec<&str>, Vec<&str>)> {
        let group = self.groups.get(id)?;
        let mut allow: Vec<_> = group.allow.iter().map(String::as_str).collect();
        let mut deny: Vec<_> = group.deny.iter().map(String::as_str).collect();
        allow.sort_unstable();
        deny.sort_unstable();
        Some((allow, deny))
    }

    pub fn removable_groups(&self) -> Vec<&str> {
        let mut assigned: HashSet<_> = self.members.values()
            .flat_map(|member| member.group_ids.iter().map(String::as_str)).collect();
        assigned.extend(self.entitled_groups());
        self.neutral_groups().into_iter().filter(|id| !assigned.contains(id)).collect()
    }

    pub fn removable_members(&self, actor: Uuid) -> Vec<Uuid> {
        let assigned: HashSet<_> = self.entitlements.iter().filter_map(|item| item.actor_id).collect();
        let mut members: Vec<_> = self.members.iter().filter_map(|(id, member)| {
            (*id != actor && member.group_ids.is_empty() && member.scopes.allow.is_empty()
                && member.scopes.deny.is_empty() && !assigned.contains(id)).then_some(*id)
        }).collect();
        members.sort_unstable();
        members
    }

    pub fn neutral_groups(&self) -> Vec<&str> {
        self.group_ids().into_iter().filter(|id| {
            let scope = &self.groups[*id];
            scope.allow.is_empty() && scope.deny.is_empty()
        }).collect()
    }

    pub fn matching_groups(&self, actor: Uuid, requested: &HashSet<String>) -> Vec<&str> {
        let Some(member) = self.members.get(&actor) else { return Vec::new() };
        let mut matching: Vec<_> = member.group_ids.iter().filter(|group| {
            requested.contains(*group) && self.groups.contains_key(*group)
        }).map(String::as_str).collect();
        matching.sort_unstable();
        matching
    }

    pub fn group_ids(&self) -> Vec<&str> {
        let mut ids: Vec<_> = self.groups.keys().map(String::as_str).collect();
        ids.sort_unstable();
        ids
    }
    pub fn valid(&self, organization: &str) -> bool {
        self.organization.valid() && self.sharing_directory.as_ref().is_none_or(SharingDirectory::valid)
            && self.members.len() <= 5000
            && self.groups.len() <= 500 && self.entitlements.len() <= 20000
            && self.groups.iter().all(|(id, scope)| bounded(id, 128) && scope.valid())
            && self.members.values().all(|member| member.scopes.valid() && member.group_ids.len() <= 128
                && member.group_ids.iter().all(|group| self.groups.contains_key(group)))
            && self.entitlements.iter().all(|rule| permission(&rule.action) && rule.resource.valid()
                && rule.resource.organization_id == organization && match (&rule.actor_id, &rule.group_id) {
                    (Some(actor), None) => self.members.contains_key(actor),
                    (None, Some(group)) => self.groups.contains_key(group) && !rule.action.starts_with("platform."),
                    _ => false,
                })
    }

    /// Whether the member's scopes or roles grant the action inside both ceilings. `None` when any ceiling,
    /// scope or role denies it.
    fn action_grant(&self, member: &Membership, action: &str, ceiling: &Scope) -> Option<bool> {
        if !ceiling.allow.contains(action) || !self.organization.allow.contains(action) || ceiling.deny.contains(action)
            || self.organization.deny.contains(action) || member.scopes.deny.contains(action) {
            return None;
        }
        let mut grant = member.scopes.allow.contains(action);
        for group in &member.group_ids {
            let scope = self.groups.get(group)?;
            if scope.deny.contains(action) { return None; }
            grant |= scope.allow.contains(action);
        }
        Some(grant)
    }

    pub fn permits(&self, actor: Uuid, check: &Check, ceiling: &Scope) -> bool {
        let Some(member) = self.members.get(&actor) else { return false };
        let action = &check.action;
        if check.organization_id != check.resource.organization_id { return false; }
        let Some(grant) = self.action_grant(member, action, ceiling) else { return false };
        // An account rule needs an action grant from the member's scopes or roles. A group rule is itself
        // the operator's grant of that exact action and resource to the group's current members.
        let mut allowed = false;
        for rule in &self.entitlements {
            if rule.action != *action || rule.resource != check.resource { continue; }
            let by_group = rule.group_id.as_ref().is_some_and(|group| member.group_ids.contains(group));
            if rule.actor_id != Some(actor) && !by_group { continue; }
            if rule.effect == Effect::Deny {
                return false;
            }
            allowed |= grant || by_group;
        }
        allowed
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::{Value, json};

    fn route(id: &str) -> Value {
        json!({"organizationId":"home","owner":"org.example.calendar","type":"platform.route","id":id,
               "capabilityVersion":"1.0.0"})
    }

    fn check(id: &str) -> Check {
        serde_json::from_value(json!({"organizationId":"home","action":"org.example.calendar.personal",
                                      "resource":route(id)})).unwrap()
    }

    fn household(member_groups: Value, extra: Value) -> Policy {
        let mut entitlements = vec![json!({"groupId":"members","effect":"allow",
            "action":"org.example.calendar.personal","resource":route("personal")})];
        entitlements.extend(extra.as_array().cloned().unwrap_or_default());
        serde_json::from_value(json!({
            "organization":{"allow":["org.example.calendar.personal","platform.audit.read"]},
            "groups":{"members":{},"guests":{}},
            "members":{"8f9e3c0c-8a29-4d39-9a8e-111111111111":{"scopes":{},"groupIds":member_groups},
                       "8f9e3c0c-8a29-4d39-9a8e-222222222222":{"scopes":{},"groupIds":["members"]}},
            "entitlements":entitlements,
            "sharing_directory":{"visibleMemberGroups":["members"]}
        })).unwrap()
    }

    fn ceiling() -> Scope {
        serde_json::from_value(json!({"allow":["org.example.calendar.personal","platform.audit.read"]})).unwrap()
    }

    const MEMBER: &str = "8f9e3c0c-8a29-4d39-9a8e-111111111111";
    const OTHER: &str = "8f9e3c0c-8a29-4d39-9a8e-222222222222";

    #[test]
    fn group_rules_follow_current_membership() {
        let member = Uuid::parse_str(MEMBER).unwrap();
        let joined = household(json!(["members"]), json!([]));
        assert!(joined.valid("home"));
        assert!(joined.permits(member, &check("personal"), &ceiling()));
        assert!(!joined.permits(member, &check("other"), &ceiling()));
        let left = household(json!([]), json!([]));
        assert!(left.valid("home"));
        assert!(!left.permits(member, &check("personal"), &ceiling()));
        let elsewhere = household(json!(["guests"]), json!([]));
        assert!(!elsewhere.permits(member, &check("personal"), &ceiling()));
    }

    #[test]
    fn group_rules_stay_inside_ceilings_and_denials() {
        let member = Uuid::parse_str(MEMBER).unwrap();
        let narrow: Scope = serde_json::from_value(json!({"allow":["platform.audit.read"]})).unwrap();
        assert!(!household(json!(["members"]), json!([])).permits(member, &check("personal"), &narrow));
        let denied = household(json!(["members"]), json!([{"actorId":MEMBER,"effect":"deny",
            "action":"org.example.calendar.personal","resource":route("personal")}]));
        assert!(denied.valid("home"));
        assert!(!denied.permits(member, &check("personal"), &ceiling()));
        let other = Uuid::parse_str(OTHER).unwrap();
        assert!(denied.permits(other, &check("personal"), &ceiling()));
    }

    #[test]
    fn group_rules_are_application_only_and_bound_to_existing_groups() {
        let platform = json!([{"groupId":"members","effect":"allow","action":"platform.audit.read",
            "resource":{"organizationId":"home","owner":"fp.audit","type":"platform.audit","id":"records",
                        "capabilityVersion":"1.0.0"}}]);
        assert!(!household(json!(["members"]), platform).valid("home"));
        let missing = json!([{"groupId":"deleted","effect":"allow","action":"org.example.calendar.personal",
            "resource":route("personal")}]);
        assert!(!household(json!(["members"]), missing).valid("home"));
        let both = json!([{"groupId":"members","actorId":MEMBER,"effect":"allow",
            "action":"org.example.calendar.personal","resource":route("personal")}]);
        assert!(!household(json!(["members"]), both).valid("home"));
        let neither = json!([{"effect":"allow","action":"org.example.calendar.personal","resource":route("personal")}]);
        assert!(!household(json!(["members"]), neither).valid("home"));
    }

    #[test]
    fn entitled_groups_cannot_be_removed() {
        let policy = household(json!([]), json!([]));
        assert_eq!(policy.neutral_groups(), vec!["guests", "members"]);
        assert_eq!(policy.removable_groups(), vec!["guests"]);
    }

    #[test]
    fn member_groups_make_current_members_visible() {
        let member = Uuid::parse_str(MEMBER).unwrap();
        let other = Uuid::parse_str(OTHER).unwrap();
        let joined = household(json!(["members"]), json!([]));
        assert!(joined.sharing_account_visible(other, member));
        assert!(!joined.sharing_account_visible(member, member));
        assert_eq!(joined.sharing_accounts(other), vec![member]);
        let left = household(json!([]), json!([]));
        assert!(!left.sharing_account_visible(other, member));
        assert!(left.sharing_accounts(other).is_empty());
    }

    const READ: &str = "org.example.calendar.read";
    const WRITE: &str = "org.example.calendar.write";

    fn resource(id: &str) -> Value {
        json!({"organizationId":"home","owner":"org.example.calendar","type":"platform.route","id":id,
               "capabilityVersion":"1.0.0"})
    }

    /// MEMBER administers and holds `read` with access to `shared`; OTHER holds the `readers` role.
    fn assigned(readers: Value, other_rule: &str) -> Policy {
        serde_json::from_value(json!({
            "organization":{"allow":[READ,WRITE,"platform.audit.read"]},
            "groups":{"readers":readers,"own":{},"spare":{},"ops":{"allow":["platform.audit.read"]}},
            "members":{MEMBER:{"scopes":{"allow":[READ]},"groupIds":["own"]},
                       OTHER:{"scopes":{},"groupIds":["readers","ops"]}},
            "entitlements":[
                {"actorId":MEMBER,"effect":"allow","action":READ,"resource":resource("shared")},
                {"actorId":OTHER,"effect":"allow","action":READ,"resource":resource(other_rule)}]
        })).unwrap()
    }

    fn rules_ceiling() -> Scope {
        serde_json::from_value(json!({"allow":[READ,WRITE,"platform.audit.read"]})).unwrap()
    }

    fn rule(group: &str, action: &str, effect: &str, assigned: bool) -> AccessChange {
        serde_json::from_value(json!({"kind":"rule","groupId":group,"action":action,"effect":effect,"assigned":assigned}))
            .unwrap()
    }

    fn allowed(policy: &mut Policy, change: AccessChange) -> bool {
        let before = serde_json::to_value(&*policy).unwrap();
        let result = policy.allows_access_change(Uuid::parse_str(MEMBER).unwrap(), "home", &change, &rules_ceiling());
        assert_eq!(serde_json::to_value(&*policy).unwrap(), before, "the guard must not change policy");
        result
    }

    #[test]
    fn assigned_roles_are_editable_except_roles_the_actor_holds() {
        let policy = assigned(json!({"allow":[READ]}), "shared");
        assert!(policy.valid("home"));
        let actor = Uuid::parse_str(MEMBER).unwrap();
        assert_eq!(policy.editable_roles(actor), vec!["readers", "spare"]);
        assert_eq!(policy.assigned_roles(actor), vec!["readers"]);
    }

    #[test]
    fn narrowing_and_held_widening_of_assigned_roles_are_allowed() {
        let mut policy = assigned(json!({"allow":[READ]}), "shared");
        assert!(allowed(&mut policy, rule("readers", READ, "deny", true)));
        assert!(allowed(&mut policy, rule("readers", READ, "allow", false)));
        let mut denied = assigned(json!({"deny":[READ]}), "shared");
        assert!(allowed(&mut denied, rule("readers", READ, "deny", false)));
        let mut empty = assigned(json!({}), "shared");
        assert!(allowed(&mut empty, rule("readers", READ, "allow", true)));
        assert!(allowed(&mut empty, rule("spare", WRITE, "allow", true)), "unassigned roles keep the ceiling rule");
    }

    #[test]
    fn assigned_role_edits_cannot_escalate() {
        let mut policy = assigned(json!({"deny":[WRITE]}), "shared");
        let mut held = assigned(json!({}), "shared");
        held.members.get_mut(&Uuid::parse_str(OTHER).unwrap()).unwrap().group_ids.insert("own".into());
        assert!(!allowed(&mut held, rule("own", READ, "deny", true)), "role the actor holds");
        assert!(!allowed(&mut policy, rule("readers", WRITE, "allow", true)), "allow the actor does not hold");
        assert!(!allowed(&mut policy, rule("readers", WRITE, "deny", false)), "deny removal without the action");
        assert!(!allowed(&mut policy, rule("readers", "org.example.outside.read", "allow", true)), "outside ceiling");
        assert!(!allowed(&mut policy, rule("spare", "org.example.outside.read", "deny", true)), "outside ceiling");
        assert!(!allowed(&mut policy, rule("ops", READ, "deny", true)), "role with reserved rules");
        assert!(!allowed(&mut policy, rule("readers", "platform.audit.read", "deny", true)), "reserved action");
        assert!(!allowed(&mut policy, rule("missing", READ, "deny", true)), "missing role");
    }

    #[test]
    fn assigned_role_edits_cannot_expose_unreachable_entitlements() {
        let mut private = assigned(json!({}), "private");
        assert!(!allowed(&mut private, rule("readers", READ, "allow", true)));
        let mut denied = assigned(json!({"allow":[READ],"deny":[READ]}), "private");
        assert!(!allowed(&mut denied, rule("readers", READ, "deny", false)));
        let mut group: Policy = assigned(json!({"deny":[READ]}), "shared");
        group.entitlements.push(serde_json::from_value(json!({"groupId":"readers","effect":"allow","action":READ,
            "resource":resource("group-only")})).unwrap());
        assert!(group.valid("home"));
        assert!(!allowed(&mut group, rule("readers", READ, "deny", false)), "group entitlement behind a deny");
        let mut shared = assigned(json!({}), "shared");
        assert!(allowed(&mut shared, rule("readers", READ, "allow", true)), "the actor already reaches it");
    }
}
