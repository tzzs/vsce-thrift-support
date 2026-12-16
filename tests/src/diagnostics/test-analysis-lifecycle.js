const assert = require('assert');
const vscode = require('vscode');
const {DiagnosticManager} = require('../../../out/diagnostics/manager.js');
const {AnalysisScheduler} = require('../../../out/diagnostics/scheduler.js');

function makeDoc(text, version) {
    const doc = vscode.createTextDocument(text, vscode.Uri.file('/workspace/diagnostic-edit.thrift'));
    return Object.assign(doc, {languageId: 'thrift', version});
}

describe('diagnostic analysis lifecycle', () => {
    it('keeps a queued edit on duplicate events and promotes it on save', async () => {
        const scheduler = new AnalysisScheduler();
        const doc = makeDoc('struct A {}', 1);
        const task = Promise.withResolvers();
        const throttleState = {isAnalyzing: false, version: doc.version};
        const schedule = options => scheduler.schedule(doc, options, task.resolve, () => {});
        try {
            assert.ok(schedule({}));
            assert.strictEqual(schedule({throttleState}), false);
            assert.strictEqual(scheduler.getQueuedCount(), 1);
            assert.ok(schedule({throttleState, immediate: true}));
            await task.promise;
            await new Promise(resolve => setImmediate(resolve));
            assert.strictEqual(schedule({throttleState}), false);
            assert.ok(schedule({throttleState, dependenciesChanged: true}));
        } finally {
            scheduler.dispose();
        }
    });

    it('waits for asynchronous diagnostics, drops stale results and runs the newest edit', async () => {
        const started = Promise.withResolvers();
        const gate = Promise.withResolvers();
        const published = Promise.withResolvers();
        const results = [];
        const manager = new DiagnosticManager(undefined, undefined, {
            getIncludedUrisForText: () => [vscode.Uri.file('/workspace/lifecycle-model.thrift')],
            getText: async () => {
                started.resolve();
                return gate.promise;
            }
        });
        manager.collection.set = (_uri, diagnostics) => {
            results.push(diagnostics);
            published.resolve();
        };
        try {
            manager.scheduleAnalysis(makeDoc('include "lifecycle-model.thrift"\nstruct A {}', 1), true);
            await started.promise;
            await new Promise(resolve => setImmediate(resolve));
            assert.strictEqual(manager.getSchedulerInfo().processing, 1);
            manager.scheduleAnalysis(makeDoc('struct A {\n  1: Missing value\n}', 2), true);
            gate.resolve('struct Known {}');
            await published.promise;
            assert.strictEqual(results.length, 1);
            assert.ok(results[0].some(diagnostic => diagnostic.code === 'type.unknown'));
            assert.strictEqual(manager.documentStates.get(makeDoc('', 2).uri.toString()).version, 2);
        } finally {
            gate.resolve('');
            manager.dispose();
        }
    });

    it('does not restore closed documents after an outstanding read', async () => {
        const gate = Promise.withResolvers();
        const manager = new DiagnosticManager(undefined, {measureAsync: async (_label, run) => {
            await gate.promise;
            return run();
        }});
        const doc = makeDoc('struct A {}', 1);
        let published = false;
        manager.collection.set = () => { published = true; };
        try {
            const running = manager.performAnalysis(doc);
            manager.clearDocument(doc);
            gate.resolve();
            await running;
            assert.strictEqual(published, false);
            assert.strictEqual(manager.documentStates.size, 0);
        } finally {
            manager.dispose();
        }
    });

    it('merges consecutive pending edits in different blocks before diagnosing', async () => {
        const manager = new DiagnosticManager();
        const initial = 'struct A {\n  1: Unknown x\n}\nstruct B {\n  1: Unknown y\n}';
        try {
            assert.strictEqual((await manager.performAnalysis(makeDoc(initial, 1))).length, 2);
            const first = makeDoc(initial.replace('Unknown', 'i32'), 2);
            const last = makeDoc(initial.replaceAll('Unknown', 'i32'), 3);
            manager.scheduleAnalysis(first, false, false, 'documentChange', 1, false, {startLine: 1, endLine: 1}, false);
            manager.scheduleAnalysis(last, false, false, 'documentChange', 1, false, {startLine: 4, endLine: 4}, false);
            assert.deepStrictEqual(await manager.performAnalysis(last), []);
        } finally {
            manager.dispose();
        }
    });
});
