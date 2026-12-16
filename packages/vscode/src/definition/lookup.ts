import * as vscode from 'vscode';
import {nodes} from '@tanzz/thrift-core';
import {ThriftParser} from '@tanzz/thrift-core';
import {CacheManager} from '@tanzz/thrift-core';
import {config} from '@tanzz/thrift-core';
import {createLocation} from '../utils/vscode-utils';
import {ErrorHandler} from '@tanzz/thrift-core';

export class DefinitionLookup {
    private readonly decoder = new TextDecoder('utf-8');

    constructor(private readonly cacheManager: CacheManager) {
    }

    public findDefinitionInDocument(
        uri: vscode.Uri,
        text: string,
        typeName: string,
        sourceRange?: vscode.Range,
        version?: number
    ): vscode.Location | undefined {
        const uriKey = uri.toString();
        const rangeKey = sourceRange === undefined
            ? 'any'
            : `${sourceRange.start.line}:${sourceRange.start.character}-${sourceRange.end.line}:${sourceRange.end.character}`;
        // Version identifies in-editor content; for unversioned disk reads use an
        // O(1) fingerprint instead of hashing the whole file on every jump. The
        // file watcher clears this cache when an include changes on disk.
        const contentKey = version !== undefined
            ? `v${version}`
            : `n${text.length}:${text.slice(0, 64)}:${text.slice(-64)}`;
        const cacheKey = `document_${uriKey}_${typeName}_${contentKey}_${rangeKey}`;
        const cached = this.cacheManager.get<vscode.Location[]>('document', cacheKey);
        if (cached !== undefined) {
            return cached[0];
        }
        // A declaration necessarily contains the literal identifier. Keep
        // cache hits constant-time and only filter cold scans before parsing.
        if (!text.includes(typeName)) {
            return undefined;
        }

        // Versioned parses reuse the AST cache. Unversioned files (disk reads,
        // workspace index text) are parsed directly: the content-hash cache
        // hashes every scanned file, which is pure overhead on a cold scan.
        // Repeated lookups are still served by the location cache below.
        const ast = version !== undefined
            ? ThriftParser.parseWithCacheByVersion(uriKey, text, version)
            : new ThriftParser(text).parse();

        let foundLocation: vscode.Location | undefined;
        this.traverseAST(ast, (node) => {
            if (isCurrentDeclarationCandidate(node) && node.name === typeName) {
                const location = createLocation(uri, node.range);
                if (sourceRange !== undefined && rangeContainsNodeName(node, sourceRange)) {
                    foundLocation = location;
                    return false;
                }
                if (isLookupTargetNode(node)) {
                    foundLocation ??= location;
                }
            }
            return true;
        });

        const locations = foundLocation ? [foundLocation] : [];
        this.cacheManager.set('document', cacheKey, locations);
        return foundLocation;
    }

    public async findDefinitionInWorkspace(typeName: string): Promise<vscode.Location[]> {
        const cacheKey = `workspace_${typeName}`;
        const cached = this.cacheManager.get<vscode.Location[]>('workspace', cacheKey);
        if (cached) {
            return cached;
        }

        const locations: vscode.Location[] = [];
        if (vscode.workspace === undefined) {
            ErrorHandler.getInstance().handleWarning('vscode.workspace is missing, falling back to empty file list', {
                component: 'DefinitionLookup',
                operation: 'findDefinitionInWorkspace'
            });
            this.cacheManager.set('workspace', cacheKey, locations);
            return locations;
        }
        const files = await vscode.workspace.findFiles(config.filePatterns.thrift);

        for (const file of files) {
            try {
                const openDoc = vscode.workspace.textDocuments.find(d => d.uri.toString() === file.toString());
                let text = '';
                let version: number | undefined;
                if (openDoc) {
                    text = openDoc.getText();
                    version = openDoc.version;
                } else {
                    const content = await vscode.workspace.fs.readFile(file);
                    text = this.decoder.decode(content);
                }

                const def = this.findDefinitionInDocument(file, text, typeName, undefined, version);
                if (def) {
                    locations.push(def);
                }
            } catch {
                continue;
            }
        }

        this.cacheManager.set('workspace', cacheKey, locations);
        return locations;
    }

    private traverseAST(node: nodes.ThriftNode, callback: (node: nodes.ThriftNode) => boolean): boolean {
        if (!callback(node)) {
            return false;
        }

        if (node.type === nodes.ThriftNodeType.Document) {
            const doc = node;
            if (doc.body.length > 0) {
                for (const item of doc.body) {
                    if (!this.traverseAST(item, callback)) {
                        return false;
                    }
                }
            }
        } else if (node.type === nodes.ThriftNodeType.Struct ||
            node.type === nodes.ThriftNodeType.Union ||
            node.type === nodes.ThriftNodeType.Exception) {
            const struct = node;
            for (const field of struct.fields) {
                if (!this.traverseAST(field, callback)) {
                    return false;
                }
            }
        } else if (node.type === nodes.ThriftNodeType.Enum) {
            const enumNode = node;
            for (const member of enumNode.members) {
                if (!this.traverseAST(member, callback)) {
                    return false;
                }
            }
        } else if (node.type === nodes.ThriftNodeType.Service) {
            const service = node;
            for (const func of service.functions) {
                if (!this.traverseAST(func, callback)) {
                    return false;
                }
            }
        } else if (node.type === nodes.ThriftNodeType.Interaction) {
            const interaction = node;
            for (const func of interaction.functions) {
                if (!this.traverseAST(func, callback)) {
                    return false;
                }
            }
        } else if (node.type === nodes.ThriftNodeType.Function) {
            const func = node;
            for (const arg of func.arguments) {
                if (!this.traverseAST(arg, callback)) {
                    return false;
                }
            }
            for (const throwNode of func.throws) {
                if (!this.traverseAST(throwNode, callback)) {
                    return false;
                }
            }
        }

        return true;
    }
}

function rangeContainsNodeName(node: nodes.ThriftNode, sourceRange: vscode.Range): boolean {
    if (node.nameRange === undefined) {
        return false;
    }
    return node.nameRange.start.line === sourceRange.start.line &&
        sourceRange.start.character >= node.nameRange.start.character &&
        sourceRange.end.character <= node.nameRange.end.character;
}

function isCurrentDeclarationCandidate(node: nodes.ThriftNode): boolean {
    return node.type === nodes.ThriftNodeType.Const ||
        node.type === nodes.ThriftNodeType.Typedef ||
        node.type === nodes.ThriftNodeType.Enum ||
        node.type === nodes.ThriftNodeType.EnumMember ||
        node.type === nodes.ThriftNodeType.Struct ||
        node.type === nodes.ThriftNodeType.Union ||
        node.type === nodes.ThriftNodeType.Exception ||
        node.type === nodes.ThriftNodeType.Service ||
        node.type === nodes.ThriftNodeType.Interaction ||
        node.type === nodes.ThriftNodeType.Function;
}

function isLookupTargetNode(node: nodes.ThriftNode): boolean {
    return node.type === nodes.ThriftNodeType.Const ||
        node.type === nodes.ThriftNodeType.Typedef ||
        node.type === nodes.ThriftNodeType.Enum ||
        node.type === nodes.ThriftNodeType.Struct ||
        node.type === nodes.ThriftNodeType.Union ||
        node.type === nodes.ThriftNodeType.Exception ||
        node.type === nodes.ThriftNodeType.Service ||
        node.type === nodes.ThriftNodeType.Interaction;
}

