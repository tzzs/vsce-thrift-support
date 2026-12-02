import * as path from 'path';

/**
 * 安全解析 include 路径，确保 resolved 路径不会逃逸出 boundaryDir。
 * @param includePath - include 指令中的路径（可能包含 .. 遍历）
 * @param resolveFrom - 解析相对路径的基准目录（通常是 include 文件的所在目录）
 * @param boundaryDir - 边界检查目录，resolved 路径必须在此目录内（默认与 resolveFrom 相同）
 * @returns 安全解析后的绝对路径，若路径逃逸则返回 undefined
 */
export function safeResolveIncludePath(
    includePath: string,
    resolveFrom: string,
    boundaryDir: string = resolveFrom
): string | undefined {
    if (path.isAbsolute(includePath)) {
        const resolved = path.normalize(includePath);
        if (!isWithinDir(resolved, boundaryDir)) {
            return undefined;
        }
        return resolved;
    }
    const resolved = path.normalize(path.resolve(resolveFrom, includePath));
    if (!isWithinDir(resolved, boundaryDir)) {
        return undefined;
    }
    return resolved;
}

/**
 * 按给定顺序依次在多个基准目录下解析 include 路径，返回第一个真实存在的文件。
 *
 * 这条链路解决的问题：`include` 里的路径可能相对于当前文件所在目录书写，
 * 也可能相对于项目根目录书写（issue #88）。仅用文件目录解析会让后者失效。
 *
 * 顺序即优先级：调用方先放入当前文件目录，再放入项目根目录，
 * 因此文件旁的同名 include 仍然优先。每个候选都要通过 boundaryDir 的逃逸检查。
 *
 * @param includePath - include 指令中的路径（可能包含 .. 遍历）
 * @param baseDirs - 候选基准目录，按优先级从高到低排列
 * @param boundaryDir - 边界检查目录，resolved 路径必须在此目录内
 * @param exists - 判定候选路径是否真实存在的回调（由调用方提供同步或缓存实现）
 * @returns 第一个存在的安全绝对路径；全部不存在或全部逃逸时返回 undefined
 */
export function resolveIncludeFromBases(
    includePath: string,
    baseDirs: readonly string[],
    boundaryDir: string,
    exists: (candidate: string) => boolean
): string | undefined {
    for (const baseDir of baseDirs) {
        const candidate = safeResolveIncludePath(includePath, baseDir, boundaryDir);
        if (candidate !== undefined && exists(candidate)) {
            return candidate;
        }
    }
    return undefined;
}

function isWithinDir(target: string, dir: string): boolean {
    const normalizedDir = path.normalize(dir) + path.sep;
    return target.startsWith(normalizedDir) || target === path.normalize(dir);
}
