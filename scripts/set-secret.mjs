// このパソコンの .dev.vars に鍵を書き込みます。入力した文字は画面に出ません。チャットには貼らないでください。
//   npm run set-secret -- NOTION_TOKEN        （Notionのトークンを作り直したとき）
//   npm run set-secret -- NOTION_DATABASE_ID
//   npm run set-secret -- LINE_CHANNEL_SECRET
//   npm run set-secret -- --generate          （合言葉と確認ページの鍵が無ければ作る。値は表示しない）
import { randomBytes } from 'node:crypto';
import { chmodSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { Writable } from 'node:stream';
import { pathToFileURL } from 'node:url';

const NAMES = ['NOTION_TOKEN', 'NOTION_DATABASE_ID', 'LINE_CHANNEL_SECRET', 'REGISTER_CODE', 'SETUP_KEY', 'WEBHOOK_URL'];

export function setValue(file, name, value, { keep = false } = {}) {
  const lines = existsSync(file) ? readFileSync(file, 'utf8').split(/\r?\n/).filter(Boolean) : [];
  const at = lines.findIndex((l) => l.startsWith(`${name}=`));
  if (keep && at >= 0 && lines[at].length > name.length + 1) return false;
  if (at >= 0) lines[at] = `${name}=${value}`;
  else lines.push(`${name}=${value}`);
  writeFileSync(file, lines.join('\n') + '\n', { mode: 0o600 });
  chmodSync(file, 0o600);
  return true;
}

const hidden = (question) => new Promise((resolve) => {
  let muted = false;
  const output = new Writable({ write: (chunk, _e, done) => { if (!muted) process.stdout.write(chunk); done(); } });
  const rl = createInterface({ input: process.stdin, output, terminal: true });
  rl.question(question, (answer) => { rl.close(); process.stdout.write('\n'); resolve(answer.trim()); });
  muted = true;
});

if (import.meta.url === pathToFileURL(process.argv[1] || '').href) {
  const name = process.argv[2];
  if (name === '--generate') {
    for (const key of ['REGISTER_CODE', 'SETUP_KEY']) {
      const made = setValue('.dev.vars', key, randomBytes(key === 'SETUP_KEY' ? 16 : 8).toString('hex'), { keep: true });
      console.log(`${key}: ${made ? '作りました' : 'すでにあります'}（.dev.vars を開いて確認してください）`);
    }
  } else if (NAMES.includes(name)) {
    if (!process.stdin.isTTY) {
      console.error('画面のあるターミナルで実行してください');
      process.exit(1);
    }
    const value = await hidden(`${name} を貼り付けて Enter（表示されません）: `);
    if (!value || /\s/.test(value)) {
      console.error('空欄か空白が含まれています。何も変更していません');
      process.exit(1);
    }
    setValue('.dev.vars', name, value);
    console.log(`${name} を .dev.vars に保存しました`);
  } else {
    console.error(`使い方: npm run set-secret -- <${NAMES.join(' | ')} | --generate>`);
    process.exit(1);
  }
}
