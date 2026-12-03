const assert = require('assert');
const vscode = require('../../mock_vscode');

describe('WorkspaceIndex incremental invalidation', function () {
    it('drops one file without re-reading or re-parsing the others', async function () {
        const {WorkspaceIndex} = require('../../../out/indexing/workspace-index');
        const {ThriftParser} = require('../../../out/ast/parser');

        const files = new Map([
            ['/workspace/a.thrift', 'struct Alpha { 1: i32 value }\n'],
            ['/workspace/b.thrift', 'struct Beta { 1: i32 value }\n'],
            ['/workspace/c.thrift', 'struct Gamma { 1: i32 value }\n']
        ]);
        let reads = 0;
        const index = new WorkspaceIndex({
            findFiles: async () => Array.from(files.keys()).map(file => vscode.Uri.file(file)),
            readFile: async uri => {
                reads += 1;
                return files.get(uri.fsPath) || '';
            },
            isTrusted: () => true,
            createWatcher: () => ({dispose() {}})
        });

        const originalParse = ThriftParser.prototype.parse;
        let parses = 0;
        ThriftParser.prototype.parse = function patchedParse(...args) {
            parses += 1;
            return originalParse.apply(this, args);
        };

        try {
            await index.refresh();
            assert.strictEqual(reads, 3);
            assert.strictEqual(index.findSymbolsByName('Beta').length, 1);

            parses = 0;
            reads = 0;
            index.invalidate(vscode.Uri.file('/workspace/a.thrift'));

            assert.strictEqual(parses, 0, 'invalidation must not re-parse cached files');
            assert.strictEqual(reads, 0, 'invalidation must not re-read cached files');
            assert.strictEqual(index.findSymbolsByName('Alpha').length, 0);
            assert.strictEqual(index.findSymbolsByName('Beta').length, 1);
            assert.strictEqual(index.findSymbolsByName('Gamma').length, 1);

            files.set('/workspace/a.thrift', 'struct AlphaRenamed { 1: i32 value }\n');
            assert.strictEqual(await index.getText(vscode.Uri.file('/workspace/a.thrift')), files.get('/workspace/a.thrift'));
            assert.strictEqual(reads, 1, 're-indexing the invalidated file reads exactly one file');
            assert.strictEqual(index.findSymbolsByName('Alpha').length, 0);
            assert.strictEqual(index.findSymbolsByName('AlphaRenamed').length, 1);
            assert.strictEqual(index.findSymbolsByName('Beta').length, 1);
        } finally {
            ThriftParser.prototype.parse = originalParse;
            index.dispose();
        }
    });
});
