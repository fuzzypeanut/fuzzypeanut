//! `fp plugin new`: renders a local checkout of a published plugin template. The result equals cookiecutter 2.6.0's
//! for the same answers (tests/run.sh compares them), except that no code of the template runs: the steps of its hooks
//! are done here, and only for the hooks this file knows.
use crate::{check, strict_json, validation};
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::{
    cell::Cell,
    collections::BTreeMap,
    fs,
    io::{self, Write},
    os::unix::fs::{DirBuilderExt, OpenOptionsExt, PermissionsExt},
    path::{Path, PathBuf},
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
// Bounds for a template that is not what it claims to be. The published ones stay far below all of them: about 90 files,
// 64 KiB in the largest file that is copied, 30 KiB in the largest that is rendered, and 70 tags.
const MAX_ENTRIES: usize = 2000;
const MAX_PATH: usize = 200;
const MAX_FILE_BYTES: usize = 1024 * 1024;
const MAX_TREE_BYTES: usize = 16 * 1024 * 1024;
const MAX_SOURCE: usize = 64 * 1024;
const MAX_RENDERED: usize = 256 * 1024;
const MAX_VALUE: usize = 16 * 1024;
const MAX_TAG: usize = 256;
const MAX_TAGS: usize = 1000;
const FUEL: u64 = 100_000;
const MAX_PATTERNS: usize = 50;
const MAX_PATTERN: usize = 100;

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
    let unavailable = |error| vec![format!("TEMPLATE_UNAVAILABLE: {} cannot be read: {error}", path.display())];
    let Some(file) = check::open(path).map_err(unavailable)? else {
        return unsupported(&format!("{} is a symbolic link or not a regular file", path.display()));
    };
    let executable = file.metadata().map_err(unavailable)?.permissions().mode() & 0o111 != 0;
    let bytes = check::read(&file, MAX_FILE_BYTES).map_err(unavailable)?;
    if bytes.len() > MAX_FILE_BYTES {
        return unsupported(&format!("{} is too large", path.display()));
    }
    Ok((bytes, executable))
}

/// A directory of the template itself. A symbolic link could lead outside, so it is refused.
fn directory(template: &Path, name: &str) -> Result<PathBuf> {
    let path = template.join(name);
    match fs::symlink_metadata(&path) {
        Ok(metadata) if metadata.is_dir() => Ok(path),
        Ok(_) => unsupported(&format!("{} is not a real directory", path.display())),
        Err(error) => refuse(format!("TEMPLATE_UNAVAILABLE: {}: {error}", path.display())),
    }
}

/// What `walk` has seen: directories and files, and the bytes in the files.
#[derive(Default)]
struct Seen {
    entries: usize,
    bytes: usize,
}

fn walk(root: &Path, prefix: &str, tree: &mut Tree, seen: &mut Seen) -> Result<()> {
    let directory = root.join(prefix);
    let unreadable = || vec![format!("TEMPLATE_UNAVAILABLE: {} cannot be read", directory.display())];
    for entry in fs::read_dir(&directory).map_err(|_| unreadable())? {
        let entry = entry.map_err(|_| unreadable())?;
        seen.entries += 1;
        if seen.entries > MAX_ENTRIES {
            return unsupported("it has too many files");
        }
        let Some(name) = entry.file_name().to_str().map(|name| format!("{prefix}{name}")) else {
            return unsupported("a file name is not UTF-8");
        };
        if name.contains('{') {
            return unsupported(&format!("the file name {name} is a template"));
        }
        if name.len() > MAX_PATH {
            return unsupported("a file path is too long");
        }
        // This is the type of the entry itself, so a link to a directory is not one.
        if entry.file_type().is_ok_and(|kind| kind.is_dir()) {
            walk(root, &format!("{name}/"), tree, seen)?;
        } else {
            let contents = read(&entry.path())?;
            seen.bytes += contents.0.len();
            if seen.bytes > MAX_TREE_BYTES {
                return unsupported("it is too large");
            }
            tree.insert(name, contents);
        }
    }
    Ok(())
}

fn sha256(bytes: &[u8]) -> String {
    format!("{:x}", Sha256::digest(bytes))
}

/// Python's fnmatch for patterns whose only special character is `*`, which also matches `/`.
/// Taking the first place where each part fits is enough, so there is no backtracking.
fn matches(pattern: &str, path: &str) -> bool {
    let Some((head, rest)) = pattern.split_once('*') else {
        return pattern == path;
    };
    let (middle, last) = rest.rsplit_once('*').unwrap_or(("", rest));
    let Some(mut path) = path.strip_prefix(head).and_then(|path| path.strip_suffix(last)) else {
        return false;
    };
    middle.split('*').all(|part| {
        path.find(part).is_some_and(|at| {
            path = &path[at + part.len()..];
            true
        })
    })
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

type Rendered<T> = std::result::Result<T, minijinja::Error>;

fn too_long() -> minijinja::Error {
    minijinja::Error::new(minijinja::ErrorKind::InvalidOperation, "a value is too long")
}

/// Every input of a filter goes through here first, so no filter works on a long value. That includes a value joined
/// with `~`: a join has no hook of its own, but one tag has room for few answers, and each answer is bounded.
fn text(value: &minijinja::Value) -> Rendered<&str> {
    match value.as_str() {
        Some(text) if text.len() <= MAX_VALUE => Ok(text),
        Some(_) => Err(too_long()),
        None => Err(minijinja::Error::new(minijinja::ErrorKind::InvalidOperation, "a filter needs text")),
    }
}

/// A filter's result, at most a few times as long as its input. A chain of filters could grow it further.
fn bounded(value: String) -> Rendered<String> {
    if value.len() <= MAX_VALUE { Ok(value) } else { Err(too_long()) }
}

fn lower(value: &minijinja::Value) -> Rendered<String> {
    bounded(text(value)?.to_lowercase())
}

/// The result can be as long as the product of the inputs, so its length is computed before it is built.
fn replace(value: &minijinja::Value, from: &minijinja::Value, to: &minijinja::Value) -> Rendered<String> {
    let (value, from, to) = (text(value)?, text(from)?, text(to)?);
    let count = value.matches(from).count();
    if value.len() - count * from.len() + count * to.len() > MAX_VALUE {
        return Err(too_long());
    }
    Ok(value.replace(from, to))
}

/// Jinja2's filter: ASCII only, with the HTML characters escaped. MiniJinja's own leaves other characters as they are.
fn tojson(value: &minijinja::Value) -> Rendered<minijinja::Value> {
    let json = serde_json::to_string(text(value)?).map_err(|error| {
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
    bounded(escaped).map(minijinja::Value::from_safe_string)
}

/// Refuses every source outside the small part of Jinja that the published templates use: `if`, `else`, `endif` and
/// short expressions of names, strings, comparisons, `~` and filters. That leaves no loops, macros, arithmetic, includes
/// or deep nesting, which could hang or crash the renderer. Returns the number of tags.
fn simple(source: &str) -> std::result::Result<usize, &'static str> {
    if source.len() > MAX_SOURCE {
        return Err("it is too long");
    }
    let (mut rest, mut tags) = (source, 0);
    while let Some(at) = rest.find('{') {
        let tag = &rest.as_bytes()[at..];
        let close = match tag.get(1) {
            Some(b'{') => b'}',
            Some(b'%') => b'%',
            Some(b'#') => return Err("it has a template comment"),
            _ => {
                rest = &rest[at + 1..];
                continue;
            }
        };
        tags += 1;
        let (mut quote, mut end) = (None, None);
        for (index, &byte) in tag.iter().enumerate().take(MAX_TAG).skip(2) {
            match (quote, byte) {
                (_, b'\\') => return Err("a tag has a backslash"),
                (Some(open), _) if byte == open => quote = None,
                (Some(_), _) => {}
                (None, b'"' | b'\'') => quote = Some(byte),
                (None, _) if byte == close => {
                    end = Some(index);
                    break;
                }
                (None, _) if byte.is_ascii_alphanumeric() || b" _.|~=!(),-".contains(&byte) => {}
                _ => return Err("a tag uses an operator that this fp does not know"),
            }
        }
        let Some(end) = end.filter(|end| tag.get(end + 1) == Some(&b'}')) else {
            return Err("a tag is too long or not closed");
        };
        // Only ASCII ends a tag, so these are character boundaries.
        let body = rest[at + 2..at + end].trim_matches(['-', ' ']);
        if close == b'%' && !matches!(body.split(' ').next(), Some("if" | "else" | "endif")) {
            return Err("it has a tag other than if, else and endif");
        }
        rest = &rest[at + end + 2..];
    }
    Ok(tags)
}

/// Output that stops the rendering when it is too long.
struct Output(Vec<u8>);

impl Write for Output {
    fn write(&mut self, bytes: &[u8]) -> io::Result<usize> {
        if self.0.len() + bytes.len() > MAX_RENDERED {
            return Err(io::Error::other("the result is too long"));
        }
        self.0.extend_from_slice(bytes);
        Ok(bytes.len())
    }

    fn flush(&mut self) -> io::Result<()> {
        Ok(())
    }
}

struct Renderer {
    environment: minijinja::Environment<'static>,
    year: String,
    /// Tags seen in the whole template.
    tags: Cell<usize>,
}

impl Renderer {
    fn new() -> Result<Self> {
        // Without MiniJinja's own functions and filters, of which some build large values.
        let mut environment = minijinja::Environment::empty();
        environment.set_undefined_behavior(minijinja::UndefinedBehavior::Strict);
        environment.set_keep_trailing_newline(true);
        environment.set_fuel(Some(FUEL));
        environment.add_filter("tojson", tojson);
        environment.add_filter("lower", lower);
        environment.add_filter("replace", replace);
        environment.set_formatter(|output, state, value| {
            if value.as_str().is_some_and(|text| text.len() > MAX_VALUE) {
                return Err(too_long());
            }
            minijinja::escape_formatter(output, state, value)
        });
        Ok(Self { environment, year: year()?.to_string(), tags: Cell::new(0) })
    }

    fn render(&self, name: &str, source: &str, answers: &BTreeMap<String, String>) -> Result<String> {
        let source = source.replace(YEAR_TAG, &self.year);
        let tags = simple(&source).or_else(|reason| unsupported(&format!("{name} cannot be rendered: {reason}")))?;
        self.tags.set(self.tags.get() + tags);
        if self.tags.get() > MAX_TAGS {
            return unsupported("it has too many tags");
        }
        let mut output = Output(Vec::new());
        self.environment
            .template_from_str(&source)
            .and_then(|template| {
                template.render_captured_to(minijinja::context! { cookiecutter => answers }, &mut output).map(|_| ())
            })
            .or_else(|error| unsupported(&format!("{name} does not render: {error}")))?;
        String::from_utf8(output.0).or_else(|_| unsupported(&format!("{name} does not render to text")))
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
        if value.len() > MAX_VALUE {
            errors.push(format!("{name} must be at most {MAX_VALUE} bytes"));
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
        // A given answer was checked above. Later defaults and every file can repeat this one.
        if answer.len() > MAX_VALUE {
            return unsupported(&format!("the default for {name} is too long"));
        }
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
    let hooks = directory(template, "hooks")?;
    let project = directory(template, PROJECT)?;
    let pre = read(&hooks.join("pre_gen_project.py"))?.0;
    let post = sha256(&read(&hooks.join("post_gen_project.py"))?.0);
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
    if raw.len() > MAX_PATTERNS
        || raw.iter().any(|pattern| pattern.len() > MAX_PATTERN || pattern.contains(['?', '[', '{']))
    {
        return unsupported("cookiecutter.json has a copy pattern this fp does not know");
    }
    let renderer = Renderer::new()?;
    let answers = answers(&questions, given, &renderer)?;
    let mut tree = Tree::new();
    walk(&project, "", &mut tree, &mut Seen::default())?;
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

/// Fills `directory`, which `create` has just made.
fn write(tree: &Tree, directory: &Path) -> io::Result<()> {
    let folder = |path: &Path| fs::DirBuilder::new().recursive(true).mode(0o755).create(path);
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
    // Not recursive: that would accept a link or a directory that someone else put there.
    if let Err(error) = fs::DirBuilder::new().mode(0o755).create(&partial) {
        return refuse(format!("DESTINATION_UNAVAILABLE: {} cannot be created: {error}", partial.display()));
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
    use super::{MAX_SOURCE, Renderer, matches, simple};
    use std::collections::BTreeMap;

    #[test]
    fn only_the_published_part_of_jinja_is_rendered() {
        for source in ["${array[@]} {x} {", "{{ a.b | replace(' ', '-') }}", "{%- if a == \"}}\" -%}x{% else %}y{%- endif %}"] {
            assert!(simple(source).is_ok(), "{source}");
        }
        for source in [
            "{% for a in b %}{% endfor %}", "{% raw %}", "{%+ if 1 %}", "{% set a = 1 %}", "{# a #}", "${#array[@]}", "{{ 1+1 }}", "{{ 'a' * 9 }}",
            "{{ [1] }}", "{{ '\\'' }}", "{{ a", "{{ a }", "{{ 'a }}", "{%", "{{",
        ] {
            assert!(simple(source).is_err(), "{source}");
        }
        assert!(simple(&"x".repeat(MAX_SOURCE + 1)).is_err());
        assert!(simple(&format!("{{{{ {} }}}}", "a~".repeat(200))).is_err());
    }

    #[test]
    fn growing_values_and_output_are_stopped() {
        let renderer = Renderer::new().unwrap();
        let answers = BTreeMap::from([("a".to_owned(), "x".repeat(10_000))]);
        assert!(renderer.render("file", "{{ cookiecutter.a|lower }}", &answers).is_ok());
        // The product of the lengths, 100 MB, is never built.
        for source in ["'x',cookiecutter.a", "'',cookiecutter.a", "'x',cookiecutter.a~cookiecutter.a", "'x','xxx'"] {
            let source = format!("{{{{ cookiecutter.a|replace({source}) }}}}");
            assert!(renderer.render("file", &source, &answers).unwrap_err()[0].contains("a value is too long"), "{source}");
        }
        for (source, expected) in [("'aXbX'|replace('X','--')", "a--b--"), ("'ab'|replace('','-')", "-a-b-"), ("'ab'|replace('b','')", "a")] {
            assert_eq!(renderer.render("file", &format!("{{{{ {source} }}}}"), &answers).unwrap(), expected);
        }
        for source in ["{{ cookiecutter.a~cookiecutter.a }}".to_owned(), "{{ (cookiecutter.a~cookiecutter.a)|lower }}".to_owned(),
            "{{ (cookiecutter.a~cookiecutter.a)|tojson }}".to_owned(), "{{ cookiecutter|tojson }}".to_owned(), format!("{{{{ '\"'{} }}}}", "|tojson".repeat(30)),
            "{{ cookiecutter.a }}".repeat(100), "{{ '' }}".repeat(1100)]
        {
            assert!(renderer.render("file", &source, &answers).is_err(), "{source}");
        }
    }

    #[test]
    fn copy_patterns_match_like_fnmatch() {
        for (pattern, path, expected) in [
            ("compat/*", "compat/sdk/mount.ts", true),
            ("web/src/*.svelte", "web/src/deep/Greeting.svelte", true),
            ("web/src/*.svelte", "web/src/main.ts", false),
            ("contracts/*.json", "contracts/README.md", false),
            ("tests/compat.sh", "tests/compat.sh", true),
            ("tests/compat.sh", "tests/compat.sh.bak", false),
            ("a*b*c", "a-b-b-c", true),
            ("a*b*c", "a-c-b", false),
            ("a*a", "a", false),
            ("*é*", "café", true),
            ("**", "", true),
        ] {
            assert_eq!(matches(pattern, path), expected, "{pattern} {path}");
        }
    }
}
