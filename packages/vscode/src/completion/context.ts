import * as vscode from 'vscode';
import {nodes} from '@tanzz/thrift-core';

/** 查找指定行所在的顶层节点。 */
export function findBlockNode(doc: nodes.ThriftDocument, line: number): nodes.ThriftNode | undefined {
    const position = new vscode.Position(line, 0);
    return doc.body.find(node => node.range.contains(position));
}

/** 字段或方法参数的类型位置，包括已输入部分类型名的情况。 */
export function looksLikeTypeContext(beforeCursor: string): boolean {
    return /(?:^|[({,;])\s*\d+\s*:\s*(?:(?:required|optional)\s+)?[\w.]*$/.test(beforeCursor)
        || /[(,]\s*$/.test(beforeCursor);
}

/** 字段名由用户决定。区分已完成的类型和仍然期待类型的 required / optional。 */
export function isFieldNameContext(beforeCursor: string): boolean {
    return /^\s*\d+\s*:\s*(?:(?:required|optional)\s+)?(?!(?:required|optional)\b)[\w.]+(?:<[^<>]*>)?\s+\w*$/.test(beforeCursor);
}

/** 方法参数与注解都用括号，带字段编号的参数不应触发注解补全。 */
export function isInAnnotationContext(beforeCursor: string): boolean {
    const openIndex = beforeCursor.lastIndexOf('(');
    return openIndex > beforeCursor.lastIndexOf(')') && !/^\s*\d+\s*:/.test(beforeCursor.slice(openIndex + 1));
}

export function isInMethodContext(beforeCursor: string): boolean {
    return /^\s*\w+\s+\w*$/.test(beforeCursor) || /^\s*\w*$/.test(beforeCursor);
}

/** 匹配枚举字段的默认值或常量赋值，只在需要时查找对应的枚举。 */
export function findAssignedEnum(beforeCursor: string, doc: nodes.ThriftDocument): nodes.Enum | undefined {
    const match = /^\s*(?:\d+\s*:\s*(?:(?:required|optional)\s+)?|const\s+)?(\w+)\s+\w+\s*=\s*(?:\1\.)?\w*$/.exec(beforeCursor);
    if (!match) {
        return undefined;
    }
    return doc.body.find((node): node is nodes.Enum => nodes.isEnumNode(node) && node.name === match[1]);
}
