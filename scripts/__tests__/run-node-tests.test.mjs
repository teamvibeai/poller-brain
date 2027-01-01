#!/usr/bin/env node
// Tests for scripts/run-node-tests.mjs, against small example trees.
// Run: node scripts/__tests__/run-node-tests.test.mjs
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const runner = fileURLToPath(new URL('../run-node-tests.mjs', import.meta.url));

function tree(t, files) {
  const root = mkdtempSync(join(os.tmpdir(), 'run-node-tests-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (const [path, body] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), body);
  }
  return root;
}

// The inner run must not inherit the outer CI annotations or job summary.
function run(root, env = {}) {
  const { GITHUB_ACTIONS, GITHUB_STEP_SUMMARY, TEST_JOBS, ...clean } = process.env;
  const result = spawnSync(process.execPath, [runner, root], {
    encoding: 'utf8', env: { ...clean, ...env }, timeout: 60_000,
  });
  return { status: result.status, out: result.stdout + result.stderr };
}

// Waits inside an example file until `count` entries exist in ./started.
const barrier = (name, count) => `
import { mkdirSync, readdirSync, writeFileSync } from 'node:fs';
mkdirSync('started', { recursive: true });
writeFileSync('started/${name}', '');
const deadline = Date.now() + 20000;
while (readdirSync('started').length < ${count}) {
  if (Date.now() > deadline) process.exit(2);
  await new Promise(r => setTimeout(r, 10));
}
`;

test('selects the same files as the former find expression and runs each in its own process', t => {
  const record = "import { appendFileSync } from 'node:fs';\nappendFileSync('ran', `${process.argv[1].slice(process.cwd().length + 1)} ${process.pid}\\n`);\n";
  const wanted = [
    'hooks/__tests__/a.test.mjs',
    'mcp/__tests__/nested/b.test.mjs',
    'scripts/__tests__/c.test.mjs',
    'skills/x/scripts/__tests__/d.test.mjs',
    'skills/background-task/scripts/e.test.mjs',
  ];
  const unwanted = [
    'hooks/f.test.mjs',
    'skills/x/server.test.mjs',
    'hooks/__tests__/helper.mjs',
    'docs/__tests__/g.test.mjs',
  ];
  const root = tree(t, Object.fromEntries([...wanted, ...unwanted].map(path => [path, record])));
  symlinkSync(join(root, wanted[0]), join(root, 'hooks/__tests__/link.test.mjs'));

  const { status, out } = run(root);
  assert.equal(status, 0, out);
  const ran = readFileSync(join(root, 'ran'), 'utf8').trim().split('\n').map(line => line.split(' '));
  assert.deepEqual(ran.map(([path]) => path).sort(), [...wanted].sort());
  assert.equal(new Set(ran.map(([, pid]) => pid)).size, wanted.length);
  assert.match(out, /5 test files, 0 failed/);
});

test('prints the output of each file together while files run side by side', t => {
  const body = (name, other) => `${barrier(name, 2)}
import { existsSync } from 'node:fs';
console.log('${name}-first');
writeFileSync('${name}-first', '');
while (!existsSync('${other}-first')) await new Promise(r => setTimeout(r, 10));
console.error('${name}-second');
writeFileSync('${name}-second', '');
while (!existsSync('${other}-second')) await new Promise(r => setTimeout(r, 10));
console.log('${name}-third');
`;
  const root = tree(t, {
    'hooks/__tests__/one.test.mjs': body('one', 'two'),
    'hooks/__tests__/two.test.mjs': body('two', 'one'),
  });

  const { status, out } = run(root, { TEST_JOBS: '2' });
  assert.equal(status, 0, out);
  for (const name of ['one', 'two']) {
    const block = out.slice(out.indexOf(`=== hooks/__tests__/${name}.test.mjs`)).split('\n').slice(1, 4);
    assert.deepEqual([...block].sort(), [`${name}-first`, `${name}-second`, `${name}-third`], out);
  }
});

test('a failing file fails the run, the rest still run and failures are listed at the end', t => {
  const root = tree(t, {
    'hooks/__tests__/a-exit.test.mjs': "console.log('reason-a'); process.exit(1);\n",
    'hooks/__tests__/b-signal.test.mjs': "process.kill(process.pid, 'SIGKILL');\n",
    'hooks/__tests__/c-pass.test.mjs': "console.log('c-ran');\n",
  });
  const summary = join(root, 'summary.md');

  const { status, out } = run(root, { TEST_JOBS: '1', GITHUB_ACTIONS: 'true', GITHUB_STEP_SUMMARY: summary });
  assert.equal(status, 1, out);
  assert.match(out, /reason-a/);
  assert.match(out, /c-ran/);
  assert.match(out, /::error file=hooks\/__tests__\/a-exit\.test\.mjs::test file failed/);
  assert.ok(out.endsWith('3 test files, 2 failed\n  FAIL hooks/__tests__/a-exit.test.mjs\n  FAIL hooks/__tests__/b-signal.test.mjs\n'), out);
  const rows = readFileSync(summary, 'utf8');
  assert.match(rows, /\| hooks\/__tests__\/a-exit\.test\.mjs \| FAIL \|/);
  assert.match(rows, /\| hooks\/__tests__\/c-pass\.test\.mjs \| pass \|/);
});

test('the annotation of a failed file names the cause', t => {
  const filler = "for (let i = 0; i < 50; i++) console.log('noise ' + i);\n";
  const root = tree(t, {
    'hooks/__tests__/spec.test.mjs': `import test from 'node:test';
import assert from 'node:assert/strict';
test('broken case', () => assert.fail('100% wrong'));
${filler}`,
    // Node 22 reports TAP when the output is not a terminal.
    'hooks/__tests__/tap.test.mjs': `console.log('not ok 1 - tap case\\n  ---\\n  error: tap reason\\n  ...');
${filler}process.exit(1);\n`,
    'hooks/__tests__/plain.test.mjs': `${filler}console.log('last words'); process.exit(1);\n`,
  });

  const { status, out } = run(root, { GITHUB_ACTIONS: 'true' });
  assert.equal(status, 1, out);
  const annotation = name => out.split('\n').find(line => line.startsWith(`::error file=hooks/__tests__/${name}.test.mjs::`));
  assert.match(annotation('spec'), /broken case.*100%25 wrong/);
  assert.match(annotation('tap'), /::test file failed%0Anot ok 1 - tap case%0A  ---%0A  error: tap reason%0A  \.\.\.$/);
  assert.match(annotation('plain'), /noise 49%0Alast words$/);
  assert.doesNotMatch(annotation('plain'), /noise 0%0A/);
});

test('fails when it finds no file', t => {
  const { status, out } = run(tree(t, { 'hooks/readme.md': '' }));
  assert.equal(status, 1, out);
  assert.match(out, /no \*\.test\.mjs files found/);
});

test('by default runs as many files at once as there are processors, at most 4', t => {
  const expected = Math.min(os.availableParallelism(), 4);
  const body = name => `${barrier(name, expected)}
import { rmSync } from 'node:fs';
mkdirSync('running', { recursive: true });
writeFileSync('running/${name}', '');
await new Promise(r => setTimeout(r, 200));
console.log('peak', readdirSync('running').length);
rmSync('running/${name}');
`;
  const names = ['a', 'b', 'c', 'd', 'e', 'f'];
  const root = tree(t, Object.fromEntries(names.map(n => [`hooks/__tests__/${n}.test.mjs`, body(n)])));

  const { status, out } = run(root);
  assert.equal(status, 0, out);
  assert.ok(out.includes(`6 test files, ${expected} at a time`), out);
  for (const [, peak] of out.matchAll(/^peak (\d+)$/gm)) assert.ok(Number(peak) <= expected, out);
});

test('does not wait for a process a test file leaves behind', t => {
  const root = tree(t, {
    'hooks/__tests__/a.test.mjs': `import { spawn } from 'node:child_process';
spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)'], { detached: true, stdio: 'inherit' }).unref();
`,
  });
  const start = Date.now();
  const { status, out } = run(root);
  assert.equal(status, 0, out);
  assert.ok(Date.now() - start < 20_000, out);
});

test('the required check runs the script', () => {
  const workflow = readFileSync(new URL('../../.github/workflows/tests.yml', import.meta.url), 'utf8');
  assert.match(workflow, /name: node tests\n/);
  assert.match(workflow, /run: node scripts\/run-node-tests\.mjs\n/);
});
