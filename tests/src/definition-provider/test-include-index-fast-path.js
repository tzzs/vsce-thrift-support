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

describe('definition include fast path', function () {
    it('resolves an indexed include without touching the filesystem', async function () {
        const {WorkspaceIndex} = require('../../../out/indexing/workspace-index');
        const {ThriftDefinitionProvider} = require('../../../out/definition-provider.js');

        const mainUri = vscode.Uri.file('/workspace/main.thrift');
        const modelsUri = vscode.Uri.file('/workspace/models.thrift');
        const mainText = 'namespace js main\ninclude "models.thrift"\n\nstruct Local {\n    1: models.User user\n}\n';
        const modelsText = 'namespace js models\nstruct User {\n    1: string name\n}\n';
        const files = new Map([
            [mainUri.fsPath, {uri: mainUri, text: mainText}],
            [modelsUri.fsPath, {uri: modelsUri, text: modelsText}]
        ]);

        const index = new WorkspaceIndex({
            findFiles: async () => [...files.values()].map(file => file.uri),
            readFile: async uri => files.get(uri.fsPath).text,
            fileExists: candidate => candidate === modelsUri.fsPath || candidate === mainUri.fsPath,
            workspaceFolders: [vscode.Uri.file('/workspace')],
            isTrusted: () => true,
            createWatcher: () => ({dispose() {}})
        });
        await index.refresh();

        const originalStat = vscode.workspace.fs.stat;
        let statCalls = 0;
        vscode.workspace.fs.stat = async (...args) => {
            statCalls += 1;
            return originalStat.apply(vscode.workspace.fs, args);
        };

        const originalDocuments = vscode.workspace.textDocuments;
        const originalFolders = vscode.workspace.workspaceFolders;
        vscode.workspace.workspaceFolders = [{uri: vscode.Uri.file('/workspace'), name: 'workspace', index: 0}];
        try {
            const doc = vscode.createTextDocument(mainText, mainUri);
            doc.languageId = 'thrift';
            doc.version = 1;
            doc.lineCount = mainText.split('\n').length;
            vscode.workspace.textDocuments = [doc];

            const provider = new ThriftDefinitionProvider({workspaceIndex: index});
            const result = await provider.provideDefinition(
                doc,
                positionOf(mainText, 'models.thrift'),
                {isCancellationRequested: false}
            );

            assert.ok(result);
            assert.strictEqual(result.uri.fsPath, modelsUri.fsPath);
            assert.strictEqual(statCalls, 0, 'indexed includes must not be stat-probed');
        } finally {
            vscode.workspace.fs.stat = originalStat;
            vscode.workspace.textDocuments = originalDocuments;
            vscode.workspace.workspaceFolders = originalFolders;
            index.dispose();
        }
    });
});
