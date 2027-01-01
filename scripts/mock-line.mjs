// 模擬LINE: 本物のLINEを使わずに、署名付きのテスト通知を送ります。
// 値は環境変数か、Gitに登録されない .dev.vars で渡します（WEBHOOK_URL, LINE_CHANNEL_SECRET）。
//   node scripts/mock-line.mjs send "日報登録 （合言葉） テスト係"   ← 最初に1回
//   node scripts/mock-line.mjs send "日報 テストです"
//   同じ通知の再送:   node scripts/mock-line.mjs send "日報 テストです" <メッセージID>
//   送信取消:         node scripts/mock-line.mjs unsend <メッセージID>
// グループや複数人トークを模擬するときは MOCK_TALK=group または room を付けます。
import { createHmac } from 'node:crypto';

try {
  process.loadEnvFile('.dev.vars');
} catch { /* 環境変数で渡した場合 */ }
const { WEBHOOK_URL, LINE_CHANNEL_SECRET } = process.env;
const userId = process.env.MOCK_USER_ID || 'U' + '0'.repeat(32);
const talk = process.env.MOCK_TALK || 'user';
const [command, first, second] = process.argv.slice(2);
if (!WEBHOOK_URL || !LINE_CHANNEL_SECRET || !['send', 'unsend'].includes(command) || !first || !['user', 'group', 'room'].includes(talk)) {
  console.error('WEBHOOK_URL, LINE_CHANNEL_SECRET と send <本文> [ID] / unsend <ID> が必要です');
  process.exit(1);
}
const messageId = command === 'unsend' ? first : second || `mock-${Date.now()}`;
const source = talk === 'user' ? { type: 'user', userId } : { type: talk, [`${talk}Id`]: `mock-${talk}`, userId };
const event = {
  timestamp: Date.now(),
  source,
  ...(command === 'send'
    ? { type: 'message', message: { type: 'text', id: messageId, text: first } }
    : { type: 'unsend', unsend: { messageId } }),
};
const body = JSON.stringify({ events: [event] });
const signature = createHmac('sha256', LINE_CHANNEL_SECRET.trim()).update(body).digest('base64');
const res = await fetch(WEBHOOK_URL, {
  method: 'POST',
  headers: { 'content-type': 'application/json', 'x-line-signature': signature },
  body,
});
console.log(res.status, await res.text(), 'messageId:', messageId);
process.exit(res.ok ? 0 : 1);
