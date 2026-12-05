import { test } from 'node:test';
import { strict as assert } from 'node:assert';
import { readFile } from 'node:fs/promises';

test('runtime fixture has its HTML entry', async () => {
  assert.match(await readFile(new URL('index.html', import.meta.url), 'utf8'), /src\.jsx/);
});
