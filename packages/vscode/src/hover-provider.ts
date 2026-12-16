import * as path from 'path';
import * as vscode from 'vscode';
import {CacheManager, collectIncludes, config, ErrorHandler, ThriftParser} from '@tanzz/thrift-core';
import {ThriftDefinitionProvider} from './definition-provider';
import {readThriftFile} from './utils/file-reader';
import {resolveIncludePathSyncLoose} from './utils/include-path-resolver';
import {CoreDependencies} from './utils/dependencies';
import {WorkspaceIndex} from './indexing/workspace-index';
import {createLocation} from './utils/vscode-utils';

type ReadLine = (line: number) => string;
const PREVIEW_LINES = 6;

// Incomplete declarations may extend past EOF while the user is typing.
function documentLines(document: vscode.TextDocument): ReadLine {
    return line => line >= document.lineCount ? '' : document.lineAt(line).text;
}

/**
 * ThriftHoverProvider：提供符号悬停文档展示。
 */
export class ThriftHoverProvider implements vscode.HoverProvider {
    private readonly definitionProvider: ThriftDefinitionProvider;
    private readonly cacheManager: CacheManager;
    private readonly errorHandler: ErrorHandler;
    private readonly workspaceIndex?: WorkspaceIndex;

    constructor(deps?: Partial<CoreDependencies>, definitionProvider?: ThriftDefinitionProvider) {
        this.cacheManager = deps?.cacheManager ?? new CacheManager();
        this.errorHandler = deps?.errorHandler ?? new ErrorHandler();
        this.workspaceIndex = deps?.workspaceIndex;
        // Reuse the F12 provider. Registering its caches again discards warm locations.
        this.definitionProvider = definitionProvider ?? new ThriftDefinitionProvider({
            cacheManager: this.cacheManager,
            errorHandler: this.errorHandler,
            workspaceIndex: this.workspaceIndex
        });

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
        this.definitionProvider.clearCache();
    }

    /**
     * 提供当前位置的 Hover 信息。
     */
    async provideHover(
        document: vscode.TextDocument,
        position: vscode.Position,
        token: vscode.CancellationToken
    ): Promise<vscode.Hover | undefined> {
        if (token.isCancellationRequested) {
            return undefined;
        }
        const version = document.version;
        return this.errorHandler.wrapAsync(async () => {
            const def = await this.definitionProvider.provideDefinition(document, position, token);
            const loc = this.normalizeDefinition(def);
            if (!loc || token.isCancellationRequested || document.version !== version) {
                return undefined;
            }

            // Local hovers need neither an include scan nor a copy of the buffer.
            const local = loc.uri.toString() === document.uri.toString();
            let readLine: ReadLine;
            if (local) {
                readLine = documentLines(document);
            } else {
                // F12 may return a workspace match. Only preview explicit, safe includes.
                if (vscode.workspace.isTrusted === false || !this.getIncludedFiles(document).has(loc.uri.toString())) {
                    return undefined;
                }
                const included = await this.readIncludedLines(loc.uri);
                if (!included || token.isCancellationRequested || document.version !== version) {
                    return undefined;
                }
                readLine = included;
            }

            const signature = this.previewDeclaration(readLine, loc.range);
            const docLines = this.extractLeadingDocComments(readLine, loc.range.start.line);
            if (!signature && docLines.length === 0) {
                return undefined;
            }

            const md = new vscode.MarkdownString();
            if (signature) {
                md.appendCodeblock(signature, 'thrift');
            }
            if (docLines.length > 0) {
                md.appendMarkdown('\n\n' + docLines.join('\n'));
            }
            if (!local) {
                md.appendMarkdown('\n\n---\n\n');
                md.appendText(`${path.basename(loc.uri.fsPath)}:${loc.range.start.line + 1}`);
            }
            return new vscode.Hover(md);
        }, {
            component: 'ThriftHoverProvider',
            operation: 'provideHover',
            filePath: document.uri.fsPath,
            additionalInfo: {position: `${position.line}:${position.character}`}
        }, undefined);
    }

    private async readIncludedLines(uri: vscode.Uri): Promise<ReadLine | undefined> {
        const key = uri.toString();
        const openDoc = vscode.workspace.textDocuments.find(d => d.uri.toString() === key);
        if (openDoc) {
            return documentLines(openDoc);
        }

        // Only closed files use the watcher-invalidated cache. Split them once
        // and reuse the text already fetched by definition lookup when indexed.
        let lines = this.cacheManager.get<string[]>('hoverContent', key);
        if (!lines) {
            const text = this.workspaceIndex
                ? await this.workspaceIndex.getText(uri)
                : await readThriftFile(uri);
            if (text === undefined) {
                return undefined;
            }
            lines = text.split(/\r?\n/);
            this.cacheManager.set('hoverContent', key, lines);
        }
        return line => lines[line] ?? '';
    }

    private previewDeclaration(readLine: ReadLine, range: vscode.Range): string {
        const first = readLine(range.start.line);
        const signature = first.trim();
        // The parser ends braced declarations on the line after the closing
        // brace, while constants and RPCs end on the final declaration line.
        const block = /^(?:struct|union|exception|enum|senum|service|interaction)\b/.test(signature);
        const last = range.end.line - (block ? 1 : 0);
        if (last <= range.start.line) {
            return signature;
        }
        const indent = first.slice(0, first.length - first.trimStart().length);
        const preview = [signature];
        const end = Math.min(last, range.start.line + PREVIEW_LINES - 1);
        for (let i = range.start.line + 1; i <= end; i++) {
            const line = readLine(i).trimEnd();
            preview.push(line.startsWith(indent) ? line.slice(indent.length) : line);
        }
        if (end < last) {
            const closing = block ? readLine(last).trim() : '';
            if (!closing.startsWith('}') || last > end + 1) {
                preview.push('  // …');
            }
            if (closing.startsWith('}')) {
                preview.push(closing);
            }
        }
        return preview.join('\n');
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

    private getIncludedFiles(document: vscode.TextDocument): ReadonlySet<string> {
        const uri = document.uri.toString();
        const cacheKey = `${uri}@v${document.version}`;
        const cached = this.cacheManager.get<{
            document: WeakRef<vscode.TextDocument>;
            files: ReadonlySet<string>;
        }>('hoverIncludes', cacheKey);
        // Versions can restart when a document is closed and reopened.
        if (cached?.document.deref() === document) {
            return cached.files;
        }

        const ast = ThriftParser.parseWithCacheByVersion(uri, document.getText(), document.version);
        const files = new Set<string>();
        for (const includeNode of collectIncludes(ast)) {
            const fullPath = resolveIncludePathSyncLoose(includeNode.path, document.uri);
            if (fullPath !== undefined) {
                files.add(vscode.Uri.file(fullPath).toString());
            }
        }
        this.cacheManager.set('hoverIncludes', cacheKey, {document: new WeakRef(document), files});
        return files;
    }

    private extractLeadingDocComments(readLine: ReadLine, defLineIndex: number): string[] {
        let i = defLineIndex - 1;
        if (i < 0) {
            return [];
        }
        // Allow one blank line before the definition.
        let line = readLine(i);
        if (!line.trim() && i > 0) {
            line = readLine(--i);
        }

        // Inline block comments on code lines belong to the previous declaration.
        if (this.isBlockCommentEndLine(line)) {
            const block = [line];
            while (!/^\s*\/\*/.test(line)) {
                if (i === 0) {
                    return [];
                }
                line = readLine(--i);
                block.push(line);
            }
            return this.cleanBlockComment(block.reverse());
        }

        const group: string[] = [];
        while (this.isLineDocComment(line)) {
            group.push(this.cleanLineDocComment(line));
            if (i === 0) {
                break;
            }
            line = readLine(--i);
        }
        return group.reverse();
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
