# shellcheck shell=bash
# Fetch missing digest-pinned Docker Hub bases before the native qualification build.
# Never replay a build, test, admission check or release step.
qualification_bases() {
    local instruction image rest delay message
    while read -r instruction image rest; do
        [[ "$instruction" == FROM && "$image" =~ ^[a-z0-9][a-z0-9._-]*@sha256:[a-f0-9]{64}$ ]] || continue
        if docker image inspect "$image" >/dev/null 2>&1; then continue; fi
        for delay in 2 5 0; do
            if message=$(docker pull --quiet "$image" 2>&1); then break; fi
            printf '%s\n' "$message" >&2
            # Hosted runners have received temporary Hub token-endpoint 403s and
            # manifest 502s. A registry denial or digest failure stays terminal.
            if (( delay == 0 )) || ! grep -Eq \
                'https://auth\.docker\.io/token: 403 Forbidden|https://(auth|registry-1)\.docker\.io/[^ ]*: (429|500|502|503|504) ' \
                <<<"$message"; then
                return 1
            fi
            printf 'Retrying the same pinned image %s in %ss\n' "$image" "$delay" >&2
            sleep "$delay" || return 1
        done
    done <"$1"
}
