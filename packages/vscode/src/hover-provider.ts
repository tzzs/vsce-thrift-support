import * as vscode from 'vscode';
import {ThriftDefinitionProvider} from './definition-provider';
import {CacheManager} from '@tanzz/thrift-core';
import {readThriftFile} from './utils/file-reader';
import {ThriftParser} from '@tanzz/thrift-core';
import {collectIncludes} from '@tanzz/thrift-core';
import {ErrorHandler} from '@tanzz/thrift-core';
import {resolveIncludePathSyncLoose} from './utils/include-path-resolver';
import {config} from '@tanzz/thrift-core';
import {CoreDependencies} from './utils/dependencies';
import {WorkspaceIndex} from './indexing/workspace-index';
import {createLocation} from './utils/vscode-utils';

/**
 * ThriftHoverProvider：提供符号悬停文档展示。
 */
export class ThriftHoverProvider implements vscode.HoverProvider {

    // Lazily-created definition provider, scoped to this instance (no static state).
    private definitionProvider: ThriftDefinitionProvider | null = null;

    // 缓存管理器
    private cacheManager: CacheManager;

    // 错误处理器
    private errorHandler: ErrorHandler;

    // 工作区索引：透传给内部 definition provider，避免 hover 走全量扫描回退
    private readonly workspaceIndex?: WorkspaceIndex;

    constructor(deps?: Partial<CoreDependencies>) {
        this.cacheManager = deps?.cacheManager ?? new CacheManager();
        this.errorHandler = deps?.errorHandler ?? new ErrorHandler();
        this.workspaceIndex = deps?.workspaceIndex;

        // 注册缓存配置
        this.cacheManager.registerCache('hoverIncludes', {
            maxSize: config.cache.hoverIncludes.maxSize,
            ttl: config.cache.hoverIncludes.ttlMs
        });
        this.cacheManager.registerCache('hoverContent', {
            maxSize: config.cache.hoverContent.maxSize,
            ttl: config.cache.hoverContent.ttlMs
        });
    }

    /**
     * 清理此 provider 持有的所有缓存（hover 本地缓存 + definition provider 缓存）。
     */
    public clearCache(): void {
        this.cacheManager.clear('hoverIncludes');
        this.cacheManager.clear('hoverContent');
        if (this.definitionProvider) {
            this.definitionProvider.clearCache();
        }
    }

    /**
     * 提供当前位置的 Hover 信息。
     */
    async provideHover(
        document: vscode.TextDocument,
        position: vscode.Position,
        token: vscode.CancellationToken
    ): Promise<vscode.Hover | undefined> {
        return this.errorHandler.wrapAsync(async () => {
            // 使用单例定义提供器，避免重复创建实例
            const defProvider = this.getDefinitionProvider();
            const def = await defProvider.provideDefinition(document, position, token);
            const loc = this.normalizeDefinition(def);
            if (!loc) {
                return undefined;
            }

            // Only allow hover for definitions in current document or explicitly included files
            const allowed = new Set<string>();
            allowed.add(document.uri.fsPath);
            const includes = this.getIncludedFiles(document);
            for (const u of includes) {
                allowed.add(u.fsPath);
            }
            if (!allowed.has(loc.uri.fsPath)) {
                return undefined;
            }

            // 使用文件内容读取器获取内容（按 URI + 版本缓存，避免每次 hover 读盘）
            const content = await this.readHoverContent(loc.uri);
            if (content === undefined) {
                return undefined;
            }
            const defLineIndex = loc.range.start.line;
            const lines = content.split('\n');

            // Extract the definition line and preceding doc comments
            const defLine = lines[defLineIndex] ?? '';
            const docLines = this.extractLeadingDocComments(lines, defLineIndex);

            if (!defLine.trim() && docLines.length === 0) {
                return undefined;
            }

            const md = new vscode.MarkdownString();
            const signature = defLine.trim();
            if (signature) {
                md.appendCodeblock(signature, 'thrift');
            }

            if (docLines.length > 0) {
                md.appendMarkdown('\n');
                md.appendMarkdown(docLines.join('\n'));
            }

            return new vscode.Hover(md);
        }, {
            component: 'ThriftHoverProvider',
            operation: 'provideHover',
            filePath: document.uri.fsPath,
            additionalInfo: {position: `${position.line}:${position.character}`}
        }, undefined);
    }

    private async readHoverContent(uri: vscode.Uri): Promise<string | undefined> {
        const openDoc = vscode.workspace.textDocuments.find(d => d.uri.toString() === uri.toString());
        // Open documents are keyed by version; disk files rely on the file
        // watcher (clearCache) to invalidate.
        const cacheKey = openDoc !== undefined
            ? `${uri.toString()}@v${openDoc.version}`
            : uri.toString();
        const cached = this.cacheManager.get<string>('hoverContent', cacheKey);
        if (cached !== undefined) {
            return cached;
        }
        const content = await readThriftFile(uri);
        if (content !== undefined) {
            this.cacheManager.set('hoverContent', cacheKey, content);
        }
        return content;
    }

    private getDefinitionProvider(): ThriftDefinitionProvider {
        this.definitionProvider ??= new ThriftDefinitionProvider({
            cacheManager: this.cacheManager,
            errorHandler: this.errorHandler,
            workspaceIndex: this.workspaceIndex
        });
        return this.definitionProvider;
    }

    private normalizeDefinition(
        def: vscode.Definition | vscode.Location | vscode.LocationLink | undefined
    ): vscode.Location | undefined {
        if (!def) {
            return undefined;
        }
        if (Array.isArray(def)) {
            if (def.length === 0) {
                return undefined;
            }
            // Recursively normalize the first entry
            return this.normalizeDefinition(def[0]);
        }
        // def can be a Location or a LocationLink
        if ('uri' in def && 'range' in def) {
            return def;
        }
        if ('targetUri' in def && 'targetRange' in def) {
            return createLocation(def.targetUri, def.targetRange);
        }
        return undefined;
    }

    private getIncludedFiles(document: vscode.TextDocument): vscode.Uri[] {
        // 缓存键必须包含版本号：编辑 include 行后立即失效，而不是等文件保存。
        const cacheKey = `${document.uri.toString()}@v${document.version}`;
        const cacheName = 'hoverIncludes';

        // 检查缓存
        const cached = this.cacheManager.get<vscode.Uri[]>(cacheName, cacheKey);
        if (cached) {
            return cached;
        }

        const ast = ThriftParser.parseWithCacheByVersion(document.uri.fsPath, document.getText(), document.version);
        const includedFiles: vscode.Uri[] = [];

        for (const includeNode of collectIncludes(ast)) {
            const includePath = includeNode.path;
            // 先按文件目录、再按项目根目录解析，兼容以项目根为基准书写的 include（issue #88）
            const fullPath = resolveIncludePathSyncLoose(includePath, document.uri);
            if (fullPath === undefined) { continue; }
            const uri = this.errorHandler.safe(() => vscode.Uri.file(fullPath), undefined);
            if (uri) {
                includedFiles.push(uri);
            }
        }

        // 缓存结果
        this.cacheManager.set(cacheName, cacheKey, includedFiles);
        return includedFiles;
    }

    private extractLeadingDocComments(lines: string[], defLineIndex: number): string[] {
        const results: string[] = [];
        let i = defLineIndex - 1;
        if (i < 0) {
            return results;
        }

        const trim = (s: string) => s.replace(/\s+$/, '');

        // Allow up to one blank line between the definition and its doc comments
        let blanks = 0;
        while (i >= 0 && trim(lines[i] || '') === '' && blanks < 1) {
            blanks++;
            i--;
        }
        if (i < 0) {
            return results;
        }

        // Handle block comments ending right above the definition (possibly after one blank line).
        // Inline block comments on code lines are not documentation for the next declaration.
        if (this.isBlockCommentEndLine(lines[i] ?? '')) {
            const block: string[] = [];
            let foundStart = false;
            while (i >= 0) {
                const t = lines[i];
                block.push(t);
                if (/^\s*\/\*/.test(t)) {
                    foundStart = true;
                    break;
                }
                i--;
            }
            if (!foundStart) {
                return results;
            }
            block.reverse();
            const cleaned = this.cleanBlockComment(block);
            results.push(...cleaned);
            return results;
        }

        // Handle consecutive line comments (// ..., /// ..., # ...)
        if (this.isLineDocComment(lines[i] ?? '')) {
            const group: string[] = [];
            while (i >= 0 && this.isLineDocComment(lines[i] ?? '')) {
                group.push(lines[i]);
                i--;
            }
            group.reverse();
            const cleaned = group.map(s => this.cleanLineDocComment(s));
            results.push(...cleaned);
            return results;
        }

        return results;
    }

    private isBlockCommentEndLine(line: string): boolean {
        const trimmed = line.trim();
        return trimmed.endsWith('*/') && (trimmed.startsWith('/*') || trimmed.startsWith('*'));
    }

    private isLineDocComment(line: string): boolean {
        return /^\s*(?:\/\/\/?|#)/.test(line);
    }

    private cleanLineDocComment(line: string): string {
        return line
            .replace(/^\s*\/\/\/?\s?/, '')
            .replace(/^\s*#\s?/, '');
    }

    private cleanBlockComment(blockLines: string[]): string[] {
        // Normalize /** ... */ and /* ... */ styles to plain markdown lines
        const out: string[] = [];
        for (let idx = 0; idx < blockLines.length; idx++) {
            let line = blockLines[idx];
            // Remove comment delimiters
            line = line.replace(/^\s*\/\*\*?\s?/, '');
            line = line.replace(/\*\/\s*$/, '');
            // Trim leading '* ' commonly used in JSDoc-style blocks
            line = line.replace(/^\s*\*\s?/, '');
            out.push(line);
        }
        // Trim trailing/leading empty lines
        while (out.length && out[0].trim() === '') {
            out.shift();
        }
        while (out.length && out[out.length - 1].trim() === '') {
            out.pop();
        }
        return out;
    }
}
