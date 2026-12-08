use crate::{Fault, INVALID};
use base64::{Engine, engine::general_purpose::STANDARD};
use serde::{Deserialize, Serialize};

#[derive(Default, Deserialize, Serialize)]
#[serde(default, deny_unknown_fields, rename_all = "camelCase")]
pub(super) struct Profile {
    pub(crate) given_name: String,
    pub(crate) family_name: String,
    pub(crate) organization: String,
    pub(crate) title: String,
    pub(crate) notes: String,
    pub(crate) emails: Vec<LabeledValue>,
    pub(crate) phones: Vec<LabeledValue>,
    pub(crate) addresses: Vec<LabeledValue>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) photo: Option<String>,
}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct LabeledValue {
    pub(crate) label: Label,
    pub(crate) value: String,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "lowercase")]
pub(crate) enum Label { Home, Work, Mobile, Other }

fn clean(value: &mut String, max: usize, multiline: bool) -> Result<(), Fault> {
    *value = value.trim().replace("\r\n", "\n");
    if value.len() > max || value.chars().any(|c| c.is_control() && !(multiline && c == '\n')) {
        return Err(INVALID);
    }
    Ok(())
}

impl Profile {
    pub(super) fn normalize(&mut self) -> Result<(), Fault> {
        for value in [&mut self.given_name, &mut self.family_name, &mut self.organization, &mut self.title] {
            clean(value, 160, false)?;
        }
        clean(&mut self.notes, 2000, true)?;
        // Only fixed-size RGB pixels are stored, with no file metadata or executable formats.
        if let Some(photo) = &self.photo {
            validate_photo(photo)?;
        }
        for (entries, max, multiline) in [
            (&mut self.emails, 254, false),
            (&mut self.phones, 60, false),
            (&mut self.addresses, 500, true),
        ] {
            if entries.len() > 8 { return Err(INVALID); }
            for entry in entries {
                clean(&mut entry.value, max, multiline)?;
                if entry.value.is_empty() { return Err(INVALID); }
            }
        }
        if self.emails.iter().any(|entry| {
            !entry.value.rsplit_once('@').is_some_and(|(local, domain)| !local.is_empty() && !domain.is_empty())
                || entry.value.chars().any(char::is_whitespace)
        }) { return Err(INVALID); }
        Ok(())
    }
}

pub(crate) fn validate_photo(photo: &str) -> Result<(), Fault> {
    const RGB_BYTES: usize = 128 * 128 * 3;
    if photo.len() != RGB_BYTES / 3 * 4 ||
        !STANDARD.decode(photo).is_ok_and(|pixels| pixels.len() == RGB_BYTES)
    {
        return Err(INVALID);
    }
    Ok(())
}
