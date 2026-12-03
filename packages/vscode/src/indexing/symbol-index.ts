import * as vscode from 'vscode';
import {nodes} from '@tanzz/thrift-core';

export interface IndexedThriftSymbol {
    name: string;
    kind: nodes.ThriftNodeType;
    uri: vscode.Uri;
    range: vscode.Range;
    nameRange: vscode.Range;
    namespace?: string;
}

export class SymbolIndex {
    private readonly byName = new Map<string, IndexedThriftSymbol[]>();
    private readonly byNamespaceAndName = new Map<string, IndexedThriftSymbol[]>();
    private readonly allSymbols: IndexedThriftSymbol[] = [];

    public clear(): void {
        this.byName.clear();
        this.byNamespaceAndName.clear();
        this.allSymbols.length = 0;
    }

    public add(symbol: IndexedThriftSymbol): void {
        const symbols = this.byName.get(symbol.name) ?? [];
        symbols.push(symbol);
        this.byName.set(symbol.name, symbols);
        if (typeof symbol.namespace === 'string' && symbol.namespace.length > 0) {
            const namespacedKey = this.makeNamespacedKey(symbol.name, symbol.namespace);
            const namespacedSymbols = this.byNamespaceAndName.get(namespacedKey) ?? [];
            namespacedSymbols.push(symbol);
            this.byNamespaceAndName.set(namespacedKey, namespacedSymbols);
        }
        this.allSymbols.push(symbol);
    }

    public findByName(name: string): IndexedThriftSymbol[] {
        return [...(this.byName.get(name) ?? [])];
    }

    public findByNameAndNamespace(name: string, namespace: string): IndexedThriftSymbol[] {
        return [...(this.byNamespaceAndName.get(this.makeNamespacedKey(name, namespace)) ?? [])];
    }

    public getAll(): IndexedThriftSymbol[] {
        return [...this.allSymbols];
    }

    /**
     * 移除某个文件贡献的全部符号（文件失效/删除时使用）。
     * 只遍历索引结构，不重新解析其他文件。
     * @param uriString 文件的 URI 字符串
     */
    public removeByUri(uriString: string): void {
        const keep = (symbol: IndexedThriftSymbol) => symbol.uri.toString() !== uriString;

        for (const [name, symbols] of this.byName) {
            const remaining = symbols.filter(keep);
            if (remaining.length === 0) {
                this.byName.delete(name);
            } else if (remaining.length !== symbols.length) {
                this.byName.set(name, remaining);
            }
        }
        for (const [key, symbols] of this.byNamespaceAndName) {
            const remaining = symbols.filter(keep);
            if (remaining.length === 0) {
                this.byNamespaceAndName.delete(key);
            } else if (remaining.length !== symbols.length) {
                this.byNamespaceAndName.set(key, remaining);
            }
        }
        for (let i = this.allSymbols.length - 1; i >= 0; i -= 1) {
            if (!keep(this.allSymbols[i])) {
                this.allSymbols.splice(i, 1);
            }
        }
    }

    private makeNamespacedKey(name: string, namespace: string): string {
        return `${namespace}.${name}`;
    }
}
