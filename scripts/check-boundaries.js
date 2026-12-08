#!/usr/bin/env node

const fs = require('fs');
const path = require('path');

const root = path.resolve(__dirname, '..');
const failures = [];

function read(relativePath) {
    return fs.readFileSync(path.join(root, relativePath), 'utf8');
}

function expect(condition, message) {
    if (!condition) {
        failures.push(message);
    }
}

function collectTypeScriptFiles(relativeDir) {
    const files = [];
    const walk = (directory) => {
        for (const entry of fs.readdirSync(path.join(root, directory), {withFileTypes: true})) {
            const relativePath = path.posix.join(directory, entry.name);
            if (entry.isDirectory()) {
                walk(relativePath);
            } else if (entry.isFile() && entry.name.endsWith('.ts')) {
                files.push(relativePath);
            }
        }
    };
    walk(relativeDir);
    return files;
}

function importsModule(source, moduleName) {
    const escaped = moduleName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    return new RegExp(`(?:from\\s*['"]${escaped}['"]|require\\(\\s*['"]${escaped}['"]\\s*\\))`).test(source);
}

const corePackage = JSON.parse(read('packages/core/package.json'));
const coreDependencies = {
    ...(corePackage.dependencies ?? {}),
    ...(corePackage.devDependencies ?? {})
};
expect(
    coreDependencies.vscode === undefined && coreDependencies['@types/vscode'] === undefined,
    'packages/core/package.json must not depend on vscode or @types/vscode'
);

for (const file of collectTypeScriptFiles('packages/core/src')) {
    expect(!importsModule(read(file), 'vscode'), `${file} must not import the VS Code API`);
}

for (const file of collectTypeScriptFiles('packages/cli/src')) {
    expect(!importsModule(read(file), 'vscode'), `${file} must not import the VS Code API`);
}

for (const file of collectTypeScriptFiles('packages/vscode/src')) {
    const source = read(file);
    expect(
        !importsModule(source, '@tanzz/thrift-cli') &&
            !/from\s*['"][^'"]*packages\/cli\//.test(source),
        `${file} must not depend on the CLI package`
    );
}

if (failures.length > 0) {
    console.error('Package boundary check failed:');
    for (const failure of failures) {
        console.error(`- ${failure}`);
    }
    process.exit(1);
}

console.log('Package boundary check passed.');
