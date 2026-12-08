# Repository Guidelines

pnpm monorepo for a VS Code extension and a companion CLI for Apache Thrift IDL. Default branch: `master`.

## Entry Map

| Need | Read |
| --- | --- |
| Directory ownership, generated outputs, validation matrix | [docs/PROJECT_MAP.md](docs/PROJECT_MAP.md) |
| Package data flow and runtime boundaries | [ARCHITECTURE.md](ARCHITECTURE.md) |
| Setup, build, test, release | [DEVELOPMENT.md](DEVELOPMENT.md) |
| Test directories and default test contracts | [tests/README.md](tests/README.md) |
| Diagnostics rule IDs and severities | [docs/diagnostics-rules.md](docs/diagnostics-rules.md) |
| Annotation semantics | [docs/annotation-policy.md](docs/annotation-policy.md) |

Scripts are defined in `package.json`. `npm run harness:check`, `npm run check:boundaries`, `npm run lint`, and `npm test` are the gates for the rules below.

## Judgement

- Keep language semantics, formatting, diagnostics and config normalization in `packages/core`; adapt editor I/O in `packages/vscode`; call core from `packages/cli`.
- Promote a manual reproduction from `tests/debug` or `tests/scenarios` into `tests/src` once it represents long-lived behavior.
- Docs-only changes are gated by `npm run harness:check`.
