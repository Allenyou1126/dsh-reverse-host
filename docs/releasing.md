# Releasing `@allenyou1126/dsh-reverse-agent` and `@allenyou1126/dsh-reverse-host`

Both packages ship one version, from one tag, after the release workflow stages them on npm.
Publishing is **staged**, never direct: the workflow uploads exact tarballs to npm staging, and the
owner approves the staged version with 2FA afterwards. This document covers owner setup, the
first release, the OIDC handoff, retries after partial failures, and the handoff checklist.

## Pipeline overview

| Trigger | Workflow | What runs |
| --- | --- | --- |
| push to `main`, pull request | `.github/workflows/ci.yml` | pinned toolchain, `pnpm install --frozen-lockfile`, `pnpm build`, `pnpm check`, `pnpm test`, `pnpm smoke` |
| push of a `vX.Y.Z` tag | `.github/workflows/release.yml` | verifies the tag is merged to `main`, builds/tests/smoke-tests, packs the exact tarballs, then stages them on npm |

Pinned everywhere: Node **24.22.3**, pnpm **12.22.0**, npm **12.2.3** (pnpm@12.22.0 is also the
`packageManager` field). CI installs `ripgrep` and `openssl` for the integration tests. The release
build job verifies the tag and the two package names/versions with
`node scripts/release.mjs tag --tag "$GITHUB_REF_NAME" --sha "$GITHUB_SHA" --main-ref origin/main`,
runs the same build/check/test/smoke gate, and then runs
`node scripts/release.mjs pack --tag "$GITHUB_REF_NAME" --out release-artifacts`.

The build job **packs before it smokes**: `release.mjs pack` writes the exact tarballs to
`release-artifacts/`, then `pnpm smoke --artifacts release-artifacts` clean-installs those exact
bytes (sha256-checked against the manifest) instead of repacking. The release build uploads that
same directory as the `release-tarballs` artifact; CI does the same pack-then-smoke so the tarballs
tested are the tarballs that would ship.

The publish job uses **minimal permissions** (`contents: read`, `id-token: write`), runs only for
tag refs, and executes **no package code**: no install, no build, no test, no smoke, no CLI or
`dist/` import. It only reads the downloaded tarballs, re-checks the recorded `sha256`/`shasum`/
`sha512` integrity values, and calls `npm stage publish --access public` on the exact `.tgz` files.

Package contents: the agent CLI must stay self-contained (node builtins and bundled code only),
because `dist/cli.js` runs anywhere. The provider's `dist/index.js` and `dist/client.js` may import
modules that the DSH runtime or the DSH **client module table** provides (`react`,
`react/jsx-runtime`, injected client modules, `@deepseek-ai/*` runtime modules); those are
host-provided and do not have to be listed in `dependencies` or `dsh.client.inject`. Only the agent
tarball is checked for bare imports.

## Owner setup (one time)

1. **npm account 2FA** is enabled for the `Allenyou1126` account. Staged approvals always require a
   fresh 2FA code; the workflow cannot approve its own staging.
2. Create the GitHub **environment** `npm-release` in the repository settings:
   - **Required reviewer:** the owner (you), so the publish job pauses for manual approval.
   - **Deployment tag rule:** only `v*` tags may deploy into this environment.
   - The environment is the restricted npm publishing boundary. Nothing else in the repository
     references npm publish credentials.
3. **First release only — stage-only token.** Create a granular npm token with publish rights for
   the two packages (or the `@allenyou1126` scope), limited to staging and with a short expiry, and
   store it as an **environment secret** named `NPM_STAGE_TOKEN` on `npm-release`. Never create a
   repository secret for it, never commit it, and never pass it on a command line: the workflow maps
   it to `NODE_AUTH_TOKEN` in the environment, and `scripts/release.mjs` writes only an
   `.npmrc` placeholder (`//registry.npmjs.org/:_authToken=${NODE_AUTH_TOKEN}`) in a temporary file.
4. **Trusted publisher (after the first release).** On npmjs.com, configure a trusted publisher for
   each package: repository `Allenyou1126/dsh-reverse-host`, workflow `release.yml`, environment
   `npm-release`. Then **delete the `NPM_STAGE_TOKEN` environment secret**. When the secret is absent
   the workflow automatically uses **OIDC**: the publish job already has `id-token: write`, npm
   exchanges the short-lived identity token, and staging requests **provenance** (`--provenance`).

## First release (token path)

```bash
# from a clean main checkout whose CI is green
git switch main && git pull
git tag -a v0.1.0 -m "release v0.1.0"
git push origin v0.1.0
```

The release workflow:

1. checks the tag is an ancestor of `origin/main` and that both publishable packages are exactly
   `@allenyou1126/dsh-reverse-agent` and `@allenyou1126/dsh-reverse-host` at version `0.1.0`;
2. builds, checks, tests and smoke-tests, then packs `release-artifacts/*.tgz` plus
   `release-manifest.json` (package name, version, tarball, `sha256`, `shasum`, `sha512` integrity,
   file list) and uploads them as the `release-tarballs` artifact;
3. waits for the `npm-release` **required reviewer** approval, then stages both packages with
   `--access public` (token from the environment secret, or OIDC/provenance when it is absent).

Use the checksums from the Actions build, not a local checkout. npm normalizes timestamps but
file modes can differ across machines. Prefer retrying the publish job with the original artifacts.
If OIDC cannot list pending stages after a partial failure, compare the staged package with the
original artifact on npm, approve the matching package with 2FA, then rerun the failed job. It
will skip the identical public version. Never approve a stage with a mismatched checksum.

## Owner approval (2FA, manual)

The publish job only *stages*. Inspect the stage ids from the run summary or with:

```bash
npm stage list --json
npm stage view <stage-id>          # metadata, shasum
npm stage download <stage-id>      # tarball for local inspection
```

Review the version, `sha512`/`shasum` and file list against the run summary, then approve each
package with 2FA:

```bash
npm stage approve <stage-id> --otp <code>
```

Or `npm stage reject <stage-id>` to discard a staged version without publishing it. After approval:

```bash
npm view @allenyou1126/dsh-reverse-agent@0.1.0 version dist.integrity
npm view @allenyou1126/dsh-reverse-host@0.1.0 version dist.integrity
```

and confirm the provenance/sigstore attestation linked on the package page. Never run plain
`npm publish` — direct publish bypasses the approval step and is forbidden by this repository's
process.

## OIDC handoff (after the first release)

1. Confirm the trusted publisher settings (repository, `release.yml`, environment `npm-release`) for
   both packages.
2. Delete the `NPM_STAGE_TOKEN` environment secret. No workflow change is needed.
3. Re-run the tag workflow (or wait for the next release); the publish job detects the missing token
   and stages via OIDC with `--provenance`, still behind the `npm-release` reviewer gate.

## Partial retries and duplicated versions

Staging the two packages is two separate registry writes, so a run can fail after one package was
staged. Re-run the same tag workflow (or `node scripts/release.mjs publish --manifest ... --dry-run`
first to print the planned commands). Before staging, the script reconciles the registry state. The
staged listing is best-effort: `npm stage list` is public-account tooling and may be unavailable
under **OIDC** trusted publishing, so a listing failure never blocks staging (the report shows
`stagedListing: unavailable`); npm's own duplicate protection and the post-conflict re-check still
decide whether the bytes match:

- version absent from the registry → stage it;
- **already staged with identical bytes** (`shasum` matches) → skip it and reuse the existing stage
  id; only the missing package is staged — this is the safe partial retry;
- **already staged with different bytes** → fail without staging anything, and never overwrite the
  duplicate;
- **a conflict whose staged state cannot be read** (OIDC without listing) → fail and ask the owner to
  inspect `npm stage list <name>` in an interactive 2FA session; nothing is overwritten;
- **already published with identical bytes** → skip it (idempotent re-run);
- **already published with different bytes** → fail; npm versions are immutable, so bump the version
  and release again.

If a bad stage needs to be discarded, reject it with `npm stage reject <stage-id>` and re-run the
tag workflow. Because packing is deterministic, the re-packed tarballs have the same `sha256` and are
recognized as identical rather than as a mismatch.

## Security rules

- No secrets in the repository, workflow files, summaries or logs. The token is only an environment
  variable; command output is scrubbed before it is printed.
- The publish job has `contents: read` and `id-token: write` only; checkout never persists
  credentials; nothing pushes commits or tags.
- Package code is never executed in the publish job (no install/build/test/smoke/CLI run).
- Do not use `npm publish`, `npm adduser`, `npm login` or `npm token` in automation.

## Handoff checklist

- [ ] Tag `vX.Y.Z` was merged to `main`; both `npm view` versions equal the tag.
- [ ] Both tarballs' `sha256` in the release summary match the artifact and the approved shasum.
- [ ] `npm stage list` shows no leftover staged versions for this tag.
- [ ] Both packages install cleanly: `npm i @allenyou1126/dsh-reverse-agent@X.Y.Z` prints the
      version from `--version`, and `@allenyou1126/dsh-reverse-host` imports in the harness.
- [ ] Provenance/attestation is visible (OIDC releases) and points at this repository/workflow.
- [ ] A **GitHub Release** is created for the tag, e.g.
      `gh release create vX.Y.Z --verify-tag --generate-notes`.
- [ ] `NPM_STAGE_TOKEN` is deleted once OIDC is confirmed working.
- [ ] Record the stage ids, tarball `sha256` values and approval time in the release notes.

## Local checks used by the pipeline

```bash
node scripts/release.mjs toolchain                 # node/pnpm/npm must match the pins
node scripts/release.mjs tag --tag vX.Y.Z --sha "$(git rev-parse HEAD)" --main-ref origin/main
node scripts/release.mjs pack --tag vX.Y.Z --out release-artifacts
node scripts/release.mjs publish --manifest release-artifacts/release-manifest.json --dry-run
pnpm smoke                                          # clean-installs the exact tarballs
```
