# Contributing to @quilletcms/cli

The guides for people who use the CLI are at
[quillet.kozakov.dev/docs/cli](https://quillet.kozakov.dev/docs/cli/). This file is for work on the
package itself.

## Development

```bash
nvm use && npm install
npm test                                          # unit and command tests; nothing touches the network
npm run lint && npm run typecheck && npm run build
npm run api:sync                                  # refresh openapi.json and the wire types from the CMS
```

The integration suite runs only when `QUILLET_SMOKE_URL`, `QUILLET_SMOKE_PROJECT`,
`QUILLET_SMOKE_MANAGEMENT_KEY` and `QUILLET_SMOKE_RESTORE_ENV` are all set; without them it prints
one line and skips.

## Releasing

A release is cut from `main` by the `release` workflow, run by hand:

```bash
gh workflow run release.yml -f bump=patch          # or minor, major
gh workflow run release.yml -f version=0.1.0       # an exact version, such as the first one
gh workflow run release.yml -f dry_run=true        # check, build and pack; push nothing
```

It runs the checks, sets the version in `package.json`, commits it to `main`, tags it `v<version>`,
publishes that tag to npm and opens a GitHub release with notes from the commits since the last
tag. It stops before tagging if the tag or the npm version already exists, or if the `NPM_TOKEN`
secret is not set in the repository's `npm` environment. The run waits for an approval of that
environment twice: before it tags, and before it publishes.

The changelog is a page of the documentation site,
[quillet.kozakov.dev/docs/cli/changelog](https://quillet.kozakov.dev/docs/cli/changelog/), whose
words live in the site's CMS. Add the release's entry there.

Nothing publishes on its own: pushing a tag starts no workflow. To publish a tag that exists
already, such as one whose publish failed, run `gh workflow run publish.yml -f tag=v0.1.0`.

The README is what npm shows on the package's page, and npm takes it from the published version,
so a change to it reaches npm with the next release.
