import {nodes} from '@tanzz/thrift-core';
import {config} from '@tanzz/thrift-core';
import {LruCache} from '@tanzz/thrift-core';
import {CacheManager} from '@tanzz/thrift-core'; // Import the new cache manager
import {createLineRange, rangeIntersectsLineRange} from '../utils/line-range';
import {BlockCache, BlockCacheValue, MemberCache, MemberCacheByBlock, MemberCacheValue, ThriftIssue} from '@tanzz/thrift-core';
import {hashText} from '@tanzz/thrift-core';
import {makeLineRangeKey} from '@tanzz/thrift-core';

// Using the improved CacheManager for diagnostic caches
const cacheManager = CacheManager.getInstance();

// Register cache configurations with additional options
cacheManager.registerCache('diagnostics-blocks', {
    maxSize: config.cache.diagnosticsBlocks.maxSize,
    ttl: config.cache.diagnosticsBlocks.ttlMs,
    lruK: config.cache.diagnosticsBlocks.lruK,
    evictionThreshold: config.cache.diagnosticsBlocks.evictionThreshold ?? 0.8
});

cacheManager.registerCache('diagnostics-members', {
    maxSize: config.cache.diagnosticsMembers.maxSize,
    ttl: config.cache.diagnosticsMembers.ttlMs,
    lruK: config.cache.diagnosticsMembers.lruK,
    evictionThreshold: config.cache.diagnosticsMembers.evictionThreshold ?? 0.8
});

/**
 * 创建块级诊断缓存。
 * @returns 块级缓存实例
 */
export function createBlockCache(): BlockCache {
    // For backward compatibility, return a wrapper around the original LruCache
    return new LruCache<string, BlockCacheValue>(
        config.cache.diagnosticsBlocks.maxSize,
        config.cache.diagnosticsBlocks.ttlMs
    );
}

/**
 * 创建成员缓存的分块容器。
 * @returns 成员分块缓存实例
 */
export function createMemberCacheByBlock(): MemberCacheByBlock {
    return new LruCache<string, MemberCache>(
        config.cache.diagnosticsBlocks.maxSize,
        config.cache.diagnosticsBlocks.ttlMs
    );
}

/**
 * 创建成员级缓存。
 * @returns 成员缓存实例
 */
export function createMemberCache(): MemberCache {
    return new LruCache<string, MemberCacheValue>(
        config.cache.diagnosticsMembers.maxSize,
        config.cache.diagnosticsMembers.ttlMs
    );
}

type RangedNode = {range: {start: {line: number}; end: {line: number}}};

// Siblings appear in source order. Locate the first possible intersection
// once per issue, then distribute to every overlapping sibling in rule order.
function groupIssues(siblings: RangedNode[], issues: ThriftIssue[]): ThriftIssue[][] {
    const groups: ThriftIssue[][] = siblings.map(() => []);
    if (issues.length === 0 || siblings.length === 0) {
        return groups;
    }
    const ordered = siblings.every(({range}, i) => i === 0 ||
        (siblings[i - 1].range.end.line <= range.end.line && siblings[i - 1].range.start.line <= range.start.line));
    if (!ordered) {
        // Parser recovery can produce overlapping, out-of-order ranges.
        return siblings.map(({range}) => {
            const lines = createLineRange(range.start.line, range.end.line);
            return issues.filter(issue => rangeIntersectsLineRange(issue.range, lines));
        });
    }
    for (const issue of issues) {
        let low = 0;
        let high = siblings.length;
        while (low < high) {
            const mid = Math.floor((low + high) / 2);
            if (siblings[mid].range.end.line < issue.range.start.line) {
                low = mid + 1;
            } else {
                high = mid;
            }
        }
        for (let i = low; i < siblings.length && siblings[i].range.start.line <= issue.range.end.line; i++) {
            groups[i].push(issue);
        }
    }
    return groups;
}

/**
 * 构建指定块节点内的成员缓存。
 * @param node 块节点
 * @param lines 文档行内容
 * @param issues 当前诊断问题
 * @returns 成员缓存
 */
export function buildMemberCacheForNode(
    node: nodes.ThriftDocument['body'][number],
    lines: string[],
    issues: ThriftIssue[]
) {
    const cache = createMemberCache();
    let members: RangedNode[] = [];
    if (node.type === nodes.ThriftNodeType.Struct || node.type === nodes.ThriftNodeType.Union || node.type === nodes.ThriftNodeType.Exception) {
        members = (node ).fields;
    } else if (node.type === nodes.ThriftNodeType.Enum) {
        members = (node ).members;
    } else if (node.type === nodes.ThriftNodeType.Service) {
        members = (node ).functions;
    }

    const groups = groupIssues(members, issues);
    for (const [i, member] of members.entries()) {
        const startLine = member.range.start.line;
        const endLine = member.range.end.line;
        const memberText = startLine === endLine ? lines[startLine] ?? '' : lines.slice(startLine, endLine + 1).join('\n');
        const range = createLineRange(startLine, endLine);
        cache.set(makeLineRangeKey(range), {
            range,
            hash: hashText(memberText),
            issues: groups[i]
        });
    }
    return cache;
}

/**
 * 一次遍历构建块级和成员级缓存。
 * @param ast 当前 AST
 * @param lines 文档行内容
 * @param issues 当前诊断问题
 * @returns 块级和成员级缓存
 */
export function buildAnalysisCaches(ast: nodes.ThriftDocument, lines: string[], issues: ThriftIssue[]) {
    const blocks = createBlockCache();
    const members = createMemberCacheByBlock();
    const groups = groupIssues(ast.body, issues);
    for (const [i, node] of ast.body.entries()) {
        const startLine = node.range.start.line;
        const endLine = node.range.end.line;
        const key = makeLineRangeKey(createLineRange(startLine, endLine));
        const blockText = lines.slice(startLine, endLine + 1).join('\n');
        blocks.set(key, {hash: hashText(blockText), issues: groups[i]});
        members.set(key, buildMemberCacheForNode(node, lines, groups[i]));
    }
    return {blocks, members};
}
