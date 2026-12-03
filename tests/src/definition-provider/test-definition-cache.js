const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const vscode = require('vscode');

const {ThriftDefinitionProvider} = require('../../../out/definition-provider.js');

function createDocument(text, uri, version) {
    const doc = vscode.createTextDocument(text, uri);
    doc.languageId = 'thrift';
    doc.version = version;
    doc.lineCount = text.split('\n').length;
    return doc;
}

function positionOf(text, needle, offset = 0) {
    const index = text.indexOf(needle);
    assert.ok(index >= 0, `marker not found: ${needle}`);
    const before = text.slice(0, index);
    const line = before.split('\n').length - 1;
    const character = index - before.lastIndexOf('\n') - 1 + offset;
    return new vscode.Position(line, character);
}

function token() {
    return {isCancellationRequested: false};
}

function rangeKey(location) {
    return `${location.uri.toString()}:${location.range.start.line}:${location.range.start.character}-` +
        `${location.range.end.line}:${location.range.end.character}`;
}

describe('definition lookup caching', function () {
    const originalWorkspace = {};

    beforeEach(function () {
        originalWorkspace.workspaceFolders = vscode.workspace.workspaceFolders;
        originalWorkspace.textDocuments = vscode.workspace.textDocuments;
        originalWorkspace.findFiles = vscode.workspace.findFiles;
        originalWorkspace.readFile = vscode.workspace.fs.readFile;
        originalWorkspace.stat = vscode.workspace.fs.stat;
        vscode.workspace.textDocuments = [];
    });

    afterEach(function () {
        vscode.workspace.workspaceFolders = originalWorkspace.workspaceFolders;
        vscode.workspace.textDocuments = originalWorkspace.textDocuments;
        vscode.workspace.findFiles = originalWorkspace.findFiles;
        vscode.workspace.fs.readFile = originalWorkspace.readFile;
        vscode.workspace.fs.stat = originalWorkspace.stat;
    });

    it('returns the same location for repeated jumps', async function () {
        const text = [
            'struct Person {',
            '    1: i32 id',
            '}',
            'struct Holder {',
            '    1: Person person',
            '}'
        ].join('\n');
        const uri = vscode.Uri.file('/tmp/definition-cache/person.thrift');
        const doc = createDocument(text, uri, 1);
        const position = positionOf(text, 'Person person');
        const provider = new ThriftDefinitionProvider();

        const first = await provider.provideDefinition(doc, position, token());
        const second = await provider.provideDefinition(doc, position, token());

        assert.ok(first, 'first jump should resolve');
        assert.ok(second, 'second jump should resolve');
        assert.strictEqual(rangeKey(second), rangeKey(first));
        assert.strictEqual(first.range.start.line, 0);
    });

    it('keeps the sourceRange self-declaration guard', async function () {
        const text = [
            'struct Person {',
            '    1: i32 id',
            '}',
            'struct Person {',
            '    1: string name',
            '}'
        ].join('\n');
        const uri = vscode.Uri.file('/tmp/definition-cache/duplicate.thrift');
        const doc = createDocument(text, uri, 1);
        const secondDeclaration = text.lastIndexOf('Person');
        const before = text.slice(0, secondDeclaration);
        const position = new vscode.Position(
            before.split('\n').length - 1,
            secondDeclaration - before.lastIndexOf('\n') - 1
        );
        const provider = new ThriftDefinitionProvider();

        const result = await provider.provideDefinition(doc, position, token());

        assert.ok(result, 'jump on a declaration should resolve');
        assert.strictEqual(result.range.start.line, 3, 'the declaration under the cursor must win');
    });

    it('invalidates the cache when the document changes', async function () {
        const base = [
            'struct Person {',
            '    1: i32 id',
            '}',
            'struct Holder {',
            '    1: Person person',
            '}'
        ].join('\n');
        const uri = vscode.Uri.file('/tmp/definition-cache/edited.thrift');
        const provider = new ThriftDefinitionProvider();

        const firstDoc = createDocument(base, uri, 1);
        const first = await provider.provideDefinition(
            firstDoc,
            positionOf(base, 'Person person'),
            token()
        );
        assert.strictEqual(first.range.start.line, 0);

        const edited = '// shifted\n' + base;
        const editedDoc = createDocument(edited, uri, 2);
        const second = await provider.provideDefinition(
            editedDoc,
            positionOf(edited, 'Person person'),
            token()
        );

        assert.ok(second, 'jump after the edit should resolve');
        assert.strictEqual(second.range.start.line, 1, 'the new declaration line must be returned');
    });

    it('resolves an include written relative to the project root', async function () {
        const root = fs.mkdtempSync(path.join(os.tmpdir(), 'thrift-definition-test-'));
        const modelsPath = path.join(root, 'internal-products/modules/prj/v1/model/TModels.thrift');
        const servicePath = path.join(root, 'services/svc.thrift');
        fs.mkdirSync(path.dirname(modelsPath), {recursive: true});
        fs.mkdirSync(path.dirname(servicePath), {recursive: true});

        const modelsText = [
            'namespace js prj.v1.model',
            'struct SharedThing {',
            '    1: i32 id',
            '}'
        ].join('\n');
        const serviceText = [
            'namespace js svc',
            'include "internal-products/modules/prj/v1/model/TModels.thrift"',
            'struct Holder {',
            '    1: TModels.SharedThing thing',
            '}'
        ].join('\n');
        fs.writeFileSync(modelsPath, modelsText);
        fs.writeFileSync(servicePath, serviceText);

        const rootUri = vscode.Uri.file(root);
        const modelsUri = vscode.Uri.file(modelsPath);
        const serviceUri = vscode.Uri.file(servicePath);
        vscode.workspace.workspaceFolders = [{uri: rootUri, name: 'workspace', index: 0}];
        vscode.workspace.findFiles = async () => [modelsUri, serviceUri];
        vscode.workspace.fs.readFile = async uri => fs.promises.readFile(uri.fsPath);
        vscode.workspace.fs.stat = async uri => fs.promises.stat(uri.fsPath);

        try {
            const doc = createDocument(serviceText, serviceUri, 1);
            const provider = new ThriftDefinitionProvider();
            const result = await provider.provideDefinition(
                doc,
                positionOf(serviceText, 'SharedThing'),
                token()
            );

            assert.ok(result, 'project-root include should resolve');
            assert.strictEqual(result.uri.fsPath, modelsPath);
            assert.strictEqual(result.range.start.line, 1);
        } finally {
            fs.rmSync(root, {recursive: true, force: true});
        }
    });
});
