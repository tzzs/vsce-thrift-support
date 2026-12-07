#!/usr/bin/env node

const {execFileSync} = require('child_process');

const failures = [];
const rangeIndex = process.argv.indexOf('--range');
const range = rangeIndex !== -1 ? process.argv[rangeIndex + 1] : null;

if (!range) {
    console.error('Usage: node scripts/check-conventional-commits.js --range <rev-range>');
    process.exit(2);
}

function git(...args) {
    return execFileSync('git', args, {encoding: 'utf8'}).trim();
}

const CONVENTIONAL_SUBJECT = /^(build|chore|ci|docs|feat|fix|perf|refactor|revert|style|test)(\([a-z0-9._/-]+\))?!?: .+/;

const subjects = git('log', '--no-merges', '--format=%H%x1f%an%x1f%ae%x1f%s', range)
    .split('\n')
    .filter(Boolean)
    .map((line) => {
        const [hash, authorName, authorEmail, subject] = line.split('\x1f');
        return {hash, authorName, authorEmail, subject};
    })
    // release-please merges and bot activity carry their own contract.
    .filter((commit) => !commit.authorEmail.endsWith('[bot]'))
    .filter((commit) => !/^Merge /.test(commit.subject));

for (const commit of subjects) {
    if (!CONVENTIONAL_SUBJECT.test(commit.subject)) {
        failures.push(`${commit.hash.slice(0, 8)} "${commit.subject}" is not a conventional commit subject`);
    }
}

if (failures.length > 0) {
    console.error('Conventional commit check failed:');
    for (const failure of failures) {
        console.error(`- ${failure}`);
    }
    process.exit(1);
}

console.log(`Conventional commit check passed (${subjects.length} commits).`);
