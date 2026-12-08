use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};
use uuid::Uuid;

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

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct Entitlement {
    actor_id: Uuid,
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
    #[serde(default)]
    pub(crate) show_email: bool,
    #[serde(default)]
    pub(crate) show_username: bool,
}

impl SharingDirectory {
    fn valid(&self) -> bool {
        self.visible_accounts.len() <= 5000
            && !self.visible_accounts.contains(&Uuid::nil())
            && self.visible_groups.len() <= 500
            && self.visible_groups.iter().all(|(id, name)| {
                bounded(id, 128) && bounded(name, 160) && name.trim() == name
            })
    }
}

impl Policy {
    pub(crate) fn sharing_account_visible(&self, actor: Uuid, recipient: Uuid) -> bool {
        actor != recipient && self.members.contains_key(&recipient)
            && self.sharing_directory.as_ref().is_some_and(|directory| directory.visible_accounts.contains(&recipient))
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

    pub fn editable_roles(&self) -> Vec<&str> {
        let used: HashSet<_> = self.members.values().flat_map(|member| member.group_ids.iter().map(String::as_str)).collect();
        self.group_ids().into_iter().filter(|id| !used.contains(id) && self.application_scope(id).is_some()).collect()
    }

    pub fn allows_access_change(&mut self, actor: Uuid, org: &str, change: &AccessChange, ceiling: &Scope) -> bool {
        match change {
            AccessChange::Rule {group_id,action,effect,assigned} => {
                let Some(scope) = self.application_scope(group_id) else { return false; };
                if !permission(action) || action.starts_with("platform.")
                    || self.members.values().any(|member| member.group_ids.contains(group_id)) { return false; }
                let list = match effect { Effect::Allow => &scope.allow, Effect::Deny => &scope.deny };
                !assigned || (list.len()<1024 && ceiling.allow.contains(action) && self.organization.allow.contains(action)
                    && !ceiling.deny.contains(action) && !self.organization.deny.contains(action))
            }
            AccessChange::Role {member_id,group_id,assigned} => {
                if actor==*member_id || !self.application_roles().contains(&group_id.as_str()) { return false; }
                let Some(current) = self.members.get(member_id).cloned() else { return false; };
                let before: Vec<_> = self.entitlements.iter().filter(|entry| entry.actor_id==*member_id)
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
        let assigned: HashSet<_> = self.members.values()
            .flat_map(|member| member.group_ids.iter().map(String::as_str)).collect();
        self.neutral_groups().into_iter().filter(|id| !assigned.contains(id)).collect()
    }

    pub fn removable_members(&self, actor: Uuid) -> Vec<Uuid> {
        let assigned: HashSet<_> = self.entitlements.iter().map(|item| item.actor_id).collect();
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
                && rule.resource.organization_id == organization && self.members.contains_key(&rule.actor_id))
    }

    pub fn permits(&self, actor: Uuid, check: &Check, ceiling: &Scope) -> bool {
        let Some(member) = self.members.get(&actor) else { return false };
        let action = &check.action;
        if check.organization_id != check.resource.organization_id || !ceiling.allow.contains(action)
            || !self.organization.allow.contains(action) || ceiling.deny.contains(action)
            || self.organization.deny.contains(action) {
            return false;
        }
        let mut grant = member.scopes.allow.contains(action);
        if member.scopes.deny.contains(action) {
            return false;
        }
        for group in &member.group_ids {
            let Some(scope) = self.groups.get(group) else { return false };
            if scope.deny.contains(action) {
                return false;
            }
            grant |= scope.allow.contains(action);
        }
        if !grant {
            return false;
        }
        let mut allowed = false;
        for rule in &self.entitlements {
            if rule.actor_id == actor && rule.action == *action && rule.resource == check.resource {
                if rule.effect == Effect::Deny {
                    return false;
                }
                allowed = true;
            }
        }
        allowed
    }
}
