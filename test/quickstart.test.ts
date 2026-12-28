import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';

const read = (path: string) => readFile(new URL(`../${path}`, import.meta.url), 'utf8');

test('the README shows parts of the quick start that runs, in its order', async () => {
  const quickstart = await read('examples/quickstart.ts');
  const [, block, ...others] = (await read('README.md')).split(/^```ts\n([\s\S]*?)^```$/m);
  assert.ok(block && others.length === 1, 'expected one block of TypeScript');
  assert.ok(block.trim().split('\n').length <= 45);
  // A comment that starts with "// ..." stands for what is left out. Further comments may follow it.
  const parts = block.split(/^\/\/ \.\.\. .*\n(?:\/\/ .*\n)*/m).map((part) => part.trim());
  assert.ok(parts.length > 1);
  let end = 0;
  for (const part of parts) {
    const start = quickstart.indexOf(part, end);
    assert.ok(start >= 0, `not in the quick start, or in another order:\n${part}`);
    end = start + part.length;
  }
});

test('links between the documents lead to a file and a heading', async () => {
  const anchorOf = (heading: string) =>
    heading
      .toLowerCase()
      .replaceAll(/[^\p{L}\p{N} _-]/gu, '')
      .replaceAll(' ', '-');
  const documents = ['README.md', 'AGENTS.md', 'SECURITY.md', 'CHANGELOG.md'];
  const guides = ['adding-a-venue', 'internal-review', 'operating', 'security'];
  for (const path of [...documents, ...guides.map((name) => `docs/${name}.md`)]) {
    for (const [, target = ''] of (await read(path)).matchAll(/\]\(([^)]+)\)/g)) {
      if (/^https?:/.test(target)) continue;
      const [file = '', anchor] = target.split('#');
      const linked = file === '' ? path : new URL(file, `file:///${path}`).pathname.slice(1);
      const text = await read(linked);
      if (anchor === undefined) continue;
      const headings = [...text.matchAll(/^#+ (.+)$/gm)].map(([, heading = '']) =>
        anchorOf(heading),
      );
      assert.ok(headings.includes(anchor), `${path} links to ${target}`);
    }
  }
});

test('the guide shows the payout rule that test/allowance.test.ts runs', async () => {
  const payout = await read('examples/payout.ts');
  assert.ok((await read('docs/adding-a-venue.md')).includes(payout.trim()));
});

test('the quick start runs against the deployed programs', async () => {
  await import('../examples/quickstart.ts');
});
