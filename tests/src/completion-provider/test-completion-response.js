const assert = require('node:assert/strict');
const vscode = require('vscode');
const {ThriftCompletionProvider} = require('../../../out/completion/provider');
const {WorkspaceIndex} = require('../../../out/indexing/workspace-index');

const liveUri = vscode.Uri.file('/workspace/current.thrift');
const otherUri = vscode.Uri.file('/workspace/shared.thrift');
const token = {isCancellationRequested: false};

function complete(provider, text, uri = liveUri, version = 1) {
    const parts = text.split('|');
    assert.equal(parts.length, 2, 'fixture requires one cursor marker');
    const lines = parts.join('').split('\n');
    const prefix = parts[0].split('\n');
    const position = new vscode.Position(prefix.length - 1, prefix.at(-1).length);
    return provider.provideCompletionItems({
        uri, version,
        getText: () => lines.join('\n'),
        lineAt: line => ({text: lines[line]})
    }, position, token, {});
}

describe('completion response', function () {
    it('skips unnecessary document reads and workspace scans', async function () {
        const provider = new ThriftCompletionProvider({
            workspaceIndex: {getAllSymbols: () => assert.fail('Unexpected workspace scan')}
        });
        const cancelled = await provider.provideCompletionItems({}, {}, {isCancellationRequested: true}, {});
        assert.deepEqual(cancelled, []);
        for (const text of ['  // comment (', '  1: string ', '  2: optional shared.User na', '  3: required map<string, i16> ']) {
            const items = await provider.provideCompletionItems(
                {lineAt: () => ({text}), getText: () => assert.fail('Unexpected full document read')},
                new vscode.Position(0, text.length), token, {}
            );
            assert.deepEqual(items, []);
        }
        for (const [text, label] of [['namespace ', 'java'], ['  1: string name (', 'go.tag'], ['  1: string name (deprecated = ', 'true']]) {
            const items = await provider.provideCompletionItems(
                {lineAt: () => ({text}), getText: () => assert.fail('Unexpected full document read')},
                new vscode.Position(0, text.length), token, {}
            );
            assert.ok(items.some(item => item.label === label));
        }
        const topLevel = await complete(provider, '|\n');
        assert.ok(topLevel.some(item => item.label === 'struct'));
    });

    it('deduplicates field types and identifies their kind and source', async function () {
        const provider = new ThriftCompletionProvider({workspaceIndex: {
            getAllSymbols: () => [
                {uri: otherUri, name: 'Color', kind: 'Enum', namespace: 'shared'},
                {uri: otherUri, name: 'Local', kind: 'Enum', namespace: 'shared'},
                {uri: otherUri, name: 'DEFAULT_COLOR', kind: 'Const', namespace: 'shared'}
            ]
        }});
        const items = await complete(provider, 'struct Local {\n  1: optional |\n}');
        const byName = new Map(items.map(item => [item.label, item]));
        assert.equal(byName.size, items.length);
        assert.equal(byName.get('Color').kind, vscode.CompletionItemKind.Enum);
        assert.equal(byName.get('shared.Color').detail, 'enum · shared.thrift');
        assert.equal(byName.get('Local').detail, 'struct');
        assert.equal(byName.get('shared.Local').kind, vscode.CompletionItemKind.Enum);
        assert.ok(!byName.has('DEFAULT_COLOR'));
        assert.equal(byName.get('map').insertText.value, 'map<${1:K}, ${2:V}>');
        assert.ok(byName.has('uuid'));
    });

    it('uses the live buffer over disk while reusing only unchanged external symbols', async function () {
        const files = new Map([
            [liveUri.fsPath, 'struct OldName {}'],
            [otherUri.fsPath, 'namespace go shared\nenum Color { RED = 1 }']
        ]);
        const index = new WorkspaceIndex({
            findFiles: async () => [liveUri, otherUri],
            readFile: async uri => files.get(uri.fsPath),
            isTrusted: () => true
        });
        try {
            await index.refresh();
            const getSymbols = index.getAllSymbols.bind(index);
            let scans = 0;
            index.getAllSymbols = () => { scans++; return getSymbols(); };
            const provider = new ThriftCompletionProvider({workspaceIndex: index});
            const first = await complete(provider, 'struct Live {\n  1: |\n}');
            assert.ok(!first.some(item => item.label === 'OldName'));
            assert.ok(first.some(item => item.label === 'shared.Color'));
            const qualified = await complete(provider, 'struct Live {\n  1: shared.C|\n}', liveUri, 2);
            assert.deepEqual(qualified.map(item => item.label), ['Color']);
            assert.equal(qualified[0].range.start.character, '  1: shared.'.length);
            const edited = await complete(provider, 'namespace go foo\nstruct Edited {\n  1: |\n}', liveUri, 3);
            assert.ok(edited.some(item => item.label === 'foo.Edited'));
            assert.ok(!edited.some(item => item.label === 'Live'));
            assert.equal(edited.find(item => item.label === 'shared.Color').range, undefined);
            assert.equal(scans, 1);

            files.set(otherUri.fsPath, 'struct NewName {}');
            index.invalidate(otherUri);
            const removed = await complete(provider, 'struct Edited {\n  1: |\n}', liveUri, 4);
            assert.ok(!removed.some(item => item.label === 'shared.Color'));
            await index.getText(otherUri);
            const updated = await complete(provider, 'struct Edited {\n  1: |\n}', liveUri, 4);
            assert.ok(updated.some(item => item.label === 'NewName'));
            const switched = await complete(provider, 'struct Other {\n  1: |\n}', otherUri);
            assert.ok(switched.some(item => item.label === 'OldName'));
            assert.ok(!switched.some(item => item.label === 'NewName'));
        } finally {
            index.dispose();
        }
    });

    it('resolves a dotted file alias without requiring a namespace or scanning unrelated symbols', async () => {
        const index = new WorkspaceIndex({
            findFiles: async () => [otherUri, vscode.Uri.file('/workspace/other/shared.thrift')],
            readFile: async uri => uri.fsPath === otherUri.fsPath ? 'struct User {}' : 'struct Hidden {}'
        });
        try {
            await index.refresh();
            index.getAllSymbols = () => assert.fail('Unnecessary workspace scan');
            const provider = new ThriftCompletionProvider({workspaceIndex: index});
            const items = await complete(provider, 'include "shared.thrift"\nstruct Test {\n  1: shared.|\n}');
            assert.deepEqual(items.map(item => item.label), ['User']);
            assert.equal(items[0].detail, 'struct · shared.thrift');
            assert.equal(items[0].range.start.character, '  1: shared.'.length);
        } finally {
            index.dispose();
        }
    });

    it('offers only matching enum members and constants without querying workspace types', async function () {
        const provider = new ThriftCompletionProvider({
            workspaceIndex: {getAllSymbols: () => assert.fail('Unexpected workspace scan')}
        });
        const source = [
            'enum Color {', '  RED = 1,', '  BLUE = 2', '}',
            'enum Status {', '  ON = 1', '}',
            'const Color DEFAULT_COLOR = Color.BLUE',
            'const i32 COUNT = 1',
            'struct Item {'
        ].join('\n');
        const items = await complete(provider, source + '\n  1: Color shade = |\n}');
        assert.deepEqual(items.map(item => item.label), ['RED', 'BLUE', 'DEFAULT_COLOR']);
        assert.equal(items[0].insertText, 'Color.RED');
        const qualified = await complete(provider, source + '\n  1: optional Color shade = Color.R|\n}');
        assert.deepEqual(qualified.map(item => item.label), ['RED', 'BLUE']);
        assert.equal(qualified[0].range.start.character, '  1: optional Color shade = Color.'.length);
        assert.equal(qualified[0].insertText, undefined);
    });

    it('does not treat a numbered service parameter as an annotation', async function () {
        const items = await complete(new ThriftCompletionProvider(), 'service Api {\n  void ping(1: required |)\n}');
        assert.ok(items.some(item => item.label === 'string'));
        assert.ok(!items.some(item => item.label === 'go.tag'));
    });
});
