// Run after npm run build. Use the same fixture and provider calls on both revisions.
require('../require-hook');
const assert = require('node:assert/strict');
const {performance} = require('node:perf_hooks');
const vscode = require('vscode');
const {ThriftCompletionProvider} = require('../../out/completion-provider');
const {WorkspaceIndex} = require('../../out/indexing/workspace-index');
const {ThriftCodeLensProvider} = require('../../out/codelens-provider');
const {ThriftInlayHintsProvider} = require('../../out/inlay-hints-provider');
const {ThriftSemanticTokensProvider} = require('../../out/semantic-tokens-provider');
const {ThriftFoldingRangeProvider} = require('../../out/folding-range-provider');
const {ThriftWorkspaceSymbolProvider} = require('../../out/workspace-symbol-provider');

const token = {isCancellationRequested: false};
const iterations = 11;
const files = new Map();
const uri = vscode.Uri.file('/workspace/models.thrift');
const model = Array.from({length: 120}, (_, i) =>
    'struct Model' + i + ' {\n' + Array.from({length: 10}, (_, f) =>
        '  ' + (f + 1) + ': optional string field' + f).join('\n') + '\n}'
).join('\n') + '\nservice Base {\n  void ping()\n}\nservice Child extends Base {\n  void ping()\n}\n';
files.set(uri.fsPath, model);
for (let i = 0; i < 100; i++) {
    files.set('/workspace/api' + i + '.thrift', 'include "models.thrift"\n' +
        Array.from({length: 30}, (_, j) =>
            'struct Request' + i + '_' + j + ' {\n  1: models.Model' + j + ' value\n  2: i32 id\n}'
        ).join('\n'));
}

async function measure(label, run) {
    const samples = [];
    for (let i = 0; i <= iterations; i++) {
        const start = performance.now();
        await run(i);
        samples.push(performance.now() - start);
    }
    const first = samples.shift();
    samples.sort((a, b) => a - b);
    console.log(label, 'first', first.toFixed(5), 'ms, median', samples[Math.floor(iterations / 2)].toFixed(5), 'ms');
}

async function main() {
    const index = new WorkspaceIndex({
        findFiles: async () => Array.from(files.keys(), file => vscode.Uri.file(file)),
        readFile: async file => files.get(file.fsPath),
        isTrusted: () => true
    });
    const deps = {workspaceIndex: index};
    const completion = new ThriftCompletionProvider(deps);
    const lenses = new ThriftCodeLensProvider(deps);
    const hints = new ThriftInlayHintsProvider(deps);
    const symbols = new ThriftWorkspaceSymbolProvider(deps);
    const tokens = new ThriftSemanticTokensProvider(deps);
    const folding = new ThriftFoldingRangeProvider(deps);
    const lines = model.split('\n');
    const range = new vscode.Range(lines.length - 6, 0, lines.length, 0);
    let text = model;
    const document = {uri, version: 1, languageId: 'thrift', getText: () => text,
        lineAt: line => ({text: lines[line] || ''}), lineCount: lines.length};
    const checkLenses = async () => {
        const items = await lenses.provideCodeLenses(document, token);
        assert.equal(items.length, 123);
        assert.equal(items[0].command.arguments[2].length, 100);
        assert.equal(items.at(-1).command.title, '1 override');
    };
    try {
        await measure('Index refresh', () => index.refresh());
        await measure('CodeLens after edit', i => {
            document.version++;
            text = model + '// edit ' + i;
            return checkLenses();
        });
        await measure('CodeLens unchanged', checkLenses);
        await measure('Visible override', async () => {
            const items = await hints.provideInlayHints(document, range, token);
            assert.equal(items[0].label, 'overrides Base');
        });
        await measure('Symbol search', async () => {
            const results = await symbols.provideWorkspaceSymbols('Request99_29', token);
            assert.equal(results.length, 1);
        });
        await measure('Semantic tokens unchanged', async () => {
            const result = await tokens.provideDocumentSemanticTokens(document, token);
            assert.ok(result.data.length > 6000);
        });
        await measure('Folding unchanged', async () => {
            const result = await folding.provideFoldingRanges(document, {}, token);
            assert.equal(result.length, 122);
        });
        await measure('Field completion', async () => {
            const position = new vscode.Position(1, '  1: optional '.length);
            const items = await completion.provideCompletionItems(document, position, token, {});
            assert.ok(items.some(item => item.label === 'Request99_29'));
        });
        await measure('Annotation completion after edit', async i => {
            lines[1] = '  1: optional string field' + i + ' (deprecated = ';
            document.version++;
            text = lines.join('\n');
            const position = new vscode.Position(1, lines[1].length);
            const items = await completion.provideCompletionItems(document, position, token, {});
            assert.ok(items.some(item => item.label === 'true'));
        });
    } finally {
        symbols.dispose();
        index.dispose();
    }
}
main().catch(error => {
    console.error(error);
    process.exitCode = 1;
});
