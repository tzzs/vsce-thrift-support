import * as vscode from 'vscode';
import * as path from 'path';
import {ErrorHandler, safeResolveIncludePath} from '@tanzz/thrift-core';
import {createLocation} from '../utils/vscode-utils';
import {getIncludeBaseDirsForDir, getWorkspaceRootForDir, resolveIncludePathSyncLoose} from '../utils/include-path-resolver';

const decoder = new TextDecoder('utf-8');

const primitiveTypes = new Set([
    'bool', 'byte', 'i8', 'i16', 'i32', 'i64', 'double', 'string', 'binary', 'uuid',
    'list', 'set', 'map', 'void'
]);

export function getWordRangeAtPosition(
    document: vscode.TextDocument,
    position: vscode.Position
): vscode.Range | undefined {
    const line = document.lineAt(position.line);
    const text = line.text;

    const includeMatch = text.match(/^(\s*)include\s+["']([^"']+)["']/);
    if (includeMatch) {
        const includeStart = text.indexOf('include');
        const quoteStart = text.indexOf('"') !== -1 ? text.indexOf('"') : text.indexOf('\'');
        const quoteEnd = text.lastIndexOf('"') !== -1 ? text.lastIndexOf('"') : text.lastIndexOf('\'');

        if (position.character >= includeStart && position.character <= quoteEnd) {
            if (position.character >= includeStart && position.character < includeStart + 7) {
                return new vscode.Range(position.line, includeStart, position.line, includeStart + 7);
            }
            if (position.character >= quoteStart && position.character <= quoteEnd) {
                return new vscode.Range(position.line, quoteStart, position.line, quoteEnd + 1);
            }
        }
    }

    const directRange = document.getWordRangeAtPosition(position);
    if (directRange) {
        return directRange;
    }

    // Fallback: try adjacent lines if no word found at current position
    // This improves robustness in edge cases (e.g., empty lines, boundaries)
    const offsets = [1, -1, 2, -2];
    for (const offset of offsets) {
        const targetLine = position.line + offset;
        if (targetLine < 0) {
            continue;
        }
        if (typeof document.lineCount === 'number' && targetLine >= document.lineCount) {
            continue;
        }
        try {
            const targetLineText = document.lineAt(targetLine);
            const charPosition = Math.min(
                Math.max(position.character, 0),
                Math.max(0, (targetLineText.text?.length ?? 0) - 1)
            );
            const fallbackRange = document.getWordRangeAtPosition(
                new vscode.Position(targetLine, charPosition)
            );
            if (fallbackRange) {
                return fallbackRange;
            }
        } catch {
            continue;
        }
    }

    return undefined;
}

export async function checkIncludeStatement(
    document: vscode.TextDocument,
    position: vscode.Position,
    errorHandler: ErrorHandler
): Promise<vscode.Location | undefined> {
    const line = document.lineAt(position.line);
    const lineText = line.text.trim();
    const includeMatch = lineText.match(/^include\s+["']([^"']+)["']/);
    if (!includeMatch) {
        return undefined;
    }

    const includePath = includeMatch[1];
    const documentDir = path.dirname(document.uri.fsPath);
    const fullLineText = line.text;
    const quoteStart = fullLineText.indexOf('"') !== -1 ? fullLineText.indexOf('"') : fullLineText.indexOf('\'');
    const quoteEnd = fullLineText.lastIndexOf('"') !== -1 ? fullLineText.lastIndexOf('"') : fullLineText.lastIndexOf('\'');

    if (position.character >= quoteStart && position.character <= quoteEnd) {
        const resolvedPath = await resolveModulePath(includePath, documentDir, document.uri, document.version);
        if (resolvedPath !== undefined) {
            try {
                const uri = vscode.Uri.file(resolvedPath);
                await vscode.workspace.fs.stat(uri);
                return createLocation(uri, new vscode.Range(0, 0, 0, 0));
            } catch {
                errorHandler.handleWarning(`Include file not found: ${includePath}`, {
                    component: 'ThriftDefinitionProvider',
                    operation: 'resolveIncludePath',
                    filePath: document.uri.fsPath,
                    additionalInfo: {includePath}
                });
            }
        }
    }

    return undefined;
}

export async function findIncludeForNamespace(
    document: vscode.TextDocument,
    namespace: string
): Promise<vscode.Location | undefined> {
    const text = document.getText();
    const lines = text.split('\n');
    const documentDir = path.dirname(document.uri.fsPath);

    for (let i = 0; i < lines.length; i++) {
        const line = lines[i].trim();
        const includeMatch = line.match(/^include\s+["']([^"']+)["']/);
        if (!includeMatch) {
            continue;
        }
        const includePath = includeMatch[1];
        const fileName = path.basename(includePath, '.thrift');
        if (fileName === namespace) {
            return createLocation(document.uri, new vscode.Range(i, 0, i, 0));
        }
        const resolvedPath = await resolveModulePath(includePath, documentDir, document.uri, document.version);
        if (resolvedPath === undefined) {
            continue;
        }
        try {
            const uri = vscode.Uri.file(resolvedPath);
            const content = await vscode.workspace.fs.readFile(uri);
            const includeText = decoder.decode(content);
            if (fileDeclaresNamespace(includeText, namespace)) {
                return createLocation(document.uri, new vscode.Range(i, 0, i, 0));
            }
        } catch {
            continue;
        }
    }

    return undefined;
}

const resolvedModulePathCache = new Map<string, string>();
const RESOLVED_MODULE_PATH_CACHE_MAX = 1000;

function resolvedModulePathCacheKey(includePath: string, documentUri: vscode.Uri, version: number): string {
    return `${documentUri.toString()}@${version}:${includePath}`;
}

export async function resolveModulePath(
    includePath: string,
    documentDir: string,
    documentUri?: vscode.Uri,
    version?: number
): Promise<string | undefined> {
    const cacheKey = documentUri !== undefined && version !== undefined
        ? resolvedModulePathCacheKey(includePath, documentUri, version)
        : undefined;
    if (cacheKey !== undefined) {
        const cached = resolvedModulePathCache.get(cacheKey);
        if (cached !== undefined) {
            return cached;
        }
    }

    const candidates: string[] = [];
    // 按文件目录优先、项目根目录回退的顺序构造候选（issue #88）。
    const bases = getIncludeBaseDirsForDir(documentDir);
    const boundaryDir = getWorkspaceRootForDir(documentDir) ?? documentDir;

    if (path.isAbsolute(includePath)) {
        const safe = safeResolveIncludePath(includePath, boundaryDir, boundaryDir);
        if (safe !== undefined) { candidates.push(safe); }
    } else {
        for (const base of bases) {
            const safe = safeResolveIncludePath(includePath, base, boundaryDir);
            if (safe !== undefined) { candidates.push(safe); }
        }
    }

    // 保留既有的 test-files 回退，避免改变测试夹具的既有行为
    const testSafe = safeResolveIncludePath(
        path.basename(includePath),
        path.join(boundaryDir, 'test-files'),
        boundaryDir
    );
    if (testSafe !== undefined && !candidates.includes(testSafe)) { candidates.push(testSafe); }

    let resolved: string | undefined;
    let foundExisting = false;
    for (const candidate of candidates) {
        try {
            const normalized = path.normalize(candidate);
            const uri = vscode.Uri.file(normalized);
            await vscode.workspace.fs.stat(uri);
            resolved = normalized;
            foundExisting = true;
            break;
        } catch {
            continue;
        }
    }

    if (resolved === undefined && candidates.length > 0) {
        resolved = path.normalize(candidates[0]);
    }

    // Only cache a stat-confirmed path; a fallback candidate may start existing
    // later without a document version change.
    if (foundExisting && resolved !== undefined && cacheKey !== undefined) {
        if (resolvedModulePathCache.size >= RESOLVED_MODULE_PATH_CACHE_MAX) {
            const oldest = resolvedModulePathCache.keys().next().value;
            if (oldest !== undefined) {
                resolvedModulePathCache.delete(oldest);
            }
        }
        resolvedModulePathCache.set(cacheKey, resolved);
    }

    return resolved;
}

export function isPrimitiveType(word: string): boolean {
    return primitiveTypes.has(word);
}

export function fileDeclaresNamespace(text: string, namespace: string): boolean {
    const escaped = namespace.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const namespaceRegex = new RegExp(`^\\s*namespace\\s+[A-Za-z0-9_.]+\\s+${escaped}\\b`, 'm');
    return namespaceRegex.test(text);
}

export function getIncludedFiles(
    document: vscode.TextDocument,
    errorHandler: ErrorHandler
): vscode.Uri[] {
    const text = document.getText();
    const lines = text.split('\n');
    const includedFiles: vscode.Uri[] = [];

    for (const line of lines) {
        const trimmedLine = line.trim();
        const includeMatch = trimmedLine.match(/^include\s+["']([^"']+)["']/);
        if (!includeMatch) {
            continue;
        }
        const includePath = includeMatch[1];
        // 先按文件目录、再按项目根目录解析，兼容以项目根为基准书写的 include（issue #88）
        const fullPath = resolveIncludePathSyncLoose(includePath, document.uri);
        if (fullPath === undefined) {
            errorHandler.handleWarning(`Include path escapes the workspace: ${includePath}`, {
                component: 'ThriftDefinitionProvider',
                operation: 'getIncludedFiles',
                filePath: document.uri.fsPath,
                additionalInfo: {includePath}
            });
            continue;
        }
        try {
            const uri = vscode.Uri.file(fullPath);
            includedFiles.push(uri);
        } catch {
            errorHandler.handleWarning(`Invalid include path: ${includePath}`, {
                component: 'ThriftDefinitionProvider',
                operation: 'getIncludedFiles',
                filePath: document.uri.fsPath,
                additionalInfo: {includePath}
            });
        }
    }

    return includedFiles;
}
