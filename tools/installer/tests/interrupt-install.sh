# Shared by the disposable Compose and Helm qualification drivers.
# The caller supplies work, suite, FP_HOME and pass(), and on Compose
# service_container() and database_work().
# shellcheck source=tools/installer/tests/withhold.sh
source "$(dirname "${BASH_SOURCE[0]}")/withhold.sh"
interrupted=$work/interrupted.out
interruptions=(postgres databases keys storage staging activation)
declare -A interruption=([postgres]='PostgreSQL start' [databases]='database provisioning and migration'
    [keys]='Registry key admission'
    [storage]='object storage and platform start' [staging]='publishing to the local source (Documents)'
    [activation]='installation from the local source (Spreadsheets)')
logged() { grep -qF "$1" "$interrupted"; }
stage_started() {
    # Observe completed Helm operations before killing their caller. Never
    # manufacture a pending release by killing Helm while it owns the lock.
    if [[ ${FP_TARGET:-compose} == helm ]]; then
        case $1 in
          postgres) logged 'Waiting for the PostgreSQL StatefulSet' ; return ;;
          databases) logged 'Identity database migrated' ; return ;;
          storage) logged 'Waiting for the platform rollout' ; return ;;
          activation) logged 'Submitted installation of spreadsheets to the Registry' ; return ;;
        esac
    fi
    case $1 in
      postgres) logged 'Starting PostgreSQL' && [[ -n $(service_container postgres -a) ]] ;;
      databases) logged 'Creating databases and running migrations' && database_work ;;
      keys) logged 'Gateway keys admitted to the Registry' ;;
      storage) logged 'Starting the platform' && [[ -n $(service_container storage) ]] ;;
      staging) [[ -s $FP_HOME/state/published/files && -d $FP_HOME/runtime/sources/.incoming-documents ]] ;;
      activation) [[ -e $FP_HOME/state/request/spreadsheets ]] ;;
    esac
}
stage_finished() {
    case $1 in
      postgres) logged 'Creating databases and running migrations' ;;
      databases) [[ -e $FP_HOME/state/databases ]] ;;
      keys) [[ -e $FP_HOME/state/registry-keys ]] ;;
      storage) logged 'Publishing the seven applications to the local source' ;;
      staging) [[ -e $FP_HOME/state/published/documents ]] ;;
      activation) [[ -e $FP_HOME/state/active/spreadsheets ]] ;;
    esac
}
interrupt_install() {
    local name=${interruption[$1]} pid status=0
    setsid bash "$suite" install >"$interrupted" 2>&1 &
    pid=$!
    until stage_started "$1"; do
        if ! kill -0 "$pid" 2>/dev/null; then
            withhold <"$interrupted"; echo "install exited before $name was seen in progress" >&2; exit 1
        fi
        if stage_finished "$1"; then
            kill -KILL -- "-$pid" 2>/dev/null || true
            withhold <"$interrupted"; echo "$name finished before it was seen in progress" >&2; exit 1
        fi
        sleep 0.2
    done
    [[ $(ps -o pgid= -p "$pid" | tr -d ' ') == "$pid" ]] || { echo 'install is not its own process group' >&2; exit 1; }
    kill -STOP -- "-$pid"
    if stage_finished "$1"; then
        kill -KILL -- "-$pid"
        withhold <"$interrupted"; echo "$name finished before the kill" >&2; exit 1
    fi
    kill -KILL -- "-$pid"
    wait "$pid" || status=$?
    if [[ $status != 137 ]]; then
        withhold <"$interrupted"; echo "the install exited with status $status, not from SIGKILL" >&2; exit 1
    fi
    ! stage_finished "$1" || { echo "$name finished after the kill" >&2; exit 1; }
    if [[ "$1" == activation ]]; then
        [[ -s "$FP_HOME/state/active/files" && -s "$FP_HOME/state/active/documents" ]] ||
            { echo 'Files and Documents must be active before Spreadsheets is submitted' >&2; exit 1; }
        pass 'Files and Documents were active when Spreadsheets was interrupted'
    fi
    pass "install was killed by SIGKILL (status 137) during $name, before it finished"
}
