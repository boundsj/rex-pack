# Releasing rex-pack

Use the [Release workflow](../.github/workflows/release.yml) in `boundsj/rex-pack`.
It stages a stable version for a maintainer to approve. Merging, pushing a tag,
or completing the workflow does **not** publish a version. Anyone can review the
candidate without npm credentials.

## Configure once, verify before each release

In npm package settings, use [trusted publishing](https://docs.npmjs.com/trusted-publishers/)
with GitHub Actions, owner `boundsj`, repository `rex-pack`, workflow `release.yml`,
and an empty environment. Leave direct `npm publish` and `npm dist-tag` unchecked.
Staging is already allowed. Confirm with the owner if you cannot see these settings.
Use maintainer 2FA. After verifying trusted publishing, the owner can disallow
traditional write tokens in npm publishing access. Never add an npm token to CI.

Review workflow changes and pinned action commits before authorizing a run.
The build job reads the repository without OIDC. The separate staging job gets
OIDC, rechecks the approved bytes, and submits the tarball without checking out
the repository or running package scripts. Keep those permissions separate.

## Review and build

1. Check the npm registry, the owner's **Staged Packages** view and existing
   release runs. Resolve any pending attempt before starting another. Compare
   all changes since the last public version to the changelog, including
   contributed code, dependency and workflow changes. Check the package and
   lockfile versions. Use a new stable version greater than the current latest.
2. Use a clean checkout of the reviewed upstream `main` commit on macOS. Record
   the full SHA. Use the workflow's Node and npm versions. Follow the
   [maintenance checks](../.agents/skills/rex-pack-maintenance/SKILL.md),
   including dependency and consumer audits, and
   [platform checks](../CONTRIBUTING.md#platform-checks). Record live coverage
   and gaps. Inspect untrusted changes before running them in isolation.
3. In a disposable shell, set `umask 022` and run `npm run build` to match CI
   file permissions. Review `npm pack --dry-run --json --ignore-scripts`.
   Pack into an empty directory outside the source tree with
   `npm pack --json --ignore-scripts --pack-destination "$OUT"`.
   Inspect the actual files, executable bits and metadata. Check for secrets,
   unexpected scripts, private paths and maintainer files. Only the user skill
   under `skills/` belongs in the package. Install this tarball in a disposable
   project, audit and smoke-test it. Keep its `integrity` (SHA-512), `shasum`,
   and file count for review.
4. With release authorization, create an annotated `vX.Y.Z` tag on that commit
   and push that tag alone. Verify the remote target. Never move an existing
   tag. For a retry, the workflow accepts an ancestor tag only when the intervening
   changes are confined to the listed test and maintainer paths. Review the diff
   and require identical tarballs from the tag and the release commit. Use a
   new version for changes to the shipped package.

## Stage once

Use the Release workflow on `main`. Supply the reviewed tag, full commit SHA and
the independently reviewed integrity string. For example, with those values in
shell variables, run the following from the upstream checkout.

```sh
gh workflow run release.yml --repo boundsj/rex-pack --ref main \
  -f tag="$TAG" -f commit="$COMMIT" -f integrity="$INTEGRITY"
```

Confirm the run SHA. The workflow builds that commit so the signed provenance
identifies the source. If main advances, review the new commit and repeat the
checks. If the digest differs, investigate the files and build environment.
Never copy a failed run's checksum into a retry just to make it pass.

## Human approval and verification

Give the maintainer the run URL, commit, version, stage ID, integrity and shasum.
In npm's [Staged Packages](https://docs.npmjs.com/staged-publishing/) view,
check the package, version, publisher, intended `latest` tag and shasum.
Download the staged tarball in an empty directory with `npm stage download "$STAGE_ID"`
or use npm's download link. With `FILE` set to that archive, compare the result
below with the independently reviewed integrity. Stop on any discrepancy.

```sh
printf 'sha512-%s\n' "$(openssl dgst -sha512 -binary "$FILE" | openssl base64 -A)"
```

The maintainer approves only the matching version with 2FA.

After approval, verify `npm view rex-pack@X.Y.Z dist --json`, the public
`latest` version and the provenance link to the expected run and source SHA.
Download the registry tarball, verify its bytes against the reviewed digest and
repeat the isolated install check before updating consumers.

On an error or lost response, check the public registry and staged list first.
If the version is pending, resume review. If public, verify it. If absent,
resolve the failure and confirm authorization before retrying. For permission
errors check the publisher identity and workflow settings. Never fall back to
direct publishing, weaken 2FA or replace a tag. Correct a bad public release
with a reviewed new version.
