# @quilletcms/cli

The command line for [Quillet](https://quillet.kozakov.dev), a self-hosted headless CMS. It reads,
writes and publishes content, manages components and files, generates TypeScript types, keeps
folders of a repository in sync with an environment, and takes backups. Every command can print
JSON, for scripts and CI.

**Documentation: [quillet.kozakov.dev/docs/cli](https://quillet.kozakov.dev/docs/cli/)**

## Install

```bash
npm install --save-dev @quilletcms/cli
npx quillet --version
```

It needs Node 22.13 or later and installs one command, `quillet`. Run `npx quillet` only where the
package is installed: anywhere else, `npx` downloads an unrelated package of the same name.

## Quick start

The CLI works in a project that already exists, with a credential made in the dashboard: a
personal access token from your **Account** page, or a CLI key from the project's **Settings** →
**Keys**.

Name the CMS, the project and the environment in a `.quilletrc` at the root of your repository:

```json
{ "apiUrl": "https://cms.example.com", "project": "docs-site", "env": "prod" }
```

Sign in, then keep a folder of content in the repository:

```bash
npx quillet login                                      # asks for the key id and the secret
npx quillet init --scope docs/ --content-dir content   # sets up sync and pulls the folder
npx quillet status                                     # what changed, in one line
npx quillet push --publish                             # sends your changes and publishes them
```

In CI, set `QUILLET_MANAGEMENT_KEY` to `<keyId>:<secret>` instead of signing in.
`npx quillet --help` lists every command.

## Guides

- [Install and sign in](https://quillet.kozakov.dev/docs/cli/install-and-sign-in/)
- [Configure](https://quillet.kozakov.dev/docs/cli/configure/)
- [Command reference](https://quillet.kozakov.dev/docs/cli/reference/)
- [Sync a repository](https://quillet.kozakov.dev/docs/cli/sync/)
- [Backup and restore](https://quillet.kozakov.dev/docs/cli/backup-and-restore/)
- [Scripting](https://quillet.kozakov.dev/docs/cli/scripting/)
- [Changelog](https://quillet.kozakov.dev/docs/cli/changelog/)

## Contributing

[CONTRIBUTING.md](https://github.com/quilletcms/quillet-cli/blob/main/CONTRIBUTING.md) covers
development and releases.

## Licence

MIT
