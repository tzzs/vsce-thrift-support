const assert = require('assert');
const vscode = require('../../mock_vscode');

describe('hover workspace index wiring', function () {
    it('resolves outside symbols through the index instead of scanning files', async function () {
        const {WorkspaceIndex} = require('../../../out/indexing/workspace-index');
        const {ThriftHoverProvider} = require('../../../out/hover-provider.js');

        const mainUri = vscode.Uri.file('/workspace/hover-main.thrift');
        const farUri = vscode.Uri.file('/workspace/hover-far.thrift');
        const mainText = 'struct Local {\n    1: FarType payload\n}\n';
        const farText = 'struct FarType {\n    1: i32 id\n}\n';
        const files = new Map([
            [mainUri.fsPath, {uri: mainUri, text: mainText}],
            [farUri.fsPath, {uri: farUri, text: farText}]
        ]);

        const index = new WorkspaceIndex({
            findFiles: async () => [...files.values()].map(file => file.uri),
            readFile: async uri => files.get(uri.fsPath).text,
            fileExists: candidate => files.has(candidate),
            workspaceFolders: [vscode.Uri.file('/workspace')],
            isTrusted: () => true,
            createWatcher: () => ({dispose() {}})
        });
        await index.refresh();

        const originalFindFiles = vscode.workspace.findFiles;
        const originalDocuments = vscode.workspace.textDocuments;
        const originalFolders = vscode.workspace.workspaceFolders;
        let findFilesCalls = 0;
        vscode.workspace.findFiles = async (...args) => {
            findFilesCalls += 1;
            return originalFindFiles.apply(vscode.workspace, args);
        };
        vscode.workspace.workspaceFolders = [{uri: vscode.Uri.file('/workspace'), name: 'workspace', index: 0}];

        try {
            const doc = vscode.createTextDocument(mainText, mainUri);
            doc.languageId = 'thrift';
            doc.version = 1;
            doc.lineCount = mainText.split('\n').length;
            vscode.workspace.textDocuments = [doc];

            const provider = new ThriftHoverProvider({workspaceIndex: index});
            const needleIndex = mainText.indexOf('FarType');
            const before = mainText.slice(0, needleIndex);
            const position = new vscode.Position(
                before.split('\n').length - 1,
                needleIndex - before.lastIndexOf('\n') - 1
            );
            await provider.provideHover(doc, position, {isCancellationRequested: false});

            assert.strictEqual(findFilesCalls, 0, 'hover must use the injected workspace index');
        } finally {
            vscode.workspace.findFiles = originalFindFiles;
            vscode.workspace.textDocuments = originalDocuments;
            vscode.workspace.workspaceFolders = originalFolders;
            index.dispose();
        }
    });
});
