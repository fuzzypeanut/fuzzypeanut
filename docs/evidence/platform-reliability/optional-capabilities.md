# Optional capability lifecycle qualification

The Registry candidate was built in the pinned Rust container with `CARGO_BUILD_JOBS=4`. The Registry conformance suite ran with PostgreSQL and the real TLS Registry, Identity and controller fixtures. Run the conformance runner at `components/gateway/tests/run-tls.sh` with the candidate Registry image. The Registry-only pass used `FP_TEST_GATEWAY=0` in the fixture wrapper and an explicit isolated PostgreSQL subnet. Signed package validation, exact route eligibility, activation, required capability resolution, and the optional binding lifecycle case passed.

A disposable Compose project installed signed Mail before Files and signed Files before the three Office providers. It captured the Registry operator projection after each activation. Withdrawal removed both Files and Mail bindings to Documents, and activating the prior signed Documents release reconciled both bindings to its exact candidate. Mail, Files and Calendar retained their deployment fences. Restarting Registry reconstructed identical results. The authenticated Shell opened all seven signed apps with ten working optional bindings after replacement. A separate authenticated browser stayed on one Files mount while Documents approval was withdrawn. New document disappeared and New spreadsheet remained available.

The current operator status is a projection of journaled lifecycle state. It has no independently mutable binding state or separate binding history. No new application grants, stored credentials, consumer migrations or broker admission are introduced. Required capabilities use the existing exact intent fencing.

Qualification covered Compose activation, authorized route reads, live UI withdrawal and the Registry restart. The follow-up [combined qualification](optional-combined-qualification.md) covers Restricted K3s, the full signed transfer suite on Compose and expanded-schema rollback. Production release remains blocked.

[Recorded results](optional-capability-results.txt)
