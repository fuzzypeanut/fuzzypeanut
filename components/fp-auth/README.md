# fp_auth

Bundled Rust authentication provider for local password, TOTP, single-use recovery codes and passkeys. The identity service owns canonical actor IDs and platform sessions. Local authentication requires no external identity provider.

Provision the `fp_auth` database and independent credentials. Run `fp-auth migrate` with the migration role. Serve with the runtime role and mount `FP_DATABASE_URL_FILE`, the PostgreSQL CA, and `/run/fp/tls.{crt,key}`. Set `FP_BROWSER_ORIGIN` to the exact approved HTTPS browser origin, which fixes the WebAuthn relying-party ID. Set `FP_IDENTITY_ORIGIN` and mount its CA via `FP_IDENTITY_CA_FILE`. Configure the exact provider binding via `FP_PROVIDER_ID`, `FP_PROOF_ISSUER` and `FP_LOCAL_ISSUER`. Mount the dedicated Ed25519 signing key and TOTP encryption key via `FP_PROOF_PRIVATE_KEY_FILE` and `FP_TOTP_KEY_FILE`. The TOTP key file contains 32 random bytes encoded as unpadded base64url. Retain the credential database and its key under approved custody.

In the separate operator boundary run `fp-auth operator bootstrap LOGIN PASSWORD_FILE TOTP_FILE RECOVERY_FILE` once. Use a strong password, random 160-bit base32 TOTP secret, and two to twelve independent random 256-bit unpadded base64url recovery codes, one per line. Bind the returned provider subject to the intended canonical actor using the identity operator. Assign administrative authority separately. Subsequent accounts use `operator add-account` with the same file inputs. Schedule `operator prune-budgets` to clean old attempts and expired ceremonies.

Login and recovery enforce the configured origin and return a host-only Secure HttpOnly session cookie. Enrollment requires fresh credentials and a one-use, three-minute server-held ceremony bound to an HttpOnly cookie. Assertions require user verification and the configured RP/origin. The verification fixture uses a software authenticator. Browser/device compatibility and real deployment remains an integration gate.

## Recovery-code rotation

The Account screen can replace recovery codes after fresh password and TOTP verification against the local account bound to the current platform session. Apply the credential migration and deploy the matching Identity and Gateway before using the feature. Rotation commits the replacement digests and a credential event together. Only the successful response returns plaintext codes. If the response is lost, fresh verification can replace the codes again.

Password changes use the same step-up checks. fp_auth compares the verified password hash at the write boundary and commits the replacement and a credential event together. The new password applies to subsequent sign-ins. Administrators can use account suspension to revoke current sessions during incident response.

Remove all passkeys from the Account screen after the same step-up verification. The credential provider advances the registration generation and clears registered passkeys and pending challenges in one transaction. Sign in afterward with the local password and authenticator, or enroll a replacement passkey.

For protected administrator management, set `accountRoleAdministration: true` in the administrative Gateway JSON alongside its dedicated `accountAdministrationKey` and local provider settings. Admit the local credential workload for `identity:manage-account-administrators` in Identity's trust bundle. A current operator-appointed administrator must complete fresh local verification for each browser change. Operator-appointed accounts retain their out-of-band recovery path.

## Initial enrollment

Set `FP_ENROLLMENT_PROVIDER_ID` in the Identity Compose environment or `services.identity.enrollmentProviderId` in the identity-foundation Helm chart to the configured local provider ID. Admit its existing workload key for `identity:enroll-local` in Identity's trust bundle. Set `localEnrollment: true` in the Gateway JSON on the administrative origin and on the origin where the recipient will enroll. The administrator issues the invitation to an unbound canonical account and shares its code privately. The recipient chooses a login and password, configures the generated TOTP key, verifies an authenticator code and saves their recovery codes before completing enrollment.

The credential provider rolls back its local write when Identity rejects binding. If Identity commits and the local commit fails, the same invitation can resume before expiry for the same assigned subject. A completed credential can only be used to sign in or recovered through the applicable credential operation. If the invitation expires with a binding and no committed credential, the operator recovery path can migrate that binding after verifying account ownership.
