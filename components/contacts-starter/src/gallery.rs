use crate::{Fault, INVALID, profile::validate_photo};
use serde::{Deserialize, Serialize};

pub(crate) const MAX_PHOTOS: usize = 4;

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct Photo {
    pub(crate) pixels: String,
    pub(crate) caption: String,
}

#[derive(Default, Deserialize, Serialize)]
#[serde(default, deny_unknown_fields, rename_all = "camelCase")]
pub(crate) struct Gallery {
    pub(crate) primary_caption: String,
    pub(crate) additional: Vec<Photo>,
}

impl Gallery {
    pub(crate) fn normalize(&mut self) -> Result<(), Fault> {
        if self.additional.len() >= MAX_PHOTOS {
            return Err(INVALID);
        }
        clean_caption(&mut self.primary_caption)?;
        for entry in &mut self.additional {
            validate_photo(&entry.pixels)?;
            clean_caption(&mut entry.caption)?;
        }
        Ok(())
    }

    pub(crate) fn into_photos(self, primary: Option<String>) -> Vec<Photo> {
        primary.into_iter().map(|pixels| Photo {pixels, caption:self.primary_caption.clone()})
            .chain(self.additional).collect()
    }

    pub(crate) fn from_photos(mut ordered: Vec<Photo>) -> (Option<String>, Self) {
        if ordered.is_empty() {
            return (None, Self::default());
        }
        let first = ordered.remove(0);
        (Some(first.pixels), Self { primary_caption:first.caption, additional:ordered })
    }
}

fn clean_caption(caption: &mut String) -> Result<(), Fault> {
    *caption = caption.trim().to_owned();
    if caption.len() > 160 || caption.chars().any(char::is_control) {
        return Err(INVALID);
    }
    Ok(())
}
