#!/usr/bin/env bash
# Exercise the real interruption driver against a disposable process. No
# containers, Registry or running applications are represented by the markers.
set -eu
for FP_TARGET in compose helm; do
    work=$(mktemp -d)
    FP_HOME=$work
    export FP_HOME
    suite=$work/fixture.sh
    pass() { echo "PASS $FP_TARGET fixture: $*"; }
    source tools/installer/tests/interrupt-install.sh
    cat >"$suite" <<'FIXTURE'
set -eu
mkdir -p "$FP_HOME/state/"{published,request,active}
if [[ $point == staging ]]; then
    echo 1 > "$FP_HOME/state/published/files"
    mkdir -p "$FP_HOME/runtime/sources/.incoming-documents"
else
    echo 1 > "$FP_HOME/state/active/files"
    echo 1 > "$FP_HOME/state/active/documents"
    echo 1 > "$FP_HOME/state/request/spreadsheets"
    echo 'Submitted installation of spreadsheets to the Registry'
fi
sleep 10
FIXTURE
    export point
    for point in staging activation; do interrupt_install "$point"; done
done
