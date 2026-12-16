import * as vscode from 'vscode';
import * as path from 'path';
import {config, ErrorHandler, nodes} from '@tanzz/thrift-core';
import {IndexedThriftSymbol} from '../indexing/symbol-index';

export const KEYWORDS = [
    'namespace', 'include', 'cpp_include',
    'xsd_all', 'xsd_optional', 'xsd_nillable', 'xsd_namespace', 'xsd_attrs',
    'const', 'typedef', 'enum', 'senum', 'struct', 'union', 'exception',
    'extends', 'service', 'interaction', 'performs',
    'oneway', 'void', 'throws', 'optional', 'required',
    'stream', 'sink'
];

export const PRIMITIVES = [
    'bool', 'byte', 'i8', 'i16', 'i32', 'i64', 'double', 'string', 'binary', 'uuid', 'void'
];

export const CONTAINERS = ['list', 'set', 'map'];

export const NAMESPACE_LANGUAGES = [
    '*', 'c_glib', 'cpp', 'delphi', 'go', 'haxe', 'java', 'js', 'lua', 'netstd',
    'perl', 'php', 'py', 'py.twisted', 'rb', 'st', 'xsd'
];

export const COMMON_METHODS = [
    'get', 'set', 'create', 'update', 'delete', 'find', 'list'
];

export const ANNOTATION_KEYS = [
    'go.tag',
    'java.swift.name',
    'cpp.type',
    'deprecated',
    'doc'
];

export const ANNOTATION_VALUES = [
    'true',
    'false',
    'required',
    'optional',
    'readonly'
];

export interface WorkspaceTypes {
    items: vscode.CompletionItem[];
    offsets: Map<string, number>;
}

export function typeItem(name: string, kind: nodes.ThriftNodeType, source?: string): vscode.CompletionItem {
    const item = new vscode.CompletionItem(name, TYPE_KINDS[kind] ?? vscode.CompletionItemKind.Class);
    const detail = kind?.toLowerCase() ?? 'type';
    item.detail = source === undefined ? detail : `${detail} · ${source}`;
    return item;
}

const TYPE_KINDS: Partial<Record<nodes.ThriftNodeType, vscode.CompletionItemKind>> = {
    [nodes.ThriftNodeType.Enum]: vscode.CompletionItemKind.Enum,
    [nodes.ThriftNodeType.Typedef]: vscode.CompletionItemKind.Reference,
    [nodes.ThriftNodeType.Interaction]: vscode.CompletionItemKind.Interface
};

/** Precompute both forms of each external type once per index revision. */
export function collectWorkspaceTypes(symbols: IndexedThriftSymbol[], activeUri: string): WorkspaceTypes {
    const items: vscode.CompletionItem[] = [];
    const offsets = new Map<string, number>();
    for (const symbol of symbols) {
        if (symbol.uri?.toString() === activeUri || symbol.kind === nodes.ThriftNodeType.Const ||
            symbol.kind === nodes.ThriftNodeType.Service) {
            continue;
        }
        const source = symbol.uri === undefined ? symbol.namespace : path.basename(symbol.uri.fsPath);
        const add = (name: string) => {
            if (!offsets.has(name)) {
                offsets.set(name, items.length);
                items.push(typeItem(name, symbol.kind, source));
            }
        };
        add(symbol.name);
        if (symbol.namespace !== undefined && symbol.namespace !== '') {
            add(`${symbol.namespace}.${symbol.name}`);
        }
    }
    return {items, offsets};
}

export function buildTypeCompletions(
    completions: vscode.CompletionItem[],
    doc: nodes.ThriftDocument,
    workspace: WorkspaceTypes | undefined
): vscode.CompletionItem[] {
    for (const primitive of PRIMITIVES) {
        completions.push(new vscode.CompletionItem(primitive, vscode.CompletionItemKind.Keyword));
    }
    for (const container of CONTAINERS) {
        const item = new vscode.CompletionItem(container, vscode.CompletionItemKind.Keyword);
        item.detail = container === 'map' ? 'map<K, V>' : `${container}<T>`;
        item.insertText = new vscode.SnippetString(container === 'map'
            ? 'map<${1:K}, ${2:V}>'
            : `${container}<\${1:T}>`);
        completions.push(item);
    }

    // Overlay local declarations without mutating the cached workspace list or re-indexing it.
    const start = completions.length;
    const result = workspace ? completions.concat(workspace.items) : completions;
    const seen = new Set<string>();
    const add = (name: string, kind: nodes.ThriftNodeType) => {
        if (seen.has(name)) {
            return;
        }
        seen.add(name);
        const offset = workspace?.offsets.get(name);
        if (offset === undefined) {
            result.push(typeItem(name, kind));
        } else {
            result[start + offset] = typeItem(name, kind);
        }
    };
    const namespace = doc.body.find(node => node.type === nodes.ThriftNodeType.Namespace)?.namespace;
    for (const node of doc.body) {
        if (node.name !== undefined && (nodes.isStructNode(node) || nodes.isEnumNode(node) ||
            nodes.isInteractionNode(node) || node.type === nodes.ThriftNodeType.Typedef)) {
            add(node.name, node.type);
            if (namespace !== undefined && namespace !== '') {
                add(`${namespace}.${node.name}`, node.type);
            }
        }
    }
    return result;
}

export function addEnumValueCompletions(
    completions: vscode.CompletionItem[],
    assignedEnum: nodes.Enum,
    doc: nodes.ThriftDocument,
    beforeCursor: string,
    line: number
) {
    const dot = beforeCursor.lastIndexOf('.');
    for (const member of assignedEnum.members) {
        if (member.name === undefined) {
            continue;
        }
        const item = new vscode.CompletionItem(member.name, vscode.CompletionItemKind.EnumMember);
        item.detail = `${assignedEnum.name}.${member.name}`;
        if (dot === -1) {
            item.insertText = item.detail;
        } else {
            // The extension treats qualified names as one word. Preserve an existing qualifier.
            item.range = new vscode.Range(line, dot + 1, line, beforeCursor.length);
        }
        completions.push(item);
    }
    if (dot === -1) {
        for (const node of doc.body) {
            if (node.type === nodes.ThriftNodeType.Const && node.valueType === assignedEnum.name && node.name !== undefined) {
                const item = new vscode.CompletionItem(node.name, vscode.CompletionItemKind.Constant);
                item.detail = `const ${node.valueType}`;
                completions.push(item);
            }
        }
    }
}

export function addAnnotationCompletions(completions: vscode.CompletionItem[], suggestValues: boolean) {
    const source = suggestValues ? ANNOTATION_VALUES : ANNOTATION_KEYS;
    source.forEach((value) => {
        const item = new vscode.CompletionItem(
            value,
            suggestValues ? vscode.CompletionItemKind.Value : vscode.CompletionItemKind.Property
        );
        item.detail = suggestValues ? 'Annotation value' : 'Annotation key';
        completions.push(item);
    });
}

/**
 * 提供 include 路径补全（文件名与相对路径）。
 * @param document 当前文档
 * @param errorHandler 错误处理器
 * @param token 取消令牌
 * @returns 补全项列表
 */
export async function provideIncludePathCompletions(
    document: vscode.TextDocument,
    errorHandler: ErrorHandler,
    token: vscode.CancellationToken
): Promise<vscode.CompletionItem[]> {
    const completions: vscode.CompletionItem[] = [];
    const documentDir = path.dirname(document.uri.fsPath);

    try {
        const files = await vscode.workspace.findFiles(
            new vscode.RelativePattern(documentDir, '*.thrift'),
            config.filePatterns.excludeNodeModules,
            undefined,
            token
        );
        if (token.isCancellationRequested) {
            return [];
        }

        files.forEach((file) => {
            const fileName = path.basename(file.fsPath);
            if (fileName !== path.basename(document.uri.fsPath)) {
                const item = new vscode.CompletionItem(
                    fileName,
                    vscode.CompletionItemKind.File
                );
                item.detail = 'Thrift include file';
                item.insertText = fileName;
                completions.push(item);
            }
        });

        const commonPaths = ['./', '../'];
        commonPaths.forEach((p) => {
            const item = new vscode.CompletionItem(p, vscode.CompletionItemKind.Folder);
            item.detail = 'Relative path';
            completions.push(item);
        });
    } catch (error) {
        if (!token.isCancellationRequested) {
            errorHandler.handleError(error, {
                component: 'ThriftCompletionProvider',
                operation: 'provideIncludePathCompletions',
                filePath: document.uri.fsPath
            });
        }
    }

    return completions;
}
