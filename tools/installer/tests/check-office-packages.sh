#!/usr/bin/env bash
# Run against signed manifests produced by the independently pinned packagers.
set -euo pipefail
operator=$1
files=org.fuzzypeanut.files
point=$files.office-editors
jq -e --arg files "$files" --arg point "$point" '
    .id == $files and
    ([.registrations.extensionPoints[]? | select(.id == $point and .version == "1.0.0")] | length) == 1 and
    all(.dependencies[]?.id, .capabilities.consumed[]?.id;
        test("^org\\.fuzzypeanut\\.(documents|spreadsheets|presentations)(\\.|$)") | not)
' "$operator/files-manifest.json" >/dev/null ||
    { echo "Files must host the editor extension point without a reverse editor dependency" >&2; exit 1; }
for app in documents spreadsheets presentations; do
    jq -e --arg app "org.fuzzypeanut.$app" --arg files "$files" --arg point "$point" '
        .id == $app and .registrations.navigation.parent == $files and
        ([.dependencies[] | select(.id == $files and .optional == false)] | length) == 1 and
        ([.registrations.contributions[]? | select(.point == $point)] |
            length == 1 and .[0].id == "open-editor" and .[0].version == "1.0.0")
    ' "$operator/$app-manifest.json" >/dev/null ||
        { echo "$app must require Files, appear under Files and offer one editor action" >&2; exit 1; }
done
echo "PASS Files has no reverse editor edge and all three editors require Files and contribute their own actions"
