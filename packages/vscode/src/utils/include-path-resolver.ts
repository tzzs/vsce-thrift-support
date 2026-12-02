import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import {resolveIncludeFromBases} from '@tanzz/thrift-core';

/**
 * 返回包含指定文件的工作区根目录。
 *
 * 多根工作区下必须挑出真正包含该文件的那个根，否则跨根解析会指向错误的边界。
 * @param uri 目标文件
 * @returns 工作区根目录的绝对路径；找不到时返回 undefined
 */
export function getWorkspaceRootForUri(uri: vscode.Uri): string | undefined {
    for (const folder of vscode.workspace.workspaceFolders ?? []) {
        const relative = path.relative(folder.uri.fsPath, uri.fsPath);
        if (relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative))) {
            return folder.uri.fsPath;
        }
    }
    return undefined;
}

/**
 * 返回包含指定目录的工作区根目录。
 *
 * 与 getWorkspaceRootForUri 相同，但入参是目录路径本身，
 * 供只有 documentDir 的调用点复用（例如定义查找）。
 * @param dir 目标目录的绝对路径
 * @returns 工作区根目录的绝对路径；找不到时返回 undefined
 */
export function getWorkspaceRootForDir(dir: string): string | undefined {
    for (const folder of vscode.workspace.workspaceFolders ?? []) {
        const relative = path.relative(folder.uri.fsPath, dir);
        if (relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative))) {
            return folder.uri.fsPath;
        }
    }
    return undefined;
}

/**
 * 只凭目录路径构造 include 候选基准目录。
 * @param documentDir 当前文件所在目录
 * @returns 去重后的候选基准目录，文件目录优先
 */
export function getIncludeBaseDirsForDir(documentDir: string): string[] {
    const workspaceRoot = getWorkspaceRootForDir(documentDir);
    if (workspaceRoot === undefined || workspaceRoot === documentDir) {
        return [documentDir];
    }
    return [documentDir, workspaceRoot];
}

/**
 * 构造 include 解析的候选基准目录，按优先级从高到低排列。
 *
 * 当前文件所在目录始终优先，保证文件旁的 include 语义不变；
 * 项目根目录作为回退，让以项目根为基准书写的路径也能解析（issue #88）。
 * @param documentUri 当前文件
 * @returns 去重后的候选基准目录
 */
export function getIncludeBaseDirs(documentUri: vscode.Uri): string[] {
    const documentDir = path.dirname(documentUri.fsPath);
    const workspaceRoot = getWorkspaceRootForUri(documentUri);
    if (workspaceRoot === undefined || workspaceRoot === documentDir) {
        return [documentDir];
    }
    return [documentDir, workspaceRoot];
}

/**
 * 同步解析 include 路径，先按文件目录、再按项目根目录依次尝试。
 *
 * 使用同步存在性检查，因为多数调用点位于同步的 provider 路径上。
 * @param includePath include 指令中的原始路径
 * @param documentUri 当前文件
 * @returns 解析到的绝对路径；找不到或越界时返回 undefined
 */
export function resolveIncludePathSync(includePath: string, documentUri: vscode.Uri): string | undefined {
    const bases = getIncludeBaseDirs(documentUri);
    const boundaryDir = getWorkspaceRootForUri(documentUri) ?? bases[0];
    return resolveIncludeFromBases(includePath, bases, boundaryDir, candidate => fileExists(candidate));
}

/**
 * 解析 include 路径；与同步版本的区别在于它总能返回一个候选路径。
 *
 * 用于「解析不到实体文件也要能构造 URI」的调用点，例如定义查找需要
 * 保留原有行为：即便文件缺失也返回最可能的路径。
 * @param includePath include 指令中的原始路径
 * @param documentUri 当前文件
 * @returns 解析到的路径；越界时返回 undefined
 */
export function resolveIncludePathSyncLoose(includePath: string, documentUri: vscode.Uri): string | undefined {
    const resolved = resolveIncludePathSync(includePath, documentUri);
    if (resolved !== undefined) {
        return resolved;
    }
    const bases = getIncludeBaseDirs(documentUri);
    const boundaryDir = getWorkspaceRootForUri(documentUri) ?? bases[0];
    return resolveIncludeFromBases(includePath, bases, boundaryDir, () => true);
}

function fileExists(candidate: string): boolean {
    try {
        return fs.existsSync(candidate);
    } catch {
        return false;
    }
}
