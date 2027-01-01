#!/usr/bin/env node
// Runs every *.test.mjs file, each in its own `node` process, several at a time.
// Used by .github/workflows/tests.yml and locally:
//   node scripts/run-node-tests.mjs [root]
// TEST_JOBS overrides the number of parallel files (default: processors, at most 4).
import { spawn } from 'node:child_process';
import { appendFileSync, lstatSync, readdirSync, statSync } from 'node:fs';
import os from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(process.argv[2] ?? fileURLToPath(new URL('..', import.meta.url)));
const github = process.env.GITHUB_ACTIONS === 'true';
const jobs = Number(process.env.TEST_JOBS || Math.min(os.availableParallelism(), 4));

const selected = path => path.endsWith('.test.mjs') &&
  (path.includes('/__tests__/') || path.startsWith('skills/background-task/scripts/'));

// Like `find -type f`: symlinks are neither followed nor selected.
function walk(dir) {
  let stat;
  try { stat = lstatSync(join(root, dir)); } catch { return []; }
  if (!stat.isDirectory()) return [];
  return readdirSync(join(root, dir), { withFileTypes: true }).flatMap(entry => {
    const path = `${dir}/${entry.name}`;
    if (entry.isDirectory()) return walk(path);
    return entry.isFile() && selected(path) ? [path] : [];
  });
}

// Resolves with the result once the process ends. The output is buffered so that
// it can be printed in one piece.
function run(file) {
  return new Promise(done => {
    const chunks = [];
    let grace;
    const finish = (passed, note = '') => {
      clearTimeout(grace);
      done({ file, passed, output: Buffer.concat(chunks).toString() + note });
    };
    const child = spawn(process.execPath, [file], { cwd: root, stdio: ['ignore', 'pipe', 'pipe'] });
    for (const stream of [child.stdout, child.stderr]) stream.on('data', chunk => chunks.push(chunk));
    child.on('error', error => finish(false, `${error.message}\n`));
    // A process left behind by a test may keep the pipes open; do not wait for it.
    child.on('exit', () => {
      grace = setTimeout(() => { child.stdout.destroy(); child.stderr.destroy(); }, 1000);
    });
    child.on('close', (code, signal) => finish(code === 0, signal ? `terminated by ${signal}\n` : ''));
  });
}

// The part of a failed file's output that names the cause: the failed TAP blocks
// (Node 22), the spec reporter's summary, or else the last lines. It goes into the
// annotation, which can be read without the job log.
function cause(output) {
  const lines = output.trimEnd().split('\n');
  let inside = false;
  const tap = lines.filter(line => {
    inside ||= /^\s*not ok \d/.test(line);
    const keep = inside;
    if (/^\s*\.\.\.$/.test(line)) inside = false;
    return keep;
  });
  const spec = lines.findIndex(line => line.startsWith('✖ failing tests:'));
  const picked = tap.length > 0 ? tap : spec >= 0 ? lines.slice(spec) : lines.slice(-20);
  return picked.join('\n').slice(0, 3000);
}

// Workflow commands take one line; these are the escapes GitHub decodes.
const escape = text => text.replaceAll('%', '%25').replaceAll('\r', '%0D').replaceAll('\n', '%0A');

function report({ file, passed, output }) {
  let text = github ? `::group::${file}\n` : `=== ${file}\n`;
  text += output;
  if (!text.endsWith('\n')) text += '\n';
  if (!passed) text += github ? `::error file=${file}::${escape(`test file failed\n${cause(output)}`)}\n` : `FAIL ${file}\n`;
  if (github) text += '::endgroup::\n';
  process.stdout.write(text);
}

function fail(message) {
  console.log(github ? `::error::${message}` : message);
  process.exitCode = 1;
}

async function main() {
  if (!Number.isInteger(jobs) || jobs < 1) return fail('TEST_JOBS must be a positive integer');
  const files = ['mcp', 'hooks', 'skills', 'scripts'].flatMap(walk).sort();
  if (files.length === 0) return fail('no *.test.mjs files found');

  // Largest first, as a cheap guess at the slowest, so that one does not run alone at the end.
  const queue = [...files].sort((a, b) => statSync(join(root, b)).size - statSync(join(root, a)).size);
  console.log(`${files.length} test files, ${jobs} at a time`);
  const results = new Map();
  await Promise.all(Array.from({ length: jobs }, async () => {
    for (let file; (file = queue.shift()) !== undefined;) {
      const result = await run(file);
      results.set(file, result.passed);
      report(result);
    }
  }));

  const failed = files.filter(file => !results.get(file));
  if (process.env.GITHUB_STEP_SUMMARY) {
    const rows = files.map(file => `| ${file} | ${results.get(file) ? 'pass' : 'FAIL'} |`);
    appendFileSync(process.env.GITHUB_STEP_SUMMARY, `| Test file | Result |\n|---|---|\n${rows.join('\n')}\n`);
  }
  console.log(`${files.length} test files, ${failed.length} failed`);
  for (const file of failed) console.log(`  FAIL ${file}`);
  if (failed.length > 0) process.exitCode = 1;
}

await main();
