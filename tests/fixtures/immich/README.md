# Immich API contract fixture

`openapi-v4.0.0.json` is Immich's OpenAPI document at tag `v4.0.0`, from
`open-api/immich-openapi-specs.json` in the immich-app/immich repository
(AGPL-3.0). It was fetched on 2026-12-19, when the owner's server was upgraded
to v4.0.0.

Phase 3 pins every route, permission and DTO to this file. The local mock
Immich server and the contract tests read it. When the owner moves to a new
stable release, add that release's document next to this one, and do not
replace this one.
