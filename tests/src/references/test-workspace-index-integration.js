const assert = require('assert');
const vscode = require('vscode');
const {ThriftReferencesProvider} = require('../../../out/references-provider.js');
const {ThriftParser} = require('../../../out/ast/parser.js');

function findUsers(provider, token = {isCancellationRequested: false}) {
    const document = vscode.createTextDocument('struct User { 1: i32 id }\n', vscode.Uri.file('/workspace/types.thrift'));
    return provider.provideReferences(document, new vscode.Position(0, 7), {includeDeclaration: false}, token);
}

describe('ThriftReferencesProvider WorkspaceIndex integration', function () {
    it('parses the current buffer once and only parses plausible matches in other files', async function () {
        const files = new Map([
            ['/workspace/irrelevant.thrift', 'struct Order {}'],
            ['/workspace/false-positive.thrift', '// User\nstruct Users {}'],
            ['/workspace/usage.thrift', 'struct Order {\n  1: types.User owner\n}']
        ]);
        const provider = new ThriftReferencesProvider({
            workspaceIndex: {
                getAllFiles: () => Array.from(files.keys(), file => vscode.Uri.file(file)),
                getText: async uri => files.get(uri.fsPath)
            }
        });
        const parse = ThriftParser.prototype.parse;
        let calls = 0;
        ThriftParser.prototype.parse = function (...args) {
            calls++;
            return parse.apply(this, args);
        };
        try {
            const refs = await findUsers(provider);
            assert.deepStrictEqual(refs.map(ref => ref.uri.fsPath), ['/workspace/usage.thrift']);
            assert.strictEqual(calls, 3);
        } finally {
            ThriftParser.prototype.parse = parse;
        }
    });

    it('returns complete results for simultaneous queries and never caches cancellation', async function () {
        const other = vscode.Uri.file('/workspace/other.thrift');
        const token = {isCancellationRequested: false};
        let reads = 0;
        const provider = new ThriftReferencesProvider({
            workspaceIndex: {
                getAllFiles: () => [other],
                getText: async () => {
                    reads++;
                    token.isCancellationRequested = true;
                    return 'struct Other {\n  1: User owner\n}';
                }
            }
        });
        assert.deepStrictEqual(await findUsers(provider, token), []);
        const results = await Promise.all([findUsers(provider), findUsers(provider)]);
        assert.ok(reads > 1, 'cancelled results must not be reused');
        assert.deepStrictEqual(results.map(refs => refs.length), [1, 1]);
    });

    it('does not repopulate invalidated results from a pending read', async function () {
        const other = vscode.Uri.file('/workspace/other.thrift');
        let first = true;
        const provider = new ThriftReferencesProvider({
            workspaceIndex: {
                getAllFiles: () => [other],
                getText: async () => {
                    if (first) {
                        first = false;
                        provider.clearReferenceCaches();
                        return 'struct Other {}';
                    }
                    return 'struct Other {\n  1: User owner\n}';
                }
            }
        });
        await findUsers(provider);
        assert.strictEqual((await findUsers(provider)).length, 1);
    });

    it('uses the new workspace revision when a background refresh finishes', async function () {
        const other = vscode.Uri.file('/workspace/other.thrift');
        const workspaceIndex = {
            symbolVersion: 1,
            getAllFiles: () => [other],
            getText: async () => workspaceIndex.symbolVersion === 1
                ? 'struct Other {}'
                : 'struct Other {\n  1: User owner\n}'
        };
        const provider = new ThriftReferencesProvider({workspaceIndex});
        assert.deepStrictEqual(await findUsers(provider), []);
        workspaceIndex.symbolVersion++;
        assert.strictEqual((await findUsers(provider)).length, 1);
    });

    it('uses indexed files and text for cross-file references', async function () {
        const currentUri = vscode.Uri.file('/workspace/main.thrift');
        const otherUri = vscode.Uri.file('/workspace/other.thrift');
        const currentText = 'struct User { 1: string name }\nstruct Local { 1: User user }\n';
        const otherText = 'struct Other {\n  1: User owner\n}\n';
        const provider = new ThriftReferencesProvider({
            workspaceIndex: {
                getAllFiles: () => [currentUri, otherUri],
                getText: async uri => uri.toString() === otherUri.toString() ? otherText : currentText
            }
        });
        const document = vscode.createTextDocument(currentText, currentUri);
        document.languageId = 'thrift';
        document.version = 1;

        const refs = await provider.provideReferences(
            document,
            new vscode.Position(0, 7),
            {includeDeclaration: true},
            {isCancellationRequested: false}
        );

        assert.ok(refs.some(ref => ref.uri.toString() === otherUri.toString()));
    });
});
