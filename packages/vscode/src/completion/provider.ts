import * as vscode from 'vscode';
import {ErrorHandler, nodes, ThriftParser} from '@tanzz/thrift-core';
import {CoreDependencies} from '../utils/dependencies';
import {
    addEnumValueCompletions,
    addAnnotationCompletions,
    buildTypeCompletions,
    collectWorkspaceTypes,
    COMMON_METHODS,
    KEYWORDS,
    NAMESPACE_LANGUAGES,
    provideIncludePathCompletions,
    typeItem,
    WorkspaceTypes
} from './items';
import {
    findAssignedEnum,
    findBlockNode,
    isFieldNameContext,
    isInAnnotationContext,
    isInMethodContext,
    looksLikeTypeContext
} from './context';

export class ThriftCompletionProvider implements vscode.CompletionItemProvider {
    private readonly errorHandler: ErrorHandler;
    private readonly workspaceIndex: CoreDependencies['workspaceIndex'] | undefined;
    private workspaceTypes?: {version: number; uri: string; types: WorkspaceTypes};

    constructor(deps?: Partial<CoreDependencies>) {
        this.errorHandler = deps?.errorHandler ?? new ErrorHandler();
        this.workspaceIndex = deps?.workspaceIndex;
    }

    public async provideCompletionItems(
        document: vscode.TextDocument,
        position: vscode.Position,
        token: vscode.CancellationToken,
        _context: vscode.CompletionContext
    ): Promise<vscode.CompletionItem[]> {
        if (token.isCancellationRequested) {
            return [];
        }
        const beforeCursor = document.lineAt(position.line).text.substring(0, position.character);

        // These contexts need only the current line, even when the document just changed.
        if (/^\s*(?:\/\/|#)/.test(beforeCursor) || isFieldNameContext(beforeCursor)) {
            return [];
        }
        if (/^\s*include\s+["'][^"']*$/.test(beforeCursor)) {
            return provideIncludePathCompletions(document, this.errorHandler, token);
        }
        if (/^\s*namespace\s+[\w.]*$/.test(beforeCursor)) {
            return NAMESPACE_LANGUAGES.map(keyword => {
                const item = new vscode.CompletionItem(keyword, vscode.CompletionItemKind.Keyword);
                item.detail = 'Namespace language';
                return item;
            });
        }

        const completions: vscode.CompletionItem[] = [];
        if (isInAnnotationContext(beforeCursor)) {
            addAnnotationCompletions(completions, /=[^,)]*$/.test(beforeCursor));
            return completions;
        }

        const doc = ThriftParser.parseWithCacheByVersion(document.uri.fsPath, document.getText(), document.version);
        const block = findBlockNode(doc, position.line);
        let suggestTypes = looksLikeTypeContext(beforeCursor);
        if (!block) {
            for (const keyword of KEYWORDS) {
                completions.push(new vscode.CompletionItem(keyword, vscode.CompletionItemKind.Keyword));
            }
        } else if (nodes.isServiceNode(block) || nodes.isInteractionNode(block)) {
            if (isInMethodContext(beforeCursor)) {
                for (const method of COMMON_METHODS) {
                    completions.push(new vscode.CompletionItem(method, vscode.CompletionItemKind.Method));
                }
                suggestTypes = true;
            }
            if (nodes.isServiceNode(block) && /^\s*\w*$/.test(beforeCursor)) {
                completions.push(new vscode.CompletionItem('performs', vscode.CompletionItemKind.Keyword));
            }
        } else if (nodes.isStructNode(block) && /^\s*\d+\s*:\s*\w+$/.test(beforeCursor)) {
            for (const keyword of ['required', 'optional']) {
                completions.push(new vscode.CompletionItem(keyword, vscode.CompletionItemKind.Keyword));
            }
        }

        // A field can match several heuristics. Build the list once, only if a type is expected.
        if (suggestTypes) {
            const qualified = /(?:^|[^\w.])((?:\w+\.)+)\w*$/.exec(beforeCursor);
            if (!qualified) {
                return buildTypeCompletions(completions, doc, this.getWorkspaceTypes(document.uri));
            }
            // Keep the qualifier in the buffer. Never put a position-specific range on a cached item.
            const range = new vscode.Range(position.line, beforeCursor.lastIndexOf('.') + 1, position.line, position.character);
            const matches: vscode.CompletionItem[] = [];
            // A file alias is valid without a namespace declaration. Prefer
            // the actual include over unrelated workspace namespace matches.
            if (this.workspaceIndex) {
                const alias = qualified[1].slice(0, -1);
                for (const {symbol} of this.workspaceIndex.includedTypes(document.uri, doc, alias)) {
                    if (symbol.kind !== nodes.ThriftNodeType.Service) {
                        const item = typeItem(symbol.name, symbol.kind, `${alias}.thrift`);
                        item.range = range;
                        matches.push(item);
                    }
                }
                if (matches.length > 0) {
                    return matches;
                }
            }
            const items = buildTypeCompletions(completions, doc, this.getWorkspaceTypes(document.uri));
            for (const item of items) {
                if (typeof item.label === 'string' && item.label.startsWith(qualified[1])) {
                    const match = new vscode.CompletionItem(item.label.slice(qualified[1].length), item.kind);
                    match.detail = item.detail;
                    match.range = range;
                    matches.push(match);
                }
            }
            return matches;
        }
        const assignedEnum = findAssignedEnum(beforeCursor, doc);
        if (assignedEnum) {
            addEnumValueCompletions(completions, assignedEnum, doc, beforeCursor, position.line);
        }
        return completions;
    }

    private getWorkspaceTypes(documentUri: vscode.Uri): WorkspaceTypes | undefined {
        if (!this.workspaceIndex) {
            return undefined;
        }
        const uri = documentUri.toString();
        const version = this.workspaceIndex.symbolVersion;
        const cached = this.workspaceTypes;
        if (version !== undefined && cached?.version === version && cached.uri === uri) {
            return cached.types;
        }
        // Never cache the active file's disk symbols. Its unsaved types come from the live AST.
        const types = collectWorkspaceTypes(this.workspaceIndex.getAllSymbols(), uri);
        this.workspaceTypes = {version, uri, types};
        return types;
    }
}
