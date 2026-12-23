# PRD — Self-hosted, domain-based mail infrastructure

Status: **Owner-approved product direction, 2026-12-22; implementation not started; the linked implementation PRDs remain proposed.** The main [compatibility dispositions](https://github.com/fuzzypeanut/mail/blob/main/prds/Todo/0072-mail-baseline-and-parity-contract.md#owner-compatibility-decision-register) are confirmed. Supersedes the prior deferred mature-third-party-runtime direction; see [decision log](../../docs/decisions.md#native-mail-hosting-and-functional-parity-owner-directed-2026-12-22). Inventory and planning may proceed now. Begin native hosting implementation exclusively in `fuzzypeanut/mail` after Mail's repository cleanup ([0052](0052-component-repositories.md) R-7), delivery fixes 0062–0065 and settings levels [0066](0066-settings-levels.md)/Mail 0067. Never implement or backport hosting in the internal Mail copy. R-7 is component-specific and does not require official beta publication. Existing production exposure and acceptance gates remain in force.

## Goal

A FuzzyPeanut installation can host email for its own domains, so a household or organization can run its complete groupware suite, mail included, on hardware it controls. The project will dogfood this on a public VPS at `fuzzypeanut.org`.

FuzzyPeanut must support **both** deployment models and require neither:

| Model | Description |
| --- | --- |
| External providers | The native Mail client connects to existing IMAP/SMTP services, as it does today |
| Integrated hosting | The installation receives and sends mail for its domains, and mailboxes are tied to FuzzyPeanut accounts |

An installation may combine the two models, for example hosting one domain while also connecting external accounts.

## Requirements

| ID | Requirement |
| --- | --- |
| M-1 | **Optional capability.** Mail hosting is a provider behind a versioned capability contract ([ADR 009](../../docs/infrastructure-providers.md)). The default suite installs and works without it. The Mail client consumes hosted mailboxes through the same account model it uses for external providers. |
| M-2 | **Native infrastructure and functional parity.** Independently implement the capabilities of Postfix (transport), Dovecot CE including Pigeonhole (mailbox protocols, storage and filtering), and Rspamd (spam/security processing) in Rust within `fuzzypeanut/mail`. These applications may serve as isolated pinned reference/test oracles, never as a required runtime. Use mature vetted Rust libraries and approved platform capabilities without reinventing cryptography or authentication. Respect the [dependency licensing policy](../../docs/licenses/README.md#dependency-licensing-policy); no copying third-party code or incompatible assets/rules. No third-party webmail UI. |
| M-3 | **Domains and DNS.** Guided domain setup that generates and verifies MX, SPF, DKIM (with key rotation), DMARC, MTA-STS and TLS-RPT records, and reverse DNS guidance. Inbound and submission TLS use real certificates. |
| M-4 | **Accounts and addresses.** Mailboxes, aliases, shared and group addresses provisioned from FuzzyPeanut accounts and groups. Authentication comes from the platform identity, with per-device application credentials for external clients. |
| M-5 | **Protocols.** SMTP inbound on port 25, authenticated submission on 465/587, and IMAP for external clients. Ports are exposed only when the operator explicitly enables hosting ([ADR 015](../../docs/networking-adr.md)). |
| M-6 | **Abuse and deliverability.** Spam and malware filtering, rate limits, outbound queue management, bounce handling and reputation guidance. No open relay. |
| M-7 | **Data ownership.** Mail storage is retained in volumes the installation owns, covered by backup and restore, and exportable in standard formats. |
| M-8 | **Privacy.** No external service is required. Any optional relay or filtering service needs explicit operator approval and outbound policy. |

## Native feature-parity roadmap

- [Mail's feature parity matrix](https://github.com/fuzzypeanut/mail/blob/main/prds/mail-native-parity-matrix.md), [catalog crosswalk](https://github.com/fuzzypeanut/mail/blob/main/prds/mail-native-parity-catalog.md) and [PRDs 0072–0092](https://github.com/fuzzypeanut/mail/blob/main/prds/README.md) define the proposed increments. The three target releases and complete build-feature, command, setting, protocol, rule and module inventories must be frozen and reviewed in 0072. Follow the confirmed dispositions, and settle the remaining open questions and inventory classifications with the owner before starting 0073. Execute 0077 stage A after 0074 and before 0075 to supply the real durable acceptance contract, then stage B after 0076. The 0075-I ingress gate, not full 0075 closure, unblocks routing, queue dispatch and spam core; complete integrated ingress evidence after the downstream dependencies. Preserve capability IDs and full qualification gates. Functionality is not equivalent to binary or legacy config format identity; do not silently exclude unsupported or unsafe history, proprietary extensions, or optional interfaces without the owner's documented disposition.
- Implement three levels of settings under 0066. Server sets installation-wide policy and operator ceilings, org administers only its verified domain/members, personal acts only on owned or authorized resources. Keep secrets/egress/network approvals outside ordinary settings. Hard security policy cannot be overridden by lower-level allowlists. Respect Mail 0067 blocking semantics for external mail, and handle SMTP recipient-scoped decisions safely for hosted mail. The diagnostic contract remains read-only and audited, with no message content or private setting values shown.
- Hosting is an optional independently deployable capability of Mail and retains the ADR 009 provider boundary; no new component repository or compulsory service for external-mail-only installs. Protocol, storage, scan and background workloads use native implementations and scale independently where qualification justifies them. No direct SQL to other components; existing Identity/Authorization, storage, events and audit contracts remain authoritative.
- The earlier phase-3 restriction against building mail transport as a shortcut remains: native hosting is not a prerequisite to the established external-client feature set. No production listeners or packages become operational as a result of these documentation changes.

## Acceptance

1. On a public test host with a delegated test domain, mail is exchanged with at least two major external providers in both directions. SPF, DKIM and DMARC pass, and messages are not junked under normal reputation.
2. The native Mail client and at least one standard IMAP client read and send hosted mail, and the same installation still connects an external provider account.
3. Disabling hosting leaves the rest of the suite fully functional.
4. Backup and restore of hosted mailboxes are verified.
5. Compose and Helm qualification, a security review of every exposed listener, and open-relay and abuse tests pass.
6. Every required active feature in the approved frozen parity inventory has an owning PRD, mapped level/permission, measurable acceptance criterion and verified reference/FP evidence. No unassigned active feature, unsupported required behavior or unresolved owner disposition remains. Public exposure still depends on the existing production-security gates; a draft matrix or passing unit tests alone do not close this PRD.

## Dependencies

- Production security qualification. Public exposure of a FuzzyPeanut installation is blocked until the production gates pass.
- The [complete-suite installer](0051-installation-complete-suite.md), for the default installation path.
- Mail OAuth and external-provider interoperability work remain independent.

## Project addresses (reserved, not yet operational)

Once the project's own hosting is verified, `fuzzypeanut.org` will carry `security@` (vulnerability disclosure) and `support@` (community support). Until then, the GitHub mechanisms in [SECURITY.md](../../SECURITY.md) and [CONTRIBUTING.md](../../CONTRIBUTING.md) remain the contact channels.
