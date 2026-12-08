const assert = require('assert');

const {THRIFT_FORMATTING_CONFIG_KEYS} = require('../../../out/config/formatting-options.js');
const packageJson = require('../../../package.json');

describe('configuration namespace', () => {
    it('declares every contributed setting under the thrift.* namespace', () => {
        const properties = packageJson.contributes.configuration.properties;
        const keys = Object.keys(properties);

        assert.ok(keys.length > 0, 'expected contributed configuration properties');
        for (const key of keys) {
            assert.ok(key.startsWith('thrift.'), `${key} must use the thrift.* namespace`);
        }
    });

    it('never contributes settings under the legacy thrift-support.* namespace', () => {
        const properties = packageJson.contributes.configuration.properties;
        for (const key of Object.keys(properties)) {
            assert.ok(
                !key.startsWith('thrift-support.'),
                `${key} must not use the deprecated thrift-support.* namespace`
            );
        }
    });

    it('keeps formatting keys relative to the thrift.format section', () => {
        for (const key of THRIFT_FORMATTING_CONFIG_KEYS) {
            assert.ok(!key.includes('.'), `${key} must be a bare key under thrift.format`);
        }
    });
});
