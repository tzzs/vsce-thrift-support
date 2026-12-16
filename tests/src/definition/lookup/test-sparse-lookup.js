const assert = require('assert');
const vscode = require('vscode');
const {ThriftParser} = require('../../../../out/ast/parser.js');
const {CacheManager} = require('../../../../out/utils/cache-manager.js');
const {DefinitionLookup} = require('../../../../out/definition/lookup.js');

describe('sparse definition lookup', () => {
    it('skips impossible candidates and still rejects comments and longer names', () => {
        const cache = new CacheManager();
        cache.registerCache('document', {maxSize: 10, ttl: 10000});
        const lookup = new DefinitionLookup(cache);
        const uri = vscode.Uri.file('/workspace/models.thrift');
        const parse = ThriftParser.prototype.parse;
        let calls = 0;
        ThriftParser.prototype.parse = function (...args) {
            calls++;
            return parse.apply(this, args);
        };
        try {
            assert.strictEqual(lookup.findDefinitionInDocument(uri, 'struct Order {}', 'User'), undefined);
            assert.strictEqual(calls, 0);
            assert.strictEqual(lookup.findDefinitionInDocument(uri, '// User\nstruct Users {}', 'User'), undefined);
            assert.ok(lookup.findDefinitionInDocument(uri, 'struct User {}', 'User'));
            assert.strictEqual(calls, 2);
        } finally {
            ThriftParser.prototype.parse = parse;
        }
    });
});
