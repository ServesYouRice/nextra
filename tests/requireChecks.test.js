'use strict';

// The gate that holds back a push until check.sh has passed on the same code
// (.claude/hooks/require-checks.sh). Each test builds a throwaway repository
// with a bare origin and feeds the gate the JSON a PreToolUse event carries,
// then reads its exit code: 2 blocks the command. It acts in every session, so
// each command is judged with CLAUDE_CODE_REMOTE unset and set.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync, spawnSync } = require('node:child_process');

const GATE = path.join(__dirname, '..', '.claude', 'hooks', 'require-checks.sh');
// On Windows `bash` may be WSL's, which cannot read the paths this test makes.
const options = { skip: process.platform === 'win32' ? 'needs a bash that shares the paths of this process' : false };

function git(cwd, ...args) {
    return execFileSync('git', [
        '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'commit.gpgsign=false', ...args,
    ], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

/** A repository on branch `work`, with its first commit on origin/main. */
function makeRepository(t) {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'nextra-gate-'));
    t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
    const repo = path.join(directory, 'repo');
    git(directory, 'init', '-q', '--bare', 'origin.git');
    git(directory, 'init', '-q', '-b', 'main', repo);
    git(repo, 'remote', 'add', 'origin', path.join(directory, 'origin.git'));
    const commit = (file, text) => {
        fs.writeFileSync(path.join(repo, file), text);
        git(repo, 'add', '-A');
        git(repo, 'commit', '-q', '-m', file);
    };
    commit('app.js', '1\n');
    git(repo, 'push', '-q', 'origin', 'main');
    git(repo, 'checkout', '-q', '-b', 'work');
    return {
        directory,
        repo,
        commit,
        recordChecks: () => fs.writeFileSync(path.join(repo, '.git', 'claude-checks-passed'), `${git(repo, 'rev-parse', 'HEAD^{tree}')}\n`),
    };
}

/** The gate's exit code for `payload`, the same in a web session and on a local computer. */
function runGate(payload, { cwd, searchPath } = {}) {
    const input = typeof payload === 'string' ? payload : JSON.stringify({ ...payload, cwd });
    const results = [undefined, 'true'].map((remote) => {
        const env = { ...process.env };
        delete env.CLAUDE_PROJECT_DIR;
        delete env.CLAUDE_CODE_REMOTE;
        if (remote) env.CLAUDE_CODE_REMOTE = remote;
        if (searchPath) env.PATH = searchPath;
        const { status, stderr } = spawnSync('/bin/bash', [GATE], { input, env, cwd: os.tmpdir(), encoding: 'utf8' });
        return { status, stderr };
    });
    assert.deepEqual(results[0], results[1]);
    return results[0];
}

const bash = (command) => ({ tool_name: 'Bash', tool_input: { command } });

test('a push of unchecked code is blocked until the checks passed on that code', options, (t) => {
    const { repo, commit, recordChecks } = makeRepository(t);
    commit('app.js', '2\n');
    const blocked = runGate(bash('git push origin work'), { cwd: repo });
    assert.equal(blocked.status, 2);
    assert.match(blocked.stderr, /full checks have not passed[^]*`\.claude\/hooks\/check\.sh`/);

    recordChecks();
    assert.equal(runGate(bash('git push origin work'), { cwd: repo }).status, 0);

    commit('app.js', '3\n');
    assert.equal(runGate(bash('git push origin work'), { cwd: repo }).status, 2);
});

test('every form of a push and of a new pull request is recognised, and nothing else', options, (t) => {
    const { repo, commit } = makeRepository(t);
    commit('app.js', '2\n');
    for (const command of [
        'git push', 'git -C . push origin work', 'cd x && git push', '(git push)', 'echo $(git push)',
        'git status; git push --force-with-lease', 'git push origin --delete old && git push',
        'git push origin main :old', 'gh pr create --fill', 'gh pr new',
    ]) assert.equal(runGate(bash(command), { cwd: repo }).status, 2, command);
    for (const command of [
        'git status', 'echo push', 'git pushx', 'git push origin --delete old', 'git push -d origin old',
        'git push origin :old :older', 'gh pr list',
    ]) assert.equal(runGate(bash(command), { cwd: repo }).status, 0, command);

    assert.equal(runGate({ tool_name: 'mcp__github__create_pull_request', tool_input: {} }, { cwd: repo }).status, 2);
    assert.equal(runGate({ tool_name: 'Read', tool_input: { file_path: 'push.md' } }, { cwd: repo }).status, 0);
});

test('a change to documents alone needs no checks', options, (t) => {
    const { repo, commit } = makeRepository(t);
    commit('README.md', 'text\n');
    assert.equal(runGate(bash('git push'), { cwd: repo }).status, 0);
});

test('a push the gate cannot read is blocked, and other commands still run', options, (t) => {
    const { directory, repo, commit } = makeRepository(t);
    commit('app.js', '2\n');
    const unreadable = runGate('{"tool_input": {"command": "git push"');
    assert.equal(unreadable.status, 2);
    assert.match(unreadable.stderr, /not valid JSON/);

    // A computer with neither jq nor Python.
    const tools = path.join(directory, 'bin');
    fs.mkdirSync(tools);
    for (const tool of ['git', 'cat', 'grep']) {
        const found = execFileSync('/bin/sh', ['-c', `command -v ${tool}`], { encoding: 'utf8' }).trim();
        fs.symlinkSync(found, path.join(tools, tool));
    }
    const withoutPython = runGate(bash('git push'), { cwd: repo, searchPath: tools });
    assert.equal(withoutPython.status, 2);
    assert.match(withoutPython.stderr, /neither python3 nor python is installed/);
    assert.equal(runGate(bash('ls'), { cwd: repo, searchPath: tools }).status, 0);
});
