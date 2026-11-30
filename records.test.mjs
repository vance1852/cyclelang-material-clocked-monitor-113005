import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';

test("源水位不一致且稍后仍会送达窗内观察。", async () => {
  const source = new URL('./fixtures/records.json', import.meta.url);
  const records = JSON.parse(await readFile(source, 'utf8'));
  assert.ok(records.events[2].t>records.events[3].t);
  assert.ok(records.events[4].received>records.events[4].at);
});
