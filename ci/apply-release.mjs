// SPDX-License-Identifier: AGPL-3.0-or-later
// Version-independent entry point for the release overlay. The overlay itself
// reads ci/release.json; keeping the workflow call generic prevents a new
// release from editing YAML just to rename a versioned script.
import './apply-v1.5.3.mjs'
