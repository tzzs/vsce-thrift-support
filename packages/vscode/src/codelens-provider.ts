import * as vscode from 'vscode';
import {nodes, Range} from '@tanzz/thrift-core';
import {CoreDependencies} from './utils/dependencies';
import {toVscodeRange} from './utils/vscode-utils';
import {activeEditorFile, IndexedService, parseEditorDocument} from './indexing/editor-index';

export class ThriftCodeLensProvider implements vscode.CodeLensProvider {
    public readonly onDidChangeCodeLenses?: vscode.Event<void>;
    private readonly workspaceIndex?: CoreDependencies['workspaceIndex'];

    constructor(deps?: Partial<CoreDependencies>) {
        this.workspaceIndex = deps?.workspaceIndex;
        this.onDidChangeCodeLenses = this.workspaceIndex?.onDidChange;
    }

    provideCodeLenses(document: vscode.TextDocument, token: vscode.CancellationToken): vscode.CodeLens[] {
        const ast = token.isCancellationRequested ? undefined : parseEditorDocument(document);
        if (!ast) {
            return [];
        }
        const targets = ast.body.filter(isReferenceLensTarget);
        if (!targets.length) {
            return [];
        }

        const active = activeEditorFile(document.uri, ast);
        const references = new Map<string, vscode.Location[]>();
        const children = new Map<string, IndexedService[]>();
        for (const node of targets) {
            if (node.name !== undefined && node.name !== '') {
                references.set(node.name, []);
            }
        }
        // Visit each file's compact index once, even for hundreds of lenses.
        for (const file of this.workspaceIndex?.editorFiles(active) ?? [active]) {
            if (token.isCancellationRequested) {
                return [];
            }
            for (const [name, ranges] of file.references) {
                const locations = references.get(name);
                if (locations) {
                    for (const range of ranges) {
                        locations.push(new vscode.Location(file.uri, toVscodeRange(range)));
                    }
                }
            }
            if (active.services.length) {
                for (const service of file.services) {
                    if (service.parent !== undefined && service.parent !== '') {
                        const siblings = children.get(service.parent) ?? [];
                        siblings.push(service);
                        children.set(service.parent, siblings);
                    }
                }
            }
        }

        const lenses: vscode.CodeLens[] = [];
        for (const node of targets) {
            if (node.nameRange && node.name !== undefined && node.name !== '') {
                const locations = references.get(node.name) ?? [];
                lenses.push(createLens(document.uri, node.nameRange, formatReferenceTitle(locations.length), locations));
            }
        }
        for (const service of active.services) {
            if (token.isCancellationRequested) {
                return [];
            }
            if (!children.has(service.name)) {
                continue;
            }
            const descendants = collectDescendants(children, service.name);
            for (const [name, range] of service.methods) {
                const overrides: vscode.Location[] = [];
                for (const child of descendants) {
                    const method = child.methods.get(name);
                    if (method) {
                        overrides.push(new vscode.Location(child.uri, toVscodeRange(method)));
                    }
                }
                if (overrides.length) {
                    lenses.push(createLens(document.uri, range, formatOverrideTitle(overrides.length), overrides));
                }
            }
        }
        return lenses;
    }
}

function collectDescendants(children: Map<string, IndexedService[]>, name: string): IndexedService[] {
    const descendants: IndexedService[] = [];
    const seen = new Set([name]);
    const queue = [name];
    for (const parent of queue) {
        for (const child of children.get(parent) ?? []) {
            if (!seen.has(child.name)) {
                seen.add(child.name);
                descendants.push(child);
                queue.push(child.name);
            }
        }
    }
    return descendants;
}

function createLens(uri: vscode.Uri, range: Range, title: string, locations: vscode.Location[]): vscode.CodeLens {
    const anchor = toVscodeRange(range);
    return new vscode.CodeLens(anchor, {
        title,
        command: 'editor.action.showReferences',
        arguments: [uri, anchor.start, locations]
    });
}

export function registerCodeLensProvider(
    context: vscode.ExtensionContext,
    deps?: Partial<CoreDependencies>
): ThriftCodeLensProvider {
    const provider = new ThriftCodeLensProvider(deps);
    context.subscriptions.push(
        vscode.languages.registerCodeLensProvider('thrift', provider)
    );
    return provider;
}

function isReferenceLensTarget(node: nodes.ThriftNode): boolean {
    return node.type === nodes.ThriftNodeType.Struct ||
        node.type === nodes.ThriftNodeType.Union ||
        node.type === nodes.ThriftNodeType.Exception ||
        node.type === nodes.ThriftNodeType.Enum ||
        node.type === nodes.ThriftNodeType.Typedef ||
        node.type === nodes.ThriftNodeType.Service ||
        node.type === nodes.ThriftNodeType.Interaction;
}

function formatReferenceTitle(count: number): string {
    return count === 1 ? '1 reference' : `${count} references`;
}

function formatOverrideTitle(count: number): string {
    return count === 1 ? '1 override' : `${count} overrides`;
}
