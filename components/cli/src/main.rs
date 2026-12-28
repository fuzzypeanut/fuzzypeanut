//! `fp`, the plugin developer command line (PRD 0096). Offline: no network code, no Docker, no keys.
// The Registry's own rules, compiled from the Registry's own files, so that both always give one answer.
#[allow(dead_code)]
#[path = "../../registry/src/manifest.rs"]
mod manifest;
#[path = "../../registry/src/strict_json.rs"]
mod strict_json;
#[path = "../../registry/src/validation.rs"]
mod validation;
#[path = "../../registry/src/version.rs"]
mod version;

mod check;
mod scaffold;

use std::{env, io::Write, path::Path, process::ExitCode};

const USAGE: &str = "\
fp: create and check FuzzyPeanut plugins, offline

  fp plugin validate [PATH]
      Check a plugin manifest with the Registry's own rules, and the contract files it names.
      PATH is a plugin directory with a plugin.json, or a manifest file. Default: the current directory.

  fp plugin new --template DIR [--into DIR] [NAME=VALUE...]
      Create a plugin from a local checkout of plugin-template-rust, -typescript or -python.
      It becomes a new directory, named after plugin_slug, in the --into directory (default: here).
      Names: plugin_name, plugin_slug, publisher, plugin_id, kind (application or provider), description,
      author, github_owner, license (Apache-2.0, MIT or LicenseRef-Proprietary).

  fp --version

Exit status: 0 accepted, 1 refused, 2 wrong usage.";

/// Text from a file or an argument, safe to print: no terminal control or direction characters.
pub fn printable(text: &str) -> String {
    text.chars()
        .map(|c| match c {
            '\n' | '\t' => ' ',
            '\u{200b}'..='\u{200f}' | '\u{202a}'..='\u{202e}' | '\u{2066}'..='\u{2069}' => '\u{fffd}',
            c if c.is_control() => '\u{fffd}',
            c => c,
        })
        .collect()
}

enum Outcome {
    Accepted(String),
    Refused(Vec<String>),
    Usage(String),
}

fn validate(path: &str) -> Outcome {
    let report = check::plugin(Path::new(path));
    for warning in &report.warnings {
        eprintln!("warning: {}", printable(warning));
    }
    for note in &report.notes {
        eprintln!("note: {}", printable(note));
    }
    if report.refusals.is_empty() { Outcome::Accepted(report.summary) } else { Outcome::Refused(report.refusals) }
}

fn new(arguments: &[&str]) -> Outcome {
    let (mut template, mut into, mut answers) = (None, None, Vec::new());
    let mut arguments = arguments.iter();
    while let Some(argument) = arguments.next() {
        let slot = match *argument {
            "--template" => &mut template,
            "--into" => &mut into,
            other => {
                match other.split_once('=') {
                    Some(answer) if !other.starts_with('-') => answers.push(answer),
                    _ => return Outcome::Usage(format!("unexpected argument {other}")),
                }
                continue;
            }
        };
        match arguments.next() {
            Some(value) if slot.is_none() => *slot = Some(*value),
            _ => return Outcome::Usage(format!("{argument} needs one value, once")),
        }
    }
    let Some(template) = template else {
        return Outcome::Usage("--template DIR is required".into());
    };
    match scaffold::create(Path::new(template), Path::new(into.unwrap_or(".")), &answers) {
        Ok(summary) => Outcome::Accepted(summary),
        Err(refusals) => Outcome::Refused(refusals),
    }
}

fn main() -> ExitCode {
    let mut arguments = Vec::new();
    for argument in env::args_os().skip(1) {
        match argument.into_string() {
            Ok(argument) => arguments.push(argument),
            Err(_) => {
                eprintln!("error: arguments must be UTF-8");
                return ExitCode::from(2);
            }
        }
    }
    let outcome = match arguments.iter().map(String::as_str).collect::<Vec<_>>().as_slice() {
        ["plugin", "validate"] => validate("."),
        ["plugin", "validate", path] if !path.starts_with('-') => validate(path),
        ["plugin", "new", rest @ ..] => new(rest),
        ["--version"] => Outcome::Accepted(format!("fp {}", env!("CARGO_PKG_VERSION"))),
        ["--help" | "-h" | "help"] => Outcome::Accepted(USAGE.into()),
        [] => Outcome::Usage("no command".into()),
        _ => Outcome::Usage("unknown command".into()),
    };
    match outcome {
        Outcome::Accepted(summary) => {
            // A closed pipe is not a refusal.
            let _ = writeln!(std::io::stdout(), "{summary}");
            ExitCode::SUCCESS
        }
        Outcome::Refused(refusals) => {
            for refusal in refusals {
                eprintln!("error: {}", printable(&refusal));
            }
            ExitCode::FAILURE
        }
        Outcome::Usage(problem) => {
            eprintln!("error: {}\n\n{USAGE}", printable(&problem));
            ExitCode::from(2)
        }
    }
}
