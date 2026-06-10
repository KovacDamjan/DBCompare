# DBCompare

DBCompare is a cross-platform desktop tool for comparing and synchronizing two PostgreSQL databases on Windows and macOS.

## What it does

- Connects to two PostgreSQL databases as `Current state` and `Reference`
- Loads and compares database metadata
- Groups differences by schema, object type, and object
- Highlights differences in a side-by-side DDL viewer
- Lets you choose per-object merge actions
- Exports only executable SQL changes
- Supports packaged desktop update checks via GitHub Releases

## Scope

Current support:

- PostgreSQL
- Tables
- Views
- Functions
- Procedures
- Sequences
- Indexes
- Triggers
- Constraints
- Per-object and subtree merge actions
- Preview / export of selected or batch changes

Planned later:

- DB2 support

## Run locally

Install dependencies:

```bash
npm install
```

Run Angular in the browser:

```bash
npm start
```

Run desktop mode:

```bash
npm run desktop:dev
```

## Build

Build the app for development use:

```bash
npm run build
```

Build a packaged desktop output:

```bash
npm run desktop:build
```

## Release and updates

DBCompare is configured for GitHub Releases auto-update.

Publish a release:

```bash
npm run desktop:publish:github
```

Publish fixed assets to the current version tag:

```bash
npm run desktop:publish:github:current-tag
```

Required environment variables:

```bash
GH_OWNER=<github-owner-or-org>
GH_REPO=<github-repo-name>
GH_TOKEN=<github-token-with-repo-access>
PRIVATE_GIT_REMOTE=<private-git-remote-name, default: origin>
PRIVATE_GIT_USERNAME=<optional-private-git-username>
PRIVATE_GIT_PASSWORD=<optional-private-git-password>
```

Local `.env` file:

```bash
GH_OWNER=
GH_REPO=
GH_TOKEN=
PRIVATE_GIT_REMOTE=origin
PRIVATE_GIT_USERNAME=
PRIVATE_GIT_PASSWORD=
PUBLISH_CURRENT_TAG=0
```

`PRIVATE_GIT_USERNAME` and `PRIVATE_GIT_PASSWORD` are only needed when the private git remote uses HTTP(S) authentication. SSH remotes can leave them empty.

`electron-updater` reads the GitHub release channel configured in `package.json -> build.publish`.

## Notes

- `Current state` and `Reference` are fixed visual sides; the deploy direction only changes preview/export/apply semantics.
- Exported SQL contains only real change statements.
- The app is intended for review-first workflows, not blind full overwrite.
