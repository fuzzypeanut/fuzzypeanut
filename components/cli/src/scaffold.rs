//! `fp plugin new`: renders a local checkout of a published plugin template. The result equals cookiecutter 2.6.0's
//! for the same answers (tests/run.sh compares them), except that no code of the template runs: the steps of its hooks
//! are done here, and only for the hooks this file knows.
use crate::{check, strict_json, validation};
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::{
    collections::BTreeMap,
    fs,
    io::Write,
    os::unix::fs::{DirBuilderExt, OpenOptionsExt, PermissionsExt},
    path::Path,
    time::{SystemTime, UNIX_EPOCH},
};

type Result<T> = std::result::Result<T, Vec<String>>;
/// Relative path to contents and whether the file is executable.
type Tree = BTreeMap<String, (Vec<u8>, bool)>;

const PROJECT: &str = "{{cookiecutter.plugin_slug}}";
/// The questions of the published templates, in the order in which a default may use an earlier answer.
const QUESTIONS: [&str; 9] = [
    "plugin_name", "plugin_slug", "publisher", "plugin_id", "kind", "description", "author", "github_owner", "license",
];
const RAW: &str = "_copy_without_render";
/// SHA-256 of hooks/pre_gen_project.py in all three templates. `answers` makes the same checks.
const PRE_HOOK: &str = "835f9187d9b14735e905c5c15cf15f1a15a353aa5142763e8d35489f08fbcf36";
/// SHA-256 of hooks/post_gen_project.py, and what it deletes for a provider besides the shared frontend files.
/// `finish` does the same steps.
const POST_HOOKS: [(&str, &[&str]); 2] = [
    ("628202a384f9bda0697b2f6f6afe099168701cae692a81724119e649ff9f3b8b", &[]), // Rust and Python
    ("4f17f4513e059a50181222c060d3ba17d5e57fa29d9eb210031ff390102e1005", &["compat/sdk/mount.ts"]), // TypeScript
];
/// cookiecutter's date extension, the one tag that is not standard Jinja. The templates use it for the license year.
const YEAR_TAG: &str = "{% now 'utc', '%Y' %}";
const MAX_FILES: usize = 2000;
const MAX_FILE_BYTES: u64 = 8 * 1024 * 1024;

fn refuse<T>(reason: impl Into<String>) -> Result<T> {
    Err(vec![reason.into()])
}

fn unsupported<T>(reason: &str) -> Result<T> {
    refuse(format!(
        "TEMPLATE_UNSUPPORTED: {reason}. Use a published FuzzyPeanut plugin template that this fp knows, a newer fp, or \
         cookiecutter"
    ))
}

/// Reads one regular file. A symbolic link could point outside the template.
fn read(path: &Path) -> Result<(Vec<u8>, bool)> {
    match fs::symlink_metadata(path) {
        Ok(metadata) if metadata.is_file() && metadata.len() <= MAX_FILE_BYTES => match fs::read(path) {
            Ok(bytes) => Ok((bytes, metadata.permissions().mode() & 0o111 != 0)),
            Err(error) => refuse(format!("TEMPLATE_UNAVAILABLE: {} cannot be read: {error}", path.display())),
        },
        Ok(metadata) if metadata.is_file() => unsupported(&format!("{} is too large", path.display())),
        Ok(_) => unsupported(&format!("{} is not a regular file", path.display())),
        Err(error) => refuse(format!("TEMPLATE_UNAVAILABLE: {}: {error}", path.display())),
    }
}

fn walk(root: &Path, prefix: &str, tree: &mut Tree) -> Result<()> {
    let directory = root.join(prefix);
    let entries = fs::read_dir(&directory).and_then(Iterator::collect::<std::io::Result<Vec<_>>>);
    let Ok(entries) = entries else {
        return refuse(format!("TEMPLATE_UNAVAILABLE: {} cannot be read", directory.display()));
    };
    for entry in entries {
        let Some(name) = entry.file_name().to_str().map(|name| format!("{prefix}{name}")) else {
            return unsupported("a file name is not UTF-8");
        };
        if name.contains('{') {
            return unsupported(&format!("the file name {name} is a template"));
        }
        if entry.file_type().is_ok_and(|kind| kind.is_dir()) {
            walk(root, &format!("{name}/"), tree)?;
        } else {
            let contents = read(&entry.path())?;
            tree.insert(name, contents);
        }
        if tree.len() > MAX_FILES {
            return unsupported("it has too many files");
        }
    }
    Ok(())
}

fn sha256(bytes: &[u8]) -> String {
    format!("{:x}", Sha256::digest(bytes))
}

/// Python's fnmatch for patterns whose only special character is `*`, which also matches `/`.
fn matches(pattern: &str, path: &str) -> bool {
    match pattern.split_once('*') {
        None => pattern == path,
        Some((head, rest)) => path.strip_prefix(head).is_some_and(|tail| {
            (0..=tail.len()).filter(|&at| tail.is_char_boundary(at)).any(|at| matches(rest, &tail[at..]))
        }),
    }
}

fn year() -> Result<i64> {
    let Ok(elapsed) = SystemTime::now().duration_since(UNIX_EPOCH) else {
        return refuse("CLOCK_UNAVAILABLE: the clock is before 1970");
    };
    let (mut year, mut days) = (1970, elapsed.as_secs() / 86_400);
    loop {
        let length = if year % 4 == 0 && (year % 100 != 0 || year % 400 == 0) { 366 } else { 365 };
        if days < length {
            return Ok(year);
        }
        (year, days) = (year + 1, days - length);
    }
}

/// Jinja2's filter: ASCII only, with the HTML characters escaped. MiniJinja's own leaves other characters as they are.
fn tojson(value: &minijinja::Value) -> std::result::Result<minijinja::Value, minijinja::Error> {
    let json = serde_json::to_string(value).map_err(|error| {
        minijinja::Error::new(minijinja::ErrorKind::BadSerialization, error.to_string())
    })?;
    let mut escaped = String::with_capacity(json.len());
    for character in json.chars() {
        if (' '..='~').contains(&character) && !"<>&'".contains(character) {
            escaped.push(character);
        } else {
            for unit in character.encode_utf16(&mut [0; 2]) {
                escaped.push_str(&format!("{}u{unit:04x}", '\\'));
            }
        }
    }
    Ok(minijinja::Value::from_safe_string(escaped))
}

struct Renderer {
    environment: minijinja::Environment<'static>,
    year: String,
}

impl Renderer {
    fn new() -> Result<Self> {
        let mut environment = minijinja::Environment::new();
        environment.set_undefined_behavior(minijinja::UndefinedBehavior::Strict);
        environment.set_keep_trailing_newline(true);
        environment.add_filter("tojson", tojson);
        Ok(Self { environment, year: year()?.to_string() })
    }

    fn render(&self, name: &str, source: &str, answers: &BTreeMap<String, String>) -> Result<String> {
        self.environment
            .render_str(&source.replace(YEAR_TAG, &self.year), minijinja::context! { cookiecutter => answers })
            .or_else(|error| unsupported(&format!("{name} does not render: {error}")))
    }
}

/// Whether `text` fits a definition of the manifest schema, such as `id` or `key`.
fn conforms(definition: &str, text: &str) -> bool {
    serde_json::from_str::<Value>(validation::SCHEMA).is_ok_and(|schema| {
        jsonschema::draft202012::new(&schema["$defs"][definition])
            .is_ok_and(|validator| validator.is_valid(&Value::from(text)))
    })
}

/// The given answers with the template's defaults for the rest, checked like hooks/pre_gen_project.py.
fn answers(questions: &Value, given: &[(&str, &str)], renderer: &Renderer) -> Result<BTreeMap<String, String>> {
    let mut errors = Vec::new();
    for (index, (name, value)) in given.iter().enumerate() {
        if !QUESTIONS.contains(name) {
            errors.push(format!("{name} is not a question of this template. Names: {}", QUESTIONS.join(", ")));
        } else if given[..index].iter().any(|(earlier, _)| earlier == name) {
            errors.push(format!("{name} is given twice"));
        }
        if value.chars().any(char::is_control) || ["{{", "{%", "{#"].iter().any(|open| value.contains(open)) {
            errors.push(format!("{name} must be one line of text without template expressions"));
        }
    }
    if !errors.is_empty() {
        return Err(errors);
    }
    let mut answers = BTreeMap::new();
    for name in QUESTIONS {
        let chosen = given.iter().find(|(given, _)| *given == name).map(|(_, value)| (*value).to_owned());
        let answer = match (&questions[name], chosen) {
            (Value::String(_), Some(chosen)) => chosen,
            (Value::String(default), None) => renderer.render("cookiecutter.json", default, &answers)?,
            (Value::Array(choices), chosen) => {
                let choices: Vec<&str> = choices.iter().filter_map(Value::as_str).collect();
                let Some(first) = choices.first() else {
                    return unsupported(&format!("{name} has no choices"));
                };
                let answer = chosen.unwrap_or_else(|| (*first).to_owned());
                if !choices.contains(&answer.as_str()) {
                    errors.push(format!("{name} must be one of: {}", choices.join(", ")));
                }
                answer
            }
            _ => return unsupported(&format!("cookiecutter.json does not ask for {name}")),
        };
        answers.insert(name.to_owned(), answer);
    }
    let get = |name: &str| answers[name].as_str();
    if !(1..=100).contains(&get("plugin_name").chars().count()) || get("plugin_name").contains(['"', '\\']) {
        errors.push("plugin_name must be 1 to 100 characters, without double quotes and backslashes".into());
    }
    if !conforms("key", get("plugin_slug")) {
        errors.push(
            "plugin_slug must be lowercase letters, digits and single hyphens, start with a letter, and be at most 63 \
             characters, such as hello-world"
                .into(),
        );
    }
    if !conforms("id", get("publisher")) {
        errors.push("publisher must be a reverse-DNS namespace you control, such as com.example".into());
    }
    if get("plugin_id") != format!("{}.{}", get("publisher"), get("plugin_slug")) {
        errors.push("plugin_id must be <publisher>.<plugin_slug>".into());
    }
    // The longest identifier that the template derives from the plugin ID.
    let suffix = if get("kind") == "provider" { ".greetings" } else { ".use" };
    if !conforms("id", &format!("{}{suffix}", get("plugin_id"))) {
        errors.push(format!("plugin_id must be a plugin ID that leaves room for {suffix} within 128 characters"));
    }
    let owner = get("github_owner");
    if !(1..=39).contains(&owner.len()) || owner.starts_with('-')
        || !owner.bytes().all(|byte| byte.is_ascii_alphanumeric() || byte == b'-')
    {
        errors.push("github_owner must be a GitHub user or organization name".into());
    }
    if errors.is_empty() { Ok(answers) } else { Err(errors) }
}

/// The steps of hooks/post_gen_project.py: install the chosen license, and drop the frontend from a provider.
fn finish(tree: &mut Tree, answers: &BTreeMap<String, String>, provider_removes: &[&str]) -> Result<()> {
    let Some(license) = tree.remove(&format!(".licenses/{}", answers["license"])) else {
        return unsupported("it has no text for the chosen license");
    };
    tree.insert("LICENSE".into(), license);
    tree.retain(|path, _| !path.starts_with(".licenses/"));
    if answers["kind"] == "provider" {
        tree.retain(|path, _| {
            !path.starts_with("web/") && path != "web.Dockerfile" && !path.starts_with(".claude/skills/frontend-view/")
                && !provider_removes.contains(&path.as_str())
        });
        if let Some((inventory, _)) = tree.get_mut("THIRD_PARTY_LICENSES.md") {
            let kept: Vec<&[u8]> =
                inventory.split_inclusive(|byte| *byte == b'\n').filter(|line| !line.starts_with(b"| npm |")).collect();
            *inventory = kept.concat();
        }
    }
    Ok(())
}

fn render(template: &Path, given: &[(&str, &str)]) -> Result<(Tree, BTreeMap<String, String>)> {
    let pre = read(&template.join("hooks/pre_gen_project.py"))?.0;
    let post = sha256(&read(&template.join("hooks/post_gen_project.py"))?.0);
    let removes = POST_HOOKS.iter().find(|(known, _)| *known == post).map(|(_, removes)| *removes);
    let (true, Some(removes)) = (sha256(&pre) == PRE_HOOK, removes) else {
        return unsupported("its hooks are not the ones this fp knows, and fp does not run template code");
    };
    let Ok(questions) = strict_json::parse(&read(&template.join("cookiecutter.json"))?.0) else {
        return unsupported("cookiecutter.json is not strict JSON");
    };
    if !questions.as_object().is_some_and(|object| {
        object.keys().all(|name| name == RAW || QUESTIONS.contains(&name.as_str()))
    }) {
        return unsupported("cookiecutter.json asks questions this fp does not know");
    }
    let raw: Vec<&str> = questions[RAW].as_array().into_iter().flatten().filter_map(Value::as_str).collect();
    if raw.iter().any(|pattern| pattern.contains(['?', '[', '{'])) {
        return unsupported("cookiecutter.json has a copy pattern this fp does not know");
    }
    let renderer = Renderer::new()?;
    let answers = answers(&questions, given, &renderer)?;
    let mut tree = Tree::new();
    walk(&template.join(PROJECT), "", &mut tree)?;
    for (path, (contents, _)) in &mut tree {
        if raw.iter().any(|pattern| matches(pattern, path)) {
            continue;
        }
        // Like cookiecutter, copy what is not text.
        if let Ok(source) = std::str::from_utf8(contents) {
            *contents = renderer.render(path, source, &answers)?.into_bytes();
        }
    }
    finish(&mut tree, &answers, removes)?;
    Ok((tree, answers))
}

fn write(tree: &Tree, directory: &Path) -> std::io::Result<()> {
    let folder = |path: &Path| fs::DirBuilder::new().recursive(true).mode(0o755).create(path);
    folder(directory)?;
    for (path, (contents, executable)) in tree {
        let path = directory.join(path);
        if let Some(parent) = path.parent() {
            folder(parent)?;
        }
        let mode = if *executable { 0o755 } else { 0o644 };
        fs::OpenOptions::new().write(true).create_new(true).mode(mode).open(path)?.write_all(contents)?;
    }
    Ok(())
}

/// Creates the project and returns what to tell the author. Nothing is written until the whole project is rendered
/// and its manifest accepted, and it appears under its name only when complete.
pub fn create(template: &Path, into: &Path, given: &[(&str, &str)]) -> Result<String> {
    let (tree, answers) = render(template, given)?;
    let Some((plugin, _)) = tree.get("plugin.json") else {
        return unsupported("it has no plugin.json");
    };
    check::manifest(plugin)?;
    let slug = &answers["plugin_slug"];
    let target = into.join(slug);
    if fs::symlink_metadata(&target).is_ok() {
        return refuse(format!("DESTINATION_EXISTS: {} already exists", target.display()));
    }
    if !into.is_dir() {
        return refuse(format!("DESTINATION_UNAVAILABLE: {} is not a directory", into.display()));
    }
    let partial = into.join(format!(".{slug}.fp-{}", std::process::id()));
    if fs::symlink_metadata(&partial).is_ok() {
        return refuse(format!("DESTINATION_EXISTS: remove {} first", partial.display()));
    }
    if let Err(error) = write(&tree, &partial).and_then(|()| fs::rename(&partial, &target)) {
        let _ = fs::remove_dir_all(&partial);
        return refuse(format!("DESTINATION_UNAVAILABLE: {} cannot be written: {error}", target.display()));
    }
    Ok(format!(
        "created {} ({}) in {}\n\nNext steps, in that directory:\n  git init -b main && git add . && git commit -s -m \
         \"Create the plugin from the FuzzyPeanut template\"\n  fp plugin validate     # the Registry's manifest rules, \
         offline\n  bash tests/run.sh      # unit and service tests, in containers\n\nRead AGENTS.md before changing \
         anything.",
        answers["plugin_id"],
        answers["kind"],
        crate::printable(&target.display().to_string())
    ))
}

#[cfg(test)]
mod tests {
    use super::matches;

    #[test]
    fn copy_patterns_match_like_fnmatch() {
        for (pattern, path, expected) in [
            ("compat/*", "compat/sdk/mount.ts", true),
            ("web/src/*.svelte", "web/src/deep/Greeting.svelte", true),
            ("web/src/*.svelte", "web/src/main.ts", false),
            ("contracts/*.json", "contracts/README.md", false),
            ("tests/compat.sh", "tests/compat.sh", true),
            ("tests/compat.sh", "tests/compat.sh.bak", false),
        ] {
            assert_eq!(matches(pattern, path), expected, "{pattern} {path}");
        }
    }
}
