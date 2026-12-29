"""Reissue an installation's certificates so that they end DAYS days from now, or ended that many days ago (negative).

Usage: age-certificates.py leaves|all DAYS, as root with the private runtime directory at /owner and certificates.py
beside it at /certificates.py. "all" includes both certificate authorities. For the renewal tests only: they need no
other clock.
"""
import sys
from datetime import datetime, timedelta, timezone

sys.path.insert(0, "/")
import certificates  # noqa: E402

which, days = sys.argv[1], int(sys.argv[2])
now = datetime.now(timezone.utc)
dates = [(now + timedelta(days=offset)).strftime("%Y%m%d%H%M%SZ") for offset in (-100, days)]
real = certificates.openssl


def dated(*args, **options):
    if "-days" in args:
        at = args.index("-days")
        args = (*args[:at], "-not_before", dates[0], "-not_after", dates[1], *args[at + 2:])
    return real(*args, **options)


certificates.openssl = dated
if which == "all":
    certificates.renew_ca(0)
    certificates.renew_workload_ca(0)
for path in list(certificates.leaves()):
    certificates.renew(path, 0)
