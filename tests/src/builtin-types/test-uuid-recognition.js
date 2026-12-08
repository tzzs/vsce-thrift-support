const assert = require('assert');
const fs = require('fs');
const path = require('path');

const {ThriftParser} = require('../../../out/ast/parser.js');
const {analyzeThriftText} = require('../../../out/diagnostics');
const {PRIMITIVES} = require('../../../out/completion/items.js');
const {isPrimitiveType} = require('../../../out/definition/helpers.js');
const {PRIMITIVE_TYPES} = require('../../../out/utils/thrift-constants.js');
const {getPrimitiveTypes} = require('../../../packages/core/out/diagnostics/rules/type-utils.js');

const root = path.resolve(__dirname, '../../..');

function read(relativePath) {
    return fs.readFileSync(path.join(root, relativePath), 'utf8');
}

describe('uuid built-in type recognition', () => {
    it('parses uuid as a field type', () => {
        const ast = new ThriftParser('struct S {\n  1: uuid id\n}').parse();
        const struct = ast.body.find(node => node.type === 'Struct');
        assert.strictEqual(struct?.fields?.[0]?.fieldType, 'uuid');
    });

    it('does not report type.unknown for uuid', () => {
        const issues = analyzeThriftText('struct S {\n  1: uuid id\n}');
        assert.deepStrictEqual(
            issues.filter(issue => issue.code === 'type.unknown'),
            []
        );
    });

    it('is exposed by the diagnostics primitive type set', () => {
        assert.ok(getPrimitiveTypes().has('uuid'));
    });

    it('is offered by completion', () => {
        assert.ok(PRIMITIVES.includes('uuid'));
    });

    it('is treated as primitive during navigation', () => {
        assert.strictEqual(isPrimitiveType('uuid'), true);
    });

    it('is listed by the shared VS Code constants', () => {
        assert.ok(PRIMITIVE_TYPES.has('uuid'));
    });

    it('is recognized by rename and code actions', () => {
        assert.ok(/'uuid'/.test(read('packages/vscode/src/rename-provider.ts')));
        assert.ok(/'uuid'/.test(read('packages/vscode/src/code-actions-provider.ts')));
    });

    it('is highlighted by the TextMate grammar', () => {
        assert.ok(/\buuid\b/.test(read('syntaxes/thrift.tmLanguage.json')));
    });
});
