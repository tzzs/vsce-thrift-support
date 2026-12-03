#!/usr/bin/env node
'use strict';

/**
 * Cross-file go-to-definition benchmark.
 *
 * Generates a realistic Thrift workspace on disk and drives the real
 * ThriftDefinitionProvider through four cases:
 *   cold      - first jump in a fresh provider
 *   warm      - the same local jump repeated
 *   cross     - a jump resolved through an include
 *   worst     - a name that only exists in a far-away file (workspace fallback)
 *
 * An auxiliary `include` case measures F12 on an include statement, which is
 * the path that calls resolveModulePath and stats candidate paths.
 *
 * Counters: parser parses/constructions, vscode.workspace.fs.stat, fs.readFile.
 *
 * Usage:
 *   node tests/perf/definition-benchmark.js
 *   node tests/perf/definition-benchmark.js --json --reps 5
 *   node tests/perf/definition-benchmark.js --no-index --iterations 20
 */

const {performance} = require('perf_hooks');
const fs = require('fs');
const os = require('os');
const path = require('path');

require('../require-hook.js');
const {createVscodeMock, installVscodeMock} = require('../mock_vscode.js');
const vscode = createVscodeMock({});
installVscodeMock(vscode);

// --- instrumentation (before the provider is loaded) ---------------------
const parserModule = require('@tanzz/thrift-core/ast/parser');
const OriginalThriftParser = parserModule.ThriftParser;
const originalParse = OriginalThriftParser.prototype.parse;
const counters = {parses: 0, constructions: 0, stats: 0, reads: 0};

OriginalThriftParser.prototype.parse = function patchedParse(...args) {
    counters.parses += 1;
    return originalParse.apply(this, args);
};
parserModule.ThriftParser = new Proxy(OriginalThriftParser, {
    construct(target, args) {
        counters.constructions += 1;
        return Reflect.construct(target, args);
    }
});

const {ThriftDefinitionProvider} = require('../../out/definition-provider.js');
const {WorkspaceIndex} = require('../../out/indexing/workspace-index.js');
const {clearAstCacheForDocument} = require('@tanzz/thrift-core/ast/cache');

// --- args ----------------------------------------------------------------
function parseArg(flag, fallback) {
    const idx = process.argv.indexOf(flag);
    if (idx === -1 || idx === process.argv.length - 1) {
        return fallback;
    }
    const value = Number(process.argv[idx + 1]);
    return Number.isFinite(value) ? value : fallback;
}

function hasFlag(flag) {
    return process.argv.includes(flag);
}

const iterations = Math.max(1, parseArg('--iterations', 20));
const reps = Math.max(1, parseArg('--reps', 1));
const serviceCount = Math.max(1, parseArg('--files', 40));
const chainCount = Math.max(1, parseArg('--chains', 8));
const withIndex = !hasFlag('--no-index');
const jsonOnly = hasFlag('--json');
const keepWorkspace = hasFlag('--keep');

function log(message) {
    if (!jsonOnly) {
        console.log(message);
    }
}

// --- workspace generation ------------------------------------------------
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'thrift-definition-bench-'));
const rootUri = vscode.Uri.file(root);
const workspaceFiles = [];
const fileByRel = new Map();

const SHARED_MODELS_REL = 'internal-products/modules/prj/v1/model/TModels.thrift';
const SHARED_BASE_REL = 'internal-products/modules/prj/v1/model/TBase.thrift';

function makeStruct(name, fieldCount, extraFields = []) {
    const lines = [`struct ${name} {`];
    let index = 1;
    for (const field of extraFields) {
        lines.push(`    ${index++}: ${field}`);
    }
    for (let i = 1; i <= fieldCount; i += 1) {
        const type = i % 4 === 0 ? 'i64' : i % 3 === 0 ? 'string' : 'i32';
        lines.push(`    ${index++}: ${type} field_${i}`);
    }
    lines.push('}');
    return lines;
}

function addFile(rel, text) {
    const abs = path.join(root, rel);
    fs.mkdirSync(path.dirname(abs), {recursive: true});
    fs.writeFileSync(abs, text);
    const entry = {rel, abs, uri: vscode.Uri.file(abs), text, lines: text.split('\n').length};
    workspaceFiles.push(entry);
    fileByRel.set(rel, entry);
    return entry;
}

function padToLineCount(parts, prefix, minimumLines) {
    let index = 0;
    while (parts.join('\n').split('\n').length < minimumLines) {
        parts.push(...makeStruct(`${prefix}_Extra_${index++}`, 13), '');
    }
}

function sharedBaseFile() {
    const parts = [
        'namespace js prj.v1.base',
        '',
        'enum BaseState { ENABLED = 1, DISABLED = 2 }',
        '',
        ...makeStruct('BaseEntity', 13),
        ''
    ];
    padToLineCount(parts, 'Base', 150);
    return parts.join('\n') + '\n';
}

function sharedModelsFile() {
    const parts = [
        'namespace js prj.v1.model',
        `include "${SHARED_BASE_REL}"`,
        '',
        'enum SharedStatus { ACTIVE = 1, INACTIVE = 2, PENDING = 3 }',
        'typedef string UserId',
        '',
        ...makeStruct('SharedBase', 13),
        '',
        ...makeStruct('UserProfile', 13),
        ''
    ];
    padToLineCount(parts, 'Shared', 150);
    return parts.join('\n') + '\n';
}

function serviceFile(number) {
    const id = String(number).padStart(2, '0');
    const extraFields = [`Svc${id}Record local_ref`, 'TModels.SharedBase shared_ref'];
    if (number === 0) {
        extraFields.push('FarAwayUnique far_ref');
    }
    const parts = [
        `namespace js svc.svc${id}`,
        '',
        `include "${SHARED_MODELS_REL}"`,
        '',
        ...makeStruct(`Svc${id}Record`, 13),
        '',
        ...makeStruct(`Svc${id}Holder`, 8, extraFields),
        ''
    ];
    padToLineCount(parts, `Svc${id}`, 150);
    parts.push(
        `service Svc${id}Service {`,
        `    Svc${id}Record get(1: i32 id)`,
        `    void put(1: Svc${id}Record record)`,
        '}',
        ''
    );
    return parts.join('\n') + '\n';
}

function chainL2File(number) {
    const id = String(number).padStart(2, '0');
    const parts = [
        'namespace js chain.l2',
        '',
        `include "${SHARED_MODELS_REL}"`,
        '',
        ...makeStruct(`Level2_${id}`, 13),
        ''
    ];
    if (number === 7) {
        parts.push(...makeStruct('FarAwayUnique', 13), '');
    }
    padToLineCount(parts, `Level2_${id}`, 150);
    return parts.join('\n') + '\n';
}

function chainL1File(number) {
    const id = String(number).padStart(2, '0');
    const parts = [
        'namespace js chain.l1',
        '',
        `include "l2_${id}.thrift"`,
        '',
        ...makeStruct(`Level1_${id}`, 13),
        ''
    ];
    padToLineCount(parts, `Level1_${id}`, 150);
    return parts.join('\n') + '\n';
}

function chainL0File(number) {
    const id = String(number).padStart(2, '0');
    const parts = [
        'namespace js chain.l0',
        '',
        `include "l1_${id}.thrift"`,
        '',
        ...makeStruct(`Entry_${id}`, 8, [`Level1_${id} payload`]),
        ''
    ];
    padToLineCount(parts, `Entry_${id}`, 150);
    return parts.join('\n') + '\n';
}

addFile(SHARED_BASE_REL, sharedBaseFile());
addFile(SHARED_MODELS_REL, sharedModelsFile());
for (let i = 0; i < serviceCount; i += 1) {
    addFile(`services/svc_${String(i).padStart(2, '0')}.thrift`, serviceFile(i));
}
for (let i = 0; i < chainCount; i += 1) {
    addFile(`chains/l2_${String(i).padStart(2, '0')}.thrift`, chainL2File(i));
    addFile(`chains/l1_${String(i).padStart(2, '0')}.thrift`, chainL1File(i));
    addFile(`chains/l0_${String(i).padStart(2, '0')}.thrift`, chainL0File(i));
}

const allUris = workspaceFiles.map(file => file.uri);
const totalLines = workspaceFiles.reduce((sum, file) => sum + file.lines, 0);

// --- vscode workspace mock ----------------------------------------------
vscode.workspace.workspaceFolders = [{uri: rootUri, name: 'benchmark', index: 0}];
vscode.workspace.textDocuments = [];
vscode.workspace.findFiles = async () => allUris;
vscode.workspace.fs.stat = async uri => {
    counters.stats += 1;
    return fs.promises.stat(uri.fsPath);
};
vscode.workspace.fs.readFile = async uri => {
    counters.reads += 1;
    return fs.promises.readFile(uri.fsPath);
};

// --- workspace index (production path) ----------------------------------
async function main() {
let workspaceIndex;
if (withIndex) {
    workspaceIndex = new WorkspaceIndex({
        findFiles: async () => allUris,
        readFile: async uri => fs.readFileSync(uri.fsPath, 'utf8'),
        workspaceFolders: [rootUri],
        isTrusted: () => true,
        fileExists: candidate => fs.existsSync(candidate)
    });
    await workspaceIndex.refresh();
}

function createProvider() {
    return withIndex
        ? new ThriftDefinitionProvider({workspaceIndex})
        : new ThriftDefinitionProvider();
}

function makeDocument(file) {
    const doc = vscode.createTextDocument(file.text, file.uri);
    doc.languageId = 'thrift';
    doc.version = 1;
    doc.lineCount = file.lines;
    return doc;
}

function positionOf(text, needle, offset = 0) {
    const index = text.indexOf(needle);
    if (index < 0) {
        throw new Error(`Benchmark marker not found: ${needle}`);
    }
    const before = text.slice(0, index);
    const line = before.split('\n').length - 1;
    const character = index - before.lastIndexOf('\n') - 1 + offset;
    return new vscode.Position(line, character);
}

const localFile = fileByRel.get('services/svc_00.thrift');
const chainFile = fileByRel.get('chains/l0_00.thrift');
const includeFile = localFile;

const cases = {
    cold: {
        file: localFile,
        position: positionOf(localFile.text, 'Svc00Record local_ref')
    },
    warm: {
        file: localFile,
        position: positionOf(localFile.text, 'Svc00Record local_ref')
    },
    cross: {
        file: chainFile,
        position: positionOf(chainFile.text, 'Level1_00 payload')
    },
    worst: {
        file: localFile,
        position: positionOf(localFile.text, 'FarAwayUnique far_ref')
    },
    include: {
        file: includeFile,
        position: positionOf(includeFile.text, SHARED_MODELS_REL, 4)
    }
};

// --- measurement ---------------------------------------------------------
function resetCounters() {
    counters.parses = 0;
    counters.constructions = 0;
    counters.stats = 0;
    counters.reads = 0;
}

function snapshot() {
    return {
        parses: counters.parses,
        constructions: counters.constructions,
        stats: counters.stats,
        reads: counters.reads
    };
}

function clearCaches() {
    // AST cache keys start with the document URI; this clears every file URI.
    clearAstCacheForDocument('file://');
}

async function jump(provider, doc, position) {
    vscode.workspace.textDocuments = [doc];
    resetCounters();
    const start = performance.now();
    const result = await provider.provideDefinition(doc, position, {isCancellationRequested: false});
    const ms = performance.now() - start;
    return {ms, ...snapshot(), found: result !== undefined && result !== null};
}

async function runCold(file, position) {
    const samples = [];
    for (let i = 0; i < iterations; i += 1) {
        clearCaches();
        const provider = createProvider();
        samples.push(await jump(provider, makeDocument(file), position));
    }
    return samples;
}

async function runWarm(file, position) {
    clearCaches();
    const provider = createProvider();
    const doc = makeDocument(file);
    await jump(provider, doc, position); // warmup, not measured
    const samples = [];
    for (let i = 0; i < iterations; i += 1) {
        samples.push(await jump(provider, doc, position));
    }
    return samples;
}

function percentile(sorted, fraction) {
    const index = Math.min(sorted.length - 1, Math.max(0, Math.floor(sorted.length * fraction)));
    return sorted[index];
}

function summarize(samples) {
    const durations = samples.map(sample => sample.ms).sort((a, b) => a - b);
    const total = key => samples.reduce((sum, sample) => sum + sample[key], 0);
    const count = samples.length;
    return {
        samples: count,
        p50Ms: percentile(durations, 0.5),
        p90Ms: percentile(durations, 0.9),
        minMs: durations[0],
        maxMs: durations[durations.length - 1],
        parsesPerJump: total('parses') / count,
        constructionsPerJump: total('constructions') / count,
        statsPerJump: total('stats') / count,
        readsPerJump: total('reads') / count,
        parsesTotal: total('parses'),
        statsTotal: total('stats'),
        readsTotal: total('reads'),
        found: samples.every(sample => sample.found)
    };
}

function mergeSamples(target, samples) {
    target.push(...samples);
}

const caseNames = ['cold', 'warm', 'cross', 'worst', 'include'];
const allSamples = Object.fromEntries(caseNames.map(name => [name, []]));
const perRep = [];

for (let rep = 0; rep < reps; rep += 1) {
    // Alternate case order between reps to reduce ordering bias.
    const order = rep % 2 === 0 ? caseNames : [...caseNames].reverse();
    const repSamples = {};
    for (const name of order) {
        const {file, position} = cases[name];
        const samples = name === 'cold' || name === 'worst'
            ? await runCold(file, position)
            : await runWarm(file, position);
        repSamples[name] = summarize(samples);
        mergeSamples(allSamples[name], samples);
    }
    perRep.push(repSamples);
    log(`rep ${rep + 1}/${reps}: ` + caseNames.map(name => {
        const summary = repSamples[name];
        return `${name} p50=${summary.p50Ms.toFixed(2)}ms parses/jump=${summary.parsesPerJump.toFixed(2)}`;
    }).join(' | '));
}

const overall = Object.fromEntries(
    caseNames.map(name => [name, summarize(allSamples[name])])
);

const result = {
    mode: withIndex ? 'index' : 'no-index',
    iterations,
    reps,
    workspace: {
        files: workspaceFiles.length,
        services: serviceCount,
        chains: chainCount,
        totalLines
    },
    cases: overall,
    reps_detail: perRep,
    generatedAt: new Date().toISOString()
};

if (!jsonOnly) {
    log('\nCase summary (all reps):');
    for (const name of caseNames) {
        const summary = overall[name];
        log(
            `  ${name.padEnd(8)} p50=${summary.p50Ms.toFixed(2)}ms p90=${summary.p90Ms.toFixed(2)}ms ` +
            `parses/jump=${summary.parsesPerJump.toFixed(2)} ` +
            `constructions/jump=${summary.constructionsPerJump.toFixed(2)} ` +
            `stats/jump=${summary.statsPerJump.toFixed(2)} ` +
            `reads/jump=${summary.readsPerJump.toFixed(2)} found=${summary.found}`
        );
    }
}

// One machine-readable JSON line, always last on stdout.
process.stdout.write(JSON.stringify(result) + '\n');

if (!keepWorkspace) {
    fs.rmSync(root, {recursive: true, force: true});
}
}

main().catch(error => {
    console.error('Benchmark failed:', error);
    process.exit(1);
});
