'use strict';

// The release build of the server image on GitHub (.github/workflows/release-build.yml). One of its jobs can publish
// images, so this test holds the rules that keep that safe. Each rule is also broken on purpose below, so the test is
// shown to notice.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const root = path.resolve(__dirname, '..');
const read = (file) => fs.readFileSync(path.join(root, file), 'utf8').replace(/\r\n/g, '\n');
const WORKFLOW = read('.github/workflows/release-build.yml');
const MAIN_ONLY = "    if: github.ref == 'refs/heads/main'\n";

/** The text without comment lines, so that only what runs is checked. */
function code(text) {
    return text.split('\n').filter((line) => !/^\s*#/.test(line)).join('\n');
}

/** The block under a top-level key. */
function section(text, key) {
    const match = new RegExp(`^${key}:.*\\n((?:(?: .*)?\\n)*)`, 'm').exec(text);
    return match ? match[0] : '';
}

function jobs(text) {
    const parts = section(text, 'jobs').split(/^ {2}([a-z-]+):\n/m);
    const result = {};
    for (let index = 1; index < parts.length; index += 2) result[parts[index]] = parts[index + 1];
    return result;
}

/** The shell text of a step, or nothing when it runs an action. */
function shellText(step) {
    const match = /^ *run: (?:\|\n((?:(?: {10}.*)?\n?)*)|(.*))/m.exec(step);
    return match ? match[1] ?? match[2] ?? '' : '';
}

function violations(raw) {
    const text = code(raw);
    const all = jobs(text);
    const found = [];
    const rule = (ok, problem) => { if (!ok) found.push(problem); };

    const triggers = [...section(text, 'on').matchAll(/^ {2}([a-z_]+):/gm)].map((match) => match[1]);
    rule(triggers.join() === 'push,workflow_dispatch', 'starts on something else than a push or the button');
    rule(/push:\n {4}branches:\n {6}- main\n {4}paths:/.test(text), 'builds pushes to another branch than main');
    rule(section(text, 'permissions').trim() === 'permissions:\n  contents: read', "the workflow's own permission is more than reading");
    rule(section(text, 'concurrency').trim() === 'concurrency:\n  group: release-build-${{ github.ref }}-${{ github.sha }}\n  cancel-in-progress: false',
        'one run can cancel another');
    rule(!text.includes('continue-on-error'), 'a failure can be passed over');
    rule(!/\bsecrets\b/.test(text), 'uses a stored secret');
    for (const [, action] of text.matchAll(/uses: (\S+)/g)) {
        rule(/@[0-9a-f]{40}$/.test(action), `${action} is not pinned to a commit`);
        // The repository's settings allow no other: GitHub then refuses the whole workflow.
        rule(action.startsWith('actions/'), `${action} is not GitHub's own action`);
    }
    for (const [name, job] of Object.entries(all)) {
        if (name !== 'not-main') rule(job.includes(MAIN_ONLY), `${name} runs outside main`);
        if (name !== 'upload') rule(!/: write|write-all/.test(job), `${name} has a write permission`);
        for (const step of job.split(/^ {6}- /m).slice(1)) {
            const shell = shellText(step);
            rule(!shell.includes('${{'), `${name} puts an expression in its shell`);
            rule(!/[^|]\|[^|]/.test(shell) || step.includes('shell: bash'), `${name} has a pipe that hides a failure`);
        }
    }

    const upload = all.upload || '';
    rule(/^ {4}needs: build$/m.test(upload), 'the upload does not wait for the build and its checks');
    rule(!/uses: (actions\/checkout|\.\/)|scripts\/|\b(node|npm|npx) /.test(upload), 'the upload job runs code from the repository');
    // The order of what the upload job does; a missing part is out of order.
    const order = [
        'compare/$GITHUB_SHA...$main_sha" --jq .status',
        '"$SHA256" "$ARCHIVE" | sha256sum -c -',
        'if [ "$revision" != "$GITHUB_SHA" ]',
        'checked="$(digest_of "$mark"',
        'if [ -n "$built" ] && [ -z "$checked" ]',
        'docker push "$mark"',
        '[ "$checked" != "$pushed" ]',
        'imagetools create --prefer-index=false --tag "$IMAGE:$TAG" "$IMAGE@$checked"',
        'if [ "$built" != "$checked" ]',
    ].map((part) => upload.indexOf(part));
    rule(order.every((at, index) => at > (index ? order[index - 1] : -1)), 'the upload skips one of its own checks');
    return found;
}

test('the release build keeps its rules', () => {
    assert.deepEqual(violations(WORKFLOW), []);
    assert.deepEqual(Object.keys(jobs(code(WORKFLOW))), ['not-main', 'build', 'upload']);
});

test('the release build runs the whole local check on the commit it uploads', () => {
    const { build } = jobs(code(WORKFLOW));
    assert.match(read('.claude/hooks/check.sh'), /^ *npm run release:prep && npm run test:e2e$/m);
    assert.match(build, /^ *run: npm run test:e2e$/m);
    assert.match(build, /^ *npm run release:image$/m);
    assert.match(read('scripts/release-image.js'), /run\('npm', \['run', 'release:prep'\]\);/);
    assert.match(build, /rev-parse --verify 'HEAD\^\{commit\}'\)" = "\$GITHUB_SHA"/);
});

test('a change to any file the image copies from outside the ignored folders starts a build', () => {
    const paths = [...section(code(WORKFLOW), 'on').matchAll(/^ {6}- "(.*)"$/gm)].map((match) => match[1]);
    assert.equal(paths[0], '**');
    const copied = [...read('Dockerfile').matchAll(/^COPY (?!--from)(.*) \S+$/gm)].flatMap((match) => match[1].split(' '));
    for (const file of copied.filter((name) => name.endsWith('.md'))) {
        assert.ok(paths.indexOf(file) > paths.indexOf('!**/*.md'), `${file} is in the image but its change builds nothing`);
    }
});

for (const [from, to, problem] of [
    ['  workflow_dispatch:', '  pull_request:', 'starts on something else'],
    ['      - main\n', '      - dev\n', 'another branch than main'],
    ['  contents: read\n\n', '  contents: write\n\n', 'more than reading'],
    ['in-progress: false', 'in-progress: true', 'one run can cancel another'],
    ['    timeout-minutes: 60', '    continue-on-error: true', 'passed over'],
    ['{{ github.token }}', '{{ secrets.REGISTRY }}', 'stored secret'],
    ['uses: actions/', 'uses: someone/', "GitHub's own action"],
    [/@[0-9a-f]{40} # v7\.0\.1/, '@v7', 'not pinned'],
    [MAIN_ONLY, '', 'runs outside main'],
    ['    timeout-minutes: 60', '    permissions: write-all', 'has a write permission'],
    ['run: npm run test:e2e', 'run: npm run ${{ inputs.check }}', 'an expression'],
    ['run: npm run test:e2e', 'run: npm run test:e2e | tee log', 'hides a failure'],
    ['    needs: build\n', '', 'wait for the build'],
    ['docker tag', 'node scripts/tag.js', 'code from the repository'],
    ['--prefer-index=false ', '', 'one of its own checks'],
    ['"$IMAGE@$checked"', '"$mark"', 'one of its own checks'],
]) {
    test(`the rules notice when ${String(from).trim()} becomes ${to.trim() || 'nothing'}`, () => {
        const broken = code(WORKFLOW).replace(from, () => to);
        assert.notEqual(broken, code(WORKFLOW));
        assert.match(violations(broken).join('\n'), new RegExp(problem));
    });
}
