# shellcheck shell=bash
# PRD 0093 E-26 and E-34 for the images this repository builds and publishes itself. Mail's own release refuses a
# hosting engine that is not cleared, but the platform release does not run it. So stage asks the same question
# here, with the tool and the engine image lock of the Mail commit that compat/suite.json pins.
#
# Sourced from the repository root by release.sh, after tools/installer/components.sh. The caller defines py (python
# with -B and the arguments, able to read every path given here) and fail.
#
#   mail_engine_gate ARTIFACTS ARCH WORK
#       Fails unless ARTIFACTS/ARCH/mail.* and what the platform installs Mail with name no engine image that is not
#       cleared. WORK is a new directory for the pinned tree and the unpacked image. The tool ends with 0 when the
#       engines are cleared and with 3 when they are not and nothing names one. Everything else stops the release,
#       also a pinned commit without the tool.
mail_engine_gate() {
    local built=$1/$2/mail work=$3 tree report status=0
    mkdir -p "$work/$2" || fail "Could not make $work/$2"
    tree=$(unset FP_COMPONENT_DIR_MAIL; XDG_CACHE_HOME="$work/pins" component_source mail) ||
        fail 'Could not get the pinned Mail commit for the engine gate'
    [[ -f "$tree/tools/engine/images.py" ]] || fail 'The pinned Mail commit has no engine gate (tools/engine/images.py)'
    # As a directory the image is read with its layers unpacked. As a file only the outer archive would be.
    tar -xf "$built.oci.tar" -C "$work/$2" || fail "Could not unpack $built.oci.tar"
    [[ -f "$work/$2/oci-layout" ]] || fail "$built.oci.tar is no OCI image layout"
    report=$(py -I "$tree/tools/engine/images.py" release-gate "$tree" "$work/$2" "$built.notices.tar" \
        "$built.vulnerabilities.json" "$built.main.js" "$PWD/tools/installer" "$PWD/tools/distribution" \
        "$PWD/components/deploy" "$PWD/compat" 2>&1) || status=$?
    case $status in
        0 | 3) tail -n 1 <<<"$report" ;;
        *) printf '%s\n' "$report" >&2
           fail "Mail for $2 names a hosting engine that is not cleared, or could not be read (PRD 0093 E-26, E-34)" ;;
    esac
}
