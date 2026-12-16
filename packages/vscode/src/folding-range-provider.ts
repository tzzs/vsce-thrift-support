import * as vscode from 'vscode';
import {ThriftParser} from '@tanzz/thrift-core';
import {nodes} from '@tanzz/thrift-core';
import {ErrorHandler} from '@tanzz/thrift-core';
import {stripCommentsFromLine} from '@tanzz/thrift-core';
import {CoreDependencies} from './utils/dependencies';

/**
 * ThriftFoldingRangeProvider：提供折叠范围。
 */

export class ThriftFoldingRangeProvider implements vscode.FoldingRangeProvider {
    private readonly results = new WeakMap<vscode.TextDocument, {version: number; ranges: vscode.FoldingRange[]}>();
    private errorHandler: ErrorHandler;

    constructor(deps?: Partial<CoreDependencies>) {
        this.errorHandler = deps?.errorHandler ?? new ErrorHandler();
    }

    /**
     * 返回文档的折叠范围列表。
     */
    public provideFoldingRanges(
        document: vscode.TextDocument,
        _context: vscode.FoldingContext,
        token: vscode.CancellationToken
    ): vscode.ProviderResult<vscode.FoldingRange[]> {
        try {
            if (token.isCancellationRequested) {
                return [];
            }
            const cached = this.results.get(document);
            if (cached && cached.version === document.version) {
                return cached.ranges;
            }
            const ranges: vscode.FoldingRange[] = [];
            const text = document.getText();
            const lines = text.split('\n');

            if (lines.length === 0) {
                return ranges;
            }

            const ast = ThriftParser.parseWithCacheByVersion(document.uri.fsPath, text, document.version);
            for (const node of ast.body) {
                if (token.isCancellationRequested) {
                    return ranges;
                }
                if (node.type === nodes.ThriftNodeType.Struct ||
                    node.type === nodes.ThriftNodeType.Union ||
                    node.type === nodes.ThriftNodeType.Exception ||
                    node.type === nodes.ThriftNodeType.Enum ||
                    node.type === nodes.ThriftNodeType.Service ||
                    node.type === nodes.ThriftNodeType.Interaction) {
                    const range = this.getTypeBlockRange(node, lines);
                    if (range) {
                        ranges.push(range);
                    }
                }
            }

            ranges.push(...this.collectBlockCommentRanges(lines, token));
            const codeLines = this.stripCommentText(lines);
            ranges.push(...this.collectParenthesisRanges(codeLines, token));
            ranges.push(...this.collectBracketRanges(codeLines, token));

            if (typeof document.version === 'number' && !token.isCancellationRequested) {
                this.results.set(document, {version: document.version, ranges});
            }
            return ranges;
        } catch (error) {
            this.errorHandler.handleError(error, {
                component: 'ThriftFoldingRangeProvider',
                operation: 'provideFoldingRanges',
                filePath: document.uri.fsPath
            });
            return [];
        }
    }

    private stripCommentText(lines: string[]): string[] {
        const state = {inBlock: false};
        return lines.map(line => stripCommentsFromLine(line, state));
    }

    private getTypeBlockRange(node: nodes.ThriftNode, lines: string[]): vscode.FoldingRange | undefined {
        const startLine = node.range.start.line;
        if (startLine >= lines.length) {
            return undefined;
        }
        const endLine = Math.min(lines.length - 1, node.range.end.line - 1);
        if (endLine <= startLine) {
            return undefined;
        }
        let foldEnd = endLine;
        const closingLine = lines[endLine] || '';
        if (closingLine.trim().startsWith('}')) {
            foldEnd = endLine - 1;
        }
        if (foldEnd <= startLine) {
            return undefined;
        }
        return new vscode.FoldingRange(startLine, foldEnd);
    }

    private collectBlockCommentRanges(lines: string[], token: vscode.CancellationToken): vscode.FoldingRange[] {
        const ranges: vscode.FoldingRange[] = [];
        let inBlockComment = false;
        let blockStart = -1;

        for (let i = 0; i < lines.length; i++) {
            if (token.isCancellationRequested) {
                break;
            }
            const trimmed = lines[i].trim();
            if (!inBlockComment && trimmed.startsWith('/*')) {
                inBlockComment = true;
                blockStart = i;
                if (trimmed.includes('*/') && !trimmed.startsWith('*/')) {
                    ranges.push(new vscode.FoldingRange(blockStart, i));
                    inBlockComment = false;
                    blockStart = -1;
                }
                continue;
            }
            if (inBlockComment && trimmed.includes('*/')) {
                ranges.push(new vscode.FoldingRange(blockStart, i));
                inBlockComment = false;
                blockStart = -1;

                for (let checkLine = i + 1; checkLine < Math.min(i + 10, lines.length); checkLine++) {
                    const nextLine = lines[checkLine].trim();
                    if (!nextLine || nextLine.startsWith('//')) {
                        continue;
                    }
                    if (/^(struct|union|exception|enum|senum|service|interaction)\b/.test(nextLine)) {
                        const structEnd = this.findMatchingBracket(lines, checkLine, '{', '}');
                        if (structEnd > checkLine) {
                            ranges.push(new vscode.FoldingRange(checkLine, structEnd));
                        }
                        break;
                    }
                    break;
                }
            }
        }

        return ranges;
    }

    private collectParenthesisRanges(lines: string[], token: vscode.CancellationToken): vscode.FoldingRange[] {
        const ranges: vscode.FoldingRange[] = [];
        for (let i = 0; i < lines.length; i++) {
            if (token.isCancellationRequested) {
                break;
            }
            const line = lines[i];
            for (let j = 0; j < line.length; j++) {
                if (line[j] === '(' && this.isFunctionContext(lines, i, j)) {
                    const closeParenLine = this.findMatchingParen(lines, i, j);
                    if (closeParenLine > i) {
                        ranges.push(new vscode.FoldingRange(i, closeParenLine));
                    }
                }
            }
        }
        return ranges;
    }

    private collectBracketRanges(lines: string[], token: vscode.CancellationToken): vscode.FoldingRange[] {
        const ranges: vscode.FoldingRange[] = [];
        for (let i = 0; i < lines.length; i++) {
            if (token.isCancellationRequested) {
                break;
            }
            const trimmed = lines[i].trim();
            if (trimmed.includes('[')) {
                const listEnd = this.findMatchingBracket(lines, i, '[', ']');
                if (listEnd > i) {
                    ranges.push(new vscode.FoldingRange(i, listEnd));
                }
            }

            if (trimmed.includes('{') && !trimmed.includes('}') && !this.isTypeBlock(lines, i)) {
                const mapEnd = this.findMatchingBracket(lines, i, '{', '}');
                if (mapEnd > i) {
                    ranges.push(new vscode.FoldingRange(i, mapEnd));
                }
            }
        }
        return ranges;
    }

    private isFunctionContext(lines: string[], lineIndex: number, charIndex: number): boolean {
        const line = lines[lineIndex];
        const beforeParen = line.substring(0, charIndex);
        return /\b[A-Za-z_][A-Za-z0-9_]*\s+\w+\s*$/.test(beforeParen) ||
            /\bthrows\s*$/.test(beforeParen) ||
            /\b(oneway\s+)?[A-Za-z_][A-Za-z0-9_<>.,\s]+\s+\w+\s*$/.test(beforeParen);
    }

    private isTypeBlock(lines: string[], lineIndex: number): boolean {
        const line = lines[lineIndex].trim();
        if (line.match(/^(struct|union|exception|enum|senum|service|interaction)\b/)) {
            return true;
        }
        for (let i = Math.max(0, lineIndex - 3); i < lineIndex; i++) {
            const prevLine = lines[i].trim();
            if (prevLine.match(/^(struct|union|exception|enum|senum|service|interaction)\b/)) {
                return true;
            }
        }
        return false;
    }

    private findMatchingBracket(lines: string[], startLine: number, open: string, close: string): number {
        let depth = 0;
        let inString = false;
        let stringChar = '';

        for (let i = startLine; i < lines.length; i++) {
            const line = lines[i];
            for (let j = 0; j < line.length; j++) {
                const char = line[j];

                if (!inString && (char === '"' || char === '\'')) {
                    inString = true;
                    stringChar = char;
                } else if (inString && char === stringChar && line[j - 1] !== '\\') {
                    inString = false;
                    stringChar = '';
                } else if (!inString) {
                    if (char === open) {
                        depth++;
                    } else if (char === close) {
                        depth--;
                        if (depth === 0) {
                            return i;
                        }
                    }
                }
            }
        }
        return -1;
    }

    private findMatchingParen(lines: string[], startLine: number, startChar: number): number {
        let depth = 0;
        let inString = false;
        let stringChar = '';

        for (let i = startLine; i < lines.length; i++) {
            const line = lines[i];
            for (let j = i === startLine ? startChar : 0; j < line.length; j++) {
                const char = line[j];

                if (!inString && (char === '"' || char === '\'')) {
                    inString = true;
                    stringChar = char;
                } else if (inString && char === stringChar && line[j - 1] !== '\\') {
                    inString = false;
                    stringChar = '';
                } else if (!inString) {
                    if (char === '(') {
                        depth++;
                    } else if (char === ')') {
                        depth--;
                        if (depth === 0) {
                            return i;
                        }
                    }
                }
            }
        }
        return -1;
    }
}

/**
 * 注册 FoldingRangeProvider。
 */
export function registerFoldingRangeProvider(context: vscode.ExtensionContext, deps?: Partial<CoreDependencies>) {
    const provider = new ThriftFoldingRangeProvider(deps);
    const disposable = vscode.languages.registerFoldingRangeProvider('thrift', provider);
    context.subscriptions.push(disposable);
}
