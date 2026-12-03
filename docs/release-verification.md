# Release Verification

This document records the current release chain for the VS Code extension and companion CLI.

## Release Chain

1. Conventional commits land on `master`.
2. `release-please.yml` updates or creates the release PR.
3. Merging the release PR creates the component tag and GitHub Release.
4. Publishing a root extension release with a `thrift-support-v*` tag triggers `publish.yml`.
5. `publish.yml` builds the package, creates the VSIX, uploads it to the GitHub Release, publishes the VSIX to Visual Studio Marketplace with OIDC trusted publishing and to Open VSX, and publishes the CLI package to npm with OIDC trusted publishing and provenance.

`publish.yml` is intentionally triggered by `release.published`; it does not currently expose a manual `workflow_dispatch` publish path.

## Marketplace Trusted Publishing

`vsce_publish` runs `npx @vscode/vsce publish --oidc`, so it requests a short-lived Marketplace credential through GitHub Actions OIDC and needs the job-level `id-token: write` permission. It no longer reads `VSCE_PAT` or `VSCE_TOKEN`.

The Marketplace side requires a one-time policy created manually by the publisher account:

1. Sign in to https://marketplace.visualstudio.com/manage as the publisher.
2. Open publisher `tanzz` and select **Trusted Publishing** → **Create**.
3. Set Repository owner `tzzs`, Repository `vsce-thrift-support`, Workflow `publish.yml`, and Environment `vsce` (matching the job's `environment: vsce`; leave the environment blank to allow any).
4. Select **Create**.

Until that policy exists, `vsce_publish` fails. For private repositories the workflow must run within 48 hours of creating the policy; the first successful token exchange permanently activates it. Public repositories have no activation window.

## CI Gates

The `ci.yml` workflow runs on pushes and pull requests. It currently covers:

- dependency install with Node 24.x and pnpm
- core package build
- ESLint
- extension build and bundle
- CLI build
- Mocha test suite
- extension coverage
- CLI coverage
- CLI dogfood commands
- VSIX and CLI tarball package smoke checks
- parser/formatter performance benchmark
- multi-size performance assertions

## Local Verification

For documentation-only updates:

```bash
git diff --check
node -e "JSON.parse(require('fs').readFileSync('package.json','utf8')); console.log('package.json ok')"
```

For package metadata or Marketplace-facing changes:

```bash
npm run smoke:package
```

For source changes:

```bash
npm run lint:fix
npm run build
npm test
```

For CLI-visible changes:

```bash
npm run coverage:cli
```

For parser, formatter, diagnostics, cache, indexing, semantic tokens, hierarchy, or workspace scanning changes:

```bash
npm run perf:benchmark
```

## Package Surface

The VSIX should contain the bundled extension, syntax grammar, language configuration, README files, license, security file, and selected docs. It should not rely on TypeScript source files at runtime.

The CLI tarball should contain the compiled CLI, source map, README, license, and package metadata.
