#!/usr/bin/env node
'use strict';

/**
 * End-to-end benchmark against a real Thrift corpus.
 *
 * Unlike tests/perf/definition-benchmark.js (synthetic, sub-millisecond jumps),
 * this harness drives the production code paths over a real workspace and
 * measures the costs a user actually waits on:
 *
 *   activation   WorkspaceIndex.refresh() over every .thrift file
 *   definition   F12 through local / include / cross-file / workspace paths
 *   diagnostics  scheduleAnalysis -> performAnalysis on every keystroke
 *   hover        hover on local, included and workspace-only symbols
 *   symbols      document symbols on the smallest and largest files
 *
 * Counters are reset per sample:
 *   parses      ThriftParser.prototype.parse calls
 *   hashCalls   crypto.createHash() calls (SHA-256 AST/include keys)
 *   hashBytes   bytes fed to createHash().update()
 *   stats       vscode.workspace.fs.stat calls
 *   reads       vscode.workspace.fs.readFile calls
 *   existsSync  fs.existsSync calls (include probing during indexing)
 *   getText     TextDocument.getText calls and characters copied
 *   lookups     DefinitionLookup.findDefinitionInDocument calls and chars scanned
 *
 * Usage:
 *   node tests/perf/real-workspace-benchmark.js
 *   node tests/perf/real-workspace-benchmark.js --workspace ~/workspaces/thrift
 *   node tests/perf/real-workspace-benchmark.js --json --json-out tests/perf/baseline-real-workspace.json
 *   node tests/perf/real-workspace-benchmark.js --iterations 10 --reps 3
 */

const {performance} = require('perf_hooks');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');

const counters = {
    parses: 0,
    constructions: 0,
    hashCalls: 0,
    hashBytes: 0,
    stats: 0,
    reads: 0,
    existsSync: 0,
    getTextCalls: 0,
    getTextChars: 0,
    lookupCalls: 0,
    lookupChars: 0
};

function resetCounters() {
    for (const key of Object.keys(counters)) {
        counters[key] = 0;
    }
}

function snapshotCounters() {
    return {...counters};
}

// --- instrumentation (must run before providers load) --------------------
const originalCreateHash = crypto.createHash;
crypto.createHash = function instrumentedCreateHash(algorithm, options) {
    counters.hashCalls += 1;
    const hash = originalCreateHash.call(crypto, algorithm, options);
    const originalUpdate = hash.update;
    hash.update = function instrumentedUpdate(data, ...rest) {
        if (typeof data === 'string') {
            counters.hashBytes += Buffer.byteLength(data);
        } else if (data && typeof data.length === 'number') {
            counters.hashBytes += data.length;
        }
        return originalUpdate.call(hash, data, ...rest);
    };
    return hash;
};

const originalExistsSync = fs.existsSync;
fs.existsSync = function instrumentedExistsSync(target, ...rest) {
    counters.existsSync += 1;
    return originalExistsSync.call(fs, target, ...rest);
};

require('../require-hook.js');
const {createVscodeMock, installVscodeMock} = require('../mock_vscode.js');
const vscode = createVscodeMock({});
installVscodeMock(vscode);

const parserModule = require('@tanzz/thrift-core/ast/parser');
const OriginalThriftParser = parserModule.ThriftParser;
const originalParse = OriginalThriftParser.prototype.parse;
OriginalThriftParser.prototype.parse = function instrumentedParse(...args) {
    counters.parses += 1;
    return originalParse.apply(this, args);
};
parserModule.ThriftParser = new Proxy(OriginalThriftParser, {
    construct(target, args) {
        counters.constructions += 1;
        return Reflect.construct(target, args);
    }
});

const {config} = require('@tanzz/thrift-core');
const {clearAstCacheForDocument} = require('@tanzz/thrift-core/ast/cache');
const {CacheManager, ErrorHandler} = require('@tanzz/thrift-core');
const {WorkspaceIndex} = require('../../out/indexing/workspace-index.js');
const {ThriftDefinitionProvider} = require('../../out/definition-provider.js');
const {ThriftHoverProvider} = require('../../out/hover-provider.js');
const {ThriftDocumentSymbolProvider} = require('../../out/document-symbol-provider.js');
const {DefinitionLookup} = require('../../out/definition/lookup.js');
const {DiagnosticManager} = require('../../out/diagnostics/manager.js');
const {ThriftFileWatcher} = require('../../out/utils/file-watcher.js');

// Count how much text the definition lookup walks per jump (cache key hashing
// plus any AST traversal). This exposes repeated full-text work on the hot path.
const originalFindDefinitionInDocument = DefinitionLookup.prototype.findDefinitionInDocument;
DefinitionLookup.prototype.findDefinitionInDocument = function instrumentedFind(...args) {
    counters.lookupCalls += 1;
    if (typeof args[1] === 'string') {
        counters.lookupChars += args[1].length;
    }
    return originalFindDefinitionInDocument.apply(this, args);
};

// --- args ----------------------------------------------------------------
function parseArg(flag, fallback) {
    const idx = process.argv.indexOf(flag);
    if (idx === -1 || idx === process.argv.length - 1) {
        return fallback;
    }
    const value = Number(process.argv[idx + 1]);
    return Number.isFinite(value) ? value : fallback;
}

function parseStringArg(flag, fallback) {
    const idx = process.argv.indexOf(flag);
    if (idx === -1 || idx === process.argv.length - 1) {
        return fallback;
    }
    return process.argv[idx + 1];
}

function hasFlag(flag) {
    return process.argv.includes(flag);
}

const iterations = Math.max(1, parseArg('--iterations', 10));
const reps = Math.max(1, parseArg('--reps', 2));
const workspaceRoot = path.resolve(parseStringArg('--workspace', path.join(os.homedir(), 'workspaces', 'thrift')));
const jsonOnly = hasFlag('--json');
const jsonOut = parseStringArg('--json-out', '');
const maxFiles = Math.max(1, parseArg('--max-files', 1000));

function log(message) {
    if (!jsonOnly) {
        console.log(message);
    }
}

// --- corpus discovery ----------------------------------------------------
const SKIP_DIRS = new Set(['.git', 'node_modules', '.build', 'dist', 'out', 'coverage']);

function discoverThriftFiles(root) {
    const files = [];
    const walk = (dir) => {
        let entries;
        try {
            entries = fs.readdirSync(dir, {withFileTypes: true});
        } catch {
            return;
        }
        for (const entry of entries) {
            if (files.length >= maxFiles) {
                return;
            }
            const absolute = path.join(dir, entry.name);
            if (entry.isDirectory()) {
                if (!SKIP_DIRS.has(entry.name)) {
                    walk(absolute);
                }
            } else if (entry.isFile() && entry.name.endsWith('.thrift')) {
                files.push(absolute);
            }
        }
    };
    walk(root);
    return files.sort();
}

const corpusFiles = discoverThriftFiles(workspaceRoot);
if (corpusFiles.length === 0) {
    console.error(`No .thrift files found under ${workspaceRoot}`);
    process.exit(1);
}

const corpus = corpusFiles.map(absolute => {
    const text = fs.readFileSync(absolute, 'utf8');
    const lines = text.split('\n');
    return {
        absolute,
        uri: vscode.Uri.file(absolute),
        rel: path.relative(workspaceRoot, absolute),
        text,
        lines,
        lineCount: lines.length
    };
});
const corpusByUri = new Map(corpus.map(file => [file.uri.toString(), file]));
const corpusUris = corpus.map(file => file.uri);
const totalLines = corpus.reduce((sum, file) => sum + file.lineCount, 0);

// --- vscode workspace mock (production providers use these) --------------
const rootUri = vscode.Uri.file(workspaceRoot);
vscode.workspace.workspaceFolders = [{uri: rootUri, name: 'corpus', index: 0}];
vscode.workspace.isTrusted = true;
vscode.workspace.textDocuments = [];
vscode.workspace.findFiles = async () => corpusUris.slice(0, maxFiles);
vscode.workspace.fs.stat = async uri => {
    counters.stats += 1;
    return fs.promises.stat(uri.fsPath);
};
vscode.workspace.fs.readFile = async uri => {
    counters.reads += 1;
    return fs.promises.readFile(uri.fsPath);
};

// The AST module keeps process-wide caches; clear them so "cold" means cold.
function clearAllAstCaches() {
    clearAstCacheForDocument('file://');
    const internal = OriginalThriftParser.astByUri;
    if (internal && typeof internal.clear === 'function') {
        internal.clear();
    }
}

function makeDocument(file, text, version) {
    const doc = vscode.createTextDocument(text, file.uri);
    doc.languageId = 'thrift';
    doc.version = version;
    doc.lineCount = text.split('\n').length;
    const originalGetText = doc.getText;
    doc.getText = function instrumentedGetText(range) {
        counters.getTextCalls += 1;
        const value = originalGetText.call(doc, range);
        if (typeof value === 'string') {
            counters.getTextChars += value.length;
        }
        return value;
    };
    return doc;
}

function positionAt(text, line, character) {
    void text;
    return new vscode.Position(line, character);
}

function escapeRegExp(value) {
    return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function findReference(text, name, excludeLine) {
    const pattern = new RegExp(`\\b${escapeRegExp(name)}\\b`);
    const lines = text.split('\n');
    for (let i = 0; i < lines.length; i += 1) {
        if (i === excludeLine) {
            continue;
        }
        const line = lines[i];
        if (/^\s*(include|namespace)\b/.test(line) || /^\s*(\/\/|#|\*|\/\*)/.test(line)) {
            continue;
        }
        const match = pattern.exec(line);
        if (match) {
            return {line: i, character: match.index + 1};
        }
    }
    return undefined;
}

function findSymbolPosition(file, name) {
    const pattern = new RegExp(`\\b${escapeRegExp(name)}\\b`);
    for (let i = 0; i < file.lines.length; i += 1) {
        const line = file.lines[i];
        if (/^\s*(\/\/|#|\*|\/\*)/.test(line)) {
            continue;
        }
        const match = pattern.exec(line);
        if (match) {
            return {line: i, character: match.index + 1};
        }
    }
    return {line: 0, character: 0};
}

function percentile(sorted, fraction) {
    const index = Math.min(sorted.length - 1, Math.max(0, Math.floor(sorted.length * fraction)));
    return sorted[index];
}

function summarize(samples) {
    const durations = samples.map(sample => sample.ms).sort((a, b) => a - b);
    const count = samples.length;
    const total = key => samples.reduce((sum, sample) => sum + (sample[key] ?? 0), 0);
    return {
        samples: count,
        p50Ms: percentile(durations, 0.5),
        p90Ms: percentile(durations, 0.9),
        minMs: durations[0],
        maxMs: durations[durations.length - 1],
        parses: total('parses') / count,
        hashCalls: total('hashCalls') / count,
        hashBytes: total('hashBytes') / count,
        stats: total('stats') / count,
        reads: total('reads') / count,
        existsSync: total('existsSync') / count,
        getTextCalls: total('getTextCalls') / count,
        getTextChars: total('getTextChars') / count,
        lookupCalls: total('lookupCalls') / count,
        lookupChars: total('lookupChars') / count
    };
}

function mergeSamples(target, samples) {
    target.push(...samples);
}

async function runtimeSample(fn) {
    resetCounters();
    const start = performance.now();
    const value = await fn();
    const ms = performance.now() - start;
    return {ms, ...snapshotCounters(), value};
}

async function syncSample(fn) {
    resetCounters();
    const start = performance.now();
    const value = fn();
    const ms = performance.now() - start;
    return {ms, ...snapshotCounters(), value};
}

// --- activation ----------------------------------------------------------
async function measureActivation() {
    clearAllAstCaches();
    resetCounters();
    const index = new WorkspaceIndex();
    const start = performance.now();
    await index.refresh();
    const ms = performance.now() - start;
    const result = {
        ms,
        ...snapshotCounters(),
        files: index.getAllFiles().length,
        symbols: index.getAllSymbols().length
    };
    index.dispose();
    return result;
}

// --- case selection (uses the real index) --------------------------------
function selectCases(index) {
    const symbols = index.getAllSymbols();
    const symbolsByUri = new Map();
    for (const symbol of symbols) {
        const key = symbol.uri.toString();
        const list = symbolsByUri.get(key) ?? [];
        list.push(symbol);
        symbolsByUri.set(key, list);
    }

    const includesFor = uri => {
        try {
            return index.getIncludedUris(uri);
        } catch {
            return [];
        }
    };

    // include: first include statement in the corpus.
    let includeCase;
    for (const file of corpus) {
        for (let i = 0; i < file.lines.length; i += 1) {
            const match = /^\s*include\s+["']([^"']+)["']/.exec(file.lines[i]);
            if (match) {
                includeCase = {
                    file,
                    position: positionAt(file.text, i, match.index + match[0].indexOf(match[1]) + 1),
                    needle: match[1]
                };
                break;
            }
        }
        if (includeCase) {
            break;
        }
    }

    // local: a top-level type referenced again in the same file.
    let localCase;
    for (const file of corpus) {
        for (const symbol of symbolsByUri.get(file.uri.toString()) ?? []) {
            const ref = findReference(file.text, symbol.name, symbol.nameRange.start.line);
            if (ref) {
                localCase = {file, name: symbol.name, position: positionAt(file.text, ref.line, ref.character)};
                break;
            }
        }
        if (localCase) {
            break;
        }
    }

    // cross: a type from an included file, referenced in the including file.
    let crossCase;
    for (const file of corpus) {
        if (crossCase) {
            break;
        }
        for (const includedUri of includesFor(file.uri)) {
            const includedFile = corpusByUri.get(includedUri.toString());
            if (!includedFile) {
                continue;
            }
            for (const symbol of symbolsByUri.get(includedUri.toString()) ?? []) {
                const ref = findReference(file.text, symbol.name, -1);
                if (ref) {
                    crossCase = {
                        file,
                        includedRel: includedFile.rel,
                        name: symbol.name,
                        position: positionAt(file.text, ref.line, ref.character)
                    };
                    break;
                }
            }
            if (crossCase) {
                break;
            }
        }
    }

    // workspace: inject a reference to a type that is defined in a far file and
    // not included by the current document. This is the path that, without an
    // index, falls back to reading and parsing every file in the workspace.
    let workspaceCase;
    const injectionHost = localCase?.file ?? corpus.find(file => file.lineCount > 20) ?? corpus[0];
    const hostIncludes = new Set(includesFor(injectionHost.uri).map(uri => uri.toString()));
    const hostSymbols = new Set((symbolsByUri.get(injectionHost.uri.toString()) ?? []).map(symbol => symbol.name));
    for (const symbol of symbols) {
        if (symbol.uri.toString() === injectionHost.uri.toString()) {
            continue;
        }
        if (hostIncludes.has(symbol.uri.toString()) || hostSymbols.has(symbol.name)) {
            continue;
        }
        if (corpusByUri.get(symbol.uri.toString()) === undefined) {
            continue;
        }
        const structLine = injectionHost.lines.findIndex(line => /\b(struct|union|exception)\b[^{]*\{/.test(line));
        if (structLine === -1) {
            continue;
        }
        const injectedLine = `    9999: ${symbol.name} bench_workspace_ref`;
        const injectedLines = [...injectionHost.lines];
        injectedLines.splice(structLine + 1, 0, injectedLine);
        const injectedText = injectedLines.join('\n');
        workspaceCase = {
            file: injectionHost,
            text: injectedText,
            name: symbol.name,
            targetRel: corpusByUri.get(symbol.uri.toString()).rel,
            position: positionAt(injectedText, structLine + 1, injectedLine.indexOf(symbol.name) + 1)
        };
        break;
    }

    // hover/structure cases: smallest and largest files with a top-level type.
    const filesWithSymbols = corpus
        .filter(file => (symbolsByUri.get(file.uri.toString()) ?? []).length > 0)
        .sort((a, b) => a.lineCount - b.lineCount);
    const smallest = filesWithSymbols[0] ?? corpus[0];
    const largest = filesWithSymbols[filesWithSymbols.length - 1] ?? corpus[corpus.length - 1];
    const symbolIn = file => (symbolsByUri.get(file.uri.toString()) ?? [])[0];

    const smallSymbol = symbolIn(smallest);
    const largeSymbol = symbolIn(largest);

    // diagnostics: a file with includes and enough structure to be realistic.
    // Prefer a realistic, mid-sized file that actually has includes; a 20-line
    // fixture would hide the include parsing and AST traversal cost.
    const includeFiles = corpus.filter(file => includesFor(file.uri).length > 0);
    const diagnosticsFile = includeFiles
        .filter(file => file.lineCount >= 60)
        .sort((a, b) => b.lineCount - a.lineCount)[0]
        ?? includeFiles.sort((a, b) => a.lineCount - b.lineCount)[0]
        ?? corpus.filter(file => file.lineCount >= 20).sort((a, b) => b.lineCount - a.lineCount)[0]
        ?? corpus[0];
    const editableLine = (() => {
        const fieldLine = diagnosticsFile.lines.findIndex(line => /^\s*\d+\s*:/.test(line));
        if (fieldLine !== -1) {
            return fieldLine;
        }
        const nonEmpty = diagnosticsFile.lines.findIndex((line, index) => index > 3 && line.trim().length > 0);
        return nonEmpty === -1 ? 0 : nonEmpty;
    })();

    return {
        include: includeCase,
        local: localCase,
        cross: crossCase,
        workspace: workspaceCase,
        hoverSmall: smallSymbol ? {file: smallest, name: smallSymbol.name, position: findSymbolPosition(smallest, smallSymbol.name)} : undefined,
        hoverLarge: largeSymbol ? {file: largest, name: largeSymbol.name, position: findSymbolPosition(largest, largeSymbol.name)} : undefined,
        documentSymbolSmall: smallest,
        documentSymbolLarge: largest,
        diagnostics: {file: diagnosticsFile, line: editableLine}
    };
}

// --- measurement runners -------------------------------------------------
async function runDefinitionCase(label, makeProvider, caseInfo) {
    const coldSamples = [];
    for (let i = 0; i < iterations; i += 1) {
        clearAllAstCaches();
        const provider = makeProvider();
        // Distinct version per cold iteration defeats the module-level include
        // path cache, matching a genuinely cold jump.
        const doc = makeDocument(caseInfo.file, caseInfo.text ?? caseInfo.file.text, 1000 + i);
        vscode.workspace.textDocuments = [doc];
        coldSamples.push(await runtimeSample(async () => {
            const result = await provider.provideDefinition(doc, caseInfo.position, {isCancellationRequested: false});
            return result !== undefined && result !== null;
        }));
    }

    const warmProvider = makeProvider();
    const warmDoc = makeDocument(caseInfo.file, caseInfo.text ?? caseInfo.file.text, 1);
    vscode.workspace.textDocuments = [warmDoc];
    await runtimeSample(async () => warmProvider.provideDefinition(warmDoc, caseInfo.position, {isCancellationRequested: false}));
    const warmSamples = [];
    for (let i = 0; i < iterations; i += 1) {
        warmSamples.push(await runtimeSample(async () => {
            const result = await warmProvider.provideDefinition(warmDoc, caseInfo.position, {isCancellationRequested: false});
            return result !== undefined && result !== null;
        }));
    }

    return {
        cold: {...summarize(coldSamples), found: coldSamples.every(sample => sample.value === true)},
        warm: {...summarize(warmSamples), found: warmSamples.every(sample => sample.value === true)}
    };
}

async function runHoverCase(label, caseInfo, workspaceIndex) {
    const deps = () => ({
        cacheManager: new CacheManager(),
        errorHandler: new ErrorHandler(),
        workspaceIndex
    });

    const coldSamples = [];
    for (let i = 0; i < iterations; i += 1) {
        clearAllAstCaches();
        const provider = new ThriftHoverProvider(deps());
        const doc = makeDocument(caseInfo.file, caseInfo.text ?? caseInfo.file.text, 1000 + i);
        vscode.workspace.textDocuments = [doc];
        coldSamples.push(await runtimeSample(async () => {
            const result = await provider.provideHover(doc, caseInfo.position, {isCancellationRequested: false});
            return result !== undefined;
        }));
    }

    const provider = new ThriftHoverProvider(deps());
    const doc = makeDocument(caseInfo.file, caseInfo.text ?? caseInfo.file.text, 1);
    vscode.workspace.textDocuments = [doc];
    await runtimeSample(async () => provider.provideHover(doc, caseInfo.position, {isCancellationRequested: false}));
    const warmSamples = [];
    for (let i = 0; i < iterations; i += 1) {
        warmSamples.push(await runtimeSample(async () => {
            const result = await provider.provideHover(doc, caseInfo.position, {isCancellationRequested: false});
            return result !== undefined;
        }));
    }

    return {
        cold: {...summarize(coldSamples), returned: coldSamples.filter(sample => sample.value === true).length / coldSamples.length},
        warm: {...summarize(warmSamples), returned: warmSamples.filter(sample => sample.value === true).length / warmSamples.length}
    };
}

async function runDocumentSymbolCase(file) {
    const createProvider = () => new ThriftDocumentSymbolProvider({
        cacheManager: new CacheManager(),
        errorHandler: new ErrorHandler(),
        fileWatcher: new ThriftFileWatcher()
    });

    const coldSamples = [];
    for (let i = 0; i < iterations; i += 1) {
        const provider = createProvider();
        const doc = makeDocument(file, file.text, 1000 + i);
        coldSamples.push(await syncSample(() => provider.provideDocumentSymbols(doc, {isCancellationRequested: false})));
    }

    const provider = createProvider();
    const doc = makeDocument(file, file.text, 1);
    provider.provideDocumentSymbols(doc, {isCancellationRequested: false});
    const warmSamples = [];
    for (let i = 0; i < iterations; i += 1) {
        warmSamples.push(await syncSample(() => provider.provideDocumentSymbols(doc, {isCancellationRequested: false})));
    }

    return {
        cold: {...summarize(coldSamples), symbols: coldSamples[0]?.value?.length ?? 0},
        warm: {...summarize(warmSamples), symbols: warmSamples[0]?.value?.length ?? 0}
    };
}

async function runDiagnosticsCase(caseInfo, workspaceIndex) {
    // Disable debounce/throttle so the sample is analysis cost, not wait time.
    config.diagnostics.analysisDelayMs = 0;
    config.diagnostics.minAnalysisIntervalMs = 0;
    config.incremental.analysisEnabled = true;

    const manager = new DiagnosticManager(new ErrorHandler(), undefined, workspaceIndex);
    const baseText = caseInfo.file.text;
    const line = caseInfo.line;

    function makeEditedDoc(version) {
        const lines = [...baseText.split('\n')];
        lines[line] = lines[line].endsWith(' ') ? lines[line].slice(0, -1) : `${lines[line]} `;
        return makeDocument(caseInfo.file, lines.join('\n'), version);
    }

    async function waitForIdle(timeoutMs = 10000) {
        const deadline = Date.now() + timeoutMs;
        while (Date.now() < deadline) {
            await new Promise(resolve => setTimeout(resolve, 0));
            const info = manager.getSchedulerInfo();
            if (info.processing === 0 && info.queued === 0) {
                return;
            }
        }
        throw new Error('diagnostics analysis did not become idle');
    }

    // Warm the include-type and full-AST caches.
    const warmupDoc = makeEditedDoc(1);
    vscode.workspace.textDocuments = [warmupDoc];
    manager.scheduleAnalysis(warmupDoc, true, false, 'benchmark-warmup');
    await waitForIdle();

    const fullSamples = [];
    for (let i = 0; i < iterations; i += 1) {
        const doc = makeEditedDoc(100 + i);
        vscode.workspace.textDocuments = [doc];
        resetCounters();
        const start = performance.now();
        manager.scheduleAnalysis(doc, true, false, 'benchmark-full');
        await waitForIdle();
        fullSamples.push({ms: performance.now() - start, ...snapshotCounters()});
    }

    // Re-warm with a full analysis before measuring the incremental path.
    const incrementalWarmup = makeEditedDoc(500);
    vscode.workspace.textDocuments = [incrementalWarmup];
    manager.scheduleAnalysis(incrementalWarmup, true, false, 'benchmark-warmup-incremental');
    await waitForIdle();

    const incrementalSamples = [];
    for (let i = 0; i < iterations; i += 1) {
        const doc = makeEditedDoc(600 + i);
        vscode.workspace.textDocuments = [doc];
        const range = {startLine: line, endLine: line};
        resetCounters();
        const start = performance.now();
        manager.scheduleAnalysis(doc, true, false, 'benchmark-incremental', 1, false, range, false, [range]);
        await waitForIdle();
        incrementalSamples.push({ms: performance.now() - start, ...snapshotCounters()});
    }

    manager.dispose();

    return {
        file: caseInfo.file.rel,
        line,
        full: summarize(fullSamples),
        incremental: summarize(incrementalSamples)
    };
}

// --- main ----------------------------------------------------------------
async function main() {
    log(`Corpus: ${workspaceRoot}`);
    log(`Files: ${corpus.length}, lines: ${totalLines}`);

    const activationSamples = [];
    for (let i = 0; i < reps; i += 1) {
        const sample = await measureActivation();
        activationSamples.push(sample);
        log(`activation rep ${i + 1}: ${sample.ms.toFixed(1)}ms files=${sample.files} symbols=${sample.symbols} ` +
            `parses=${sample.parses} hashes=${sample.hashCalls} read=${sample.reads} existsSync=${sample.existsSync}`);
    }

    // Build one index for the interactive cases.
    clearAllAstCaches();
    const workspaceIndex = new WorkspaceIndex();
    await workspaceIndex.refresh();
    const cases = selectCases(workspaceIndex);

    log(`Selected: include=${cases.include?.file.rel}:${cases.include?.needle} ` +
        `local=${cases.local?.file.rel}:${cases.local?.name} ` +
        `cross=${cases.cross?.file.rel}:${cases.cross?.name} ` +
        `workspace=${cases.workspace?.file.rel}:${cases.workspace?.name} (defined in ${cases.workspace?.targetRel})`);

    const definitionCases = {};
    if (cases.include) {
        definitionCases.include = await runDefinitionCase(
            'include',
            () => new ThriftDefinitionProvider({workspaceIndex}),
            cases.include
        );
    }
    if (cases.local) {
        definitionCases.local = await runDefinitionCase(
            'local',
            () => new ThriftDefinitionProvider({workspaceIndex}),
            cases.local
        );
    }
    if (cases.cross) {
        definitionCases.cross = await runDefinitionCase(
            'cross',
            () => new ThriftDefinitionProvider({workspaceIndex}),
            cases.cross
        );
    }
    if (cases.workspace) {
        definitionCases.workspaceIndex = await runDefinitionCase(
            'workspaceIndex',
            () => new ThriftDefinitionProvider({workspaceIndex}),
            cases.workspace
        );
        definitionCases.workspaceNoIndex = await runDefinitionCase(
            'workspaceNoIndex',
            () => new ThriftDefinitionProvider(),
            cases.workspace
        );
    }

    const hoverCases = {};
    if (cases.hoverSmall) {
        hoverCases.small = await runHoverCase('hoverSmall', cases.hoverSmall, workspaceIndex);
    }
    if (cases.hoverLarge) {
        hoverCases.large = await runHoverCase('hoverLarge', cases.hoverLarge, workspaceIndex);
    }
    if (cases.cross) {
        hoverCases.cross = await runHoverCase('hoverCross', cases.cross, workspaceIndex);
    }
    if (cases.workspace) {
        hoverCases.workspace = await runHoverCase('hoverWorkspace', cases.workspace, workspaceIndex);
    }

    const documentSymbolCases = {
        small: await runDocumentSymbolCase(cases.documentSymbolSmall),
        large: await runDocumentSymbolCase(cases.documentSymbolLarge)
    };

    const diagnostics = await runDiagnosticsCase(cases.diagnostics, workspaceIndex);

    // Every save fires the file watcher, which invalidates one file and rebuilds
    // the symbol index. With a naive rebuild this re-parses every indexed file.
    const invalidationTarget = cases.local?.file ?? corpus[0];
    const invalidateIndex = new WorkspaceIndex();
    await invalidateIndex.refresh();
    const invalidationSamples = [];
    for (let i = 0; i < iterations; i += 1) {
        resetCounters();
        const start = performance.now();
        invalidateIndex.invalidate(invalidationTarget.uri);
        const ms = performance.now() - start;
        invalidationSamples.push({ms, ...snapshotCounters()});
        // Restore the file outside the measurement window.
        await invalidateIndex.getText(invalidationTarget.uri);
    }
    invalidateIndex.dispose();

    const result = {
        mode: 'real-workspace',
        iterations,
        reps,
        corpus: {
            root: workspaceRoot,
            files: corpus.length,
            totalLines,
            filesWithIncludes: corpus.filter(file => /^\s*include\s+["']/m.test(file.text)).length
        },
        cases: {
            activation: summarize(activationSamples),
            definition: definitionCases,
            hover: hoverCases,
            documentSymbol: documentSymbolCases,
            indexInvalidate: summarize(invalidationSamples),
            diagnostics
        },
        generatedAt: new Date().toISOString()
    };

    workspaceIndex.dispose();

    if (!jsonOnly) {
        log('\nCase summary (p50 / p90, per sample):');
        const activation = result.cases.activation;
        log(`  activation                 p50=${activation.p50Ms.toFixed(1)}ms p90=${activation.p90Ms.toFixed(1)}ms ` +
            `parses=${activation.parses.toFixed(1)} hashes=${activation.hashCalls.toFixed(1)} ` +
            `read=${activation.reads.toFixed(1)} existsSync=${activation.existsSync.toFixed(1)}`);
        for (const [name, value] of Object.entries(definitionCases)) {
            for (const mode of ['cold', 'warm']) {
                const summary = value[mode];
                log(`  definition.${name.padEnd(16)} ${mode} p50=${summary.p50Ms.toFixed(2)}ms p90=${summary.p90Ms.toFixed(2)}ms ` +
                    `parses=${summary.parses.toFixed(2)} hashes=${summary.hashCalls.toFixed(2)} ` +
                    `stats=${summary.stats.toFixed(2)} reads=${summary.reads.toFixed(2)} ` +
                    `lookupChars=${summary.lookupChars.toFixed(0)} found=${summary.found}`);
            }
        }
        for (const [name, value] of Object.entries(hoverCases)) {
            for (const mode of ['cold', 'warm']) {
                const summary = value[mode];
                log(`  hover.${name.padEnd(21)} ${mode} p50=${summary.p50Ms.toFixed(2)}ms p90=${summary.p90Ms.toFixed(2)}ms ` +
                    `parses=${summary.parses.toFixed(2)} reads=${summary.reads.toFixed(2)} ` +
                    `lookupChars=${summary.lookupChars.toFixed(0)} returned=${summary.returned}`);
            }
        }
        for (const [name, value] of Object.entries(documentSymbolCases)) {
            for (const mode of ['cold', 'warm']) {
                const summary = value[mode];
                log(`  documentSymbol.${name.padEnd(11)} ${mode} p50=${summary.p50Ms.toFixed(2)}ms p90=${summary.p90Ms.toFixed(2)}ms ` +
                    `parses=${summary.parses.toFixed(2)} symbols=${summary.symbols}`);
            }
        }
        log(`  indexInvalidate            p50=${result.cases.indexInvalidate.p50Ms.toFixed(2)}ms p90=${result.cases.indexInvalidate.p90Ms.toFixed(2)}ms ` +
            `parses=${result.cases.indexInvalidate.parses.toFixed(2)} hashes=${result.cases.indexInvalidate.hashCalls.toFixed(2)} ` +
            `reads=${result.cases.indexInvalidate.reads.toFixed(2)}`);
        log(`  diagnostics.full           p50=${diagnostics.full.p50Ms.toFixed(2)}ms p90=${diagnostics.full.p90Ms.toFixed(2)}ms ` +
            `parses=${diagnostics.full.parses.toFixed(2)} hashes=${diagnostics.full.hashCalls.toFixed(2)} ` +
            `hashMB=${(diagnostics.full.hashBytes / 1024 / 1024).toFixed(2)}`);
        log(`  diagnostics.incremental    p50=${diagnostics.incremental.p50Ms.toFixed(2)}ms p90=${diagnostics.incremental.p90Ms.toFixed(2)}ms ` +
            `parses=${diagnostics.incremental.parses.toFixed(2)} hashes=${diagnostics.incremental.hashCalls.toFixed(2)} ` +
            `hashMB=${(diagnostics.incremental.hashBytes / 1024 / 1024).toFixed(2)}`);
    }

    const serialized = JSON.stringify(result, null, 2);
    if (jsonOut) {
        fs.mkdirSync(path.dirname(path.resolve(jsonOut)), {recursive: true});
        fs.writeFileSync(path.resolve(jsonOut), `${serialized}\n`);
        log(`\nWrote ${jsonOut}`);
    }
    // One machine-readable JSON line, always last on stdout.
    process.stdout.write(`${JSON.stringify(result)}\n`);
}

main().catch(error => {
    console.error('Benchmark failed:', error);
    process.exit(1);
});
