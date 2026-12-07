# 测试目录说明

`tests/src/**/*.js` 是扩展与 core 的规范测试契约，由 `.mocharc.json` 加载（30 秒超时）。`tests/cli/**/*.js` 覆盖 CLI 包，修改 CLI 行为时运行 `npm run coverage:cli`。

`tests/perf/**` 保存性能基准和断言脚本。修改 parser、formatter、diagnostics、cache 或 workspace indexing 后，应运行 `npm run perf:benchmark`。

`tests/scenarios/**` 与 `tests/debug/**` 不属于默认发布门禁；手动复现一旦代表长期有效的行为，应迁移到 `tests/src/**`。

规范测试通过 `tests/require-hook.js` 自动注入 `vscode` mock，因此 `tests/src` 与 `tests/cli` 中不需要（也不允许，ESLint 会报错）自定义 mock 或 `Module.prototype.require` 覆盖。

夹具位于 `test-files/`、`tests/test-files/` 与 `tests/fixtures/golden/`。新增夹具时优先复用已有目录，并在测试名中说明行为目的。
