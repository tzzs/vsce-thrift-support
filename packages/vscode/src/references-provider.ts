import * as vscode from 'vscode';
import {ThriftFileWatcher} from './utils/file-watcher';
import {CacheManager, hashContent} from '@tanzz/thrift-core';
import {ErrorHandler} from '@tanzz/thrift-core';
import {readThriftFile} from './utils/file-reader';
import {config} from '@tanzz/thrift-core';
import {CoreDependencies} from './utils/dependencies';
import {AstCache} from './references/ast-cache';
import {ThriftFileList} from './references/file-list';
import {findReferencesInDocument} from './references/reference-search';
import {getSymbolType} from './references/symbol-type';
import {WorkspaceIndex} from './indexing/workspace-index';

/**
 * ThriftReferencesProvider：提供引用查找与跨文件扫描。
 */
export class ThriftReferencesProvider implements vscode.ReferenceProvider {
    private cacheGeneration = 0;
    private fileList: ThriftFileList;

    // 缓存管理器
    private cacheManager: CacheManager;
    private errorHandler: ErrorHandler;
    private readonly workspaceIndex: WorkspaceIndex | undefined;

    // AST缓存，用于存储已解析的AST以避免重复解析
    private astCache: AstCache;

    constructor(deps?: Partial<CoreDependencies>) {
        this.cacheManager = deps?.cacheManager ?? new CacheManager();
        this.errorHandler = deps?.errorHandler ?? new ErrorHandler();
        this.workspaceIndex = deps?.workspaceIndex;
        this.fileList = new ThriftFileList(config.references.fileListUpdateIntervalMs);
        this.astCache = new AstCache(config.references.astCacheTtlMs);

        // 注册缓存配置
        this.cacheManager.registerCache('references', {
            maxSize: config.cache.references.maxSize,
            ttl: config.cache.references.ttlMs
        });
    }

    /**
     * 查找指定符号的所有引用位置。
     */
    public async provideReferences(
        document: vscode.TextDocument,
        position: vscode.Position,
        context: vscode.ReferenceContext,
        token: vscode.CancellationToken
    ): Promise<vscode.Location[]> {

        // Check for cancellation immediately
        if (token.isCancellationRequested) {
            return [];
        }

        const references: vscode.Location[] = [];
        // 使用更精确的单词边界匹配
        const wordRange = document.getWordRangeAtPosition(position, /\b([A-Za-z_][A-Za-z0-9_]*)\b/);
        if (!wordRange) {
            return references;
        }

        const symbolName = document.getText(wordRange);
        const documentText = document.getText();
        const contentHash = hashContent(documentText);
        const ast = this.astCache.get(document, documentText, contentHash);
        const symbolType = getSymbolType(document, position, symbolName, {
            getCachedAst: () => ast
        });

        if (symbolType === null) {
            return references;
        }


        // Check for cancellation before proceeding with document processing
        if (token.isCancellationRequested) {
            return [];
        }

        // 创建缓存键
        const includeDeclaration = context?.includeDeclaration === true;
        const indexVersion = this.workspaceIndex?.symbolVersion ?? 0;
        const cacheKey = `${document.uri.toString()}:${symbolName}:${symbolType}:${includeDeclaration}:${contentHash}:${indexVersion}`;

        // 使用缓存管理器检查缓存
        const cacheName = 'references';
        const cachedReferences = this.cacheManager.get<vscode.Location[]>(cacheName, cacheKey);
        if (cachedReferences) {
            return cachedReferences;
        }

        // Search in current document
        const currentDocRefs = findReferencesInDocument(
            document.uri,
            documentText,
            symbolName,
            symbolType,
            includeDeclaration,
            {errorHandler: this.errorHandler, ast},
            token
        );
        references.push(...currentDocRefs);

        const generation = this.cacheGeneration;
        const thriftFiles = await this.getThriftFiles();

        for (const file of thriftFiles) {
            if (token.isCancellationRequested) {
                return [];
            }

            if (file.fsPath === document.uri.fsPath) {
                continue; // Skip current document, already processed
            }

            const text = await this.errorHandler.wrapAsync(
                () => this.readIndexedOrWorkspaceFile(file),
                {
                    component: 'ThriftReferencesProvider',
                    operation: 'readThriftFile',
                    filePath: file?.fsPath || 'unknown',
                    additionalInfo: {symbolName}
                },
                undefined
            );
            // Every match contains the literal identifier. The AST still
            // distinguishes declarations, comments and longer identifiers.
            if (text === undefined || !text.includes(symbolName)) {
                continue;
            }

            const refs = this.errorHandler.wrapSync(
                () => findReferencesInDocument(
                    file,
                    text,
                    symbolName,
                    symbolType,
                    includeDeclaration,
                    {errorHandler: this.errorHandler},
                    token
                ),
                {
                    component: 'ThriftReferencesProvider',
                    operation: 'findReferencesInFile',
                    filePath: file?.fsPath || 'unknown',
                    additionalInfo: {symbolName}
                },
                []
            );
            if (refs) { references.push(...refs); }
        }

        if (token.isCancellationRequested) {
            return [];
        }
        // A file watcher may invalidate the results while a read is in flight.
        if (this.cacheGeneration === generation && (this.workspaceIndex?.symbolVersion ?? 0) === indexVersion) {
            this.cacheManager.set(cacheName, cacheKey, [...references]);
        }
        return references;
    }

    /**
     * 清理引用缓存与文件列表缓存。
     */
    public clearCache(): void {
        this.clearReferenceCaches();
        this.fileList.clear();
    }

    public clearReferenceCaches(): void {
        this.cacheGeneration++;
        this.cacheManager.clear('references');
        this.astCache.clear();
    }

    public handleFileCreated(uri: vscode.Uri): void {
        this.fileList.handleFileCreated(uri);
        this.clearReferenceCaches();
    }

    public handleFileDeleted(uri: vscode.Uri): void {
        this.fileList.handleFileDeleted(uri);
        this.clearReferenceCaches();
        this.astCache.delete(uri.fsPath);
    }

    /**
     * 获取工作区 Thrift 文件列表（带节流缓存）。
     */
    private async getThriftFiles(): Promise<vscode.Uri[]> {
        if (this.workspaceIndex !== undefined) {
            return this.workspaceIndex.getAllFiles();
        }
        return this.fileList.getFiles();
    }

    private async readIndexedOrWorkspaceFile(uri: vscode.Uri): Promise<string | undefined> {
        if (this.workspaceIndex !== undefined) {
            return this.workspaceIndex.getText(uri);
        }
        return readThriftFile(uri);
    }
}

/**
 * 注册 ReferencesProvider 与缓存清理。
 */
export function registerReferencesProvider(context: vscode.ExtensionContext, deps?: Partial<CoreDependencies>) {
    const provider = new ThriftReferencesProvider(deps);
    const disposable = vscode.languages.registerReferenceProvider('thrift', provider);
    context.subscriptions.push(disposable);

    // 添加文件监听器，当文件改变时清除缓存
    const fileWatcher = deps?.fileWatcher ?? new ThriftFileWatcher();
    const referencesFileWatcher = fileWatcher.createWatcherWithEvents(config.filePatterns.thrift, {
        onCreate: (uri) => provider.handleFileCreated(uri),
        onDelete: (uri) => provider.handleFileDeleted(uri),
        onChange: () => provider.clearReferenceCaches()
    });
    context.subscriptions.push(referencesFileWatcher);
}
