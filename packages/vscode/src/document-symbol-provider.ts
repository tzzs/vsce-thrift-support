import * as vscode from 'vscode';
import {ThriftParser} from '@tanzz/thrift-core';
import {nodes} from '@tanzz/thrift-core';
import {CacheManager} from '@tanzz/thrift-core';
import {config} from '@tanzz/thrift-core';
import {ErrorHandler} from '@tanzz/thrift-core';
import {CoreDependencies} from './utils/dependencies';
import {toVscodeRange} from './utils/vscode-utils';
import {nodeTypeToSymbolKind} from './utils/symbol-utils';

/**
 * ThriftDocumentSymbolProvider：提供文档符号与 Outline 支持。
 */
export class ThriftDocumentSymbolProvider implements vscode.DocumentSymbolProvider {
    private cacheManager: CacheManager;
    private errorHandler: ErrorHandler;

    constructor(deps?: Partial<CoreDependencies>) {
        this.cacheManager = deps?.cacheManager ?? new CacheManager();
        this.errorHandler = deps?.errorHandler ?? new ErrorHandler();

        // 注册缓存配置
        this.cacheManager.registerCache('documentSymbols', {
            maxSize: config.cache.documentSymbols.maxSize,
            ttl: config.cache.documentSymbols.ttlMs
        });
    }

    /**
     * 清理符号缓存（可按 URI）。
     */
    public clearCache(uri?: vscode.Uri): void {
        if (uri) {
            this.cacheManager.delete('documentSymbols', uri.toString());
        } else {
            this.cacheManager.clear('documentSymbols');
        }
    }

    /**
     * 返回文档符号列表。
     */
    public provideDocumentSymbols(
        document: vscode.TextDocument,
        token: vscode.CancellationToken
    ): vscode.ProviderResult<vscode.SymbolInformation[] | vscode.DocumentSymbol[]> {
        try {
            if (token.isCancellationRequested) {
                return [];
            }
            const key = document.uri.toString();
            const cached = this.cacheManager.get<{
                document: WeakRef<vscode.TextDocument>;
                version: number;
                symbols: vscode.DocumentSymbol[];
            }>('documentSymbols', key);
            if (cached && cached.version === document.version && cached.document.deref() === document) {
                return cached.symbols;
            }

            const thriftDoc = ThriftParser.parseWithCacheByVersion(document.uri.fsPath, document.getText(), document.version);
            const symbols: vscode.DocumentSymbol[] = [];

            for (const node of thriftDoc.body) {
                const sym = this.createSymbol(node);
                if (sym) {
                    symbols.push(sym);
                }
            }

            // 更新缓存
            if (typeof document.version === 'number') {
                this.cacheManager.set('documentSymbols', key, {document: new WeakRef(document), version: document.version, symbols});
            }

            return symbols;
        } catch (error) {
            this.errorHandler.handleError(error, {
                component: 'ThriftDocumentSymbolProvider',
                operation: 'provideDocumentSymbols',
                filePath: document.uri.fsPath
            });
            return [];
        }
    }

    private createSymbol(node: nodes.ThriftNode): vscode.DocumentSymbol | null {
        let name = node.name ?? 'Script';
        let detail = '';
        // Derive kind from the shared mapping; cases below handle only detail/name.
        const kind = nodeTypeToSymbolKind(node.type);

        const range = node.range;
        const selectionRange = node.nameRange ?? range;

        switch (node.type) {
            case nodes.ThriftNodeType.Namespace: {
                name = `namespace ${node.scope}`;
                detail = node.namespace;
                break;
            }
            case nodes.ThriftNodeType.Include: {
                name = `include ${name}`;
                break;
            }
            case nodes.ThriftNodeType.Const: {
                detail = `const ${node.valueType}`;
                break;
            }
            case nodes.ThriftNodeType.Typedef: {
                detail = `typedef ${node.aliasType}`;
                break;
            }
            case nodes.ThriftNodeType.Struct: {
                detail = 'struct';
                break;
            }
            case nodes.ThriftNodeType.Union: {
                detail = 'union';
                break;
            }
            case nodes.ThriftNodeType.Exception: {
                detail = 'exception';
                break;
            }
            case nodes.ThriftNodeType.Enum: {
                detail = 'enum';
                break;
            }
            case nodes.ThriftNodeType.Service: {
                detail = `service${node.extends !== undefined ? ` extends ${node.extends}` : ''}`;
                break;
            }
            case nodes.ThriftNodeType.Interaction: {
                detail = 'interaction';
                break;
            }
            case nodes.ThriftNodeType.EnumMember: {
                if (node.initializer !== undefined) {
                    detail = `= ${node.initializer}`;
                }
                break;
            }
            case nodes.ThriftNodeType.Field: {
                const id = node.id === undefined ? '' : `${node.id}: `;
                detail = `${id}${node.requiredness ? node.requiredness + ' ' : ''}${node.fieldType}`;
                break;
            }
            case nodes.ThriftNodeType.Function: {
                const params = node.arguments.map(arg => arg.fieldType).join(', ');
                detail = `(${params}) → ${node.oneway ? 'oneway ' : ''}${node.returnType}`;
                break;
            }
            default:
                return null;
        }

        const docSymbol = new vscode.DocumentSymbol(
            name,
            detail,
            kind,
            toVscodeRange(range),
            toVscodeRange(selectionRange)
        );

        // Process children
        if (node.type === nodes.ThriftNodeType.Struct ||
            node.type === nodes.ThriftNodeType.Union ||
            node.type === nodes.ThriftNodeType.Exception) {
            const structNode = node;
            for (const field of structNode.fields) {
                const childSym = this.createSymbol(field);
                if (childSym) {
                    docSymbol.children.push(childSym);
                }
            }
        } else if (node.type === nodes.ThriftNodeType.Enum) {
            const enumNode = node;
            for (const member of enumNode.members) {
                const childSym = this.createSymbol(member);
                if (childSym) {
                    docSymbol.children.push(childSym);
                }
            }
        } else if (node.type === nodes.ThriftNodeType.Service) {
            const serviceNode = node;
            for (const func of serviceNode.functions) {
                const childSym = this.createSymbol(func);
                if (childSym) {
                    docSymbol.children.push(childSym);
                }
            }
        } else if (node.type === nodes.ThriftNodeType.Interaction) {
            const interactionNode = node;
            for (const func of interactionNode.functions) {
                const childSym = this.createSymbol(func);
                if (childSym) {
                    docSymbol.children.push(childSym);
                }
            }
        }

        return docSymbol;
    }
}

export function registerDocumentSymbolProvider(context: vscode.ExtensionContext, deps?: Partial<CoreDependencies>) {
    const provider = new ThriftDocumentSymbolProvider(deps);
    context.subscriptions.push(
        vscode.languages.registerDocumentSymbolProvider('thrift', provider),
        // VS Code starts a fresh version sequence when the same URI is reopened.
        vscode.workspace.onDidCloseTextDocument(document => provider.clearCache(document.uri))
    );
}
