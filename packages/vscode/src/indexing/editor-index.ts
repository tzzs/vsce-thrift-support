import type * as vscode from 'vscode';
import {nodes, parseContainerTypeInfo, Range, ThriftParser} from '@tanzz/thrift-core';
import {PRIMITIVE_TYPES, CONTAINER_KEYWORDS} from '../utils/thrift-constants';

export function extractTypeReferences(typeText: string): string[] {
    if (!typeText || PRIMITIVE_TYPES.has(typeText)) {
        return [];
    }
    const result = new Set<string>();
    const container = typeText.includes('<') ? parseContainerTypeInfo(typeText) : null;
    const sourceTexts = container ? container.typeArgs : [typeText];
    for (const arg of sourceTexts) {
        scanIdentifiers(arg, result);
    }
    return Array.from(result);
}

function scanIdentifiers(text: string, out: Set<string>): void {
    // Match dotted identifiers as a single unit so `shared.User` → 'User' (the type),
    // not 'shared' + 'User'.
    const matches = text.match(/[A-Za-z_][A-Za-z_0-9]*(?:\.[A-Za-z_][A-Za-z_0-9]*)*/g);
    if (!matches) {
        return;
    }
    for (const ident of matches) {
        if (PRIMITIVE_TYPES.has(ident) || CONTAINER_KEYWORDS.has(ident)) {
            continue;
        }
        const lastDot = ident.lastIndexOf('.');
        if (lastDot >= 0) {
            out.add(ident.slice(lastDot + 1));
        } else {
            out.add(ident);
        }
    }
}

export function visitTypeRanges(
    ast: nodes.ThriftDocument,
    visitor: (typeText: string, range: nodes.ThriftNode['nameRange']) => void
): void {
    for (const node of ast.body) {
        switch (node.type) {
            case nodes.ThriftNodeType.Const:
                visitor(node.valueType, node.valueTypeRange);
                break;
            case nodes.ThriftNodeType.Typedef:
                visitor(node.aliasType, node.aliasTypeRange);
                break;
            case nodes.ThriftNodeType.Struct:
            case nodes.ThriftNodeType.Union:
            case nodes.ThriftNodeType.Exception:
                for (const field of node.fields) {
                    visitor(field.fieldType, field.typeRange);
                }
                break;
            case nodes.ThriftNodeType.Service:
            case nodes.ThriftNodeType.Interaction:
                for (const fn of node.functions) {
                    visitor(fn.returnType, fn.returnTypeRange);
                    for (const arg of fn.arguments) {
                        visitor(arg.fieldType, arg.typeRange);
                    }
                    for (const field of fn.throws) {
                        visitor(field.fieldType, field.typeRange);
                    }
                }
                break;
            default:
                break;
        }
    }
}

// Keep ranges and names only. Retaining AST nodes here would keep every file's
// full AST alive through its parent links.
export interface IndexedService {
    name: string;
    parent?: string;
    uri: vscode.Uri;
    methods: Map<string, Range>;
}

export interface EditorFile {
    uri: vscode.Uri;
    references: Map<string, Range[]>;
    services: IndexedService[];
}

export function indexEditorFile(uri: vscode.Uri, ast: nodes.ThriftDocument): EditorFile {
    const references = new Map<string, Range[]>();
    const services: IndexedService[] = [];
    const add = (name: string, range: Range): void => {
        const ranges = references.get(name) ?? [];
        ranges.push(range);
        references.set(name, ranges);
    };
    visitTypeRanges(ast, (type, range) => {
        if (range) {
            for (const name of extractTypeReferences(type)) {
                add(name, range);
            }
        }
    });
    for (const node of ast.body) {
        if (node.type !== nodes.ThriftNodeType.Service || node.name === undefined || node.name === '') {
            continue;
        }
        if (node.extends !== undefined && node.extendsRange) {
            add(node.extends, node.extendsRange);
        }
        const methods = new Map<string, Range>();
        for (const method of node.functions) {
            if (method.name !== undefined && method.name !== '') {
                methods.set(method.name, method.nameRange ?? method.range);
            }
        }
        services.push({name: node.name, parent: node.extends, methods, uri});
    }
    return {uri, references, services};
}

const activeFiles = new WeakMap<nodes.ThriftDocument, EditorFile>();

export function activeEditorFile(uri: vscode.Uri, ast: nodes.ThriftDocument): EditorFile {
    let file = activeFiles.get(ast);
    if (!file || file.uri.toString() !== uri.toString()) {
        file = indexEditorFile(uri, ast);
        activeFiles.set(ast, file);
    }
    return file;
}

export function parseEditorDocument(document: vscode.TextDocument): nodes.ThriftDocument | undefined {
    try {
        return ThriftParser.parseWithCacheByVersion(document.uri.fsPath, document.getText(), document.version);
    } catch {
        return undefined;
    }
}
