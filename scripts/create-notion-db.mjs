// Notionの日報一覧を自動で作ります（手作業で作る場合は不要）。
//   NOTION_TOKEN=... node scripts/create-notion-db.mjs <親ページのURL> [一覧の名前]
//   NOTION_TOKEN は .dev.vars に書いても読み込みます。
import { databaseId } from '../src/worker.js';

try {
  process.loadEnvFile('.dev.vars');
} catch { /* 環境変数で渡した場合 */ }
const parent = databaseId(process.argv[2]);
if (!process.env.NOTION_TOKEN || !parent) {
  console.error('NOTION_TOKEN と親ページのURLが必要です');
  process.exit(1);
}
const res = await fetch('https://api.notion.com/v1/databases', {
  method: 'POST',
  headers: {
    authorization: `Bearer ${process.env.NOTION_TOKEN}`,
    'notion-version': '2025-09-03',
    'content-type': 'application/json',
  },
  body: JSON.stringify({
    parent: { type: 'page_id', page_id: parent },
    title: [{ type: 'text', text: { content: process.argv[3] || '作業日報' } }],
    initial_data_source: {
      properties: {
        日報: { title: {} },
        作業内容: { rich_text: {} },
        日付: { date: {} },
        送信日時: { date: {} },
        作業者: { rich_text: {} },
        現場名: { rich_text: {} },
        天候: { rich_text: {} },
        'KY危険予知': { rich_text: {} },
        作業時間: { rich_text: {} },
        休憩時間: { rich_text: {} },
        '備考・メモ': { rich_text: {} },
        トーク: { rich_text: {} },
        LINEメッセージID: { rich_text: {} },
        確認済み: { checkbox: {} },
      },
    },
  }),
});
const json = await res.json();
if (!res.ok) {
  console.error(res.status, json.code, json.message);
  process.exit(1);
}
console.log('作成しました。NOTION_DATABASE_ID に設定する値:', json.id);
console.log(json.url);
