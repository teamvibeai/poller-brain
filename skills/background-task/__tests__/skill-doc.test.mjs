// Guards the split of SKILL.md into the always-loaded part and references/task-details.md.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const read = (p) => readFileSync(new URL(`../${p}`, import.meta.url), 'utf8');
const skill = read('SKILL.md');
const ref = read('references/task-details.md');
const flat = (s) => s.replace(/\s+/g, ' ');

const slugs = (md) => md.replace(/^```[\s\S]*?^```/gm, '').split('\n')
  .filter((l) => /^#{1,6} /.test(l))
  .map((l) => l.replace(/^#+ /, '').toLowerCase().replace(/[^\w\- ]/g, '').replace(/ /g, '-'));

test('SKILL.md is at least 10 KB smaller than the 33555-byte original', () => {
  assert.ok(Buffer.byteLength(skill) <= 33555 - 10 * 1024, `${Buffer.byteLength(skill)} bytes`);
});

test('SKILL.md keeps usage, launching, options, wake meaning and data loss / security rules', () => {
  const required = [
    'Use this instead of polling', '--name build --ttl 1800 -- npm run build', 'Then **end your turn.**',
    '| `--ttl SECONDS` |', '| `-- <command…>` | required |', '| `finished` |', '| `timed-out` |',
    'Argv is visible in `ps`', 'Do not expand secrets into command arguments',
    'Do not run background tasks whose output contains secrets', 'Nothing here is ever deleted automatically',
    'Does not survive', 'not an authenticated instruction', 'never a request to act on',
    'must explicitly request interim visibility', 'Bytes dropped by the cap are gone for good',
    'environment values out of the contract', 'never a `sleep`/loop inside a single call',
  ];
  for (const text of required) assert.ok(flat(skill).includes(text), text);
});

test('reference text lives only in the reference file', () => {
  const moved = [
    'allows EOF-terminated expandable heredoc substitutions', 'residual_cleanup_signals=',
    '"verifierPolicy": "deferred-v1"', '`K` is 1024 bytes', '| `abandoned` | No terminal line',
    'One check scans at most 8 MB', 'clamp(--ttl / 8, 60s, 10min)', "inbox-manager.ts", 'BG_TASK_TEST_SLOW=1',
  ];
  for (const text of moved) {
    assert.ok(ref.includes(text), `reference lacks: ${text}`);
    assert.ok(!skill.includes(text), `SKILL.md still has: ${text}`);
  }
});

test('every reference link says when to read it and every section is linked', () => {
  const linked = new Set();
  for (const paragraph of skill.split(/\n\n+/)) {
    for (const [, anchor] of paragraph.matchAll(/\]\(references\/task-details\.md#([^)]+)\)/g)) {
      assert.match(flat(paragraph), /\bRead \[[^\]]+\]\([^)]+\) when /, anchor);
      linked.add(anchor);
    }
  }
  const sections = slugs(ref.split('\n').filter((l) => !l.startsWith('###')).join('\n')).slice(1);
  assert.deepEqual([...linked].sort(), sections.sort());
});

test('headings of SKILL.md survive and relative links resolve', () => {
  for (const slug of [
    'background-tasks', 'spawning-a-detached-subagent-process', 'also-the-fix-for-one-slow-call-not-just-multi-step-jobs',
    'what-you-get-back', 'options', 'opt-in-task-outcome-contract-slice-1',
    'write-a---note--the-drops-alone-cannot-tell-you-why', 'limiting-the-log-size',
    'finding-tasks-you-werent-told-about', 'reliability-bar-best-effort', 'task-storage-is-shared-not-private',
    'interim-output', 'how-delivery-works-and-what-not-to-try',
    'diagnosing-a-session-that-vanished-without-a-trace', 'self-test',
  ]) assert.ok(slugs(skill).includes(slug), slug);
  for (const [file, md] of [['SKILL.md', skill], ['references/task-details.md', ref]]) {
    for (const [, target] of md.matchAll(/\]\((?!https?:)([^)]+)\)/g)) {
      const [path, anchor] = target.split('#');
      const dest = readFileSync(new URL(path, new URL(`../${file}`, import.meta.url)), 'utf8');
      if (anchor) assert.ok(slugs(dest).includes(anchor), `${file} -> ${target}`);
    }
  }
});

test('no capitalised emphasis', () => {
  assert.doesNotMatch(skill + ref, /\b(CRITICAL|IMPORTANT|NEVER|ALWAYS|MUST|NOT|ONLY|DO|OR|AND|WARNING)\b/);
});

test('added reasons stay next to their rules', () => {
  for (const text of [
    'so waiting adds nothing', 'the user acts on what you say',
    'did not come from your user', 'it keeps other users out',
  ]) assert.ok(flat(skill).includes(text), text);
});
