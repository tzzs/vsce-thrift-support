const assert = require('assert');
const crypto = require('crypto');

describe('versioned AST cache', function () {
    it('does not hash content and reuses the AST for the same version', function () {
        const {ThriftParser} = require('../../../out/ast/parser');
        const {clearAstCacheForDocument} = require('../../../out/ast/cache');

        const uri = 'file:///tmp/versioned-cache-' + process.pid + '.thrift';
        const text = 'struct User {\n    1: string name\n}\n';
        clearAstCacheForDocument(uri);

        const originalCreateHash = crypto.createHash;
        let hashCalls = 0;
        crypto.createHash = function countedCreateHash(...args) {
            hashCalls += 1;
            return originalCreateHash.apply(crypto, args);
        };

        try {
            const first = ThriftParser.parseWithCacheByVersion(uri, text, 7);
            const second = ThriftParser.parseWithCacheByVersion(uri, text, 7);

            assert.strictEqual(hashCalls, 0, 'versioned parses must not compute content hashes');
            assert.strictEqual(second, first, 'same uri/version/content should hit the cached AST');
        } finally {
            crypto.createHash = originalCreateHash;
            clearAstCacheForDocument(uri);
        }
    });

    it('treats a new version as different content', function () {
        const {ThriftParser} = require('../../../out/ast/parser');
        const {clearAstCacheForDocument} = require('../../../out/ast/cache');

        const uri = 'file:///tmp/versioned-cache-change-' + process.pid + '.thrift';
        const firstText = 'struct User {\n    1: string name\n}\n';
        const secondText = 'struct User {\n    1: i32 id\n}\n';
        clearAstCacheForDocument(uri);

        try {
            const first = ThriftParser.parseWithCacheByVersion(uri, firstText, 1);
            const second = ThriftParser.parseWithCacheByVersion(uri, secondText, 2);
            assert.notStrictEqual(second, first, 'a new document version must not reuse the old AST');
        } finally {
            clearAstCacheForDocument(uri);
        }
    });
});
