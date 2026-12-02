# Changelog

## [3.2.1](https://github.com/tzzs/vsce-thrift-support/compare/cli-v3.2.0...cli-v3.2.1) (2026-12-02)


### Bug Fixes

* **include:** resolve include paths against the project root ([#89](https://github.com/tzzs/vsce-thrift-support/issues/89)) ([163e5d0](https://github.com/tzzs/vsce-thrift-support/commit/163e5d03159b79a77940100200f9feafb121bc10))

## [3.2.0](https://github.com/tzzs/vsce-thrift-support/compare/cli-v3.1.0...cli-v3.2.0) (2026-08-11)


### Features

* **cli:** add --range partial formatting to format command ([e960483](https://github.com/tzzs/vsce-thrift-support/commit/e9604831c643c43208300a1da678d452fda36190))
* **cli:** add --range partial formatting to format command ([2496055](https://github.com/tzzs/vsce-thrift-support/commit/249605535cd2b5ad9b56d384fa2def4d659fea16))


### Bug Fixes

* **cli:** correct --range context boundary and out-of-EOF handling ([f98dddf](https://github.com/tzzs/vsce-thrift-support/commit/f98dddfa26c1dfbbc99ff7b8020bfe933fcf3b9c))

## [3.1.0](https://github.com/tzzs/vsce-thrift-support/compare/cli-v3.0.0...cli-v3.1.0) (2026-06-10)


### Features

* add configurable diagnostics rule registry ([f5f93d4](https://github.com/tzzs/vsce-thrift-support/commit/f5f93d45f31209d7c985ff5bd49874837b1d818c))
* continue optimization roadmap ([325ae2f](https://github.com/tzzs/vsce-thrift-support/commit/325ae2f2eb898239567e70cab18576207dc11e45))


### Bug Fixes

* **security:** harden include and cache boundaries ([d5b2f25](https://github.com/tzzs/vsce-thrift-support/commit/d5b2f259f5ceaadca79739ffb01e9a3ead32c926))
* **security:** harden include and cache boundaries ([82f7b98](https://github.com/tzzs/vsce-thrift-support/commit/82f7b988ca4c06d7dd9e3339c5002b1b34a3a159))

## [3.0.0](https://github.com/tzzs/vsce-thrift-support/compare/cli-v2.2.0...cli-v3.0.0) (2026-05-28)


### Features

* add monorepo core package and CLI tool (Phase 5 A/C/E) ([118d5fe](https://github.com/tzzs/vsce-thrift-support/commit/118d5fedc9745efc07e28f528d208b792172352f))
* formatter engineering (Phase 0-4) + monorepo split + standalone CLI (Phase 5) ([144d3b6](https://github.com/tzzs/vsce-thrift-support/commit/144d3b6eee70d2065393cf4195e83a625edeee8a))
* Phase 5 — monorepo split into packages/core, packages/vscode, packages/cli ([7911241](https://github.com/tzzs/vsce-thrift-support/commit/791124126e03084b34379fb3786362e76f6d7191))


### Bug Fixes

* address Codex review round 2 — lint includes, code-actions, publish checkout ([f702eb8](https://github.com/tzzs/vsce-thrift-support/commit/f702eb8e662c9bc4d762f6b92e55171e75bca66c))
* address Codex review round 3 ([55653c4](https://github.com/tzzs/vsce-thrift-support/commit/55653c45a838a0ed2ce0492f6d66de317aad11d3))
* **cli:** address Codex review — glob, stdin, deps, publish workflow ([a61391c](https://github.com/tzzs/vsce-thrift-support/commit/a61391c1bad313754cd0f52c6c8215218c23e5e7))
* **cli:** replace regex glob matcher with string matcher (CodeQL) ([e969990](https://github.com/tzzs/vsce-thrift-support/commit/e96999087c3b8ad12b351350076e199644e1b088))
* update all package.json files to typescript ^5.6.0 and @types/node ^22.0.0 ([a93f21b](https://github.com/tzzs/vsce-thrift-support/commit/a93f21b4f6f35bf20da9d59277af191a86874722))
