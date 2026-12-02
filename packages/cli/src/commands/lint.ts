/**
 * lint 命令：运行诊断规则，检查语法和语义错误。
 */
import * as fs from 'fs';
import * as path from 'path';
import {ThriftParser, analyzeThriftAst, collectTypesFromAst, collectIncludes, DiagnosticSeverity, safeResolveIncludePath} from '@tanzz/thrift-core';
import type {ThriftIssue} from '@tanzz/thrift-core';
import type {ParsedArgs} from '../args';
import {findConfigFile} from '../config';
import type {ThriftCliConfig} from '../config';
import {formatIssuesText, formatIssuesJson} from '../output';

export function runLint(files: string[], args: ParsedArgs, config: ThriftCliConfig = {}): number {
    if (files.length === 0) {
        process.stderr.write('Error: No files specified.\n');
        return 2;
    }

    const severityFilter = args.severity ?? config.lint?.severity ?? 'all';
    let totalIssues = 0;
    const allJsonIssues: object[] = [];

    for (const filePath of files) {
        let content: string;
        try {
            content = fs.readFileSync(filePath, 'utf-8');
        } catch (error) {
            process.stderr.write(`Error: Cannot read "${filePath}": ${error instanceof Error ? error.message : String(error)}\n`);
            return 3;
        }

        let issues: ThriftIssue[];
        try {
            const lines = content.split('\n');
            const ast = ThriftParser.parseContentWithCache(filePath, content);
            const includedTypes = resolveIncludeTypes(ast, filePath, args.includePaths);
            issues = analyzeThriftAst(ast, lines, includedTypes, undefined, undefined, config.diagnostics);
        } catch (error) {
            process.stderr.write(`Error: Analysis failed for "${filePath}": ${error instanceof Error ? error.message : String(error)}\n`);
            return 3;
        }

        // Filter by severity
        if (severityFilter !== 'all') {
            const targetSeverity = severityFilter === 'error' ? DiagnosticSeverity.Error : DiagnosticSeverity.Warning;
            issues = issues.filter(issue => issue.severity <= targetSeverity);
        }

        if (issues.length === 0) {continue;}
        totalIssues += issues.length;

        if (args.json) {
            allJsonIssues.push(...formatIssuesJson(filePath, issues));
        } else if (!args.quiet) {
            process.stdout.write(formatIssuesText(filePath, issues) + '\n');
        }
    }

    if (args.json) {
        process.stdout.write(JSON.stringify(allJsonIssues, null, 2) + '\n');
    }

    if (!args.quiet && !args.json && totalIssues > 0) {
        process.stderr.write(`\n${totalIssues} issue(s) found.\n`);
    }

    return totalIssues > 0 ? 1 : 0;
}

/**
 * 推断文件所属的项目根目录。
 *
 * 优先使用 `.thriftrc.json` 所在目录，与 format/lint 的配置语义一致；
 * 没有配置文件时回退到 VCS 根（`.git`），因为 issue #88 的场景里
 * include 就是按仓库根书写，用户不一定写了 `.thriftrc.json`。
 * @param fileDir 文件所在目录
 * @returns 项目根目录绝对路径；两者都找不到时返回 undefined
 */
function findProjectRoot(fileDir: string): string | undefined {
    const configPath = findConfigFile(fileDir);
    if (configPath !== null) {
        return path.dirname(configPath);
    }
    return findVcsRoot(fileDir);
}

/**
 * 从给定目录向上查找 `.git`，返回其所在目录。
 * @param startDir 起始目录
 * @returns 仓库根目录绝对路径；找不到时返回 undefined
 */
function findVcsRoot(startDir: string): string | undefined {
    let dir = path.resolve(startDir);
    const root = path.parse(dir).root;
    while (true) {
        if (fs.existsSync(path.join(dir, '.git'))) {
            return dir;
        }
        const parent = path.dirname(dir);
        if (parent === dir || dir === root) {
            return undefined;
        }
        dir = parent;
    }
}

/**
 * 从 AST include 节点中解析 include 文件的类型。
 * 使用 AST 而非原始正则，以避免匹配注释中的 include 指令。
 */
function resolveIncludeTypes(
    ast: ReturnType<typeof ThriftParser.parseContentWithCache>,
    filePath: string,
    includePaths: string[]
): Map<string, string> | undefined {
    const includedTypes = new Map<string, string>();
    // 文件所在目录优先，其后是项目根目录，最后是显式 --include-path。
    // 项目根回退让以项目根为基准书写的 include 也能解析（issue #88）。
    const fileDir = path.dirname(filePath);
    const projectRoot = findProjectRoot(fileDir);
    const searchDirs = projectRoot === undefined || projectRoot === fileDir
        ? [fileDir, ...includePaths]
        : [fileDir, projectRoot, ...includePaths];

    for (const includeNode of collectIncludes(ast)) {
        const includeName = includeNode.path;
        const alias = path.basename(includeName, '.thrift');

        for (const dir of searchDirs) {
            const resolvedPath = safeResolveIncludePath(includeName, dir, dir);
            if (resolvedPath === undefined) { continue; }
            if (fs.existsSync(resolvedPath)) {
                try {
                    const includeContent = fs.readFileSync(resolvedPath, 'utf-8');
                    const includeAst = ThriftParser.parseContentWithCache(resolvedPath, includeContent);
                    const types = collectTypesFromAst(includeAst);
                    for (const [name, kind] of types) {
                        includedTypes.set(`${alias}.${name}`, kind);
                    }
                } catch {
                    // Skip unreadable include files
                }
                break;
            }
        }
    }

    return includedTypes.size > 0 ? includedTypes : undefined;
}
