const assert = require('assert');
const {ThriftParser} = require('../../../out/ast/parser.js');
const {buildAnalysisCaches, buildMemberCacheForNode} = require('../../../out/diagnostics/analysis-cache.js');

function issue(message, start, end = start) {
    return {message, range: {start: {line: start}, end: {line: end}}};
}

describe('diagnostic analysis caches', () => {
    it('preserves issue order, inclusive boundaries, and cross-block intersections', () => {
        const lines = ['struct A {', '  1: i32 id', '  2: i32 count', '}', 'struct B {', '  1: A item', '}'];
        const ast = new ThriftParser(lines.join('\n')).parse();
        const [first, second] = ast.body.map(node => `${node.range.start.line}-${node.range.end.line}`);
        const a = issue('first line', 1);
        const cross = issue('cross', 2, 5);
        const both = issue('members', 1, 2);
        const b = issue('second block', 5);
        const result = buildAnalysisCaches(ast, lines, [b, cross, both, a]);
        assert.deepStrictEqual(result.blocks.get(first).issues, [cross, both, a]);
        assert.deepStrictEqual(result.blocks.get(second).issues, [b, cross]);
        assert.deepStrictEqual(result.members.get(first).get('1-1').issues, [both, a]);
        assert.deepStrictEqual(result.members.get(first).get('2-2').issues, [cross, both]);
        assert.deepStrictEqual(result.members.get(second).get('5-5').issues, [b, cross]);

        const reversed = {...ast.body[0], fields: [...ast.body[0].fields].reverse()};
        const members = buildMemberCacheForNode(reversed, lines, [both, a]);
        assert.deepStrictEqual(members.get('1-1').issues, [both, a]);
        assert.deepStrictEqual(members.get('2-2').issues, [both]);
    });

    it('avoids testing every issue against every field', () => {
        const count = 200;
        const lines = ['struct Many {', ...Array.from({length: count}, (_, i) => `  ${i + 1}: i32 x${i}`), '}'];
        const ast = new ThriftParser(lines.join('\n')).parse();
        let reads = 0;
        const issues = Array.from({length: count}, (_, i) => {
            const {range} = issue('field', i + 1);
            return {get range() { reads++; return range; }};
        });
        const result = buildAnalysisCaches(ast, lines, issues);
        assert.strictEqual(result.members.get(`0-${ast.body[0].range.end.line}`).get('200-200').issues[0], issues[199]);
        assert.ok(reads < count * 25, `expected sub-quadratic grouping, got ${reads} range reads`);
    });
});
