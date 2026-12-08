#!/usr/bin/env bash
# Reproduce the Contacts application starter at a committed revision without
# the rest of the platform checkout or a publishing endpoint.
set -euo pipefail
revision=$(git rev-parse --verify "${1:-HEAD}^{commit}")
tag="qualification-${revision:0:12}"
root=$(mktemp -d /tmp/fp-contacts-scaffold.XXXXXXXX)
trap 'rm -rf "$root"' EXIT
git archive "$revision" components/contacts-starter components/sdk-rust components/design-system |
    tar -xf - -C "$root"
docker build -f "$root/components/contacts-starter/Dockerfile" -t "fuzzypeanut-contacts:$tag" "$root"
docker build -f "$root/components/contacts-starter/Web.Dockerfile" -t "fuzzypeanut-contacts-web:$tag" "$root"
printf 'Built Contacts from %s as %s\n' "$revision" "$tag"
