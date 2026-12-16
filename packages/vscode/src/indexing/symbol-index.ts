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
    private readonly allSymbols = new Set<IndexedThriftSymbol>();
    private readonly byUri = new Map<string, IndexedThriftSymbol[]>();

    public clear(): void {
        this.byName.clear();
        this.byNamespaceAndName.clear();
        this.allSymbols.clear();
        this.byUri.clear();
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
        this.allSymbols.add(symbol);
        const key = symbol.uri.toString();
        const file = this.byUri.get(key) ?? [];
        file.push(symbol);
        this.byUri.set(key, file);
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

    /** Only touch the name buckets contributed by the changed file. */
    public removeByUri(uriString: string): void {
        const file = this.byUri.get(uriString);
        if (!file) {
            return;
        }
        this.byUri.delete(uriString);
        for (const symbol of file) {
            this.allSymbols.delete(symbol);
            this.removeFromBucket(this.byName, symbol.name, symbol);
            if (symbol.namespace !== undefined && symbol.namespace !== '') {
                this.removeFromBucket(this.byNamespaceAndName, this.makeNamespacedKey(symbol.name, symbol.namespace), symbol);
            }
        }
    }

    private removeFromBucket(index: Map<string, IndexedThriftSymbol[]>, key: string, symbol: IndexedThriftSymbol): void {
        const bucket = index.get(key);
        if (bucket && bucket.length > 1) {
            bucket.splice(bucket.indexOf(symbol), 1);
        } else {
            index.delete(key);
        }
    }

    private makeNamespacedKey(name: string, namespace: string): string {
        return `${namespace}.${name}`;
    }
}
