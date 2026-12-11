Test-only certificate authorities for the controller's enrollment unit tests. They were made with OpenSSL, the way
the installer makes an installation's workload intermediate CA: a P-256 root standing in for the installation CA
(path length 1, as the installer creates it), and a P-256 workload CA it signed (path length 0, server
authentication). The keys protect nothing and must never be trusted outside these tests.
