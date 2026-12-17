# PRD — Self-hosted, domain-based mail infrastructure

Status: **Deferred (owner-directed, 2026-12-17).** Paused until after Mail has moved into its own repository ([PRD 0052](0052-component-repositories.md)); it will then be specified in depth with the owner. Recorded from the owner direction of 2026-12-08. Not started.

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
| M-2 | **Mature infrastructure.** Use a mature, permissively licensed mail transport and storage implementation behind that contract, consistent with the [dependency licensing policy](../../docs/licenses/README.md#dependency-licensing-policy). Do not embed a complete third-party end-user webmail. |
| M-3 | **Domains and DNS.** Guided domain setup that generates and verifies MX, SPF, DKIM (with key rotation), DMARC, MTA-STS and TLS-RPT records, and reverse DNS guidance. Inbound and submission TLS use real certificates. |
| M-4 | **Accounts and addresses.** Mailboxes, aliases, shared and group addresses provisioned from FuzzyPeanut accounts and groups. Authentication comes from the platform identity, with per-device application credentials for external clients. |
| M-5 | **Protocols.** SMTP inbound on port 25, authenticated submission on 465/587, and IMAP for external clients. Ports are exposed only when the operator explicitly enables hosting ([ADR 015](../../docs/networking-adr.md)). |
| M-6 | **Abuse and deliverability.** Spam and malware filtering, rate limits, outbound queue management, bounce handling and reputation guidance. No open relay. |
| M-7 | **Data ownership.** Mail storage is retained in volumes the installation owns, covered by backup and restore, and exportable in standard formats. |
| M-8 | **Privacy.** No external service is required. Any optional relay or filtering service needs explicit operator approval and outbound policy. |

## Acceptance

1. On a public test host with a delegated test domain, mail is exchanged with at least two major external providers in both directions. SPF, DKIM and DMARC pass, and messages are not junked under normal reputation.
2. The native Mail client and at least one standard IMAP client read and send hosted mail, and the same installation still connects an external provider account.
3. Disabling hosting leaves the rest of the suite fully functional.
4. Backup and restore of hosted mailboxes are verified.
5. Compose and Helm qualification, a security review of every exposed listener, and open-relay and abuse tests pass.

## Dependencies

- Production security qualification. Public exposure of a FuzzyPeanut installation is blocked until the production gates pass.
- The [complete-suite installer](0051-installation-complete-suite.md), for the default installation path.
- Mail OAuth and external-provider interoperability work remain independent.

## Project addresses (reserved, not yet operational)

Once the project's own hosting is verified, `fuzzypeanut.org` will carry `security@` (vulnerability disclosure) and `support@` (community support). Until then, the GitHub mechanisms in [SECURITY.md](../../SECURITY.md) and [CONTRIBUTING.md](../../CONTRIBUTING.md) remain the contact channels.
