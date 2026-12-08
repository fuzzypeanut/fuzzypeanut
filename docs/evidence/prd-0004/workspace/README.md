# Workspace navigation and group removal evidence

The workspace screenshots show the signed conformance fixture reached from the application navigation. The fixture provides its own toolbar. Group screenshots show the actual administrative creation result and available removal actions before the removal test.

| Screen | Light | Dark |
|---|---|---|
| Active application workspace | [Light](shell-workspace-light.png) | [Dark](shell-workspace-dark.png) |
| Administrative Groups | [Light](admin-groups-light.png) | [Dark](admin-groups-dark.png) |

The [Compose workspace](compose-workspace.txt) suite used the existing real foundation authorities and signed fixture. Administrative writes passed on [Compose](compose-admin.txt) and through the [live K3s Gateway](k3s-admin.txt), which reached the existing fixture authorities outside the cluster. The test does not establish a complete Kubernetes controller-to-browser plugin lifecycle.

Reproduce using `components/shell/tests/run-browser.sh` with the Shell, browser and Authorization images tagged `prd0004-group-remove`. Use the existing `prd0004-qualified` Registry and `prd0004` Audit fixture tags. Enable `FP_TEST_ADMIN_SHELL=1 FP_TEST_GROUP_REMOVAL=1` for administration and additionally `FP_TEST_ADMIN_K3S=1` for K3s. Set `FP_TEST_SCREENSHOTS_DIR` to retain captures. [Build](build.txt) · [Canonical route tests](route-tests.txt) · [OpenAPI validation](openapi.txt) · [Shell scan](shell-scan/scan.txt) · [Authorization scan](authorization-scan/scan.txt)
