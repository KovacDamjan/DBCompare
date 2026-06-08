# DBCompare

Cross-platform desktop app for comparing two PostgreSQL databases on Windows and macOS.

## Current scope

- Electron shell with Angular UI
- Source/Target connection forms
- PostgreSQL test connection and snapshot loading
- Object diff tree with color-coded states
- Per-item merge action selection
- Side-by-side review panel
- Patch preview from selected actions
- Auto-update wiring for packaged builds

## Run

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

Build the app:

```bash
npm run build
```

Package desktop output:

```bash
npm run desktop:build
```

Publish GitHub release assets:

```bash
npm run desktop:publish:github
```

Publish fixed assets to the current version tag:

```bash
npm run desktop:publish:github:current-tag
```

Set these environment variables before publishing:

```bash
GH_OWNER=<github-owner-or-org>
GH_REPO=<github-repo-name>
GH_TOKEN=<github-token-with-repo-access>
PRIVATE_GIT_REMOTE=<private-git-remote-name, default: origin>
PRIVATE_GIT_USERNAME=<optional-private-git-username>
PRIVATE_GIT_PASSWORD=<optional-private-git-password>
```

## Notes

- `Source` and `Target` are symmetric. The user can swap them at any time.
- Merge actions are chosen per item. The patch preview is intentionally review-first.
- The app currently targets PostgreSQL only. DB2 can be added later through the same snapshot/diff pipeline.
- Production auto-update requires a packaged build and a release publishing setup.
- `electron-updater` reads the GitHub release channel configured in `package.json -> build.publish`.
- Release builds use `--base-href ./` so packaged Electron loads relative assets correctly.
