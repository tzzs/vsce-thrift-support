import {hashContent} from './cache-expiry';

export interface LineRangeKey {
    startLine: number;
    endLine: number;
}

export function makeLineRangeKey(range: LineRangeKey): string {
    return `${range.startLine}-${range.endLine}`;
}

export function makeUriRangeKey(uri: string, range: LineRangeKey): string {
    return `${uri}:${makeLineRangeKey(range)}`;
}

/**
 * 生成 AST 缓存键。
 * 有版本号时版本即可唯一标识内容，直接使用 `uri@v<version>`，避免每次
 * 解析都对全文做 SHA-256；无版本号（磁盘内容、无版本文档）才回退到内容哈希。
 * @param uri 文档 URI
 * @param content 文档内容
 * @param version 版本号（可选）
 * @returns 缓存键
 */
export function makeUriContentKey(uri: string, content: string, version?: number): string {
    if (version !== undefined) {
        return `${uri}@v${version}`;
    }
    const hash = hashContent(content, true);
    return `${uri}@${hash}`;
}
