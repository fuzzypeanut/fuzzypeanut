use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, HashMap, HashSet};
use uuid::Uuid;

/// What an administrator of a new organization received of the settings defaults, and why a default was skipped.
#[derive(Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct SettingsDefaults {
    actor_id: Uuid,
    granted: Vec<&'static str>,
    skipped: BTreeMap<&'static str, &'static str>,
}

/// Upper bound on member and entitlement pairs re-evaluated for one assigned-role rule edit. Larger edits are
/// refused rather than evaluated partially.
const MAX_REEVALUATED: usize = 100_000;

pub fn bounded(value: &str, length: usize) -> bool {
    !value.is_empty() && value.len() <= length && !value.chars().any(char::is_control)
}

pub(crate) fn permission(value: &str) -> bool {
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
    /// Installation ceiling only (PRD 0031 Q1): actions an administrator admitted for an installed plugin count as
    /// inside the ceiling. Organization, group and member scopes never carry it.
    #[serde(default, rename = "applicationActions", skip_serializing_if = "Option::is_none")]
    application_actions: Option<CeilingMode>,
}

#[derive(Clone, Copy, Deserialize, Serialize, PartialEq)]
pub enum CeilingMode {
    #[serde(rename = "administrator-approved")]
    AdministratorApproved,
}

impl Scope {
    pub fn valid(&self) -> bool {
        self.application_actions.is_none() && self.valid_ceiling()
    }

    pub fn approves_application_actions(&self) -> bool {
        self.application_actions == Some(CeilingMode::AdministratorApproved)
    }

    /// An installation ceiling may also set the application-actions mode.
    pub fn valid_ceiling(&self) -> bool {
        self.allow.len() <= 1024 && self.deny.len() <= 1024
            && self.allow.iter().chain(&self.deny).all(|value| permission(value))
    }
}

/// One route of an installed plugin: the action its manifest requires and the route ID the Gateway checks.
#[derive(Clone, Deserialize, Serialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct RouteAction {
    pub action: String,
    pub route_id: String,
}

/// Operator policy only. An application cannot nominate a permission in a
/// request. Each binding names two distinct routes of the same application.
#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct OrganizationSettingsGrant {
    plugin: String,
    settings: RouteAction,
    administration: RouteAction,
}

impl OrganizationSettingsGrant {
    fn valid(&self) -> bool {
        permission(&self.plugin) && !self.plugin.starts_with("platform.")
            && self.settings.action != self.administration.action
            && self.settings.route_id != self.administration.route_id
            && [&self.settings, &self.administration].iter().all(|route|
                crate::identifier(&route.route_id) && permission(&route.action)
                && route.action.starts_with(&format!("{}.", self.plugin)))
    }
}

/// Most route actions one plugin may have admitted.
const MAX_PLUGIN_ACTIONS: usize = 64;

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
    /// Admits an installed plugin's route actions into the organization (PRD 0031 increment 6) and, with a group,
    /// lets that group's current members open each route. Only `admit_actions` accepts it.
    AdmitActions { plugin: String, routes: Vec<RouteAction>, group_id: Option<String> },
    /// One permission of a plugin for one member or one group, on the routes that need it (PRD 0102). Withdrawing it
    /// ends every allow rule through which the member or group itself holds it.
    Access { member_id: Option<Uuid>, group_id: Option<String>, action: String, owner: String,
        #[serde(default)] route_ids: Vec<String>, assigned: bool },
    /// The answer, given once, whether access that an uninstallation set aside returns. Only `admit_actions` accepts it.
    DecideSetAside { plugin: String, actions: Vec<String>, restore: bool },
    /// A release that splits or renames permissions: the holders of each old one get the new ones. Only
    /// `admit_actions` accepts it.
    ReplaceActions {
        plugin: String,
        replacements: Vec<Replacement>,
        /// Changes no access: the replacement is only not proposed any more.
        #[serde(default, skip_serializing_if = "std::ops::Not::not")]
        decline: bool,
    },
}

#[derive(Clone, Deserialize, Serialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct Replacement {
    pub from: String,
    pub action: String,
    pub route_id: String,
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
    /// Route actions administrators admitted for each installed plugin, by plugin ID.
    #[serde(default, skip_serializing_if = "HashMap::is_empty")]
    application_actions: HashMap<String, HashSet<String>>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    organization_settings_grants: Vec<OrganizationSettingsGrant>,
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

    /// Groups a plugin's routes may be opened by: every group without reserved rules.
    pub fn application_groups(&self) -> Vec<&str> {
        self.group_ids().into_iter().filter(|id| self.application_scope(id).is_some()).collect()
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
                if *assigned && !(list.len()<1024 && self.in_ceiling(action, ceiling) && self.organization.allow.contains(action)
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
            AccessChange::Access {member_id,group_id,action,owner,route_ids,assigned} => {
                if !permission(action) || !permission(owner) || owner.starts_with("platform.")
                    || !action.starts_with(&format!("{owner}.")) { return false; }
                let known = match (member_id, group_id) {
                    (Some(member), None) => *member != actor && self.members.contains_key(member),
                    (None, Some(group)) => self.groups.contains_key(group),
                    _ => false,
                };
                if !known || !assigned { return known; }
                let checks: Vec<Check> = route_ids.iter().map(|route| Check {organization_id:org.into(),
                    action:action.clone(),resource:self.route_resource(org,owner,route)}).collect();
                if checks.is_empty() || checks.len()>MAX_PLUGIN_ACTIONS || !checks.iter().all(Check::valid)
                    || !self.in_ceiling(action,ceiling) || !self.organization.allow.contains(action)
                    || ceiling.deny.contains(action) || self.organization.deny.contains(action) { return false; }
                // Whoever may install plugins may already give a group any admitted permission of a plugin
                // (`admit_actions`), so that also returns a permission that the administrator has withdrawn from the
                // own group. Everybody else gives only what they hold.
                let holds = |policy: &Self, check: &Check| policy.permits(actor,check,ceiling);
                let installs = || self.permits(actor,&crate::admin::organization_check(org,"platform.plugins.install"),ceiling)
                    && ceiling.approves_application_actions()
                    && self.application_actions.get(owner).is_some_and(|actions| actions.contains(action));
                match (member_id, group_id) {
                    (_, Some(group)) => self.application_scope(group).is_some()
                        && (checks.iter().all(|check| holds(self,check)) || installs()),
                    // The member's own scope also brings to life the member's other rules for this permission.
                    (Some(member), _) => checks.iter().all(|check| holds(self,check))
                        && self.entitlements.iter().filter(|rule| rule.actor_id==Some(*member) && rule.action==*action
                            && rule.effect==Effect::Allow).all(|rule| holds(self,&Check {organization_id:org.into(),
                                action:action.clone(),resource:rule.resource.clone()})),
                    _ => false,
                }
            }
            // Through `admit_actions` by plugin installers, never through application access.
            AccessChange::AdmitActions {..} | AccessChange::DecideSetAside {..} | AccessChange::ReplaceActions {..} => false,
        }
    }

    /// Whether an administrator who holds `platform.plugins.install` (checked by the caller) may admit these route
    /// actions: the ceiling is in the administrator-approved mode, every action belongs to the plugin's namespace
    /// and is not reserved, the group (if any) is an existing group without reserved rules, and the organization
    /// stays within its limits.
    pub fn allows_action_admission(&self, org: &str, change: &AccessChange, ceiling: &Scope) -> bool {
        let AccessChange::AdmitActions {plugin, routes, group_id} = change else { return false };
        if ceiling.application_actions != Some(CeilingMode::AdministratorApproved) || !permission(plugin)
            || plugin.starts_with("platform.") || routes.is_empty() || routes.len() > MAX_PLUGIN_ACTIONS {
            return false;
        }
        let prefix = format!("{plugin}.");
        let resources_valid = routes.iter().all(|route| {
            permission(&route.action) && route.action.starts_with(&prefix) && !ceiling.deny.contains(&route.action)
                && !self.organization.deny.contains(&route.action)
                && self.route_resource(org, plugin, &route.route_id).valid()
        });
        let admitted: HashSet<&str> = self.application_actions.get(plugin).into_iter().flatten().map(String::as_str)
            .chain(routes.iter().map(|route| route.action.as_str())).collect();
        let allow = self.organization.allow.iter().map(String::as_str).chain(admitted.iter().copied())
            .collect::<HashSet<_>>().len();
        resources_valid && admitted.len() <= MAX_PLUGIN_ACTIONS && allow <= 1024
            && (self.application_actions.len() < 256 || self.application_actions.contains_key(plugin))
            && group_id.as_deref().is_none_or(|group| self.application_scope(group).is_some()
                && self.entitlements.len() + routes.len() <= 20000)
    }

    /// Whether an administrator who holds `platform.plugins.install` (checked by the caller) may answer for access that
    /// was set aside. It returns only what administrators had given before, inside the present ceilings.
    pub fn allows_set_aside_decision(plugin: &str, actions: &[String]) -> bool {
        let prefix = format!("{plugin}.");
        permission(plugin) && !plugin.starts_with("platform.") && actions.len() <= 128
            && actions.iter().all(|action| permission(action) && action.starts_with(&prefix))
    }

    /// Whether these permissions may take the place of earlier ones: the new ones under the rules of an admission,
    /// the old ones of the same plugin.
    pub fn allows_replacement(&self, org: &str, plugin: &str, replacements: &[Replacement], ceiling: &Scope) -> bool {
        let prefix = format!("{plugin}.");
        let admission = AccessChange::AdmitActions {plugin: plugin.into(), group_id: None,
            routes: replacements.iter().map(|item| RouteAction {action: item.action.clone(), route_id: item.route_id.clone()})
                .collect()};
        self.allows_action_admission(org, &admission, ceiling) && replacements.iter().all(|item|
            permission(&item.from) && item.from.starts_with(&prefix) && item.from != item.action)
    }

    /// Whether an update by the installer may make these replacements without an administrator: also the earlier permissions
    /// can be used now. Where the operator or the organization closed one, the new one stays closed until somebody decides.
    pub fn allows_carry_over(&self, org: &str, plugin: &str, replacements: &[Replacement], ceiling: &Scope) -> bool {
        self.allows_replacement(org, plugin, replacements, ceiling) && replacements.iter().all(|item|
            self.in_ceiling(&item.from, ceiling) && !ceiling.deny.contains(&item.from)
                && self.organization.allow.contains(&item.from) && !self.organization.deny.contains(&item.from))
    }

    pub fn holds_group(&self, actor: Uuid, group: &str) -> bool {
        self.members.get(&actor).is_some_and(|member| member.group_ids.contains(group))
    }

    /// The members in a fixed order.
    pub fn member_ids(&self) -> Vec<Uuid> {
        let mut members: Vec<_> = self.members.keys().copied().collect();
        members.sort_unstable();
        members
    }

    /// The exact application permissions the group itself gives: permission, plugin and route or other resource.
    pub fn group_access(&self, id: &str) -> Vec<(&str, &str, &str)> {
        self.access(|rule| rule.group_id.as_deref() == Some(id))
    }

    /// The exact application permissions the member has without a group.
    pub fn member_access(&self, id: Uuid) -> Vec<(&str, &str, &str)> {
        self.access(|rule| rule.actor_id == Some(id) && !rule.action.starts_with("platform."))
    }

    fn access(&self, holder: impl Fn(&Entitlement) -> bool) -> Vec<(&str, &str, &str)> {
        let mut access: Vec<_> = self.entitlements.iter()
            .filter(|rule| holder(rule) && rule.effect == Effect::Allow)
            .map(|rule| (rule.action.as_str(), rule.resource.owner.as_str(), rule.resource.id.as_str())).collect();
        access.sort_unstable();
        access
    }

    fn route_resource(&self, org: &str, plugin: &str, route: &str) -> Resource {
        Resource {organization_id: org.into(), owner: plugin.into(), r#type: "platform.route".into(), id: route.into(),
            capability_version: "1.0.0".into()}
    }

    /// Whether the installation ceiling covers the action: listed, or admitted for an installed plugin while the
    /// ceiling is in the administrator-approved mode. Reserved actions are never admitted.
    fn in_ceiling(&self, action: &str, ceiling: &Scope) -> bool {
        ceiling.allow.contains(action) || (ceiling.application_actions == Some(CeilingMode::AdministratorApproved)
            && !action.starts_with("platform.")
            && self.application_actions.values().any(|actions| actions.contains(action)))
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
        let mut bound = HashSet::new();
        self.organization.valid() && self.sharing_directory.as_ref().is_none_or(SharingDirectory::valid)
            && self.organization_settings_grants.len() <= 256
            && self.organization_settings_grants.iter().all(|g| g.valid() && bound.insert(&g.plugin))
            && self.application_actions.len() <= 256
            && self.application_actions.iter().all(|(plugin, actions)| permission(plugin)
                && !plugin.starts_with("platform.") && actions.len() <= MAX_PLUGIN_ACTIONS
                && actions.iter().all(|action| permission(action) && action.starts_with(&format!("{plugin}."))))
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
        if !self.in_ceiling(action, ceiling) || !self.organization.allow.contains(action) || ceiling.deny.contains(action)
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

    pub fn has_member(&self, id: Uuid) -> bool {
        self.members.contains_key(&id)
    }

    pub fn permits(&self, actor: Uuid, check: &Check, ceiling: &Scope) -> bool {
        self.decision(actor, check, ceiling) == Some(true)
    }

    // An explicit refusal or a missing ceiling (None) must never fall
    // through to an application-specific grant. Some(false) is no grant.
    fn decision(&self, actor: Uuid, check: &Check, ceiling: &Scope) -> Option<bool> {
        self.decide(actor, check, ceiling, self.entitlements.iter())
    }

    /// `permits` for many members. The rules, of which there can be 20,000, are searched once.
    pub fn permitted(&self, members: impl Iterator<Item = Uuid>, check: &Check, ceiling: &Scope) -> HashSet<Uuid> {
        let rules: Vec<_> = self.entitlements.iter().filter(|rule| rule.action == check.action && rule.resource == check.resource).collect();
        members.filter(|member| self.decide(*member, check, ceiling, rules.iter().copied()) == Some(true)).collect()
    }

    fn decide<'a>(&self, actor: Uuid, check: &Check, ceiling: &Scope, rules: impl Iterator<Item = &'a Entitlement>) -> Option<bool> {
        let member = self.members.get(&actor)?;
        let action = &check.action;
        if check.organization_id != check.resource.organization_id { return None; }
        let grant = self.action_grant(member, action, ceiling)?;
        // An account rule needs an action grant from the member's scopes or roles. A group rule is itself
        // the operator's grant of that exact action and resource to the group's current members.
        let mut allowed = false;
        for rule in rules {
            if rule.action != *action || rule.resource != check.resource { continue; }
            let by_group = rule.group_id.as_ref().is_some_and(|group| member.group_ids.contains(group));
            if rule.actor_id != Some(actor) && !by_group { continue; }
            if rule.effect == Effect::Deny {
                return None;
            }
            allowed |= grant || by_group;
        }
        Some(allowed)
    }

    /// PRD 0066 S-5. In a new organization, a member the operator lets manage application access also manages its
    /// settings and diagnoses its members. Any deny, or a rule the operator wrote for the action, wins. Server
    /// settings are never granted here. The organization must allow an action before a member can receive it, and
    /// that can switch on grants the operator wrote for others while leaving the action out. Such a default is
    /// skipped for everybody. Returns every such member with what they received and what was skipped.
    pub(crate) fn grant_settings_defaults(&mut self, org: &str) -> Vec<SettingsDefaults> {
        const DEFAULTS: [&str; 2] = ["platform.settings.organization.manage", "platform.settings.diagnose"];
        let administers = crate::admin::organization_check(org, "platform.application-access.manage");
        // The installation ceiling is not known here. It still applies to every check.
        let ceiling = Scope { allow: HashSet::from([administers.action.clone()]), deny: HashSet::new(), application_actions: None };
        let mut administrators: Vec<Uuid> = self.members.keys().copied()
            .filter(|&actor| self.permits(actor, &administers, &ceiling)).collect();
        administrators.sort_unstable();
        // Decided before the first grant, which itself adds the organization's allowance and an allow rule.
        let defaults = DEFAULTS.map(|action| (action, !self.organization.allow.contains(action)
            && (self.entitlements.iter().any(|rule| rule.action == action && rule.effect == Effect::Allow)
                || action == DEFAULTS[0] && !self.organization_settings_grants.is_empty())));
        administrators.into_iter().map(|actor| {
            let mut outcome = SettingsDefaults { actor_id: actor, granted: Vec::new(), skipped: BTreeMap::new() };
            for (action, opens_others) in defaults {
                let resource = crate::admin::organization_check(org, action).resource;
                let Some(member) = self.members.get(&actor) else { continue };
                let denied = self.organization.deny.contains(action) || member.scopes.deny.contains(action)
                    || member.group_ids.iter().any(|id| self.groups.get(id).is_none_or(|group| group.deny.contains(action)));
                let decided = self.entitlements.iter().any(|rule| rule.actor_id == Some(actor)
                    && rule.action == action && rule.resource == resource);
                let reason = if denied { Some("DENIED") } else if decided { Some("RULE_IN_POLICY") }
                    else if opens_others { Some("WOULD_ENABLE_OTHER_GRANTS") } else { None };
                if let Some(reason) = reason {
                    outcome.skipped.insert(action, reason);
                    continue;
                }
                self.organization.allow.insert(action.into());
                if let Some(member) = self.members.get_mut(&actor) { member.scopes.allow.insert(action.into()); }
                self.entitlements.push(Entitlement { actor_id: Some(actor), group_id: None, effect: Effect::Allow,
                    action: action.into(), resource });
                outcome.granted.push(action);
            }
            outcome
        }).collect()
    }

    /// The caller checks the interactive route separately. Its permission
    /// alone never gives settings access. Re-evaluate the operator-selected
    /// administration entitlement in this same organization snapshot.
    pub fn permits_organization_settings(&self, actor: Uuid, route: &Check, ceiling: &Scope) -> bool {
        let org = &route.organization_id;
        let manage = crate::admin::organization_check(org, "platform.settings.organization.manage");
        match self.decision(actor, &manage, ceiling) {
            Some(true) => return true,
            None => return false,
            Some(false) => {}
        }
        self.organization_settings_grants.iter().any(|g|
            route.resource.owner == g.plugin && route.action == g.settings.action
            && route.resource == self.route_resource(org, &g.plugin, &g.settings.route_id)
            && self.permits(actor, &Check { organization_id: org.clone(), action: g.administration.action.clone(),
                resource: self.route_resource(org, &g.plugin, &g.administration.route_id) }, ceiling))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::{Value, json};

    fn route(id: &str) -> Value {
        json!({"organizationId":"home","owner":"org.fuzzypeanut.calendar","type":"platform.route","id":id,
               "capabilityVersion":"1.0.0"})
    }

    fn check(id: &str) -> Check {
        serde_json::from_value(json!({"organizationId":"home","action":"org.fuzzypeanut.calendar.personal",
                                      "resource":route(id)})).unwrap()
    }

    fn household(member_groups: Value, extra: Value) -> Policy {
        let mut entitlements = vec![json!({"groupId":"members","effect":"allow",
            "action":"org.fuzzypeanut.calendar.personal","resource":route("personal")})];
        entitlements.extend(extra.as_array().cloned().unwrap_or_default());
        serde_json::from_value(json!({
            "organization":{"allow":["org.fuzzypeanut.calendar.personal","platform.audit.read"]},
            "groups":{"members":{},"guests":{}},
            "members":{"8f9e3c0c-8a29-4d39-9a8e-111111111111":{"scopes":{},"groupIds":member_groups},
                       "8f9e3c0c-8a29-4d39-9a8e-222222222222":{"scopes":{},"groupIds":["members"]}},
            "entitlements":entitlements,
            "sharing_directory":{"visibleMemberGroups":["members"]}
        })).unwrap()
    }

    fn ceiling() -> Scope {
        serde_json::from_value(json!({"allow":["org.fuzzypeanut.calendar.personal","platform.audit.read"]})).unwrap()
    }

    const MEMBER: &str = "8f9e3c0c-8a29-4d39-9a8e-111111111111";
    const OTHER: &str = "8f9e3c0c-8a29-4d39-9a8e-222222222222";

    #[test]
    fn a_bound_administrator_stays_inside_both_ceilings_and_its_exact_application() {
        let actor = Uuid::parse_str(MEMBER).unwrap();
        let manage = "platform.settings.organization.manage";
        let use_app = "org.example.notes.use";
        let admin = "org.example.notes.manage";
        let actions = [manage, use_app, admin];
        let scope: Scope = serde_json::from_value(json!({"allow": actions})).unwrap();
        let route = |name: &str| json!({"organizationId":"home","owner":"org.example.notes",
            "type":"platform.route","id":name,"capabilityVersion":"1.0.0"});
        let mut policy: Policy = serde_json::from_value(json!({
            "organization":{"allow":actions},
            "members":{(MEMBER):{"scopes":{},"groupIds":["admins"]}},
            "groups":{"admins":{}},
            "entitlements":[{"groupId":"admins","action":admin,"effect":"allow","resource":route("admin")}],
            "organization_settings_grants":[{"plugin":"org.example.notes",
                "settings":{"routeId":"workspace","action":use_app},
                "administration":{"routeId":"admin","action":admin}}]
        })).unwrap();
        assert!(policy.valid("home"));
        let mut request: Check = serde_json::from_value(json!({
            "organizationId":"home","action":use_app,"resource":route("workspace")
        })).unwrap();
        let bound = |policy: &Policy, route: &Check, ceiling: &Scope|
            policy.permits_organization_settings(actor, route, ceiling);
        assert!(bound(&policy, &request, &scope));
        assert!(!policy.permits(actor, &crate::admin::organization_check("home", manage), &scope));
        for (key, value) in [("owner","org.example.other"),("id","other"),
            ("organizationId","away"),("capabilityVersion","2.0.0"),("type","platform.organization")] {
            let mut resource = route("workspace");
            resource[key] = json!(value);
            let other = Check { organization_id:"home".into(), action:use_app.into(),
                resource:serde_json::from_value(resource).unwrap() };
            assert!(!bound(&policy, &other, &scope));
        }
        request.action = "org.example.notes.other".into();
        assert!(!bound(&policy, &request, &scope));
        request.action = use_app.into();
        for action in [manage, admin] {
            let mut reduced = scope.clone();
            reduced.allow.remove(action);
            assert!(!bound(&policy, &request, &reduced));
            policy.organization.deny.insert(action.into());
            assert!(!bound(&policy, &request, &scope));
            policy.organization.deny.remove(action);
            policy.groups.get_mut("admins").unwrap().deny.insert(action.into());
            assert!(!bound(&policy, &request, &scope));
            policy.groups.get_mut("admins").unwrap().deny.remove(action);
        }
        policy.members.get_mut(&actor).unwrap().group_ids.clear();
        assert!(!bound(&policy, &request, &scope));
    }

    #[test]
    fn a_new_organization_gives_its_administrators_the_settings_defaults() {
        let actions = ["platform.settings.organization.manage", "platform.settings.diagnose"];
        let server = "platform.settings.server.manage";
        let manage = "platform.application-access.manage";
        let (admin, member) = (Uuid::parse_str(MEMBER).unwrap(), Uuid::from_u128(7));
        let resource = json!({"organizationId":"home","owner":"fp.authorization",
            "type":"platform.organization","id":"home","capabilityVersion":"1.0.0"});
        let ceiling: Scope = serde_json::from_value(json!({"allow":[manage, server, actions[0], actions[1]]})).unwrap();
        let base = json!({"organization":{"allow":[manage]}, "groups":{"staff":{}},
            "members":{(MEMBER):{"scopes":{"allow":[manage]},"groupIds":["staff"]},
                       (member.to_string()):{"scopes":{},"groupIds":["staff"]}},
            "entitlements":[{"actorId":MEMBER,"action":manage,"resource":resource,"effect":"allow"}]});
        let allowed = |policy: &Policy, actor: Uuid, action: &str| policy.permits(actor,
            &serde_json::from_value(json!({"organizationId":"home","action":action,"resource":resource})).unwrap(), &ceiling);
        // The administrator is always reported, with each default either granted or skipped for a reason.
        let reported = |skipped: &[(&'static str, &'static str)]| [SettingsDefaults { actor_id: admin,
            granted: actions.into_iter().filter(|action| skipped.iter().all(|(name, _)| name != action)).collect(),
            skipped: skipped.iter().copied().collect() }];
        let mut policy: Policy = serde_json::from_value(base.clone()).unwrap();
        assert_eq!(policy.grant_settings_defaults("home"), reported(&[]));
        assert!(policy.valid("home"));
        for action in actions {
            assert!(allowed(&policy, admin, action) && !allowed(&policy, member, action));
        }
        assert!(!allowed(&policy, admin, server));
        assert_eq!(policy.grant_settings_defaults("home"),
            reported(&[(actions[0], "RULE_IN_POLICY"), (actions[1], "RULE_IN_POLICY")]));
        // A deny at any level, and a rule for the action, are the operator's decision.
        for (path, value) in [("/organization/deny", json!([actions[1]])), ("/groups/staff/deny", json!([actions[1]])),
            ("/members/8f9e3c0c-8a29-4d39-9a8e-111111111111/scopes/deny", json!([actions[1]])),
            ("/entitlements/1", json!({"actorId":MEMBER,"action":actions[1],"resource":resource,"effect":"deny"}))] {
            let mut document = base.clone();
            let (parent, key) = path.rsplit_once('/').unwrap();
            match document.pointer_mut(parent).unwrap() {
                Value::Array(rules) => rules.push(value),
                target => target[key] = value,
            }
            let mut policy: Policy = serde_json::from_value(document).unwrap();
            let reason = if path.starts_with("/entitlements") { "RULE_IN_POLICY" } else { "DENIED" };
            assert_eq!(policy.grant_settings_defaults("home"), reported(&[(actions[1], reason)]), "{path}");
            assert!(allowed(&policy, admin, actions[0]) && !allowed(&policy, admin, actions[1]), "{path}");
        }
        // Opening an action for the administrator must not switch on what the operator wrote for somebody else and the
        // organization left out. With the organization's own allowance, both hold what the file says.
        let mut document = base.clone();
        document["members"][member.to_string()]["scopes"]["allow"] = json!([actions[1]]);
        document["entitlements"].as_array_mut().unwrap()
            .push(json!({"actorId":member,"action":actions[1],"resource":resource,"effect":"allow"}));
        let mut policy: Policy = serde_json::from_value(document.clone()).unwrap();
        assert!(!allowed(&policy, member, actions[1]));
        assert_eq!(policy.grant_settings_defaults("home"), reported(&[(actions[1], "WOULD_ENABLE_OTHER_GRANTS")]));
        assert!(!allowed(&policy, member, actions[1]) && !allowed(&policy, admin, actions[1]));
        assert!(allowed(&policy, admin, actions[0]) && !allowed(&policy, member, actions[0]));
        document["organization"]["allow"] = json!([manage, actions[1]]);
        let mut policy: Policy = serde_json::from_value(document).unwrap();
        assert_eq!(policy.grant_settings_defaults("home"), reported(&[]));
        assert!(allowed(&policy, member, actions[1]) && allowed(&policy, admin, actions[1]));
        // The same for an application-specific settings grant, which needs the organization settings action too.
        let mut document = base.clone();
        let (settings, administer) = ("org.example.notes.settings", "org.example.notes.administer");
        let notes = |id: &str| json!({"organizationId":"home","owner":"org.example.notes","type":"platform.route",
            "id":id,"capabilityVersion":"1.0.0"});
        document["organization"]["allow"] = json!([manage, settings, administer]);
        document["members"][member.to_string()]["scopes"]["allow"] = json!([administer]);
        document["organization_settings_grants"] = json!([{"plugin":"org.example.notes",
            "settings":{"action":settings,"routeId":"settings"},"administration":{"action":administer,"routeId":"admin"}}]);
        document["entitlements"].as_array_mut().unwrap()
            .push(json!({"actorId":member,"action":administer,"resource":notes("admin"),"effect":"allow"}));
        let wide: Scope = serde_json::from_value(json!({"allow":[manage, settings, administer, actions[0], actions[1]]})).unwrap();
        let route: Check = serde_json::from_value(json!({"organizationId":"home","action":settings,
            "resource":notes("settings")})).unwrap();
        let mut policy: Policy = serde_json::from_value(document.clone()).unwrap();
        assert!(policy.valid("home"));
        assert_eq!(policy.grant_settings_defaults("home"), reported(&[(actions[0], "WOULD_ENABLE_OTHER_GRANTS")]));
        assert!(!policy.permits_organization_settings(member, &route, &wide));
        assert!(!allowed(&policy, admin, actions[0]) && allowed(&policy, admin, actions[1]));
        document["organization"]["allow"] = json!([manage, settings, administer, actions[0]]);
        let policy: Policy = serde_json::from_value(document).unwrap();
        assert!(policy.permits_organization_settings(member, &route, &wide));
        // Without the administration permission nobody receives anything.
        let mut document = base;
        document["entitlements"] = json!([]);
        let mut policy: Policy = serde_json::from_value(document).unwrap();
        assert!(policy.grant_settings_defaults("home").is_empty());
    }

    #[test]
    fn settings_grants_are_independent_and_tenant_bound() {
        let actions = ["platform.settings.server.manage", "platform.settings.organization.manage",
                       "platform.settings.diagnose"];
        let actor = Uuid::parse_str(MEMBER).unwrap();
        let resource = json!({"organizationId":"home","owner":"fp.authorization",
            "type":"platform.organization","id":"home","capabilityVersion":"1.0.0"});
        let ceiling: Scope = serde_json::from_value(json!({"allow":actions})).unwrap();
        // All subsets include a member, individual permissions, organization and server administrators.
        for mask in 0..8 {
            let grants: Vec<_> = actions.iter().enumerate()
                .filter(|(i, _)| mask & (1 << i) != 0)
                .map(|(_, action)| json!({"actorId":MEMBER,"action":action,"resource":resource,"effect":"allow"}))
                .collect();
            let mut policy: Policy = serde_json::from_value(json!({
                "organization":{"allow":actions},"groups":{},
                "members":{(MEMBER):{"scopes":{"allow":actions},"groupIds":[]}},
                "entitlements":grants
            })).unwrap();
            assert!(policy.valid("home"));
            assert!(!policy.permits(actor, &check("personal"), &ceiling));
            for (i, action) in actions.iter().enumerate() {
                let mut request: Check = serde_json::from_value(json!({
                    "organizationId":"home","action":action,"resource":resource
                })).unwrap();
                assert_eq!(policy.permits(actor, &request, &ceiling), mask & (1 << i) != 0);
                request.organization_id = "away".into();
                request.resource.organization_id = "away".into();
                request.resource.id = "away".into();
                assert!(!policy.permits(actor, &request, &ceiling));
            }
            policy.members.get_mut(&actor).unwrap().scopes.deny.insert(actions[2].into());
            let diagnosis: Check = serde_json::from_value(json!({
                "organizationId":"home","action":actions[2],"resource":resource
            })).unwrap();
            assert!(!policy.permits(actor, &diagnosis, &ceiling));
        }
    }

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
            "action":"org.fuzzypeanut.calendar.personal","resource":route("personal")}]));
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
        let missing = json!([{"groupId":"deleted","effect":"allow","action":"org.fuzzypeanut.calendar.personal",
            "resource":route("personal")}]);
        assert!(!household(json!(["members"]), missing).valid("home"));
        let both = json!([{"groupId":"members","actorId":MEMBER,"effect":"allow",
            "action":"org.fuzzypeanut.calendar.personal","resource":route("personal")}]);
        assert!(!household(json!(["members"]), both).valid("home"));
        let neither = json!([{"effect":"allow","action":"org.fuzzypeanut.calendar.personal","resource":route("personal")}]);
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

    const READ: &str = "org.fuzzypeanut.calendar.read";
    const WRITE: &str = "org.fuzzypeanut.calendar.write";

    fn resource(id: &str) -> Value {
        json!({"organizationId":"home","owner":"org.fuzzypeanut.calendar","type":"platform.route","id":id,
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

    fn access(holder: Value, owner: &str, action: &str, routes: Value, assigned: bool) -> AccessChange {
        let mut change = json!({"kind":"access","action":action,"owner":owner,"routeIds":routes,"assigned":assigned});
        change.as_object_mut().unwrap().extend(holder.as_object().unwrap().clone());
        serde_json::from_value(change).unwrap()
    }

    #[test]
    fn access_is_given_only_by_who_holds_it_and_withdrawn_from_any_group() {
        let calendar = "org.fuzzypeanut.calendar";
        let mut policy = assigned(json!({}), "shared");
        let group = |id: &str, action: &str, routes: Value, on: bool| access(json!({"groupId":id}), calendar, action, routes, on);
        let member = |id: &str, action: &str, routes: Value, on: bool| access(json!({"memberId":id}), calendar, action, routes, on);
        // MEMBER holds `read` on the route `shared` only.
        assert!(allowed(&mut policy, group("readers", READ, json!(["shared"]), true)));
        assert!(allowed(&mut policy, member(OTHER, READ, json!(["shared"]), true)));
        for (change, reason) in [
            (group("readers", READ, json!(["shared","private"]), true), "a route the actor does not reach"),
            (group("readers", WRITE, json!(["shared"]), true), "a permission the actor does not hold"),
            (group("readers", READ, json!([]), true), "no route"),
            (group("ops", READ, json!(["shared"]), true), "group with reserved rules"),
            (group("missing", READ, json!(["shared"]), true), "missing group"),
            (group("missing", READ, json!([]), false), "missing group"),
            (member(MEMBER, READ, json!(["shared"]), true), "the actor's own access"),
            (member(MEMBER, READ, json!([]), false), "the actor's own access"),
            (access(json!({"groupId":"readers"}), "org.example.notes", READ, json!(["shared"]), true), "another plugin's permission"),
            (access(json!({"groupId":"ops"}), "platform.audit", "platform.audit.read", json!([]), false), "reserved permission"),
            (access(json!({"groupId":"readers","memberId":OTHER}), calendar, READ, json!(["shared"]), true), "two holders"),
            (access(json!({}), calendar, READ, json!(["shared"]), true), "no holder"),
        ] {
            assert!(!allowed(&mut policy, change), "{reason}");
        }
        for id in ["readers", "own", "ops"] {
            assert!(allowed(&mut policy, group(id, READ, json!([]), false)), "{id}");
        }
        // The member's own scope would also bring this other rule to life.
        let mut private = assigned(json!({}), "private");
        assert!(!allowed(&mut private, member(OTHER, READ, json!(["shared"]), true)));
    }

    #[test]
    fn an_installer_returns_a_permission_withdrawn_from_the_own_group() {
        let actor = Uuid::parse_str(MEMBER).unwrap();
        let organization = json!({"organizationId":"home","owner":"fp.authorization","type":"platform.organization",
            "id":"home","capabilityVersion":"1.0.0"});
        let mut policy: Policy = serde_json::from_value(json!({
            "organization":{"allow":[READ,"platform.plugins.install"]},"groups":{"members":{}},
            "members":{MEMBER:{"scopes":{"allow":["platform.plugins.install"]},"groupIds":["members"]}},
            "application_actions":{"org.fuzzypeanut.calendar":[READ]},
            "entitlements":[{"actorId":MEMBER,"effect":"allow","action":"platform.plugins.install","resource":organization}]
        })).unwrap();
        let give = || access(json!({"groupId":"members"}), "org.fuzzypeanut.calendar", READ, json!(["shared"]), true);
        assert!(policy.allows_access_change(actor, "home", &give(), &approved_ceiling()));
        policy.application_actions.clear();
        assert!(!policy.allows_access_change(actor, "home", &give(), &approved_ceiling()), "not admitted");
        policy.application_actions.insert("org.fuzzypeanut.calendar".into(), [READ.to_owned()].into());
        policy.entitlements.clear();
        assert!(!policy.allows_access_change(actor, "home", &give(), &approved_ceiling()), "no installer");
    }

    #[test]
    fn set_aside_decisions_and_replacements_stay_inside_the_plugin() {
        let notes = "org.example.notes";
        let own = |names: &[&str]| names.iter().map(|name| name.to_string()).collect::<Vec<_>>();
        assert!(Policy::allows_set_aside_decision(notes, &own(&["org.example.notes.use"])));
        assert!(!Policy::allows_set_aside_decision(notes, &own(&["org.example.notesx.use"])));
        assert!(!Policy::allows_set_aside_decision("platform.audit", &own(&["platform.audit.read"])));
        let policy = household(json!(["members"]), json!([]));
        let replace = |from: &str, action: &str| policy.allows_replacement("home", notes,
            &[Replacement {from: from.into(), action: action.into(), route_id: "workspace".into()}], &approved_ceiling());
        assert!(replace("org.example.notes.use", "org.example.notes.read"));
        assert!(!replace("org.example.notes.use", "org.example.notes.use"));
        assert!(!replace("org.fuzzypeanut.calendar.personal", "org.example.notes.read"));
        assert!(!replace("org.example.notes.use", "org.fuzzypeanut.calendar.personal"));
        for change in [AccessChange::DecideSetAside {plugin: notes.into(), actions: vec![], restore: true},
            AccessChange::ReplaceActions {plugin: notes.into(), replacements: vec![], decline: false}] {
            let mut policy = household(json!(["members"]), json!([]));
            assert!(!policy.allows_access_change(Uuid::parse_str(MEMBER).unwrap(), "home", &change, &approved_ceiling()));
        }
    }

    fn approved_ceiling() -> Scope {
        serde_json::from_value(json!({"allow":["platform.plugins.install"],"applicationActions":"administrator-approved"}))
            .unwrap()
    }

    fn admit(plugin: &str, actions: &[&str], group: Option<&str>) -> AccessChange {
        serde_json::from_value(json!({"kind":"admitActions","plugin":plugin,"groupId":group,
            "routes":actions.iter().map(|action| json!({"action":action,"routeId":"personal"})).collect::<Vec<_>>()}))
            .unwrap()
    }

    #[test]
    fn admitted_application_actions_stay_inside_the_plugin() {
        let mut policy = household(json!(["members"]), json!([]));
        let ceiling = approved_ceiling();
        let notes = "org.example.notes";
        assert!(policy.allows_action_admission("home", &admit(notes, &["org.example.notes.open"], Some("members")), &ceiling));
        assert!(policy.allows_action_admission("home", &admit(notes, &["org.example.notes.open"], None), &ceiling));
        for (change, reason) in [
            (admit(notes, &["org.fuzzypeanut.calendar.personal"], None), "another plugin's action"),
            (admit(notes, &["platform.audit.read"], None), "reserved action"),
            (admit("platform.audit", &["platform.audit.read"], None), "reserved plugin"),
            (admit(notes, &["org.example.notes.open"], Some("deleted")), "unknown group"),
            (admit(notes, &[], None), "no routes"),
            (rule("members", "org.example.notes.open", "allow", true), "not an admission"),
        ] {
            assert!(!policy.allows_action_admission("home", &change, &ceiling), "{reason}");
        }
        let without_mode: Scope = serde_json::from_value(json!({"allow":["platform.plugins.install"]})).unwrap();
        assert!(!policy.allows_action_admission("home", &admit(notes, &["org.example.notes.open"], None), &without_mode));
        policy.groups.insert("ops".into(), serde_json::from_value(json!({"allow":["platform.audit.read"]})).unwrap());
        assert!(!policy.allows_action_admission("home", &admit(notes, &["org.example.notes.open"], Some("ops")), &ceiling),
            "group with reserved rules");
        // Admissions never pass through the application access guard.
        assert!(!policy.allows_access_change(Uuid::parse_str(MEMBER).unwrap(), "home",
            &admit(notes, &["org.example.notes.open"], None), &ceiling));
    }

    #[test]
    fn the_ceiling_mode_covers_only_admitted_actions() {
        let member = Uuid::parse_str(MEMBER).unwrap();
        let open = |id: &str| -> Check {
            serde_json::from_value(json!({"organizationId":"home","action":"org.example.notes.open","resource":{
                "organizationId":"home","owner":"org.example.notes","type":"platform.route","id":id,
                "capabilityVersion":"1.0.0"}})).unwrap()
        };
        let entitled = json!([{"groupId":"members","effect":"allow","action":"org.example.notes.open","resource":{
            "organizationId":"home","owner":"org.example.notes","type":"platform.route","id":"personal",
            "capabilityVersion":"1.0.0"}}]);
        let mut policy = household(json!(["members"]), entitled);
        policy.organization.allow.insert("org.example.notes.open".into());
        assert!(!policy.permits(member, &open("personal"), &approved_ceiling()), "not yet admitted");
        policy.application_actions.insert("org.example.notes".into(), ["org.example.notes.open".to_owned()].into());
        assert!(policy.valid("home"));
        assert!(policy.permits(member, &open("personal"), &approved_ceiling()));
        assert!(!policy.permits(member, &open("other"), &approved_ceiling()), "only the entitled route");
        let without_mode: Scope = serde_json::from_value(json!({"allow":["platform.plugins.install"]})).unwrap();
        assert!(!policy.permits(member, &open("personal"), &without_mode));
        let mut denied = approved_ceiling();
        denied.deny.insert("org.example.notes.open".into());
        assert!(!policy.permits(member, &open("personal"), &denied));
        // Scopes inside an organization policy never carry the mode, and a stray admission is invalid.
        assert!(serde_json::from_value::<Scope>(json!({"applicationActions":"administrator-approved"})).is_ok_and(|s| !s.valid()));
        policy.application_actions.insert("org.example.notes".into(), ["org.fuzzypeanut.calendar.personal".to_owned()].into());
        assert!(!policy.valid("home"));
    }
}
