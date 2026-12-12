# Fraktum Launcher 1.5.0 — client migration candidate

Client source snapshot from the previously tested 1.5.0 infrastructure build. The public launcher repository is intended to own desktop client code. Server deployments, current database migrations, signing secrets and MCP server remain in the private infrastructure repository. Existing historical server files in this repository have not been synchronized; use the private infrastructure repository for current server-side integration tests and deployment. This branch is a review candidate, not an approved public binary release.

## Windows acceptance
```powershell
npm ci
node --test tests/beta-updates.test.cjs tests/distribution.test.cjs tests/fhub-comms.test.cjs tests/fhub-sheets.test.cjs tests/fhub-task-import.test.cjs tests/fhub.test.cjs tests/launcher-dialogs.test.cjs
npm run build:live
npx --no-install electron-builder --config electron-builder.beta.cjs --win --x64 --publish never
```

The Public Beta builder preserves the Public Beta application ID, profile and installer upgrade path. The default unsigned build is for manual acceptance only; signed update channels require an approved publisher certificate and HTTPS feed. Do not tag this candidate using the legacy release workflow, which builds the stable application identity. Test real Windows upgrade, project access and game distribution before publishing. The existing npm test command also includes historical server tests; its results are not a substitute for tests against the current private infrastructure.
