const assert = require('assert');
const vscode = require('../../mock_vscode');

function positionOf(text, needle) {
    const index = text.indexOf(needle);
    assert.ok(index >= 0, `marker not found: ${needle}`);
    const before = text.slice(0, index);
    return new vscode.Position(
        before.split('\n').length - 1,
        index - before.lastIndexOf('\n') - 1
    );
}

function createDocument(text, uri, version = 1) {
    const doc = vscode.createTextDocument(text, uri);
    doc.languageId = 'thrift';
    doc.version = version;
    doc.lineCount = text.split('\n').length;
    return doc;
}

function createIndex(files) {
    const {WorkspaceIndex} = require('../../../out/indexing/workspace-index');
    return new WorkspaceIndex({
        findFiles: async () => [...files.values()].map(file => file.uri),
        readFile: async uri => files.get(uri.fsPath).text,
        fileExists: candidate => files.has(candidate),
        workspaceFolders: [vscode.Uri.file('/workspace')],
        isTrusted: () => true,
        createWatcher: () => ({dispose() {}})
    });
}

describe('definition against a stale workspace index', function () {
    let index;
    let originalDocuments;
    let originalFolders;
    let originalStat;

    beforeEach(function () {
        originalDocuments = vscode.workspace.textDocuments;
        originalFolders = vscode.workspace.workspaceFolders;
        originalStat = vscode.workspace.fs.stat;
        vscode.workspace.workspaceFolders = [{uri: vscode.Uri.file('/workspace'), name: 'workspace', index: 0}];
    });

    afterEach(function () {
        vscode.workspace.textDocuments = originalDocuments;
        vscode.workspace.workspaceFolders = originalFolders;
        vscode.workspace.fs.stat = originalStat;
        index?.dispose();
        index = undefined;
    });

    it('follows an unsaved include edit instead of the indexed path', async function () {
        const {ThriftDefinitionProvider} = require('../../../out/definition-provider.js');
        const mainUri = vscode.Uri.file('/workspace/main.thrift');
        const oldUri = vscode.Uri.file('/workspace/old.thrift');
        const newUri = vscode.Uri.file('/workspace/new.thrift');
        const files = new Map([
            [mainUri.fsPath, {uri: mainUri, text: 'include "old.thrift"\nstruct M {}\n'}],
            [oldUri.fsPath, {uri: oldUri, text: 'struct Old {}\n'}],
            [newUri.fsPath, {uri: newUri, text: 'struct New {}\n'}]
        ]);
        index = createIndex(files);
        await index.refresh();

        // The live buffer changed the include path but was not saved yet.
        const liveText = 'include "new.thrift"\nstruct M {}\n';
        const doc = createDocument(liveText, mainUri);
        vscode.workspace.textDocuments = [doc];
        vscode.workspace.fs.stat = async uri => {
            if (uri.fsPath === newUri.fsPath) {
                return {mtime: 0, size: 1, type: 1};
            }
            throw new Error('not found');
        };

        const provider = new ThriftDefinitionProvider({workspaceIndex: index});
        const result = await provider.provideDefinition(
            doc,
            positionOf(liveText, 'new.thrift'),
            {isCancellationRequested: false}
        );

        assert.ok(result);
        assert.strictEqual(result.uri.fsPath, newUri.fsPath, 'must follow the live buffer, not the stale index');
    });

    it('still resolves an included namespaced type after the current file is invalidated', async function () {
        const {ThriftDefinitionProvider} = require('../../../out/definition-provider.js');
        const mainUri = vscode.Uri.file('/workspace/main.thrift');
        const modelsUri = vscode.Uri.file('/workspace/models.thrift');
        const mainText = 'include "models.thrift"\nstruct Holder {\n    1: models.User user\n}\n';
        const modelsText = 'namespace js models\nstruct User {\n    1: string name\n}\n';
        const files = new Map([
            [mainUri.fsPath, {uri: mainUri, text: mainText}],
            [modelsUri.fsPath, {uri: modelsUri, text: modelsText}]
        ]);
        index = createIndex(files);
        await index.refresh();

        // Saving main.thrift invokes the watcher, which drops it from the index.
        index.invalidate(mainUri);

        const doc = createDocument(mainText, mainUri);
        vscode.workspace.textDocuments = [doc];
        const provider = new ThriftDefinitionProvider({workspaceIndex: index});
        const result = await provider.provideDefinition(
            doc,
            positionOf(mainText, 'User'),
            {isCancellationRequested: false}
        );

        assert.ok(result, 'includes must be resolved from the live buffer after invalidation');
        assert.strictEqual(result.uri.fsPath, modelsUri.fsPath);
    });

    it('does not jump to an include target that was deleted', async function () {
        const {ThriftDefinitionProvider} = require('../../../out/definition-provider.js');
        const mainUri = vscode.Uri.file('/workspace/main.thrift');
        const modelsUri = vscode.Uri.file('/workspace/models.thrift');
        const mainText = 'include "models.thrift"\nstruct M {}\n';
        const files = new Map([
            [mainUri.fsPath, {uri: mainUri, text: mainText}],
            [modelsUri.fsPath, {uri: modelsUri, text: 'struct User {}\n'}]
        ]);
        index = createIndex(files);
        await index.refresh();

        files.delete(modelsUri.fsPath);
        index.invalidate(modelsUri);

        const doc = createDocument(mainText, mainUri);
        vscode.workspace.textDocuments = [doc];
        vscode.workspace.fs.stat = async () => {
            throw new Error('not found');
        };
        const provider = new ThriftDefinitionProvider({workspaceIndex: index});
        const result = await provider.provideDefinition(
            doc,
            positionOf(mainText, 'models.thrift'),
            {isCancellationRequested: false}
        );

        assert.strictEqual(result, undefined);
    });
});
