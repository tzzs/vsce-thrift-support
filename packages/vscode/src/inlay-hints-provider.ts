import * as vscode from 'vscode';
import {nodes} from '@tanzz/thrift-core';
import {CoreDependencies} from './utils/dependencies';
import {activeEditorFile, extractTypeReferences, IndexedService, parseEditorDocument, visitTypeRanges} from './indexing/editor-index';

export class ThriftInlayHintsProvider implements vscode.InlayHintsProvider {
    public readonly onDidChangeInlayHints?: vscode.Event<void>;
    private readonly workspaceIndex?: CoreDependencies['workspaceIndex'];

    constructor(deps?: Partial<CoreDependencies>) {
        this.workspaceIndex = deps?.workspaceIndex;
        this.onDidChangeInlayHints = this.workspaceIndex?.onDidChange;
    }

    provideInlayHints(
        document: vscode.TextDocument,
        range: vscode.Range,
        token: vscode.CancellationToken
    ): vscode.InlayHint[] {
        if (token.isCancellationRequested) {
            return [];
        }
        const config = vscode.workspace.getConfiguration('thrift.inlayHints');
        const requiredness = config.get<boolean>('requiredness', false);
        const includeAliases = config.get<boolean>('includeAliases', false);
        const serviceOverrides = config.get<boolean>('serviceOverrides', true);
        if (!requiredness && !includeAliases && !serviceOverrides) {
            return [];
        }
        const ast = parseEditorDocument(document);
        if (!ast) {
            return [];
        }

        const hints: vscode.InlayHint[] = [];
        if (includeAliases && this.workspaceIndex) {
            const aliases = new Map<string, string>();
            for (const {symbol, alias} of this.workspaceIndex.includedTypes(document.uri, ast)) {
                aliases.set(symbol.name, alias);
            }
            if (aliases.size) {
                visitTypeRanges(ast, (type, location) => {
                    if (!location || type.includes('.') || !isPositionInRange(location.end, range)) {
                        return;
                    }
                    const references = extractTypeReferences(type);
                    const alias = references.length === 1 ? aliases.get(references[0]) : undefined;
                    if (alias !== undefined && alias !== '') {
                        const pos = new vscode.Position(location.end.line, location.end.character);
                        const hint = new vscode.InlayHint(pos, `from ${alias}`, vscode.InlayHintKind.Type);
                        hint.paddingLeft = true;
                        hints.push(hint);
                    }
                });
            }
        }

        let services: Map<string, IndexedService> | undefined;
        for (const node of ast.body) {
            if (token.isCancellationRequested) {
                return [];
            }
            if (node.range.start.line > range.end.line || node.range.end.line < range.start.line) {
                continue;
            }
            if (requiredness && nodes.isStructNode(node)) {
                for (const field of node.fields) {
                    const start = field.typeRange?.start;
                    if (!start || !isPositionInRange(start, range)) {
                        continue;
                    }
                    const beforeType = document.lineAt(start.line).text.slice(0, start.character);
                    if (!/\b(?:required|optional)\b/.test(beforeType)) {
                        const pos = new vscode.Position(start.line, start.character);
                        const hint = new vscode.InlayHint(pos, 'default', vscode.InlayHintKind.Type);
                        hint.paddingRight = true;
                        hints.push(hint);
                    }
                }
            }
            if (serviceOverrides && node.type === nodes.ThriftNodeType.Service && node.extends !== undefined) {
                for (const fn of node.functions) {
                    const end = fn.nameRange?.end;
                    if (!end || !isPositionInRange(end, range)) {
                        continue;
                    }
                    // Only a visible method of a derived service needs cross-file lookups.
                    services ??= this.serviceIndex(document.uri, ast);
                    const parent = findNearestAncestorWithMethod(services, node.extends, fn.name ?? '');
                    if (parent !== undefined && parent !== '') {
                        const pos = new vscode.Position(end.line, end.character);
                        const hint = new vscode.InlayHint(pos, `overrides ${parent}`, vscode.InlayHintKind.Type);
                        hint.paddingLeft = true;
                        hints.push(hint);
                    }
                }
            }
        }
        return hints;
    }

    private serviceIndex(uri: vscode.Uri, ast: nodes.ThriftDocument): Map<string, IndexedService> {
        const active = activeEditorFile(uri, ast);
        const services = new Map<string, IndexedService>();
        for (const file of this.workspaceIndex?.editorFiles(active) ?? [active]) {
            for (const service of file.services) {
                if (!services.has(service.name)) {
                    services.set(service.name, service);
                }
            }
        }
        return services;
    }
}

export function registerInlayHintsProvider(
    context: vscode.ExtensionContext,
    deps?: Partial<CoreDependencies>
): ThriftInlayHintsProvider {
    const provider = new ThriftInlayHintsProvider(deps);
    context.subscriptions.push(
        vscode.languages.registerInlayHintsProvider('thrift', provider)
    );
    return provider;
}

function findNearestAncestorWithMethod(
    serviceIndex: Map<string, IndexedService>,
    parentName: string | undefined,
    methodName: string
): string | undefined {
    let current = parentName;
    const seen = new Set<string>();
    while (current !== undefined && current !== '' && !seen.has(current)) {
        seen.add(current);
        const parent = serviceIndex.get(current);
        if (parent === undefined) {
            return undefined;
        }
        if (parent.methods.has(methodName)) {
            return parent.name;
        }
        current = parent.parent;
    }
    return undefined;
}

function isPositionInRange(position: {line: number; character: number}, range: vscode.Range): boolean {
    return range.contains(new vscode.Position(position.line, position.character));
}
