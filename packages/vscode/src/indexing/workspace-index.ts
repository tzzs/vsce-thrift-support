import * as fs from 'fs';
import * as vscode from 'vscode';
import * as path from 'path';
import {collectTopLevelTypes, config, isThriftInclude, nodes, resolveIncludeFromBases, safeResolveIncludePath, ThriftParser} from '@tanzz/thrift-core';
import {createLocation, toVscodeRange} from '../utils/vscode-utils';
import {EditorFile, indexEditorFile} from './editor-index';
import {IndexedThriftSymbol, SymbolIndex} from './symbol-index';

export interface WorkspaceIndexDeps {
    findFiles?: () => Thenable<vscode.Uri[]> | Promise<vscode.Uri[]>;
    readFile?: (uri: vscode.Uri) => Thenable<string> | Promise<string>;
    createWatcher?: (invalidate: (uri?: vscode.Uri) => void, update: (uri: vscode.Uri) => void) => vscode.Disposable;
    workspaceFolders?: vscode.Uri[];
    isTrusted?: () => boolean;
    /** 判定候选 include 路径是否存在的同步检查（测试可注入，默认查真实文件系统） */
    fileExists?: (candidate: string) => boolean;
}

interface IndexedInclude {
    path: string;
    uri: vscode.Uri;
    /** include 语句整行的范围（用于命名空间跳转）。 */
    range: vscode.Range;
    /** 引号内路径的范围（用于 F12 命中判断）。 */
    pathRange: vscode.Range;
    /** 建索引时 include 所在行的文本，用于识别未保存的编辑。 */
    lineText: string;
}

interface IndexedFile {
    uri: vscode.Uri;
    text: string;
    includes: IndexedInclude[];
    namespaces: Set<string>;
    symbols: IndexedThriftSymbol[];
    editor: EditorFile;
}

export class WorkspaceIndex implements vscode.Disposable {
    /** 索引构建时并发的文件读取数量（解析仍在主线程串行执行）。 */
    private static readonly INDEX_BATCH_SIZE = 16;

    private readonly symbols = new SymbolIndex();
    private readonly files = new Map<string, IndexedFile>();
    private readonly disposables: vscode.Disposable[] = [];
    /** 本次刷新已知的工作区文件路径，用于免 stat 解析相对 include。 */
    private knownPaths: Set<string> | undefined;

    private readonly changes = new vscode.EventEmitter<void>();
    public readonly onDidChange = this.changes.event;
    private readonly reads = new Map<string, Promise<string>>();
    private refreshing?: Set<string>;
    private revision = 0;

    public get symbolVersion(): number {
        return this.revision;
    }

    /** Overlay the unsaved active file without mutating the disk index. */
    public *editorFiles(current: EditorFile): Iterable<EditorFile> {
        yield current;
        if (!this.isWorkspaceTrusted()) {
            return;
        }
        const key = current.uri.toString();
        for (const [uri, file] of this.files) {
            if (key !== uri) {
                yield file.editor;
            }
        }
    }

    /** Use the resolved include path, even when two directories contain the same basename. */
    public *includedTypes(uri: vscode.Uri, ast: nodes.ThriftDocument, qualifier?: string): Iterable<{
        alias: string;
        symbol: IndexedThriftSymbol;
    }> {
        if (!this.isWorkspaceTrusted()) {
            return;
        }
        for (const node of ast.body) {
            if (!isThriftInclude(node)) {
                continue;
            }
            const alias = path.basename(node.path, '.thrift');
            if (qualifier !== undefined && qualifier !== alias) {
                continue;
            }
            const target = this.resolveIncludeUri(uri, node.path);
            const file = target && this.files.get(target.toString());
            if (file) {
                for (const symbol of file.symbols) {
                    if (symbol.kind !== nodes.ThriftNodeType.Const) {
                        yield {alias, symbol};
                    }
                }
            }
        }
    }

    constructor(private readonly deps: WorkspaceIndexDeps = {}) {
        if (deps.createWatcher) {
            this.disposables.push(deps.createWatcher(
                uri => {
                    this.invalidate(uri);
                    this.changes.fire();
                },
                uri => this.updateFile(uri)
            ));
        }
    }

    private updateFile(uri: vscode.Uri): void {
        const existing = this.files.has(uri.toString());
        this.invalidate(uri);
        if (!this.isWorkspaceTrusted() || uri.fsPath.split(path.sep).includes('node_modules') ||
            (!existing && this.files.size + this.reads.size >= config.search.workspaceFileLimit)) {
            return;
        }
        // Saves replace a single projection. A file can disappear between the
        // change notification and the read, in which case it remains removed.
        void this.getText(uri).catch(() => undefined).finally(() => this.changes.fire());
    }

    public async refresh(): Promise<void> {
        this.invalidate();
        if (!this.isWorkspaceTrusted()) {
            return;
        }
        const changed = new Set<string>();
        this.refreshing = changed;
        try {
            const files = await this.findFiles();
            if (this.refreshing !== changed) {
                return;
            }
            this.knownPaths = new Set(files.filter(uri => !changed.has(uri.toString())).map(uri => path.normalize(uri.fsPath)));
            for (let i = 0; i < files.length; i += WorkspaceIndex.INDEX_BATCH_SIZE) {
                const batch = files.slice(i, i + WorkspaceIndex.INDEX_BATCH_SIZE);
                const texts = await Promise.allSettled(batch.map(uri => this.readFile(uri)));
                if (this.refreshing !== changed) {
                    return;
                }
                // Preserve discovery order. Watcher updates win over slower initial reads.
                for (const [j, result] of texts.entries()) {
                    if (result.status === 'fulfilled' && !changed.has(batch[j].toString())) {
                        this.indexText(batch[j], result.value);
                    }
                }
            }
            this.changes.fire();
        } finally {
            if (this.refreshing === changed) {
                this.refreshing = undefined;
            }
        }
    }

    public findSymbolsByName(name: string): IndexedThriftSymbol[] {
        return this.symbols.findByName(name);
    }

    public findSymbolsByNameAndNamespace(name: string, namespace: string): IndexedThriftSymbol[] {
        return this.symbols.findByNameAndNamespace(name, namespace);
    }

    public getAllSymbols(): IndexedThriftSymbol[] {
        return this.symbols.getAll();
    }

    public getAllFiles(): vscode.Uri[] {
        return [...this.files.values()].map(file => file.uri);
    }

    public async getText(uri: vscode.Uri): Promise<string> {
        if (!this.isWorkspaceTrusted()) {
            throw new Error('Workspace index is disabled in Restricted Mode');
        }
        const key = uri.toString();
        const cached = this.files.get(key);
        if (cached !== undefined) {
            return cached.text;
        }
        const pending = this.reads.get(key);
        if (pending) {
            return pending;
        }
        // Coalesce concurrent include reads. Invalidation removes the promise,
        // so an old read cannot repopulate a deleted or newer file.
        const read = this.readFile(uri).then(text => {
            if (this.reads.get(key) !== read || !this.isWorkspaceTrusted()) {
                throw new Error('Workspace file changed during read');
            }
            this.indexText(uri, text);
            return text;
        }).finally(() => {
            if (this.reads.get(key) === read) {
                this.reads.delete(key);
            }
        });
        this.reads.set(key, read);
        return read;
    }

    public getIncludedUris(uri: vscode.Uri): vscode.Uri[] {
        return [...(this.files.get(uri.toString())?.includes ?? [])].map(include => include.uri);
    }

    public getIncludedUrisForText(uri: vscode.Uri, text: string, version?: number): vscode.Uri[] {
        if (!this.isWorkspaceTrusted()) {
            return [];
        }
        // Share the document AST cache: include extraction and diagnostics/definition
        // parse the same text, so a separate "#includes" key only forces a reparse.
        const ast = version === undefined
            ? ThriftParser.parseContentWithCache(uri.toString(), text)
            : ThriftParser.parseWithCacheByVersion(uri.toString(), text, version);
        return this.collectIncludes(uri, ast, text).map(include => include.uri);
    }

    /**
     * 判断光标是否落在已索引的 include 路径上，并直接返回目标位置。
     * 索引在构建时已经解析过路径，因此热路径无需再 stat。调用方传入当前行
     * 文本用于识别未保存的编辑：行文本不一致时返回 undefined，让调用方回退
     * 到读取 live buffer 的解析路径，避免跳到编辑前的旧 include。
     * @param uri 当前文件
     * @param position 光标位置
     * @param lineText 当前光标所在行的文本（可选）
     * @returns include 目标位置；未命中返回 undefined
     */
    public findIncludeAt(
        uri: vscode.Uri,
        position: vscode.Position,
        lineText?: string
    ): vscode.Location | undefined {
        const file = this.files.get(uri.toString());
        if (file === undefined) {
            return undefined;
        }
        for (const include of file.includes) {
            if (lineText !== undefined && include.lineText !== lineText) {
                continue;
            }
            if (!this.fileExists(include.uri.fsPath)) {
                continue;
            }
            if (position.line === include.pathRange.start.line &&
                position.character >= include.pathRange.start.character &&
                position.character <= include.pathRange.end.character) {
                return createLocation(include.uri, new vscode.Range(0, 0, 0, 0));
            }
        }
        return undefined;
    }

    public findIncludeForNamespace(uri: vscode.Uri, namespace: string): vscode.Location | undefined {
        const file = this.files.get(uri.toString());
        if (file === undefined) {
            return undefined;
        }
        for (const include of file.includes) {
            if (path.basename(include.path, '.thrift') === namespace) {
                return createLocation(uri, include.range);
            }
            const includedFile = this.files.get(include.uri.toString());
            if (includedFile?.namespaces.has(namespace) === true) {
                return createLocation(uri, include.range);
            }
        }
        return undefined;
    }

    public invalidate(uri?: vscode.Uri): void {
        if (uri === undefined) {
            this.refreshing = undefined;
            this.reads.clear();
            this.files.clear();
            this.symbols.clear();
            this.revision++;
            this.knownPaths = undefined;
            return;
        }
        const key = uri.toString();
        this.refreshing?.add(key);
        this.reads.delete(key);
        const removed = this.files.delete(key);
        if (removed) {
            this.revision++;
            // Drop only this file's contributions. Re-parsing every indexed file
            // on each save turned one edit into an O(workspace) operation.
            this.symbols.removeByUri(key);
        }
        this.refreshKnownPath(uri);
    }

    /**
     * 文件增删后同步已知路径集合，避免 include 探测继续把已删除文件当成存在。
     * @param uri 发生变化的文件
     */
    private refreshKnownPath(uri: vscode.Uri): void {
        if (this.knownPaths === undefined) {
            return;
        }
        const normalized = path.normalize(uri.fsPath);
        if (fs.existsSync(uri.fsPath)) {
            this.knownPaths.add(normalized);
        } else {
            this.knownPaths.delete(normalized);
        }
    }

    public dispose(): void {
        for (const disposable of this.disposables) {
            disposable.dispose();
        }
        this.disposables.length = 0;
        this.changes.dispose();
        this.invalidate();
    }

    private async findFiles(): Promise<vscode.Uri[]> {
        if (this.deps.findFiles) {
            return this.deps.findFiles();
        }
        return vscode.workspace.findFiles(
            config.filePatterns.thrift,
            config.filePatterns.excludeNodeModules,
            config.search.workspaceFileLimit
        );
    }

    private async readFile(uri: vscode.Uri): Promise<string> {
        if (this.deps.readFile) {
            return this.deps.readFile(uri);
        }
        const content = await vscode.workspace.fs.readFile(uri);
        return new TextDecoder('utf-8').decode(content);
    }

    private indexText(uri: vscode.Uri, text: string): IndexedFile {
        const key = uri.toString();
        // Indexing does not need the content-hash cache: hashing every file on
        // activation is pure overhead and the AST is only used for extraction.
        const ast = new ThriftParser(text).parse();
        const namespaces = this.collectNamespaces(ast);
        const symbols: IndexedThriftSymbol[] = [];
        for (const node of collectTopLevelTypes(ast)) {
            if (typeof node.name !== 'string' || node.name.length === 0) {
                continue;
            }
            const symbol = this.toIndexedSymbol(uri, node, namespaces);
            symbols.push(symbol);
        }
        const indexedFile: IndexedFile = {
            uri,
            text,
            includes: this.collectIncludes(uri, ast, text),
            namespaces,
            symbols,
            editor: indexEditorFile(uri, ast)
        };
        if (this.files.has(key)) {
            this.symbols.removeByUri(key);
        }
        for (const symbol of symbols) {
            this.symbols.add(symbol);
        }
        this.files.set(key, indexedFile);
        this.revision++;
        return indexedFile;
    }

    private collectIncludes(uri: vscode.Uri, ast: nodes.ThriftDocument, text: string): IndexedInclude[] {
        const includes: IndexedInclude[] = [];
        let lines: string[] | undefined;
        for (const node of ast.body) {
            if (!isThriftInclude(node)) {
                continue;
            }
            const includeUri = this.resolveIncludeUri(uri, node.path);
            if (includeUri === undefined) {
                continue;
            }
            lines ??= text.split(/\r?\n/);
            includes.push({
                path: node.path,
                uri: includeUri,
                range: toVscodeRange(node.range),
                pathRange: this.pathRangeFor(lines, node.range.start.line, node.path),
                lineText: lines[node.range.start.line] ?? ''
            });
        }
        return includes;
    }

    private pathRangeFor(lines: string[], line: number, includePath: string): vscode.Range {
        const lineText = lines[line] ?? '';
        const pathIndex = lineText.indexOf(includePath);
        if (pathIndex === -1) {
            return new vscode.Range(line, 0, line, lineText.length);
        }
        const quoteIndex = Math.max(0, pathIndex - 1);
        return new vscode.Range(line, quoteIndex, line, pathIndex + includePath.length + 1);
    }

    private collectNamespaces(ast: nodes.ThriftDocument): Set<string> {
        const namespaces = new Set<string>();
        for (const node of ast.body) {
            if (node.type === nodes.ThriftNodeType.Namespace && node.namespace.length > 0) {
                namespaces.add(node.namespace);
            }
        }
        return namespaces;
    }

    private resolveIncludeUri(sourceUri: vscode.Uri, includePath: string): vscode.Uri | undefined {
        const sourceDir = path.dirname(sourceUri.fsPath);
        const boundaryDir = this.getBoundaryDir(sourceUri) ?? sourceDir;
        // 先按文件目录、再按项目根目录解析，兼容以项目根为基准书写的 include（issue #88）。
        // 索引只需一个权威路径，因此优先取真实存在的候选，全都不存在时回退到首个安全候选。
        const bases = boundaryDir === sourceDir ? [sourceDir] : [sourceDir, boundaryDir];
        const resolved = resolveIncludeFromBases(includePath, bases, boundaryDir, candidate => this.fileExists(candidate))
            ?? safeResolveIncludePath(includePath, sourceDir, boundaryDir);
        if (resolved === undefined) {
            return undefined;
        }
        return vscode.Uri.file(resolved);
    }

    private fileExists(candidate: string): boolean {
        if (this.deps.fileExists) {
            return this.deps.fileExists(candidate);
        }
        if (this.knownPaths !== undefined && this.knownPaths.has(path.normalize(candidate))) {
            return true;
        }
        return fs.existsSync(candidate);
    }

    private getBoundaryDir(sourceUri: vscode.Uri): string | undefined {
        return this.getWorkspaceFolderUri(sourceUri)?.fsPath;
    }

    /**
     * 返回包含该文件的工作区根目录；多根工作区下取真正匹配的那个根。
     * @param sourceUri 目标文件
     * @returns 匹配的工作区根 URI
     */
    private getWorkspaceFolderUri(sourceUri: vscode.Uri): vscode.Uri | undefined {
        const folders = this.deps.workspaceFolders ??
            vscode.workspace.workspaceFolders?.map(folder => folder.uri) ??
            [];
        for (const folder of folders) {
            const relative = path.relative(folder.fsPath, sourceUri.fsPath);
            if (relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative))) {
                return folder;
            }
        }
        return undefined;
    }

    private toIndexedSymbol(
        uri: vscode.Uri,
        node: nodes.ThriftNode,
        namespaces: Set<string>
    ): IndexedThriftSymbol {
        const namespace = namespaces.values().next().value;
        return {
            name: node.name ?? '',
            kind: node.type,
            uri,
            range: toVscodeRange(node.range),
            nameRange: toVscodeRange(node.nameRange ?? node.range),
            namespace
        };
    }

    private isWorkspaceTrusted(): boolean {
        if (this.deps.isTrusted) {
            return this.deps.isTrusted();
        }
        return vscode.workspace.isTrusted !== false;
    }
}
