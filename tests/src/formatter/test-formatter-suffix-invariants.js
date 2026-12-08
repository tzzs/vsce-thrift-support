const assert = require('assert');

const {normalizeFormattingOptions} = require('../../../out/config/formatting-options.js');
const {formatThriftContent} = require('../../../out/formatter/formatter-core.js');

describe('formatter suffix invariants', () => {
    for (const mode of ['preserve', 'add', 'remove']) {
        it(`keeps struct field semicolons in ${mode} mode`, () => {
            const input = 'struct S {\n  1: i32 a;\n  2: i32 b;\n}';
            const output = formatThriftContent(input, normalizeFormattingOptions({trailingComma: mode}));

            assert.ok(/1: i32 a;/.test(output), output);
            assert.ok(/2: i32 b;/.test(output), output);
            assert.ok(!/1: i32 a,/.test(output), output);
            assert.ok(!/2: i32 b,/.test(output), output);
        });

        it(`keeps enum member semicolons in ${mode} mode`, () => {
            const input = 'enum E {\n  A = 1;\n  B = 2;\n}';
            const output = formatThriftContent(input, normalizeFormattingOptions({trailingComma: mode}));

            assert.ok(/A = 1;/.test(output), output);
            assert.ok(/B = 2;/.test(output), output);
            assert.ok(!/A = 1,/.test(output), output);
            assert.ok(!/B = 2,/.test(output), output);
        });
    }
});
