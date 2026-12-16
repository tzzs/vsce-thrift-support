const assert = require('assert');
const vscode = require('vscode');
const {WorkspaceIndex} = require('../../../out/indexing/workspace-index');
const {ThriftHoverProvider} = require('../../../out/hover-provider.js');

describe('hover workspace index wiring', function () {
    it('previews indexed includes, preferring dirty buffers and respecting removed includes', async function () {
        const main = vscode.Uri.file('/workspace/main.thrift');
        const included = vscode.Uri.file('/workspace/users.thrift');
        const saved = '/// Saved\r\nstruct User {\r\n    1: uuid id\r\n}';
        const source = 'include "users.thrift"\nstruct Record {\n    1: users.User user\n}';
        const originalDocuments = vscode.workspace.textDocuments;
        let reads = 0;
        const index = new WorkspaceIndex({
            findFiles: async () => [included],
            readFile: async () => {
                reads++;
                return saved;
            },
            fileExists: file => file === included.fsPath,
            workspaceFolders: [vscode.Uri.file('/workspace')],
            isTrusted: () => true
        });
        try {
            await index.refresh();
            const doc = vscode.createTextDocument(source, main);
            doc.version = 1;
            vscode.workspace.textDocuments = [doc];
            const provider = new ThriftHoverProvider({workspaceIndex: index});
            const token = {isCancellationRequested: false};
            const hover = () => provider.provideHover(doc, new vscode.Position(2, 15), token);
            const first = await hover();
            assert.ok(first.contents.value.includes('Saved'));
            assert.ok(first.contents.value.includes('users.thrift:2'));
            assert.ok(!first.contents.value.includes('\r'));
            assert.ok(!first.contents.isTrusted);
            assert.strictEqual(reads, 1);

            const unsaved = vscode.createTextDocument('\n/// Unsaved\nstruct User {\n    1: string name\n}', included);
            unsaved.version = 2;
            vscode.workspace.textDocuments.push(unsaved);
            const edited = await hover();
            assert.ok(edited.contents.value.includes('Unsaved'));
            assert.ok(edited.contents.value.includes('users.thrift:3'));
            assert.ok(edited.contents.value.includes('string name'));

            // Keep the same source object, as VS Code does during unsaved edits.
            Object.assign(doc, vscode.createTextDocument(source.replace('include "users.thrift"', ''), main));
            doc.version = 2;
            assert.strictEqual(await hover(), undefined);
        } finally {
            index.dispose();
            vscode.workspace.textDocuments = originalDocuments;
        }
    });

    it('resolves outside symbols through the index but does not expose unrelated files', async function () {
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
            const hover = await provider.provideHover(doc, position, {isCancellationRequested: false});

            assert.strictEqual(hover, undefined);
            assert.strictEqual(findFilesCalls, 0, 'hover must use the injected workspace index');
        } finally {
            vscode.workspace.findFiles = originalFindFiles;
            vscode.workspace.textDocuments = originalDocuments;
            vscode.workspace.workspaceFolders = originalFolders;
            index.dispose();
        }
    });
});
