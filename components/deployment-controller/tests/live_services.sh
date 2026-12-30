#!/usr/bin/env bash
# Sourced by live_automatic_compose.sh with FP_TEST_LIVE_ENROLLMENT=1 (PRD 0100). Disposable fixture only.
# Who reaches the Gateway's private listener for calls between applications: a workload that takes part
# (FP_TEST_LIVE_SERVICES=1 declares such a use in the fixture's package) and nobody else. A plain TCP listener stands in
# for the Gateway, because only the way to it is under test.
services_listener='import socket,threading,time
def serve(port):
    listener=socket.create_server(("0.0.0.0",port))
    while True: listener.accept()[0].close()
for port in (8445,8446): threading.Thread(target=serve,args=(port,),daemon=True).start()
time.sleep(1e6)'
services_probe='import socket,sys
try: address=socket.gethostbyname(sys.argv[1])
except OSError: raise SystemExit("unknown name")
try: socket.create_connection((address,int(sys.argv[2])),4).close()
except OSError: raise SystemExit("no way")
print("connected")'

# compose: before the watchers start
prepare_services_network() {
    services_network=$(docker network create --internal "$project-services")
    docker run -d --name "$project-services" --network "name=$services_network,alias=gateway-services" --user 999:999 \
        "$python" python -c "$services_listener" >/dev/null
}

services_options() {
    printf '%s\n' -e FP_WORKLOAD_SERVICES_ORIGIN=https://gateway-services:8445 -e "FP_SERVICES_DOCKER_NETWORK=$services_network"
}

# WHERE HOST PORT: prints connected, "unknown name" or "no way". WHERE is workload or outsider.
services_probe() {
    local from=$1
    shift
    if [[ "$native_target" == kubernetes ]]; then
        # The outsider is asked before there is a workload.
        local pod=(-n default exec outsider)
        if [[ "$from" == workload ]]; then pod=(-n fp-workloads exec "deployment/fp-$workload_hash"); fi
        kube "${pod[@]}" -- python -c "$services_probe" "$@" 2>&1 | grep -v '^command terminated' || true
    else
        local container="$project-outsider"
        if [[ "$from" == workload ]]; then container=$(docker ps -q --filter "label=fuzzypeanut.io/execution=$owner"); fi
        docker exec "$container" python -c "$services_probe" "$@" 2>&1 || true
    fi
}

expect_probe() { # EXPECTED WHERE HOST PORT
    local expected=$1 found needed=5 times=0
    shift
    # One connection shows that there is a way. One failure can have another reason, so five in a row are needed.
    if [[ "$expected" == connected ]]; then needed=1; fi
    # A new network rule may need a moment to be in force.
    for _ in $(seq 1 20); do
        found=$(services_probe "$@")
        if [[ "$found" == "$expected" ]]; then times=$((times + 1)); else times=0; fi
        if ((times == needed)); then return 0; fi
        sleep 1
    done
    echo "FAIL $*: $found instead of $expected, $times times in a row at the end" >&2
    return 1
}

prepare_kube_services() {
    # The Service and the ingress rule are the ones of the chart.
    awk 'BEGIN { RS = "---\n"; ORS = "---\n" } /\n  name: gateway-services\n/' components/deploy/helm/suite/templates/access.yaml |
        sed -e '/include "fp.labels"/d' -e 's/{{ \$workloads }}/fp-workloads/' >"$root/services.yaml"
    test "$(grep -c '^kind:' "$root/services.yaml")" = 2
    if grep -q '{{' "$root/services.yaml"; then cat "$root/services.yaml" >&2; return 1; fi
    local entry name space port address
    for entry in app:fuzzypeanut-system outsider:default; do
        IFS=: read -r name space <<<"$entry"
        jq -n --arg name "$name" --arg image "$image" --arg code "$services_listener" '{apiVersion:"v1",kind:"Pod",
            metadata:{name:$name,labels:{"app.kubernetes.io/name":$name}},
            spec:{automountServiceAccountToken:false,
              securityContext:{runAsNonRoot:true,runAsUser:999,runAsGroup:999,seccompProfile:{type:"RuntimeDefault"}},
              containers:[{name:"listener",image:$image,imagePullPolicy:"Never",command:["python","-c",$code],
                securityContext:{allowPrivilegeEscalation:false,readOnlyRootFilesystem:true,capabilities:{drop:["ALL"]}}}]}}' |
            kube -n "$space" create -f -
        kube -n "$space" wait --for=condition=Ready "pod/$name" --timeout=60s
    done
    for port in 8445 8446; do
        test "$(kube -n fuzzypeanut-system exec app -- python -c "$services_probe" localhost "$port")" = connected
    done
    # The outsider has a way until the chart's rule is there, so it is this rule that ends it.
    address=$(kube -n fuzzypeanut-system get pod app -o jsonpath='{.status.podIP}')
    expect_probe connected outsider "$address" 8445
    kube -n fuzzypeanut-system apply -f - <"$root/services.yaml"
    expect_probe 'no way' outsider "$address" 8445
}

verify_services() {
    local host=gateway-services address
    if [[ "$native_target" == kubernetes ]]; then
        host=gateway-services.fuzzypeanut-system.svc.cluster.local
        address=$(kube -n fuzzypeanut-system get pod app -o jsonpath='{.status.podIP}')
    else
        docker run -d --name "$project-outsider" --network "$connected_network" --user 999:999 "$python" \
            python -c "$services_listener" >/dev/null
        address=$(docker inspect --format '{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}' "$project-services")
        test "$(docker exec "$project-services" python -c "$services_probe" gateway-services 8445)" = connected
        # The outsider reaches its own network, so a failure below is about the listener.
        expect_probe connected outsider "fp-$workload_hash" 8080
    fi
    if [[ "${FP_TEST_LIVE_SERVICES:-0}" == 1 ]]; then
        expect_probe connected workload "$host" 8445
        if [[ "$native_target" == kubernetes ]]; then
            # Its way ends at this one port.
            expect_probe 'no way' workload "$address" 8446
            test "$(jq -r .services.origin "$root/enrolled/application.json")" = "https://$host:8445"
        fi
        echo "PASS $native_target opened the Gateway's private listener for the workload that takes part in calls"
    else
        expect_probe 'no way' workload "$address" 8445
        if [[ "$native_target" == kubernetes ]]; then expect_probe 'no way' workload "$host" 8445
        else expect_probe 'unknown name' workload "$host" 8445; fi
        echo "PASS $native_target gives a workload without calls no way to the Gateway's private listener"
    fi
    expect_probe 'no way' outsider "$address" 8445
    echo "PASS $native_target gives nothing outside the workloads a way to the Gateway's private listener"
}
