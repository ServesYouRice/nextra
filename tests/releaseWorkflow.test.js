'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const root = path.resolve(__dirname, '..');

function read(relativePath) {
    return fs.readFileSync(path.join(root, relativePath), 'utf8');
}

test('version-tagged builds publish truthful unsigned artifacts for both platforms from one job', () => {
    const workflow = read('.github/workflows/release.yml');

    assert.match(workflow, /tags: \['v\*\.\*\.\*', '\*\.\*\.\*'\]/);
    assert.match(workflow, /runs-on: \$\{\{ matrix\.os \}\}/);
    assert.match(workflow, /node-version: '22'/);
    assert.match(workflow, /run: npm run package\r?$/m);
    assert.match(workflow, /npx playwright install chromium/);
    assert.match(workflow, /node scripts\/smoke-packaged\.js/);
    assert.match(workflow, /Nextra\.exe\r?$/m);
    assert.match(workflow, /Nextra\.exe\.sha256\r?$/m);
    assert.match(workflow, /contents: write/);
    assert.match(workflow, /gh release create/);
    assert.match(workflow, /gh release upload/);
    assert.match(workflow, /unsigned and not notarized on both platforms/);
    assert.match(workflow, /other browsers are not tested/);
    assert.match(workflow, /Corresponding AGPL-3\.0 source/);
    assert.doesNotMatch(workflow, /SIGNING_PFX|signtool|Authenticode/);
});

test('the release matrix builds and uploads both platform artifacts', () => {
    const workflow = read('.github/workflows/release.yml');

    assert.match(workflow, /^\s*package-smoke:\s*$/m);
    assert.match(workflow, /os: \[windows-2022, macos-15\]/);
    assert.match(workflow, /Nextra-macos-arm64\r?$/m);
    assert.match(workflow, /Nextra-macos-arm64\.sha256\r?$/m);
    assert.match(workflow, /Nextra-\$\{\{ github\.ref_name \}\}-windows/);
    assert.match(workflow, /Nextra-\$\{\{ github\.ref_name \}\}-macos/);
});

test('release publishing happens exactly once regardless of platform count', () => {
    const workflow = read('.github/workflows/release.yml');

    assert.match(workflow, /^\s*publish:\s*$/m);
    assert.match(workflow, /needs:\s*package-smoke/);
    assert.match(workflow, /xattr -dr com\.apple\.quarantine/);

    // Match the real invocations (verb + the "$tag" argument), not prose that
    // mentions "gh release create" while explaining why publishing is single-job.
    const viewCalls = workflow.match(/gh release view "\$tag"/g) || [];
    const createCalls = workflow.match(/gh release create "\$tag"/g) || [];
    const uploadCalls = workflow.match(/gh release upload "\$tag"/g) || [];
    assert.equal(viewCalls.length, 1, 'gh release view must run in exactly one job');
    assert.equal(createCalls.length, 1, 'gh release create must run in exactly one job');
    assert.equal(uploadCalls.length, 1, 'gh release upload must run in exactly one job');
});

test('pull-request Windows CI exercises the same packaged smoke path', () => {
    const workflow = read('.github/workflows/ci.yml');

    assert.match(workflow, /windows-package:/);
    assert.match(workflow, /windows-package:\r?\n\s+runs-on: windows-2022/);
    assert.match(workflow, /run: npm run package:artifact\r?$/m);
    assert.match(workflow, /npx playwright install chromium/);
    assert.match(workflow, /run: node scripts\/smoke-packaged\.js/);
});

test('pull-request macOS CI mirrors the same packaged smoke path', () => {
    const workflow = read('.github/workflows/ci.yml');

    assert.match(workflow, /macos-package:/);
    assert.match(workflow, /macos-package:\r?\n\s+runs-on: macos-15/);
    assert.match(workflow, /run: npm run package:artifact\r?$/m);
    assert.match(workflow, /npx playwright install chromium/);
    assert.match(workflow, /run: node scripts\/smoke-packaged\.js/);
});

// Beside the two desktop workflows there is only the release build of the server image (releaseBuildWorkflow.test.js).
test('no other hosted workflow exists', () => {
    assert.deepEqual(fs.readdirSync(path.join(root, '.github/workflows')).sort(), ['ci.yml', 'release-build.yml', 'release.yml']);
});

// CI may only build and test on platforms the dev PC cannot run. The Linux checks run in the local gate.
test('hosted CI runs only the Windows and macOS packaging jobs, and the local gate runs the Linux checks', () => {
    const workflow = read('.github/workflows/ci.yml');
    const jobs = [...workflow.slice(workflow.search(/^jobs:/m)).matchAll(/^ {2}([a-z0-9-]+):\r?$/gm)].map((match) => match[1]);
    assert.deepEqual(jobs, ['windows-package', 'macos-package']);
    assert.doesNotMatch(workflow, /ubuntu/);

    const gate = read('.claude/hooks/check.sh');
    assert.match(gate, /npm run release:prep && npm run test:e2e/);
    const pkg = JSON.parse(read('package.json'));
    for (const step of ['npm run lint', 'npm run typecheck', 'npm test', 'npm run test:coverage', 'npm run build', 'npm run evaluate:packaging', 'npm run oss:check', 'npm run audit:prod']) {
        assert.ok(pkg.scripts['release:prep'].includes(step), `release:prep no longer runs ${step}`);
    }
});

test('workflows and package metadata use the dependency-supported Node 22 baseline', () => {
    const ciWorkflow = read('.github/workflows/ci.yml');
    const releaseWorkflow = read('.github/workflows/release.yml');
    const pkg = JSON.parse(read('package.json'));
    const lock = JSON.parse(read('package-lock.json'));

    assert.doesNotMatch(ciWorkflow, /node-version: '20'/);
    assert.doesNotMatch(releaseWorkflow, /node-version: '20'/);
    assert.equal(pkg.engines.node, '>=22.0.0');
    assert.equal(lock.packages[''].engines.node, '>=22.0.0');
});

test('the packager generates a checksum for the artifact under smoke test', () => {
    const packager = read('scripts/package-app.js');

    assert.match(packager, /writeReleaseChecksum\(\);/);
    assert.match(packager, /Nextra\.exe\.sha256/);
});

test('cloudflared verification failures report checksum and signer diagnostics', () => {
    const packager = read('scripts/package-app.js');

    assert.match(packager, /SHA-256 mismatch \(expected \$\{expectedSha256\}, got \$\{actualSha256\}\)/);
    assert.match(packager, /statusMessage = \[string\]\$result\.StatusMessage/);
    assert.match(packager, /signerSubject = \[string\]\$result\.SignerCertificate\.Subject/);
    assert.match(packager, /ErrorActionPreference/);
    assert.match(packager, /Import-Module \(Join-Path \$PSHOME 'Modules\/Microsoft\.PowerShell\.Security\/Microsoft\.PowerShell\.Security\.psd1'\)/);
    assert.match(packager, /-ErrorAction Stop/);
    assert.match(packager, /stderr \|\| stdout/);
    assert.match(packager, /details\.status !== 'Valid'/);
    assert.match(packager, /Downloaded cloudflared failed pinned verification: \$\{verification\.reason\}/);
});

test('release compliance files are trackable and required package inputs', () => {
    const ignore = read('.gitignore');
    const packager = read('scripts/package-app.js');

    assert.match(ignore, /^!SOURCE\.md$/m);
    assert.match(ignore, /^!THIRD_PARTY_NOTICES\.md$/m);
    assert.match(packager, /'SOURCE\.md'/);
    assert.match(packager, /'THIRD_PARTY_NOTICES\.md'/);
});

test('only the publish job holds a write token, and build jobs keep no credentials', () => {
    const workflow = read('.github/workflows/release.yml');
    const [buildPart, publishPart] = workflow.split(/^ {2}publish:\s*$/m);

    assert.ok(publishPart, 'the publish job exists');
    assert.match(buildPart, /^permissions:\r?\n {2}contents: read\r?$/m, 'the workflow default is read-only');
    assert.doesNotMatch(buildPart, /contents: write/, 'a build job holds a write token');
    assert.match(buildPart, /persist-credentials: false/);
    assert.match(publishPart, /^ {4}permissions:\r?\n {6}contents: write\r?$/m);
    assert.match(read('.github/workflows/ci.yml'), /^permissions:\r?\n {2}contents: read\r?$/m);
});

test('a release stops before building when its tag is not the package.json version', () => {
    const workflow = read('.github/workflows/release.yml');
    const check = workflow.indexOf('Check the tag matches package.json');
    const install = workflow.indexOf('run: npm ci');

    assert.ok(check > 0 && check < install, 'the version check runs before the install');
    assert.match(workflow, /tag_version="\$\{GITHUB_REF_NAME#v\}"/);
    assert.match(workflow, /require\('\.\/package\.json'\)\.version/);
    assert.match(workflow, /if \[ "\$tag_version" != "\$package_version" \]; then/);
});
