# Thrift Support for VSCode — 开发指南

本文件仅保留面向开发者的必要信息，帮助你在本地开发、构建、测试与发布扩展。

## 版本要求（务必统一）

- Node.js: 24.x LTS（推荐 24.16.0，与 `.nvmrc` / `.node-version` 一致）
- pnpm: 11.5.0（由 package.json 的 packageManager 固定）
- VS Code 引擎: ^1.75.0（与 package.json engines.vscode 一致）
- TypeScript: ^5.9.3（与 devDependencies 一致）
- @vscode/vsce: ^4.1.1（用于本地打包/发布）

提示：如本地 Node 版本不同，可能导致安装或构建失败（如 undici 要求 Node >= 20.18.1）。建议使用 nvm-windows/Volta 等工具固定
Node 版本。仓库提供 `.nvmrc` 和 `.node-version`，切换到 Node 24.16.0 后执行 `corepack enable`，再用 pnpm 安装依赖。

### vsce 升级说明

项目使用 `@vscode/vsce` 4.x，主要变化：

- 包名从旧版 `vsce` 更改为 `@vscode/vsce`
- 4.x 支持 Marketplace OIDC trusted publishing（`vsce publish --oidc`），CI 发布不再需要长期 `VSCE_PAT`
- 新增安全性增强：打包时会扫描潜在的敏感信息（API 密钥等）
- 改进标签处理：支持标签名包含点号
- 要求 Node.js >= 20.x.x（本项目使用 Node 24 LTS 满足要求）

## 项目架构与设计

### 目录结构（简）

```
thrift-support/
├── packages/
│   ├── core/src/               # 纯 Thrift 解析、格式化、诊断、缓存与工具
│   ├── vscode/src/             # VS Code 扩展入口、providers、commands、配置桥接
│   └── cli/src/                # CLI 参数解析、配置读取、format/lint/symbols 命令
├── syntaxes/
│   └── thrift.tmLanguage.json  # 语法高亮的 TextMate 语法
├── language-configuration.json # 语言括号/注释等配置
├── tests/src/                  # 规范 Mocha 测试
├── tests/cli/                  # CLI 集成与单元测试
├── tests/perf/                 # 性能基准测试
├── tests/debug/                # 手动复现与调试脚本
└── test-files/                 # 示例与测试用 Thrift 文件
```

### 模块划分

- 扩展入口（Extension）— `packages/vscode/src/extension.ts`
    - 激活时机：onLanguage:thrift （当 targeting VS Code >= 1.75.0 时会自动从 contributions 生成）
    - 注册命令与提供者（格式化、跳转到定义、重命名、Code Actions）
    - 暴露/绑定重构命令：`thrift.refactor.extractType`、`thrift.refactor.moveType`
    - 读取并响应配置变更

- 格式化器（Formatter）— `packages/core/src/formatter/`
    - 负责文档/选区格式化、对齐策略、缩进与行长控制
    - 受配置项影响（如 alignTypes/alignFieldNames/alignComments/trailingComma/indentSize/maxLineLength/collectionStyle 等）

- 定义提供器（Definition Provider）— `packages/vscode/src/definition-provider.ts`
    - 解析 include 关系与跨文件符号定位
    - 支持工作区范围的跳转到定义

- 重命名与重构（Refactor）— `packages/vscode/src/rename-provider.ts`、`packages/vscode/src/code-actions-provider.ts`、`packages/vscode/src/commands/refactoring.ts`
    - `rename-provider.ts` 提供 RenameProvider：统一实现标识符重命名（F2）
    - `code-actions-provider.ts` 提供重构 Code Actions：抽取类型、移动类型等，并与注册的命令协作

- 语法与语言配置— [syntaxes/thrift.tmLanguage.json](syntaxes/thrift.tmLanguage.json)、[language-configuration.json](language-configuration.json)
    - 提供高亮、括号配对、注释等语言层支持

### 设计要点

- 格式化流水线（多步）：
    1) 解析：扫描/分段 Thrift 结构（struct/enum/service/const 等）
    2) 分析：计算对齐宽度与规则（类型、字段名、等号、值、注释）
    3) 变换：根据配置应用缩进、对齐、尾随逗号与集合展开策略
    4) 输出：生成格式化文本，保持语义不变
- 跳转到定义：
    - 构建 include 依赖图，按相对路径解析目标文件
    - 在目标文件中进行符号表/模式匹配，定位标识符定义位置
- 配置驱动：
    - 关键配置见 package.json 的 contributes.configuration（已在本开发指南“版本要求”与“常见问题”中强调）
- 性能与稳定性：
    - 对齐计算按块进行，避免全文件多次回扫
    - 解析过程容错，对异常片段尽量不破坏原有布局

### 格式化器配置与优先级（重要）

核心逻辑位于 `packages/core/src/formatter/`，VS Code 格式化桥接位于 `packages/vscode/src/formatting-bridge/`。

- 对齐选项：
    - alignTypes / alignFieldNames（外部配置键为 alignNames）：控制类型与字段名的列对齐。
    - 等号/值对齐（Assignments）：由总开关 alignAssignments 统筹；开启时对齐 struct 字段等号与 enum
      等号/枚举值；未显式设置时使用各自默认（struct 等号默认关闭、enum 等号/值默认开启）。
    - alignStructDefaults：仅控制 struct 字段“默认值”的等号对齐，独立于 alignAssignments（不随总开关联动）。
    - alignComments：控制“行尾内联注释”的列对齐（例如 // comment）。当其为 false
      时不会主动为注释添加对齐填充；但若其它内容（如类型/字段名/注解）恰好等宽，注释列可能“看起来对齐”，这是偶然一致而非
      formatter 强制对齐所致。
    - alignAnnotations（主键）与 alignStructAnnotations（兼容别名，已弃用）：
        - 若 alignAnnotations 显式设置，则优先生效；
        - 否则回退到 alignStructAnnotations 的值（默认 true）；
        - 用于控制结构体字段上的圆括号注解（如 (key='value')）是否对齐。

      alignAnnotations (primary) and alignStructAnnotations (legacy alias, deprecated):
        - alignAnnotations takes precedence when explicitly set;
        - otherwise falls back to alignStructAnnotations (default true);
        - controls alignment of parentheses annotations on struct fields, e.g. (key='value').
- 尾随逗号（trailingComma）：支持 add | remove | preserve。
    - 规则与分号协同：当行以分号 ; 结束时，视为语句终止，formatter 会尊重分号，不会再强行追加或替换为逗号。
- 其它常见项：
    - indentSize、maxLineLength、collectionStyle（preserve/inline/multiLine）等。

以上选项共同决定“最大内容宽度”和各列的目标对齐位置，详细实现与宽度计算请参考 `packages/core/src/formatter/`。

### 语言规范同步（IDL 0.24）与实现更新

- 背景：Apache Thrift IDL 0.24 官方文档将 uuid 列为内建基础类型（BaseType）。
- 代码同步点：
    - `packages/vscode/src/diagnostics/index.ts`
        - 基本类型集合包含 `uuid`
        - 改进字段解析：剥离类型后缀注解、跨行注释剥离，避免在注释中做括号/语法检查
        - 以健壮解析提取字段类型与名称，支持嵌套容器与 required/optional 标志
    - `packages/vscode/src/definition-provider.ts`
        - `isPrimitiveType` 集合包含 `uuid`，防止误将其当作用户类型做“跳转到定义”
    - <mcfile name="thrift.tmLanguage.json" path="syntaxes/thrift.tmLanguage.json"></mcfile>
        - `storage.type.primitive.thrift` 的匹配正则包含 `uuid`，确保语法高亮正确
- 测试建议：
    - 在 <mcfolder name="test-files" path="test-files/"></mcfolder> 添加/复用示例：
        - struct/const/typedef 中直接使用 `uuid` 作为字段或常量类型
        - 交叉验证 `diagnostics` 不再报“未知类型”
        - 验证 `Go to Definition` 在 `uuid` 上不进行跳转（因其为基元类型）
        - 语法高亮对 `uuid` 呈现与其它基元一致的着色
    - 运行：`npm test -- --exit`；必要时补充端到端用例

## 参考规范与示例

- Apache Thrift IDL 文档: https://thrift.apache.org/docs/idl
- 官方测试 IDL 示例（ThriftTest.thrift）: https://raw.githubusercontent.com/apache/thrift/master/test/ThriftTest.thrift

### 测试与新增用例说明

#### Mocha 测试框架规范（v1.0.13+）

项目已全面迁移至 Mocha 测试框架，所有测试必须遵循以下规范：

**1. 统一 Mock 机制（require-hook 自动注入）**

项目使用 `require-hook.js` 自动拦截所有 `require('vscode')` 调用，无需手动设置 mock：

```javascript
// ✅ 正确：直接导入被测试模块，mock 自动生效
const {ThriftParser} = require('../../../out/ast/parser.js');

describe('parser', () => {
    it('should parse thrift code', () => {
        const parser = new ThriftParser('struct User {}');
        const ast = parser.parse();
        assert.ok(ast);
    });
});
```

**工作原理**：

- `.mocharc.json` 配置在测试启动时加载 `require-hook.js`
- `require-hook.js` 自动拦截所有 `require('vscode')` 调用
- 返回预定义的 `mock_vscode.js` 中的 mock 对象
- 无需在每个测试文件中手动设置

**关键要点**：

- ✅ 不需要导入 `createVscodeMock` 或 `installVscodeMock`
- ✅ 不需要手动调用 mock 设置函数
- ✅ 只需正常 require 被测试模块即可
- ❌ 不要手动覆盖 `Module.prototype.require`
- ❌ 不要创建本地 `const mockVscode = {}` 对象

**2. 自定义 Mock 扩展（高级用法，仅在需要时使用）**

**大多数测试不需要自定义 mock**，require-hook 提供的默认 mock 已足够。

仅当测试需要特定的自定义行为时才使用：

```javascript
// 仅在需要自定义行为时使用
const {createVscodeMock, installVscodeMock} = require('../../mock_vscode.js');

const vscode = createVscodeMock({
    workspace: {
        // 自定义实现
        findFiles: async () => [/* 测试文件列表 */],
        openTextDocument: async (uri) => {/* 自定义文档 */},
        
        // ⚠️ 必须包含所有默认方法！
        fs: {
            readFile: async () => Buffer.from(''),
            writeFile: async () => {},
            delete: async () => {},
            stat: async () => ({size: 0, mtime: 0, type: 1})
        },
        textDocuments: [],
        onDidOpenTextDocument: () => ({dispose: () => {}}),
        onDidChangeTextDocument: () => ({dispose: () => {}}),
        onDidSaveTextDocument: () => ({dispose: () => {}}),
        onDidCloseTextDocument: () => ({dispose: () => {}}),
        getConfiguration: () => ({get: (key, defaultValue) => defaultValue}),
        createFileSystemWatcher: () => ({
            onDidCreate: () => ({dispose: () => {}}),
            onDidChange: () => ({dispose: () => {}}),
            onDidDelete: () => ({dispose: () => {}}),
            dispose: () => {}
        })
    }
});
installVscodeMock(vscode);

// 然后导入被测试模块
const {CustomProvider} = require('../../../out/custom-provider.js');
```

**常见陷阱**：

- ❌ 只提供部分 workspace 方法会导致 "Cannot read properties of undefined" 错误
- ❌ 忘记提供 `createFileSystemWatcher` 会导致诊断测试失败
- ❌ 忘记提供 `languages.createDiagnosticCollection` 会导致诊断初始化失败

**3. Mocha 测试结构**

所有测试必须包装在 `describe/it` 块中：

```javascript
// ✅ 正确：包装在 Mocha 结构中
describe('feature-name', () => {
    it('should test specific behavior', async () => {
        await testFunction();
    });
    
    it('should handle edge case', () => {
        const result = syncFunction();
        assert.strictEqual(result, expected);
    });
});

// ❌ 错误：顶层调用（不在 Mocha 控制之下）
run().catch(err => {
    console.error(err);
    process.exit(1);
});

// ❌ 错误：直接执行
testFunction();
```

**4. 异步测试处理**

- 测试函数为 `async` 时，`it()` 必须标记为 `async`
- 必须使用 `await` 调用异步函数
- 不要使用 `.catch()` 处理错误（Mocha 会自动处理）

```javascript
// ✅ 正确：async/await 模式
describe('async-tests', () => {
    it('should handle async operation', async () => {
        await asyncFunction();
    });
});

// ❌ 错误：忘记 async 关键字
describe('async-tests', () => {
    it('should handle async operation', () => {
        await asyncFunction(); // SyntaxError: await is only valid in async functions
    });
});
```

**5. Require 语句位置**

- 所有 `require()` 语句必须在**文件顶层**（模块作用域）
- 不要在 `describe/it` 块内部使用 require
- Mock 通过 require-hook 自动注入，无需手动设置

```javascript
// ✅ 正确：顶层 require，mock 自动生效
const {ThriftParser} = require('../../../out/ast/parser.js');

describe('parser', () => {
    it('should parse', () => {
        const parser = new ThriftParser('...');
        // ...
    });
});

// ❌ 错误：在测试函数内 require
describe('parser', () => {
    it('should parse', () => {
        const {ThriftParser} = require('../../../out/ast/parser.js'); // Bad!
        // ...
    });
});
```

**原因**：require 语句应该在模块加载时执行，而不是在测试运行时。require-hook 在测试启动时已经设置好。

**6. 必需的 Mock API**

确保 mock 包含以下关键 API：

- **诊断测试**：`languages.createDiagnosticCollection()`
- **代码操作测试**：`CodeActionKind`, `CodeAction`, `WorkspaceEdit`
- **文件监听测试**：`workspace.createFileSystemWatcher()`
- **文档测试**：TextDocument 必须包含 `uri` 属性（不仅仅是 `fsPath`）
- **路径处理**：使用 `path.normalize()` 统一路径分隔符

**7. 测试文件组织**

主要测试脚本位于 `tests/src/` 目录，按功能模块组织：

```
tests/src/
├── ast/parser/          # AST 解析测试
├── diagnostics/         # 诊断测试
├── formatter/           # 格式化器测试
├── formatting-bridge/   # 格式化桥接测试
├── definition-provider/ # 定义跳转测试
├── references/          # 引用查找测试
└── ...
```

**8. 运行测试**

```bash
# 运行所有测试
npm test

# 运行特定测试文件（会先构建 extension + CLI）
npm run test:single -- tests/src/formatter/test-text-utils.js --exit

# 生成覆盖率报告
npm run coverage
```

**9. 调试测试失败**

测试失败时检查清单：

1. ✓ require-hook.js 是否正确加载（检查 .mocharc.json）
2. ✓ 自定义 mock（如果使用）是否包含所有必需方法
3. ✓ 测试是否包装在 `describe/it` 中
4. ✓ `require` 语句是否在顶层
5. ✓ 异步测试是否正确使用 `async/await`
6. ✓ 路径分隔符是否已规范化
7. ✓ 测试文件是否手动覆盖了 Module.prototype.require

---

#### 测试用例示例

格式化相关的组合测试集中在 `tests/src/formatting-bridge/test-struct-annotations-combinations.js`。

主要测试脚本位于 `tests/src/**`。格式化相关的组合测试集中在 `tests/src/formatting-bridge/test-struct-annotations-combinations.js`。

新增/强化的用例（便于回归理解）：

- test_struct_comments_not_aligned_when_disabled：关闭 alignComments、对齐注解以及其它对齐项，验证注释列不会被强制对齐，避免“偶然对齐”造成的脆弱断言。
- test_struct_annotations_trailing_comma_remove_and_semicolon_preserve：在 remove 模式下，确保逗号被移除而分号被保留，并且注解列仍能正确对齐。
- test_struct_comment_alignment_only_comments_true：仅开启 alignComments，关闭其余对齐项，验证注释列在孤立条件下仍会被对齐。

如何运行单个测试文件（便于开发调试）：

```bash
npm run test:single -- tests/src/formatting-bridge/test-struct-annotations-combinations.js --exit
```

或使用覆盖率脚本一次性查看总体效果：

```bash
npm run coverage
```

## 快速开始

```bash
# 安装依赖（首次或依赖变更后）
corepack enable
pnpm install

# 编译 TypeScript
npm run compile

# 开发监听模式
npm run watch

# 运行主要测试
npm test -- --exit

# 校验 agent/harness 入口文档、版本锚点和本地链接
npm run harness:check

# 运行单个测试文件
npm run test:single

# 生成覆盖率报告（控制台摘要 + coverage/ 覆盖率目录）
npm run coverage

# CLI 覆盖率
npm run coverage:cli

# 性能基准
npm run perf:benchmark

# 性能门槛断言（与 CI 对齐）
npm run perf:assertions

# 机器可读性能结果（JSON）
npm run perf:benchmark:json

# 打包冒烟：检查 VSIX 与 CLI tarball 内容
npm run smoke:package
```

## 本地打包与发布（可选）

- 仅验证产物内容：执行 `npm run smoke:package`，自动打包 VSIX 与 CLI tarball，并检查关键文件和 CLI `--version`。
- 仅生成 `.vsix`：执行 `npm run package`，生成 `.vsix` 文件，可在 VS Code 中手动安装测试。
- 本地直发 Marketplace：执行 `npm run publish`，仍需在环境变量中配置 `VSCE_PAT`（OIDC 仅适用于 GitHub Actions）；Open VSX 需使用 ovsx CLI 或交由
  CI 发布（推荐）。

注意：项目使用 `@vscode/vsce` 4.x，并通过 `pnpm exec vsce` 打包。如果遇到打包时的安全扫描警告，应优先清理对应文件；只有确认风险可接受时，才使用
`--allow-package-secrets` 或 `--allow-package-env-file` 标志绕过检查。

## 手动测试与历史脚本

- 默认测试契约是 `npm test -- --exit`、`npm run coverage`、`npm run coverage:cli`、`npm run perf:benchmark`、`npm run perf:assertions` 和 `npm run smoke:package`。
- CI 还包含 CLI dogfood：`node packages/cli/dist/cli.js --version`、`format --check`、`lint`、`symbols`，目标文件为 `test-files/example-enum.thrift`。
- `tests/src/**/*.js` 是规范 Mocha 测试；`tests/cli/**/*.js` 覆盖 CLI；`tests/perf/**/*.js` 覆盖性能门槛。
- `tests/debug/**` 下的脚本只用于手动复现、排障或一次性分析，不是 release gate；历史根目录手动脚本已归档到 `tests/debug/manual/**`。
- 如果某个历史脚本仍在验证长期行为，应先迁移为 `tests/src/**` 下的 Mocha 测试，再删除或归档原脚本。

## CI/CD 工作流（精简说明）

本仓库使用两条 GitHub Actions 流水线自动完成“版本生成 → 发布”：

- release-please（.github/workflows/release-please.yml）
    - 触发：推送到 master、或手动触发（workflow_dispatch）
    - 作用：根据 Conventional Commits 生成/更新 Release PR；合并后创建 Git Tag + GitHub Release

- publish（.github/workflows/publish.yml）
    - 触发：GitHub Release 发布（release: published）；仅处理 `thrift-support-v*` 根扩展 release
    - 作用：安装依赖 → 构建 → 打包 VSIX → 上传到 GitHub Release → 发布到 VS Code Marketplace、Open VSX 与 npm CLI 包
    - 凭据：VS Code Marketplace 使用 OIDC trusted publishing（`id-token: write`，不再读取 VSCE_PAT/VSCE_TOKEN）、OVSX_PAT/OPENVSX_TOKEN（Open VSX）、npm OIDC trusted publishing，以及内置 GITHUB_TOKEN（上传 Release 附件）

### VS Code Marketplace Trusted Publishing（一次性手动配置）

`vsce_publish` 通过 GitHub Actions OIDC 向 Marketplace 换取短期凭据（15 分钟），该 job 需要 `id-token: write`。Marketplace 侧必须存在匹配的 Trusted Publishing policy：

1. 以发布者账号登录 https://marketplace.visualstudio.com/manage
2. 打开 publisher `tanzz`，选择 **Trusted Publishing** → **Create**
3. 填写 Policy name（如 `Release workflow`）、Repository owner `tzzs`、Repository `vsce-thrift-support`、Workflow `publish.yml`、Environment `vsce`（与 workflow 中的 `environment: vsce` 一致；留空表示不限制环境）
4. 选择 **Create**

这是 publisher 账号的一次性手动操作，无法通过仓库配置代替。**在 policy 创建并完成首次成功 token 交换之前，`vsce_publish` 会失败**。公开仓库无激活期限；私有仓库需在创建 policy 后 48 小时内运行一次工作流，首次成功交换后永久激活。

建议流程：功能分支开发 → 合并到 master → 等待/审阅 release-please 生成的 Release PR → 合并 Release PR → 触发 publish
自动发布。

## 变更日志规范与发布流程

### 如何撰写 CHANGELOG（强烈建议使用模板）

- 模板文件：参见仓库根目录的 [changelog_template.md](./changelog_template.md)。
- 结构要求：双语（中文/English）并使用固定分节：
    - 中文版本：新功能 / 错误修复 / 性能优化（必要时可加“其他”）
    - English Version: Features / Bug Fixes / Performance Improvements
- 书写规则：
    - 要点一行式；保持简洁、可读；必要时附上提交链接或 PR 链接。
    - 与既有条目保持一致的语气与措辞，尽量沿用“动词开头”的风格（如：Add/Fix/Improve）。
    - 链接稳定性：保留 compare 链接与提交链接的现有格式，避免破坏历史引用。
- 写作时机：
    - 日常开发阶段优先坚持 Conventional Commits（feat/fix/docs/chore/refactor/perf 等）；
    - 如需“策划式/双语化”说明，建议在 release-please 创建的 Release PR 中直接编辑 CHANGELOG.md，再合并。

### 发布流程 Checklist

1) 确保本地环境一致（Node 24.x LTS，推荐 24.16.0），安装依赖并通过所有检查：
    - corepack enable
    - pnpm install
    - npm run harness:check
    - npm run lint
    - npm run build
    - npm test -- --exit
2) 更新变更日志（如需人工补充）：
    - 参照 [changelog_template.md](./changelog_template.md) 的双语结构与一行式要点
    - 确认 compare 链接、提交链接与版本号无误
3) 提交并推送：
    - 遵循 Conventional Commits（例如：docs(changelog): update 0.x.y entry with bilingual sections）
4) 等待 release-please 生成/更新 Release PR：
    - 在该 PR 中再次审阅 CHANGELOG（可继续微调用语/结构）
    - 合并 Release PR 后将自动创建 Tag 与 GitHub Release
5) 发布流水线（publish.yml）将自动构建并发布到 VS Marketplace、Open VSX 与 npm CLI 包。

### 快速命令（本地辅助）

```bash
# Lint / Build / Test（发布前自检）
npm run lint && npm run build && npm test

# 生成 VSIX（本地验证产物）
npm run package
```

- 提交信息遵循 Conventional Commits（feat/fix/docs/chore/refactor/perf 等），以便 release-please 正确生成版本与变更日志。
- 默认分支为 master（release-please.yml 已配置 default-branch: master）。

## 常见问题排查

- Node 版本不一致导致 install/build 报错：请切换到 Node 24.x LTS 再执行。
- pnpm shim 缺失或损坏：在 Node 24.x LTS 下执行 `corepack enable`，然后重新运行 `pnpm install`。
- lockfile 与 package.json 不同步：在 Node 24.x LTS 下执行 `pnpm install` 修复锁文件并提交。
- 市场命名空间：由 package.json 的 publisher（当前为 tanzz）与 name 决定，令牌需具备对应命名空间的发布权限。
