# Development and releasing

See also [CONTRIBUTING.md](../CONTRIBUTING.md).

## Development

```bash
npm run dev          # stdio transport
npm run dev:http     # HTTP transport on 127.0.0.1:3000
npm run typecheck
npm test
npm run build
```

Project layout:

| Path | Contents |
|---|---|
| `src/tools/planday.ts` | Shared tool table (MCP and gateway), policy and audit wrapper. |
| `src/planday/` | Upstream client, API calls, policy, audit, tool annotations. |
| `src/transports/` | stdio and HTTP entry points; HTTP auth, origin and host checks. |
| `src/gateway.ts` | Embeddable entry point (`./gateway` export). |
| `src/config-env.ts` | Validated environment readers. |

## Releasing

1. Bump the version in `package.json`, `server.json` (`version` and the npm package `version`) and `src/version.ts`; tests and CI check that they agree. Update `CHANGELOG.md`. Merge.
2. Tag the merged commit and push the tag: `git tag vX.Y.Z && git push origin vX.Y.Z`.
3. `release.yml` tests, packs and publishes the tarball to npm through trusted publishing (no stored token; npm adds provenance when the repository is public), then publishes `server.json` to the MCP Registry. Versions already on npm or in the registry are skipped, so a failed run can be re-run. Pre-release tags (`vX.Y.Z-rc.1`) go to the npm dist-tag `next` and not to the registry. `publish.yml` pushes the `vX.Y.Z` image.

The first version of a new package is published by hand; see the header of `.github/workflows/release.yml`.

## What is not tested against a live portal

The tests use answers shaped as Planday's published OpenAPI documents show them (`https://openapi.planday.com/{hr,scheduling,punchclock}/swagger/v1.0/swagger.json`) and the token flow as the developer guide describes it. No Planday portal was used. Not verified live: the exact field set a portal returns for employees, shifts and punch clock records; that special fields stay out without the parameter; whether the token endpoint ever returns a new refresh token; and the answers of the assign and approve endpoints (documented without a body; the shift is read back instead). From 0.2.0 also: whether an update of a draft shift keeps a wage set on it in Planday (none is sent, and the API documents none to send back), that a shift with a punch clock record is a combined shift on the timesheet (the record's id is sent as `punchClockShiftId`) and that the record reads back `isApproved` after the approval, and the absence draft as a portal fills it in. From 0.6.0 also: that `PUT /hr/v1.0/employees/{id}` leaves fields that are not sent as they are (the documentation does not say so in words; the tool reads every work field before and after and names any that changed in `alsoChanged`), that a portal sends no e-mail when an employee is created, and which extra fields a portal requires.
