import * as path from 'path';
import * as vscode from 'vscode';
import {isThriftInclude, nodes} from '@tanzz/thrift-core';
import {ThriftParser} from '@tanzz/thrift-core';
import {config} from '@tanzz/thrift-core';
import {ErrorHandler} from '@tanzz/thrift-core';
import {resolveIncludePathSyncLoose} from '../utils/include-path-resolver';
import {WorkspaceIndex} from '../indexing/workspace-index';

const includeTypesCache = new Map<string, Map<string, string>>();
const includeFileTimestamps = new Map<string, number>();
const includeFileStats = new Map<string, {mtime: number; size: number}>();
const INCLUDE_CACHE_MAX_AGE = config.cache.includeTypesMaxAgeMs;

/**
 * 收集 AST 内定义的类型与类型类别。
 * @param ast Thrift AST 根节点
 * @returns 类型名称到类型类别的映射 (e.g. "User" -> "struct")
 */
export function collectTypesFromAst(ast: nodes.ThriftDocument): Map<string, string> {
    const typeKind = new Map<string, string>();
    for (const node of ast.body) {
        switch (node.type) {
            case nodes.ThriftNodeType.Typedef:
                if (typeof node.name === 'string' && node.name.length > 0) {
                    typeKind.set(node.name, 'typedef');
                }
                break;
            case nodes.ThriftNodeType.Enum:
                if (typeof node.name === 'string' && node.name.length > 0) {
                    typeKind.set(node.name, (node ).isSenum === true ? 'senum' : 'enum');
                }
                break;
            case nodes.ThriftNodeType.Struct:
                if (typeof node.name === 'string' && node.name.length > 0) {
                    typeKind.set(node.name, 'struct');
                }
                break;
            case nodes.ThriftNodeType.Union:
                if (typeof node.name === 'string' && node.name.length > 0) {
                    typeKind.set(node.name, 'union');
                }
                break;
            case nodes.ThriftNodeType.Exception:
                if (typeof node.name === 'string' && node.name.length > 0) {
                    typeKind.set(node.name, 'exception');
                }
                break;
            case nodes.ThriftNodeType.Service:
                if (typeof node.name === 'string' && node.name.length > 0) {
                    typeKind.set(node.name, 'service');
                }
                break;
            case nodes.ThriftNodeType.Interaction:
                if (typeof node.name === 'string' && node.name.length > 0) {
                    typeKind.set(node.name, 'interaction');
                }
                break;
            default:
                break;
        }
    }
    return typeKind;
}

function parseTypesFromContent(content: string, uri: string): Map<string, string> {
    const ast = ThriftParser.parseContentWithCache(uri, content);
    return collectTypesFromAst(ast);
}

/**
 * 解析 include 语句，返回包含文件的 URI 列表。
 * @param document 当前文档
 * @returns 解析得到的包含文件 URI 数组
 */
export function getIncludedFiles(
    document: vscode.TextDocument,
    workspaceIndex?: WorkspaceIndex,
    text?: string
): vscode.Uri[] {
    const content = text ?? document.getText();
    if (workspaceIndex !== undefined) {
        return workspaceIndex.getIncludedUrisForText(document.uri, content, document.version);
    }

    const includedFiles: vscode.Uri[] = [];
    const ast = ThriftParser.parseWithCacheByVersion(document.uri.fsPath, content, document.version);
    const handler = ErrorHandler.getInstance();

    for (const node of ast.body) {
        if (!isThriftInclude(node)) {
            continue;
        }
        const includePath = node.path;
        // 先按文件目录、再按项目根目录解析，兼容以项目根为基准书写的 include（issue #88）
        const fullPath = resolveIncludePathSyncLoose(includePath, document.uri);
        if (fullPath === undefined) { continue; }

        const uri = handler.safe(() => vscode.Uri.file(fullPath), null);
        if (uri) {
            includedFiles.push(uri);
        }
    }

    return includedFiles;
}

/**
 * 收集 include 文件中的类型信息（带缓存与文件状态校验）。
 * @param document起始文档
 * @param errorHandler 错误处理器（可选）
 * @param log 日志记录函数（可选）
 * @returns 所有被包含文件中的类型映射表
 */
export async function collectIncludedTypes(
    document: vscode.TextDocument,
    errorHandler?: ErrorHandler,
    log?: (message: string) => void,
    workspaceIndex?: WorkspaceIndex,
    includedFilesOverride?: vscode.Uri[],
    text?: string
): Promise<Map<string, string>> {
    const includedTypes = new Map<string, string>();
    const handler = errorHandler ?? ErrorHandler.getInstance();
    const includedFiles = includedFilesOverride ?? getIncludedFiles(document, workspaceIndex, text);
    const now = Date.now();
    const decoder = new TextDecoder('utf-8');

    for (const includedFile of includedFiles) {
        const result = await handler.wrapAsync(async () => {
            const includedFileKey = includedFile.toString();

            const stat = workspaceIndex === undefined
                ? await handler.wrapAsync(
                    () => Promise.resolve(vscode.workspace.fs.stat(includedFile)),
                    {
                        component: 'DiagnosticManager',
                        operation: 'statIncludedFile',
                        filePath: includedFile.fsPath
                    },
                    null
                )
                : null;
            const fileStats = stat ? {mtime: stat.mtime, size: stat.size} : null;

            const cachedStats = includeFileStats.get(includedFileKey);
            const cachedTypes = includeTypesCache.get(includedFileKey);
            const cachedTime = includeFileTimestamps.get(includedFileKey);

            const cacheValid = cachedTypes !== undefined && cachedTime !== undefined &&
                (now - cachedTime) < INCLUDE_CACHE_MAX_AGE &&
                (!fileStats || !cachedStats || (
                    fileStats.mtime === cachedStats.mtime &&
                    fileStats.size === cachedStats.size
                ));

            if (cacheValid) {
                if (log) {
                    log(`[Diagnostics] Using cached types for included file: ${path.basename(includedFile.fsPath)}`);
                }
                return {types: cachedTypes};
            }

            if (log) {
                log(`[Diagnostics] Analyzing included file: ${path.basename(includedFile.fsPath)} (cache miss)`);
            }

            let text = '';
            if (workspaceIndex !== undefined) {
                text = await workspaceIndex.getText(includedFile);
            } else {
                const openDoc = vscode.workspace.textDocuments.find(d => d.uri.toString() === includedFileKey);
                if (openDoc) {
                    text = openDoc.getText();
                } else {
                    const content = await vscode.workspace.fs.readFile(includedFile);
                    text = decoder.decode(content);
                }
            }

            const types = new Map(parseTypesFromContent(text, includedFileKey));

            includeTypesCache.set(includedFileKey, new Map(types));
            includeFileTimestamps.set(includedFileKey, now);
            if (fileStats) {
                includeFileStats.set(includedFileKey, fileStats);
            }

            return {types};
        }, {
            component: 'DiagnosticManager',
            operation: 'collectIncludedTypes',
            filePath: includedFile.fsPath,
            additionalInfo: {reason: 'includedFileAnalysis'}
        }, null);

        if (!result) {
            continue;
        }

        for (const [name, kind] of result.types) {
            if (!includedTypes.has(name)) {
                includedTypes.set(name, kind);
            }
        }
    }

    return includedTypes;
}

/**
 * 尝试直接从缓存获取 include 类型信息，若缓存失效返回 null。
 * @param includedFiles 包含文件 URI 列表
 * @returns 缓存的类型映射表，如果任意文件缓存失效则返回 null
 */
export function collectIncludedTypesFromCache(includedFiles: vscode.Uri[]): Map<string, string> | null {
    const includedTypes = new Map<string, string>();
    const now = Date.now();
    for (const includedFile of includedFiles) {
        const includedFileKey = includedFile.toString();
        const cachedTypes = includeTypesCache.get(includedFileKey);
        const cachedTime = includeFileTimestamps.get(includedFileKey);
        if (!cachedTypes || cachedTime === undefined || (now - cachedTime) >= INCLUDE_CACHE_MAX_AGE) {
            return null;
        }
        for (const [name, kind] of cachedTypes) {
            if (!includedTypes.has(name)) {
                includedTypes.set(name, kind);
            }
        }
    }
    return includedTypes;
}

/**
 * 清空 include 类型缓存。
 */
export function clearIncludeCaches(): void {
    includeTypesCache.clear();
    includeFileTimestamps.clear();
    includeFileStats.clear();
}

/**
 * 清除指定 URI 的 include 缓存条目。
 */
export function clearIncludeCacheForDocument(docUri: string): boolean {
    if (!includeTypesCache.has(docUri)) {
        return false;
    }
    includeTypesCache.delete(docUri);
    includeFileTimestamps.delete(docUri);
    includeFileStats.delete(docUri);
    return true;
}
