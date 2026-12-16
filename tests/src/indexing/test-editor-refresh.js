const assert = require('node:assert/strict');
const vscode = require('vscode');
const {WorkspaceIndex} = require('../../../out/indexing/workspace-index');
const {ThriftCodeLensProvider} = require('../../../out/codelens-provider');
const {ThriftInlayHintsProvider} = require('../../../out/inlay-hints-provider');
const {ThriftDocumentSymbolProvider} = require('../../../out/document-symbol-provider');
const {ThriftSemanticTokensProvider} = require('../../../out/semantic-tokens-provider');
const {ThriftFoldingRangeProvider} = require('../../../out/folding-range-provider');
const {ThriftSelectionRangeProvider} = require('../../../out/selection-range-provider');

const token = {isCancellationRequested: false};
const uri = vscode.Uri.file('/workspace/models.thrift');
const api = vscode.Uri.file('/workspace/api.thrift');

function doc(text, version = 1) {
    return Object.assign(vscode.createTextDocument(text, uri), {version, languageId: 'thrift', lineCount: text.split('\n').length});
}

describe('editor refresh', () => {
    it('indexes references once, overlays unsaved edits, and refreshes on create, save and delete', async () => {
        const files = new Map([[uri.fsPath, 'struct User {}\ntypedef User Old']]);
        let reads = 0;
        let update, remove;
        const index = new WorkspaceIndex({
            findFiles: async () => [uri],
            readFile: async file => { reads++; return files.get(file.fsPath); },
            createWatcher: (invalidate, write) => {
                remove = invalidate;
                update = write;
                return {dispose() {}};
            }
        });
        const provider = new ThriftCodeLensProvider({workspaceIndex: index});
        const document = doc('struct User {}\ntypedef i32 Live');
        const locations = () => provider.provideCodeLenses(document, token)[0].command.arguments[2];
        const changed = () => new Promise(resolve => {
            const subscription = provider.onDidChangeCodeLenses(() => { subscription.dispose(); resolve(); });
        });
        try {
            await index.refresh();
            assert.deepEqual(locations(), []);
            files.set(api.fsPath, 'include "models.thrift"\nstruct Request {\n  1: map<models.User, models.User> owners\n}');
            const created = changed();
            update(api);
            await created;
            assert.equal(locations().length, 1, 'count each referring type range once');
            assert.equal(locations()[0].uri.toString(), api.toString());
            assert.equal(locations()[0].range.start.line, 2);
            assert.equal(reads, 2);
            files.set(api.fsPath, 'service Api {\n  User load(1: User request)\n}');
            const saved = changed();
            update(api);
            await saved;
            assert.equal(locations().length, 2);
            assert.equal(reads, 3);
            remove(api);
            assert.deepEqual(locations(), []);
            assert.equal(index.findSymbolsByName('Api').length, 0);
        } finally {
            index.dispose();
        }
    });

    it('shares pending reads and prevents older content from replacing a newer file', async () => {
        const pending = Promise.withResolvers();
        let reads = 0;
        const index = new WorkspaceIndex({
            readFile: async () => ++reads === 1 ? pending.promise : 'struct New {}'
        });
        try {
            const old = Promise.allSettled([index.getText(api), index.getText(api)]);
            assert.equal(reads, 1);
            index.invalidate(api);
            await index.getText(api);
            pending.resolve('struct Old {}');
            assert.ok((await old).every(result => result.status === 'rejected'));
            assert.equal(index.findSymbolsByName('Old').length, 0);
            assert.equal(index.findSymbolsByName('New').length, 1);
            assert.equal(reads, 2);
        } finally {
            index.dispose();
        }
    });

    it('preserves same-name symbols from other files and skips unreadable entries', async () => {
        const index = new WorkspaceIndex({
            findFiles: async () => [api, vscode.Uri.file('/workspace/missing.thrift'), uri],
            readFile: async file => {
                if (file.fsPath.includes('missing')) throw new Error('missing');
                return 'namespace go shared\nstruct User {}';
            }
        });
        try {
            await index.refresh();
            assert.equal(index.findSymbolsByName('User').length, 2);
            index.invalidate(api);
            assert.deepEqual(index.getAllSymbols().map(s => s.uri), [uri]);
            assert.deepEqual(index.findSymbolsByNameAndNamespace('User', 'shared').map(s => s.uri), [uri]);
        } finally {
            index.dispose();
        }
    });

    it('does not traverse other files for hints outside the visible method', () => {
        const hints = new ThriftInlayHintsProvider({workspaceIndex: {
            editorFiles: () => assert.fail('unexpected service lookup')
        }});
        const document = doc('struct User {}\nservice Child extends Base {\n  void ping()\n}');
        assert.deepEqual(hints.provideInlayHints(document, new vscode.Range(0, 0, 0, 12), token), []);
    });

    it('keeps outline labels compact and selects the identifier across edits and reopens', () => {
        const provider = new ThriftDocumentSymbolProvider();
        const document = doc('struct User {\n  1: optional string name\n}\nservice Api {\n  User load(1: i32 id)\n}');
        const [user, service] = provider.provideDocumentSymbols(document, token);
        assert.equal(user.detail, 'struct');
        assert.equal(user.children[0].detail, '1: optional string');
        assert.equal(user.selectionRange.start.character, 7);
        assert.equal(user.selectionRange.end.character, 11);
        assert.equal(service.children[0].detail, '(i32) → User');
        assert.equal(provider.provideDocumentSymbols(doc('struct Reopened {}'), token)[0].name, 'Reopened');
        assert.deepEqual(provider.provideDocumentSymbols(document, {isCancellationRequested: true}), []);
    });

    it('reuses complete semantic tokens and folds only for the same live version', () => {
        const semantic = new ThriftSemanticTokensProvider();
        const folding = new ThriftFoldingRangeProvider();
        const document = doc('struct User {\n  1: optional string name\n}');
        const tokens = () => semantic.provideDocumentSemanticTokens(document, token).data;
        const folds = () => folding.provideFoldingRanges(document, {}, token);
        const first = tokens();
        assert.equal(folds().length, 1);
        document.getText = () => assert.fail('unexpected read on cache hit');
        assert.deepEqual(tokens(), first);
        assert.equal(folds().length, 1);
        document.getText = () => 'typedef i32 Id';
        document.version++;
        assert.notDeepEqual(tokens(), first);
        assert.deepEqual(folds(), []);
    });

    it('takes one full text snapshot for multiple cursors', () => {
        const selection = new ThriftSelectionRangeProvider();
        const document = doc('struct User {\n  1: string name\n  2: i32 id\n}');
        const read = document.getText.bind(document);
        let snapshots = 0;
        document.getText = range => { if (!range) snapshots++; return read(range); };
        const results = selection.provideSelectionRanges(document, [new vscode.Position(1, 13), new vscode.Position(2, 10)], token);
        assert.equal(results.length, 2);
        assert.equal(snapshots, 1);
    });
});
