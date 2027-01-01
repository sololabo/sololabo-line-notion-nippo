// 実際のWorkers実行環境（workerd）とD1で動かし、Notionだけを偽物に差し替えるテスト
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { Miniflare, Response } from 'miniflare';
import { chunks, jst, databaseId, parse, isStart } from '../src/worker.js';

const SECRET = 'test-secret';
const USER = 'U' + 'a'.repeat(32);
const DBID = 'b'.repeat(32);
const KEY = 'k'.repeat(24);
const CODE = 'aikotoba-1234';
const TYPES = {
  日報: 'title', 作業内容: 'rich_text', 人数: 'rich_text', 作業時間: 'rich_text', 休憩時間: 'rich_text', 日付: 'date', 送信日時: 'date', 作業者: 'rich_text', 現場名: 'rich_text', 天候: 'rich_text', '進捗・問題点': 'rich_text', 明日の予定: 'rich_text', 'KY危険予知': 'rich_text', '備考・メモ': 'rich_text', トーク: 'rich_text', LINEメッセージID: 'rich_text', 確認済み: 'checkbox',
};

async function setup(t, overrides = {}, { register = true } = {}) {
  const types = { ...TYPES };
  const notion = { types, pages: [], calls: [], fail: null, loseCreate: 0, delayCreate: 0, replies: [], tokens: [], lineFail: false };
  const mf = new Miniflare({
    modules: true,
    scriptPath: 'src/worker.js',
    compatibilityDate: '2026-04-01',
    d1Databases: ['DB'],
    bindings: { LINE_CHANNEL_SECRET: SECRET, REGISTER_CODE: CODE, NOTION_TOKEN: 'ntn_test', NOTION_DATABASE_ID: DBID, SETUP_KEY: KEY, ...overrides },
    async outboundService(req) {
      const target = new URL(req.url);
      if (target.host === 'api.line.me') {
        if (notion.lineFail) return Response.json({ error: 'invalid_client' }, { status: 401 });
        if (target.pathname === '/oauth2/v3/token') {
          notion.tokens.push(Object.fromEntries(new URLSearchParams(await req.text())));
          return Response.json({ access_token: 'stateless', expires_in: 900 });
        }
        notion.replies.push(await req.json());
        return Response.json({});
      }
      const path = target.pathname.replace('/v1', '');
      const body = req.method === 'GET' ? null : await req.json();
      notion.calls.push(`${req.method} ${path}`);
      if (notion.fail) return Response.json({ code: 'unauthorized', message: 'x' }, { status: notion.fail });
      if (path === `/databases/${DBID}`) return Response.json({ data_sources: [{ id: 'ds1' }] });
      if (path === '/data_sources/ds1') {
        if (req.method === 'PATCH') for (const name of Object.keys(body.properties)) types[name] = 'rich_text';
        return Response.json({ properties: Object.fromEntries(Object.entries(types).map(([k, v]) => [k, { type: v }])) });
      }
      if (path === '/data_sources/ds1/query') {
        const id = body.filter.rich_text.equals;
        return Response.json({ results: notion.pages.filter((p) => !p.in_trash && p.messageId === id) });
      }
      if (path === '/pages') {
        if (notion.delayCreate) await new Promise((r) => setTimeout(r, notion.delayCreate));
        const p = body.properties;
        if (Object.keys(p).some((name) => !types[name])) return Response.json({ code: 'validation_error' }, { status: 400 });
        const page = {
          id: `page${notion.pages.length + 1}`,
          text: p.作業内容.rich_text.map((x) => x.text.content).join(''),
          parts: p.作業内容.rich_text.length,
          title: p.日報.title.map((x) => x.text.content).join(''),
          blocks: (body.children || []).map((b) => [b.type, (b[b.type].rich_text || []).map((x) => x.text.content).join('')]),
          date: p.日付.date.start,
          at: p.送信日時.date.start,
          sender: p.作業者.rich_text.map((x) => x.text.content).join(''),
          talk: p.トーク.rich_text.map((x) => x.text.content).join(''),
          messageId: p.LINEメッセージID.rich_text[0].text.content,
          fields: Object.fromEntries(['現場名', '天候', '進捗・問題点', '明日の予定', '作業エリア', 'KY危険予知', '備考・メモ', '使った材料', '人数', '作業時間', '休憩時間']
            .filter((k) => p[k]).map((k) => [k, p[k].rich_text.map((x) => x.text.content).join('')])),
          in_trash: false,
        };
        notion.pages.push(page);
        if (notion.loseCreate-- > 0) return Response.json({}, { status: 502 }); // 作成されたが応答が失敗
        return Response.json({ id: page.id });
      }
      const page = notion.pages.find((p) => path === `/pages/${p.id}`);
      if (page) {
        if (req.method === 'PATCH') page.in_trash = body.in_trash;
        return Response.json(page);
      }
      return Response.json({ code: 'object_not_found' }, { status: 404 });
    },
  });
  t.after(() => mf.dispose());
  const post = (events, { secret = SECRET, signature } = {}) => {
    const body = JSON.stringify({ events });
    return mf.dispatchFetch('http://x/webhook', {
      method: 'POST',
      headers: { 'x-line-signature': signature ?? createHmac('sha256', secret).update(body).digest('base64') },
      body,
    });
  };
  const db = await mf.getD1Database('DB');
  const rows = async () => (await db.prepare('SELECT * FROM messages ORDER BY id').all()).results;
  const settle = async () => {
    for (let i = 0; i < 200; i++) {
      const all = await rows();
      if (all.every((r) => r.lock_until === 0 && (r.state === 'done' || r.last_error))) return all;
      await new Promise((r) => setTimeout(r, 25));
    }
    assert.fail('処理が終わりません: ' + JSON.stringify(await rows()));
  };
  const cron = async () => {
    await db.prepare('UPDATE messages SET next_try_at = 0').run().catch(() => {});
    await (await mf.getWorker()).scheduled({ cron: '*/5 * * * *' });
  };
  // ほとんどのテストは、1対1を登録した状態から始める
  if (register && overrides.REGISTER_CODE === undefined) await post([msg('reg', `日報登録 ${CODE} 矢野`)]);
  return { mf, notion, post, db, rows, settle, cron };
}

const TS = Date.parse('2026-12-31T15:30:00Z'); // 日本時間では翌年1月1日 0:30
const msg = (id, text, extra = {}) => ({ type: 'message', timestamp: TS, source: { type: 'user', userId: USER }, message: { type: 'text', id, text }, ...extra });
const unsend = (id) => ({ type: 'unsend', timestamp: TS, source: { type: 'user', userId: USER }, unsend: { messageId: id } });

test('本文は原文のまま、日付は日本時間で1件登録し、登録後は本文を残さない', async (t) => {
  const { notion, post, settle } = await setup(t);
  const text = '  日報　A邸　外壁の下地処理。\n明日は中塗り👷 <b>&amp;\n';
  assert.equal((await post([msg('1', text)])).status, 200);
  const [row] = await settle();
  assert.equal(notion.pages.length, 1);
  assert.equal(notion.pages[0].text, text);
  assert.equal(notion.pages[0].date, '2027-01-01');
  assert.equal(notion.pages[0].at, '2027-01-01T00:30:00+09:00');
  assert.equal(row.body, null);
});

test('LINEの再送や同時受信でも1件のまま', async (t) => {
  const { notion, post, settle } = await setup(t);
  await Promise.all([post([msg('1', '日報 a')]), post([msg('1', '日報 a')]), post([msg('1', '日報 a'), msg('1', '日報 a')])]);
  await settle();
  await post([msg('1', '日報 a', { deliveryContext: { isRedelivery: true } })]);
  await settle();
  assert.equal(notion.pages.length, 1);
});

test('5000文字（絵文字を含む）も分割して欠けずに保存', async (t) => {
  const { notion, post, settle } = await setup(t);
  const text = '日報 ' + 'x'.repeat(1996) + '👷' + 'あ'.repeat(2999);
  await post([msg('1', text)]);
  await settle();
  assert.equal(notion.pages[0].text, text);
  assert.equal(notion.pages[0].parts, 3);
});

test('送信取消で一覧から消え、再送されても復活しない', async (t) => {
  const { notion, post, settle } = await setup(t);
  await post([msg('1', '日報 a')]);
  await settle();
  await post([unsend('1')]);
  await settle();
  assert.equal(notion.pages[0].in_trash, true);
  await post([msg('1', '日報 a')]);
  await settle();
  assert.equal(notion.pages.length, 1);
});

test('取消が本文より先に届いた場合は登録しない', async (t) => {
  const { notion, post, settle } = await setup(t);
  await post([unsend('1')]);
  await settle();
  await post([msg('1', '日報 a')]);
  const [row] = await settle();
  assert.equal(notion.pages.length, 0);
  assert.equal(row.body, null);
});

test('登録している最中の取消も反映する', async (t) => {
  const { notion, post, settle } = await setup(t);
  notion.delayCreate = 400;
  await post([msg('1', '日報 a')]);
  while (!notion.calls.includes('POST /pages')) await new Promise((r) => setTimeout(r, 10));
  await post([unsend('1')]);
  await settle();
  assert.equal(notion.pages.length, 1);
  assert.equal(notion.pages[0].in_trash, true);
});

test('Notion停止中は本文を保持し、定期実行で再試行する（次の送信は不要）', async (t) => {
  const { notion, post, settle, cron, rows } = await setup(t);
  notion.fail = 401;
  assert.equal((await post([msg('1', '日報 a')])).status, 200);
  const [failed] = await settle();
  assert.equal(failed.body, '日報 a');
  assert.match(failed.last_error, /401/);
  notion.fail = null;
  await cron();
  const [done] = await rows();
  assert.equal(done.state, 'done');
  assert.equal(notion.pages.length, 1);
});

test('作成後に応答が失われても二重登録しない', async (t) => {
  const { notion, post, settle, cron, rows } = await setup(t);
  notion.loseCreate = 1;
  await post([msg('1', '日報 a')]);
  await settle();
  await cron();
  assert.equal((await rows())[0].state, 'done');
  assert.equal(notion.pages.length, 1);
});

test('6件まとめて届いても、残りは定期実行で登録する', async (t) => {
  const { notion, post, cron, rows } = await setup(t);
  await post([1, 2, 3, 4, 5, 6].map((n) => msg(String(n), `日報 ${n}`)));
  for (let i = 0; i < 200 && notion.pages.length < 5; i++) await new Promise((r) => setTimeout(r, 25));
  await cron();
  assert.ok((await rows()).every((r) => r.state === 'done'));
  assert.equal(notion.pages.length, 6);
});

const talk = (type, id, userId = USER) => ({ source: { type, [`${type}Id`]: id, userId } });
const OTHER = 'U' + 'c'.repeat(32);

test('署名の誤り・未登録のトーク・画像は登録しない', async (t) => {
  const { notion, post, settle } = await setup(t);
  assert.equal((await post([msg('1', '日報 a')], { secret: 'wrong' })).status, 401);
  assert.equal((await post([msg('1', '日報 a')], { signature: '***' })).status, 401);
  assert.equal((await post([])).status, 200); // LINEの「検証」ボタン
  await post([
    msg('2', '日報 a', talk('user', OTHER, OTHER)),
    msg('3', '日報 a', talk('group', 'G1')),
    msg('4', 'a', { message: { type: 'image', id: '4' } }),
  ]);
  await settle();
  assert.equal(notion.pages.length, 0);
});

test('普通の会話は保存もしない', async (t) => {
  const { notion, post, rows } = await setup(t);
  const chatter = ['お疲れさまです', '日報', '日報は出した？', '今日の日報 あとで送ります', '日報お願いします', '日報：', '日報\n'];
  await post(chatter.map((text, i) => msg(`c${i}`, text)));
  assert.equal((await rows()).length, 0);
  assert.equal(notion.pages.length, 0);
});

test('グループと複数人トークは合言葉で登録すると使え、送った人と種類が残る', async (t) => {
  const { notion, post, settle } = await setup(t);
  await post([msg('r0', '日報登録 まちがい', talk('group', 'G1')), msg('1', '日報 登録前', talk('group', 'G1'))]);
  await post([msg('r1', `日報登録　${CODE}　佐藤`, talk('group', 'G1', OTHER)), msg('2', '日報 グループから', talk('group', 'G1', OTHER))]);
  await settle();
  await post([msg('3', '日報:本人から', talk('group', 'G1'))]); // 1対1で名前を登録した人
  await settle();
  const NEW = 'U' + 'd'.repeat(28) + 'beef';
  await post([msg('4', '日報\n名前なし', talk('group', 'G1', NEW))]);
  await settle();
  await post([msg('n', '日報名前 鈴木', talk('group', 'G1', NEW)), msg('5', '日報 名前登録後', talk('group', 'G1', NEW))]);
  await settle();
  await post([msg('r2', `日報登録 ${CODE}`, talk('room', 'R1', undefined)), msg('6', '日報 複数人', talk('room', 'R1', null))]);
  await settle();
  assert.deepEqual(notion.pages.map((p) => [p.sender, p.talk]), [
    ['佐藤', 'グループ'], ['矢野', 'グループ'], ['名前未登録（beef）', 'グループ'], ['鈴木', 'グループ'], ['不明', '複数人トーク'],
  ]);
});

test('解除・退出のあとは登録せず、前の日報の取消は反映する', async (t) => {
  const { notion, post, settle } = await setup(t);
  await post([msg('1', '日報 a')]);
  await settle();
  await post([msg('x', '日報解除')]);
  await post([msg('2', '日報 解除後')]);
  await post([unsend('1')]);
  await settle();
  assert.equal(notion.pages.length, 1);
  assert.equal(notion.pages[0].in_trash, true);
  await post([msg('r', `日報登録 ${CODE}`, talk('group', 'G1'))]);
  await post([{ type: 'leave', timestamp: TS, source: { type: 'group', groupId: 'G1' } }]);
  await post([msg('3', '日報 退出後', talk('group', 'G1'))]);
  assert.equal(notion.pages.length, 1);
});

test('合言葉は、D1にもNotionにも本文として残らない', async (t) => {
  const { notion, db, rows } = await setup(t);
  const all = JSON.stringify([await rows(), (await db.prepare('SELECT * FROM chats').all()).results, (await db.prepare('SELECT * FROM names').all()).results, notion.pages]);
  assert.ok(!all.includes(CODE));
});

test('合言葉が未設定・短いと500を返す', async (t) => {
  for (const code of ['', 'short']) {
    const { post } = await setup(t, { REGISTER_CODE: code });
    assert.equal((await post([])).status, 500);
  }
});

test('設定確認ページは鍵が必要で、秘密の値を表示しない', async (t) => {
  const { mf, cron } = await setup(t);
  await cron();
  assert.equal((await mf.dispatchFetch('http://x/check')).status, 404);
  assert.equal((await mf.dispatchFetch('http://x/check?key=no')).status, 404);
  const text = await (await mf.dispatchFetch(`http://x/check?key=${KEY}`)).text();
  assert.ok(!/^NG/m.test(text), text);
  for (const secret of [SECRET, 'ntn_test', USER, KEY, CODE]) assert.ok(!text.includes(secret));
});

test('登録の決まりの判定', () => {
  assert.equal(parse('  日報　現場A ').kind, 'report');
  assert.equal(parse('日報登録 abc 山田 太郎').name, '山田 太郎');
  assert.equal(parse('日報解除します').kind, 'chat');
  assert.equal(parse('日報登録').kind, 'chat');
});

test('補助関数', () => {
  assert.equal(jst(0), '1970-01-01T09:00:00+09:00');
  assert.equal(chunks('abc', 2).join(''), 'abc');
  const id = '0123456789abcdef'.repeat(2);
  assert.equal(databaseId(`https://www.notion.so/ws/Title-${id}?v=${'f'.repeat(32)}`), id);
  assert.equal(databaseId('01234567-89ab-cdef-0123-456789abcdef'), id);
  assert.equal(databaseId('abc'), '');
});

test('失敗後にLINEが再送しても、待ち時間を飛ばして再試行しない', async (t) => {
  const { notion, post, settle } = await setup(t);
  notion.fail = 500;
  await post([msg('1', '日報 a')]);
  await settle();
  const before = notion.calls.length;
  await post([msg('1', '日報 a', { deliveryContext: { isRedelivery: true } })]);
  await new Promise((r) => setTimeout(r, 300));
  assert.equal(notion.calls.length, before);
});

test('1回の通知に60件あってもすべて保存する', async (t) => {
  const { post, rows } = await setup(t);
  const res = await post(Array.from({ length: 60 }, (_, i) => msg(`m${i}`, `日報 ${i}`)));
  assert.equal(res.status, 200);
  assert.equal((await rows()).length, 60);
});

test('Notion停止中の送信取消は、復旧後に登録せず終了する', async (t) => {
  const { notion, post, settle, cron, rows } = await setup(t);
  notion.fail = 503;
  await post([msg('1', '日報 a')]);
  await settle();
  await post([unsend('1')]);
  await settle();
  assert.equal((await rows())[0].body, null);
  notion.fail = null;
  await cron();
  assert.equal((await rows())[0].state, 'done');
  assert.equal(notion.pages.length, 0);
});

test('管理者が先に削除したページの取消や、取消の再送でも失敗しない', async (t) => {
  const { notion, post, settle } = await setup(t);
  await post([msg('1', '日報 a')]);
  await settle();
  notion.pages.length = 0; // 完全削除（PATCHは404になる）
  await post([unsend('1')]);
  await post([unsend('1')]);
  const [row] = await settle();
  assert.equal(row.state, 'done');
  assert.equal(row.last_error, null);
});

test('壊れた本文・大きすぎる通知・署名なし・対象外のURLを拒否する', async (t) => {
  const { mf } = await setup(t);
  const send = (body, headers = {}) => mf.dispatchFetch('http://x/webhook', { method: 'POST', body, headers });
  const sign = (body) => ({ 'x-line-signature': createHmac('sha256', SECRET).update(body).digest('base64') });
  assert.equal((await send('{', sign('{'))).status, 400);
  assert.equal((await send('{}', sign('{}'))).status, 400);
  assert.equal((await send('{"events":[]}')).status, 401);
  assert.equal((await send('x'.repeat(1_000_001))).status, 413);
  assert.equal((await mf.dispatchFetch('http://x/webhook')).status, 404);
});

test('SETUP_KEYが短いと設定確認ページは開かない', async (t) => {
  const { mf } = await setup(t, { SETUP_KEY: 'short' });
  assert.equal((await mf.dispatchFetch('http://x/check?key=short')).status, 404);
});

test('設定確認ページは、定期実行が未設定ならNG、実行後はOK', async (t) => {
  const { mf, cron } = await setup(t);
  const read = async () => (await mf.dispatchFetch(`http://x/check?key=${KEY}`)).text();
  assert.match(await read(), /^NG +定期実行/m);
  await cron();
  for (let i = 0; i < 100 && /^NG/m.test(await read()); i++) await new Promise((r) => setTimeout(r, 25));
  assert.match(await read(), /^OK +定期実行/m);
});

// 質問式。1件送るごとに返信を待つ（実際のLINEと同じ順番）
// 流れのテストは、短い5問で確かめる（最初の7問は別のテストで確かめる）
const FIVE = JSON.stringify([['現場名', '今日の現場は？'], ['天候', '今日の天候は？'], ['作業内容', '今日の作業内容は？'],
  ['進捗・問題点', '進捗と問題点は？'], ['明日の予定', '明日の予定は？']].map(([name, ask]) => ({ name, ask })));
async function chat(t, overrides = {}) {
  const env = await setup(t, { LINE_CHANNEL_ID: '1234567890', QUESTIONS: FIVE, ...overrides });
  let n = 0;
  const until = async (count) => {
    for (let i = 0; i < 200 && env.notion.replies.length < count; i++) await new Promise((r) => setTimeout(r, 10));
    assert.equal(env.notion.replies.length, count, JSON.stringify(env.notion.replies.at(-1)));
  };
  const say = async (text, extra = {}) => {
    const before = env.notion.replies.length;
    await env.post([msg(extra.id || `q${++n}`, text, { replyToken: `t${n}`, ...extra })]);
    await until(before + 1);
    return env.notion.replies.at(-1).messages[0].text;
  };
  const quiet = async (events) => {
    const before = env.notion.replies.length;
    await env.post(events);
    await new Promise((r) => setTimeout(r, 150));
    assert.equal(env.notion.replies.length, before);
  };
  const answers = ['A邸', '晴れ', '外壁の下地処理\n　2面', '予定どおり。足場に緩みあり', '中塗り'];
  const fill = async () => { await say('日報'); for (const a of answers) await say(a); };
  return { ...env, say, quiet, fill, answers };
}

test('質問式: 5問に答えて提出すると、項目ごとにNotionへ入る', async (t) => {
  const { notion, say, fill, settle, db } = await chat(t);
  assert.match(await say('日報'), /\(1\/5\) 今日の現場は？/);
  for (const [i, text] of ['A邸', '晴れ', '外壁の下地処理\n　2面', '予定どおり。足場に緩みあり'].entries()) {
    assert.match(await say(text), new RegExp(`\\(${i + 2}/5\\)`));
  }
  assert.match(await say('中塗り'), /確認してください[\s\S]*1\. 現場名：A邸[\s\S]*5\. 明日の予定：中塗り/);
  assert.equal(notion.pages.length, 0); // 提出するまで入らない
  assert.match(await say('提出'), /Notionに登録しました/);
  await settle();
  assert.equal(notion.pages.length, 1);
  const page = notion.pages[0];
  assert.equal(page.text, '外壁の下地処理\n　2面');
  assert.equal(page.sender, '矢野');
  assert.equal(page.date, '2027-01-01'); // 書き始めた日（日本時間）
  assert.equal(page.talk, '1対1');
  assert.deepEqual(page.fields, { 現場名: 'A邸', 天候: '晴れ', '進捗・問題点': '予定どおり。足場に緩みあり', 明日の予定: '中塗り' });
  assert.equal((await db.prepare('SELECT COUNT(*) AS n FROM sessions').first()).n, 0);
  assert.equal((await db.prepare('SELECT fields FROM messages').first()).fields, null);
  assert.equal(notion.tokens[0].client_id, '1234567890');
  assert.equal(notion.tokens[0].client_secret, SECRET);
  assert.equal(notion.replies[0].messages[0].quickReply.items.at(-1).action.text, 'やめる');
});

test('質問式: 続きから・戻る・直す・最初から・やめる', async (t) => {
  const { notion, say, quiet, settle, db } = await chat(t);
  await say('日報');
  await say('B邸');
  assert.match(await say('日報'), /続きからです。[\s\S]*\(2\/5\)/);
  assert.match(await say('戻る'), /\(1\/5\)/);
  await say('A邸');
  await say('雨'); await say('防水'); await say('遅れなし');
  await say('養生');
  assert.match(await say('直す 3'), /\(3\/5\)/);
  assert.match(await say('シーリング'), /3\. 作業内容：シーリング/);
  assert.match(await say('１直す'), /\(1\/5\)/);
  assert.match(await say('C邸'), /1\. 現場名：C邸/);
  assert.match(await say('こんにちは'), /「提出」「直す 番号」「やめる」/);
  assert.match(await say('最初から'), /\(1\/5\)/);
  assert.match(await say('やめる'), /やめました/);
  assert.equal((await db.prepare('SELECT COUNT(*) AS n FROM sessions').first()).n, 0);
  await quiet([msg('z', 'お疲れさまです', { replyToken: 'z' })]);
  await settle();
  assert.equal(notion.pages.length, 0);
});

test('質問式: 再送で回答がずれず、二重提出にならない', async (t) => {
  const { notion, say, quiet, post, fill, settle, cron } = await chat(t);
  await say('日報', { id: 'start' });
  await say('A邸', { id: 'a1' });
  await quiet([msg('a1', 'A邸', { replyToken: 'x' }), msg('start', '日報', { replyToken: 'x' })]);
  assert.match(await say('晴れ'), /\(3\/5\)/);
  await say('塗装'); await say('なし'); await say('清掃');
  await say('提出', { id: 'submit' });
  await quiet([msg('submit', '提出', { replyToken: 'x' })]);
  await cron();
  await post([msg('submit', '提出')]);
  await settle();
  assert.equal(notion.pages.length, 1);
});

test('質問式: Notion停止中の提出も失わず、提出の取消と「日報取消」で消える', async (t) => {
  const { notion, say, post, fill, settle, cron, rows } = await chat(t);
  notion.fail = 503;
  await fill();
  assert.match(await say('提出', { id: 's1' }), /自動でやり直します/);
  notion.fail = null;
  await cron();
  await settle();
  assert.deepEqual(notion.pages[0].fields.現場名, 'A邸');
  await post([unsend('s1')]);
  await settle();
  assert.equal(notion.pages[0].in_trash, true);
  await fill();
  await say('提出');
  await settle();
  assert.match(await say('日報取消'), /取り消します/);
  await settle();
  assert.equal(notion.pages[1].in_trash, true);
  assert.equal((await rows()).filter((r) => r.body).length, 0);
});

test('質問式: 回答を送信取消すると、提出前に聞き直す', async (t) => {
  const { notion, say, post, settle } = await chat(t);
  await say('日報');
  await say('まちがい現場', { id: 'wrong' });
  await say('晴れ'); await say('塗装'); await say('なし'); await say('清掃');
  await post([unsend('wrong')]);
  await settle();
  assert.match(await say('提出'), /未入力の項目があります。[\s\S]*\(1\/5\)/);
  assert.match(await say('A邸'), /1\. 現場名：A邸/);
  await say('提出');
  await settle();
  assert.equal(notion.pages.filter((p) => !p.in_trash).length, 1);
});

test('質問式: 3日たった書きかけは消える', async (t) => {
  const { say, db, cron, quiet } = await chat(t);
  await say('日報');
  await db.prepare('UPDATE sessions SET updated_at = ?').bind(Date.now() - 4 * 86_400_000).run();
  await quiet([msg('late', 'A邸', { replyToken: 'x' })]);
  await cron();
  await new Promise((r) => setTimeout(r, 100));
  assert.equal((await db.prepare('SELECT COUNT(*) AS n FROM sessions').first()).n, 0);
});

test('質問式: グループでは案内だけ。一行の日報はそのまま使える', async (t) => {
  const { notion, say, post, settle } = await chat(t);
  await say(`日報登録 ${CODE}`, talk('group', 'G1'));
  assert.match(await say('日報', talk('group', 'G1')), /1対1で/);
  await post([msg('g1', '日報 グループの一行', talk('group', 'G1')), msg('u1', '日報 一対一の一行')]);
  await settle();
  assert.equal(notion.pages.length, 2);
});

test('質問式: 返信できなくても提出は記録する', async (t) => {
  const { notion, say, fill, post, settle } = await chat(t);
  await fill();
  notion.lineFail = true;
  await post([msg('s', '提出', { replyToken: 'x' })]);
  for (let i = 0; i < 100 && !notion.pages.length; i++) await new Promise((r) => setTimeout(r, 20));
  assert.equal(notion.pages.length, 1);
});

test('質問は設定で差し替えられ、壊れた設定は確認ページでNGになる', async (t) => {
  const custom = JSON.stringify([{ name: '作業エリア', ask: 'どこ？' }, { name: '作業内容', ask: '何をした？' }]);
  const { notion, say, settle } = await chat(t, { QUESTIONS: custom });
  assert.match(await say('日報'), /\(1\/2\) どこ？/);
  await say('2階');
  await say('清掃');
  await say('提出');
  await settle();
  assert.equal(notion.pages[0].fields.作業エリア, '2階');
  assert.equal(notion.pages[0].text, '清掃');
  const bad = await setup(t, { QUESTIONS: '[{"name":"日付","ask":"?"}]' });
  assert.match(await (await bad.mf.dispatchFetch(`http://x/check?key=${KEY}`)).text(), /NG  QUESTIONS/);
});

test('返信の設定がなければ、今までどおり返信せず「日報」も記録しない', async (t) => {
  const { notion, post, rows } = await setup(t);
  await post([msg('1', '日報', { replyToken: 'x' })]);
  await new Promise((r) => setTimeout(r, 100));
  assert.equal(notion.replies.length, 0);
  assert.equal((await rows()).length, 0);
});

test('1.2.0の表からそのまま上げられる', async (t) => {
  const { post, db, settle, notion } = await setup(t, {}, { register: false });
  await db.prepare(`CREATE TABLE messages (id TEXT PRIMARY KEY, body TEXT, sent_at INTEGER NOT NULL, unsent INTEGER NOT NULL DEFAULT 0,
    state TEXT NOT NULL DEFAULT 'pending', user_id TEXT, talk TEXT, page_id TEXT, attempts INTEGER NOT NULL DEFAULT 0,
    next_try_at INTEGER NOT NULL DEFAULT 0, lock_until INTEGER NOT NULL DEFAULT 0, last_error TEXT)`).run();
  await post([msg('r', `日報登録 ${CODE} 矢野`), msg('1', '日報 移行後')]);
  await settle();
  assert.equal(notion.pages.length, 1);
});

test('確認ページで、受信の有無と合言葉違いが分かる', async (t) => {
  const { mf, post } = await setup(t, {}, { register: false });
  const page = async () => (await mf.dispatchFetch(`http://x/check?key=${KEY}`)).text();
  await post([]);
  assert.match(await page(), /最後に届いた時刻: まだ無い/);
  await post([msg('1', '日報登録 まちがった合言葉')]);
  let text = '';
  for (let i = 0; i < 100 && !/合言葉が違う/.test(text); i++) text = await page();
  assert.match(text, /最後に届いた時刻: \d{4}-/);
  assert.match(text, /合言葉が違う「日報登録」を受けた時刻/);
  assert.doesNotMatch(text, /まちがった合言葉/);
});

test('「日報」は記号や括弧が付いても始まる', () => {
  for (const text of ['日報', ' 日報　', '日報。', '「日報」', '`日報`', '日報\u200b', '日報！']) assert.ok(isStart(text), text);
  for (const text of ['日報 A邸', '日報出した？', '日報登録 abc', 'にっぽう']) assert.ok(!isStart(text), text);
});

test('最初の質問は7つ。最後はメモ。列が無ければ作って、紙の日報の形で登録する', async (t) => {
  const { notion, say, settle } = await chat(t, { QUESTIONS: '' });
  assert.match(await say('日報'), /\(1\/7\) 今日の現場名は？/);
  await say('A邸');
  await say('晴れ');
  assert.match(await say('塗装\n養生'), /KY（危険予知）/);
  assert.match(await say('脚立から転落。2人で支える'), /作業時間/);
  assert.match(await say('8:00〜17:00'), /休憩時間/);
  assert.match(await say('1時間'), /\(7\/7\) メモ（問題点・備考）/);
  assert.match(await say('鍵は事務所'), /6\. 休憩時間：1時間/);
  await say('提出');
  await settle();
  assert.equal(notion.pages.length, 1);
  assert.equal(notion.pages[0].title, 'A邸　1/1（金）');
  assert.equal(notion.pages[0].text, '塗装\n養生');
  assert.equal(notion.pages[0].fields['作業時間'], '8:00〜17:00');
  assert.equal(notion.types['休憩時間'], 'rich_text');
  assert.deepEqual(notion.pages[0].blocks, [
    ['heading_2', '作業者：矢野　｜　天候：晴れ　｜　作業時間：8:00〜17:00　｜　休憩時間：1時間'], ['divider', ''],
    ['heading_2', '作業内容'], ['callout', '・塗装\n・養生'],
    ['heading_2', 'KY（危険予知）'], ['callout', '・脚立から転落。2人で支える'],
    ['heading_1', 'メモ（問題点・備考）'], ['callout', '・鍵は事務所'],
  ]);
});

test('項目はLINEから増やせる・減らせる。合言葉が必要で、日報には残らない', async (t) => {
  const { notion, say, settle, db } = await chat(t, { QUESTIONS: '' });
  assert.match(await say('項目追加 ちがう合言葉 使った材料'), /合言葉が違う/);
  assert.match(await say(`項目追加 ${CODE}`), /送り方/);
  assert.match(await say(`項目追加 ${CODE} 使った材料`), /追加しました[\s\S]*7\. 使った材料\n8\. 備考・メモ/);
  assert.equal(notion.types['使った材料'], 'rich_text');
  assert.match(await say(`項目追加 ${CODE} 使った材料`), /もうあります/);
  assert.match(await say(`項目追加 ${CODE} 日付`), /使えない名前/);
  assert.match(await say(`項目削除 ${CODE} 作業内容`), /消せません/);
  for (const name of ['現場名', '天候', 'KY危険予知', '作業時間', '休憩時間', '備考・メモ']) {
    assert.match(await say(`項目削除 ${CODE} ${name}`), /削除しました/);
  }
  assert.match(await say('項目一覧'), /1\. 作業内容\n2\. 使った材料$/);
  assert.match(await say('日報'), /\(1\/2\)/);
  // 書いている途中の操作は、回答にならない
  await say(`項目追加 ${CODE} 使った道具`);
  await say('塗装');
  await say('白の塗料');
  await say('提出');
  await settle();
  assert.equal(notion.pages[0].text, '塗装');
  assert.equal(notion.pages[0].fields['使った材料'], '白の塗料');
  const stored = JSON.stringify((await db.prepare('SELECT * FROM messages').all()).results);
  assert.doesNotMatch(stored, new RegExp(CODE));
});

test('Notionに項目を作れないときは、追加しない', async (t) => {
  const { notion, say } = await chat(t, { QUESTIONS: '' });
  notion.fail = 401;
  assert.match(await say(`項目追加 ${CODE} 使った材料`), /追加していません/);
  notion.fail = null;
  assert.doesNotMatch(await say('項目一覧'), /使った材料/);
});
