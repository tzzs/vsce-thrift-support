const assert = require('assert');
const path = require('path');

/**
 * Issue #88: include 路径应当支持相对于项目根目录解析，而不仅是当前文件所在目录。
 *
 * 复现场景（来自 issue）：
 *   include "internal-products/modules/prj/v1/model/TModels.thrift"
 * 该路径以项目根为基准书写，但消费文件位于其他子目录。
 */
describe('include paths relative to the project root', function () {
    describe('resolveIncludeFromBases (core)', function () {
        it('resolves an include path against the project root when it is not beside the file', function () {
            const {resolveIncludeFromBases} = require('../../../out/utils/safe-path.js');

            const projectRoot = path.normalize('/repo');
            const fileDir = path.normalize('/repo/services/billing');
            const includePath = 'internal-products/modules/prj/v1/model/TModels.thrift';

            const resolved = resolveIncludeFromBases(
                includePath,
                [fileDir, projectRoot],
                projectRoot,
                candidate => candidate === path.normalize('/repo/internal-products/modules/prj/v1/model/TModels.thrift')
            );

            assert.strictEqual(
                resolved,
                path.normalize('/repo/internal-products/modules/prj/v1/model/TModels.thrift'),
                'include should resolve against the project root'
            );
        });

        it('prefers the file-relative match when both bases contain the file', function () {
            const {resolveIncludeFromBases} = require('../../../out/utils/safe-path.js');

            const projectRoot = path.normalize('/repo');
            const fileDir = path.normalize('/repo/services/billing');
            const includePath = 'shared.thrift';

            const resolved = resolveIncludeFromBases(
                includePath,
                [fileDir, projectRoot],
                projectRoot,
                () => true
            );

            assert.strictEqual(resolved, path.normalize('/repo/services/billing/shared.thrift'));
        });

        it('returns undefined when the include cannot be found in any base', function () {
            const {resolveIncludeFromBases} = require('../../../out/utils/safe-path.js');

            const resolved = resolveIncludeFromBases(
                'missing/nowhere.thrift',
                [path.normalize('/repo/src'), path.normalize('/repo')],
                path.normalize('/repo'),
                () => false
            );

            assert.strictEqual(resolved, undefined);
        });

        it('does not allow escaping the boundary through the project root base', function () {
            const {resolveIncludeFromBases} = require('../../../out/utils/safe-path.js');

            const resolved = resolveIncludeFromBases(
                '../../outside.thrift',
                [path.normalize('/repo/src')],
                path.normalize('/repo'),
                () => true
            );

            assert.strictEqual(resolved, undefined, 'escapes above the boundary must be rejected');
        });

        it('keeps an absolute include path working when it stays inside the boundary', function () {
            const {resolveIncludeFromBases} = require('../../../out/utils/safe-path.js');

            const resolved = resolveIncludeFromBases(
                path.normalize('/repo/lib/base.thrift'),
                [path.normalize('/repo/src')],
                path.normalize('/repo'),
                () => true
            );

            assert.strictEqual(resolved, path.normalize('/repo/lib/base.thrift'));
        });
    });
});

/**
 * 端到端回归：真实临时目录结构，验证每个消费方都按项目根解析 include。
 */
describe('project-root include resolution across providers', function () {
    const fs = require('fs');
    const os = require('os');
    const vscode = require('../../mock_vscode');

    const INCLUDE_REL = 'internal-products/modules/prj/v1/model/TModels.thrift';

    let projectRoot;
    let consumerPath;
    let includePath;

    function createDocument(text) {
        const lines = text.split('\n');
        return {
            uri: vscode.Uri.file(consumerPath),
            languageId: 'thrift',
            version: 1,
            getText: () => text,
            lineAt: line => ({text: lines[line] ?? ''}),
            lineCount: lines.length,
            fileName: consumerPath
        };
    }

    beforeEach(function () {
        projectRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'thrift-root-include-'));
        const includeFile = path.join(projectRoot, INCLUDE_REL);
        fs.mkdirSync(path.dirname(includeFile), {recursive: true});
        fs.writeFileSync(includeFile, 'struct TBase {\n  1: required string id\n}\n');

        const consumerDir = path.join(projectRoot, 'services', 'billing');
        fs.mkdirSync(consumerDir, {recursive: true});
        consumerPath = path.join(consumerDir, 'consumer.thrift');
        fs.writeFileSync(consumerPath, `include "${INCLUDE_REL}"\n\nstruct Consumer {\n  1: TBase base\n}\n`);

        includePath = includeFile;

        vscode.workspace.workspaceFolders = [{uri: vscode.Uri.file(projectRoot), name: 'root', index: 0}];
    });

    afterEach(function () {
        vscode.workspace.workspaceFolders = undefined;
        fs.rmSync(projectRoot, {recursive: true, force: true});
    });

    it('diagnostics include resolver finds the include via the project root', function () {
        const {getIncludedFiles} = require('../../../out/diagnostics/include-resolver.js');
        const document = createDocument(fs.readFileSync(consumerPath, 'utf8'));

        const included = getIncludedFiles(document);

        assert.strictEqual(included.length, 1);
        assert.strictEqual(included[0].fsPath, includePath);
    });

    it('include document link points at the project-root file', async function () {
        const {ThriftIncludeDocumentLinkProvider} = require('../../../out/include-document-link-provider.js');
        const document = createDocument(fs.readFileSync(consumerPath, 'utf8'));

        const links = await new ThriftIncludeDocumentLinkProvider()
            .provideDocumentLinks(document, {isCancellationRequested: false});

        assert.strictEqual(links.length, 1);
        assert.strictEqual(links[0].target.fsPath, includePath);
    });

    it('definition helper resolves the include through the project root', async function () {
        const {resolveModulePath} = require('../../../out/definition/helpers.js');
        const originalStat = vscode.workspace.fs.stat;
        // 默认 mock 的 stat 永远成功，会让候选循环停在第一个候选上；
        // 这里换成真实的文件系统判定，才能验证「文件目录未命中则回退项目根」。
        vscode.workspace.fs.stat = async uri => {
            const stats = fs.statSync(uri.fsPath);
            return {size: stats.size, mtime: stats.mtimeMs, type: stats.isDirectory() ? 2 : 1};
        };

        try {
            const resolved = await resolveModulePath(INCLUDE_REL, path.dirname(consumerPath));
            assert.strictEqual(resolved, includePath);
        } finally {
            vscode.workspace.fs.stat = originalStat;
        }
    });

    it('workspace index links the include through the project root', async function () {
        const {WorkspaceIndex} = require('../../../out/indexing/workspace-index.js');
        const consumerUri = vscode.Uri.file(consumerPath);
        const includeUri = vscode.Uri.file(includePath);
        const files = new Map([
            [consumerPath, fs.readFileSync(consumerPath, 'utf8')],
            [includePath, fs.readFileSync(includePath, 'utf8')]
        ]);

        const index = new WorkspaceIndex({
            workspaceFolders: [vscode.Uri.file(projectRoot)],
            findFiles: async () => [consumerUri, includeUri],
            readFile: async uri => files.get(uri.fsPath) ?? '',
            createWatcher: () => ({dispose() {}}),
            fileExists: candidate => files.has(candidate)
        });
        await index.refresh();

        const includes = index.getIncludedUris(consumerUri);
        assert.deepStrictEqual(includes.map(uri => uri.fsPath), [includePath]);
    });

    it('still resolves file-relative includes first when both exist', function () {
        const {getIncludedFiles} = require('../../../out/diagnostics/include-resolver.js');
        const localPath = path.join(projectRoot, 'services', 'billing', 'shared.thrift');
        fs.writeFileSync(localPath, 'struct Shared {\n  1: string name\n}\n');
        const includeAlsoAtRoot = path.join(projectRoot, 'shared.thrift');
        fs.writeFileSync(includeAlsoAtRoot, 'struct RootShared {\n  1: string name\n}\n');

        const text = 'include "shared.thrift"\n\nstruct Consumer {\n  1: Shared s\n}\n';
        fs.writeFileSync(consumerPath, text);

        const included = getIncludedFiles(createDocument(text));

        assert.strictEqual(included.length, 1);
        assert.strictEqual(included[0].fsPath, localPath, 'file-relative match must win');
    });
});
