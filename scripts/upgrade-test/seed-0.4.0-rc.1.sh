# SPDX-License-Identifier: AGPL-3.0-or-later
#
# Seeds a stack running KinShip 0.4.0-rc.1 (sourced by scripts/upgrade-test.sh). The release candidate has the same API and schema
# as 0.4.0 (migration 0035 is the latest), so it is the 0.4.0 seed (ADR 0037: an rc seed is a wrapper).
# shellcheck source=scripts/upgrade-test/seed-0.4.0.sh
. "$(dirname "${BASH_SOURCE[0]}")/seed-0.4.0.sh"
