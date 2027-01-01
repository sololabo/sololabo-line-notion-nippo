import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setValue } from '../scripts/set-secret.mjs';

test('鍵の書き込み: 追記・置き換え・既存を残す', () => {
  const file = join(mkdtempSync(join(tmpdir(), 'vars-')), '.dev.vars');
  setValue(file, 'NOTION_TOKEN', 'old');
  setValue(file, 'SETUP_KEY', 'keep-me');
  setValue(file, 'NOTION_TOKEN', 'new');
  assert.equal(setValue(file, 'SETUP_KEY', 'other', { keep: true }), false);
  assert.equal(readFileSync(file, 'utf8'), 'NOTION_TOKEN=new\nSETUP_KEY=keep-me\n');
  if (process.platform !== 'win32') assert.equal(statSync(file).mode & 0o777, 0o600);
});
