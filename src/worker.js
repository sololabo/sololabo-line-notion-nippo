// LINE×Notion日報キット — Cloudflare Workers 用（このファイル1つで動きます）
// LINEの本文はAIや加工を通さず、そのままNotionに保存します。
//
// 登録の決まり（これ以外の会話は保存せず捨てます）
//   日報登録 <合言葉> [名前] … そのトーク（1対1・グループ・複数人）で日報を使えるようにする
//   日報 <内容>            … 登録済みのトークで、「日報」のあとに空白・改行・コロンを入れて書いた文章
//   日報名前 <名前>         … 送った人の名前を登録・変更する
//   日報解除               … そのトークを登録から外す
//   日報取消               … 自分が最後に出した日報を取り消す
//
// 質問式（LINE_CHANNEL_ID を設定し、公式アカウントとの1対1で使う）
//   日報 … 質問が順に届く。途中で止めても「日報」で続きから。
//   戻る／最初から／やめる／直す 番号／提出
//   項目一覧／項目追加 <合言葉> <項目名> [質問文]／項目削除 <合言葉> <項目名>
const VERSION = '1.6.0';
const LINE_API = 'https://api.line.me';
const KEEP = 3 * 86_400_000; // 書きかけは3日で消す
const MAX_ANSWER = 2000;
const MAX_QUESTIONS = 12;
// 最初の質問。name はNotionの項目名と同じ。LINEの「項目追加」か環境変数 QUESTIONS（同じ形のJSON）で変えられる
const DEFAULT_QUESTIONS = [
  { name: '現場名', ask: '今日の現場名は？（例：西田邸）' },
  { name: '天候', ask: '今日の天候は？', choices: ['晴れ', 'くもり', '雨', '雪'] },
  { name: '作業内容', ask: '今日の作業内容は？' },
  { name: 'KY危険予知', ask: '今日のKY（危険予知）は？ 危ないことと、その対策を書いてください。' },
  { name: '作業時間', ask: '作業時間は？（例：8:00〜17:00）', choices: ['8:00〜17:00', '8:00〜12:00', '13:00〜17:00'] },
  { name: '休憩時間', ask: '休憩時間は？', choices: ['1時間', '1時間30分', '2時間', '30分', 'なし'] },
  { name: '備考・メモ', ask: 'メモ（問題点・備考）はありますか？', choices: ['なし'] },
];
const RESERVED = ['日報', '日付', '送信日時', '作業者', 'トーク', 'LINEメッセージID', '確認済み'];

const NOTION = 'https://api.notion.com/v1';
const NOTION_VERSION = '2025-09-03';
const BATCH = 5; // 無料枠の1回あたり上限（D1クエリ・外部通信）に収める件数
const LOCK_MS = 60_000;
const MAX_BODY = 1_000_000;
const PROPS = {
  日報: 'title', 作業内容: 'rich_text', 日付: 'date', 送信日時: 'date', 作業者: 'rich_text', トーク: 'rich_text',
  LINEメッセージID: 'rich_text', 確認済み: 'checkbox',
};
const TALK = { user: '1対1', group: 'グループ', room: '複数人トーク' };
const MIN_CODE = 8;

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (url.pathname === '/webhook' && request.method === 'POST') {
      try {
        // LINEが返事を待つのをやめて接続を切っても、処理は最後まで続ける
        const work = webhook(request, env, ctx);
        ctx.waitUntil(work.then(() => {}, () => {}));
        return await work;
      } catch (error) {
        // 失敗の理由だけを残して500を返す（LINEの再送に任せる）
        const reason = String(error?.stack || error).split('\n').slice(0, 3).join(' / ').slice(0, 300);
        console.error('webhook failed:', reason);
        await record(env, 'last_failure', `${jst(Date.now()).slice(11, 19)} ${reason}`).catch(() => {});
        return new Response('error', { status: 500 });
      }
    }
    if (url.pathname === '/check' && request.method === 'GET') return check(url, env);
    if (url.pathname === '/') return new Response(`nippo ${VERSION}`);
    return new Response('not found', { status: 404 });
  },
  async scheduled(_event, env, ctx) {
    ctx.waitUntil(processPending(env));
  },
};

async function webhook(request, env, ctx) {
  if (!env.LINE_CHANNEL_SECRET || registerCode(env).length < MIN_CODE || !env.DB) return new Response('not configured', { status: 500 });
  if (Number(request.headers.get('content-length') || 0) > MAX_BODY) return new Response('too large', { status: 413 });
  const body = await request.arrayBuffer();
  if (body.byteLength > MAX_BODY) return new Response('too large', { status: 413 });
  if (!(await validSignature(body, request.headers.get('x-line-signature'), env.LINE_CHANNEL_SECRET))) {
    return new Response('bad signature', { status: 401 });
  }
  let events;
  try {
    events = JSON.parse(new TextDecoder().decode(body)).events;
  } catch {
    return new Response('bad request', { status: 400 });
  }
  if (!Array.isArray(events)) return new Response('bad request', { status: 400 });

  // 先にD1へ保存してから200を返す。保存に失敗したら500になり、LINEの再送に任せる。
  await ensureSchema(env);
  const { results } = await env.DB.prepare('SELECT id FROM chats').all();
  const chats = new Set(results.map((r) => r.id));
  const ids = [];
  const writes = [];
  const replies = [];
  const submitted = [];
  const sql = (query, ...values) => writes.push(env.DB.prepare(query).bind(...values));
  const setName = (userId, name) => userId && name && sql(
    'INSERT INTO names (user_id, name) VALUES (?1, ?2) ON CONFLICT(user_id) DO UPDATE SET name = ?2', userId, name);
  // 届いているかを /check で確かめられるように、時刻だけを残す（本文は残さない）
  if (events.length) ctx.waitUntil(record(env, 'last_event', Date.now())); // 処理の前に残す
  for (const ev of events) {
    const type = ev?.source?.type;
    if (!Object.hasOwn(TALK, type)) continue;
    const chat = String(ev.source[`${type}Id`] || '');
    const userId = ev.source.userId || null;
    if (!chat) continue;
    if (ev.type === 'leave') {
      chats.delete(chat);
      sql('DELETE FROM chats WHERE id = ?', chat);
    } else if (ev.type === 'message' && ev.message?.type === 'text' && ev.message.id) {
      const command = parse(ev.message.text);
      if (command.kind === 'register' && command.code === registerCode(env)) {
        chats.add(chat);
        sql('INSERT OR IGNORE INTO chats (id, type) VALUES (?, ?)', chat, type);
        setName(userId, command.name);
        if (canReply(env)) {
          replies.push({ token: ev.replyToken, text: type === 'user'
            ? '登録しました。「日報」と送ると質問が始まります。' : '登録しました。質問式は公式アカウントとの1対1で使えます。' });
        }
      } else if (!chats.has(chat)) {
        if (command.kind === 'register') ctx.waitUntil(record(env, 'last_bad_code', Date.now()));
        continue;
      } else if (canReply(env) && userId && (await converse(env, ev, type, userId, { replies, submitted }))) {
        continue;
      } else if (command.kind === 'name') {
        setName(userId, command.name);
      } else if (command.kind === 'leave') {
        chats.delete(chat);
        sql('DELETE FROM chats WHERE id = ?', chat);
      } else if (command.kind === 'report') {
        sql('INSERT OR IGNORE INTO messages (id, body, sent_at, user_id, talk) VALUES (?, ?, ?, ?, ?)',
          String(ev.message.id), ev.message.text, ev.timestamp, userId, TALK[type]);
        ids.push(String(ev.message.id));
      }
    } else if (ev.type === 'unsend' && ev.unsend?.messageId) {
      const id = String(ev.unsend.messageId);
      if (userId) await forgetAnswer(env, userId, id);
      if (chats.has(chat)) {
        // 取消が本文より先に届いても、後から本文が登録されないように記録を残す
        sql(`INSERT INTO messages (id, sent_at, unsent) VALUES (?, ?, 1)
             ON CONFLICT(id) DO UPDATE SET unsent = 1, body = NULL, fields = NULL, state = 'pending', next_try_at = 0`, id, ev.timestamp);
      } else {
        // 登録を解除したあとでも、登録済みの日報の取消は反映する
        sql(`UPDATE messages SET unsent = 1, body = NULL, fields = NULL, state = 'pending', next_try_at = 0 WHERE id = ?`, id);
      }
      ids.push(id);
    }
  }
  if (writes.length) await env.DB.batch(writes);
  if (ids.length || replies.length || submitted.length) {
    ctx.waitUntil((async () => {
      for (const r of replies.slice(0, BATCH)) await reply(env, r);
      for (const { id, token } of submitted.slice(0, BATCH)) {
        const saved = await processOne(env, id);
        await reply(env, { token, text: saved
          ? '提出しました。Notionに登録しました。' : '提出を受け付けました。Notionへの登録は自動でやり直します。' });
      }
      for (const id of [...new Set(ids)].slice(0, BATCH)) await processOne(env, id);
    })());
  }
  return new Response('ok');
}

const record = (env, key, value) => env.DB.prepare(
  'INSERT INTO meta (key, value) VALUES (?1, ?2) ON CONFLICT(key) DO UPDATE SET value = ?2').bind(key, value).run();

const registerCode = (env) => String(env.REGISTER_CODE || '').trim();

// 「日報」だけ。前後のかぎ括弧・句読点・見えない文字は無視する
export const isStart = (text) => String(text).replace(/[\u200B-\u200D\uFEFF]/g, '')
  .replace(/^[\s「『"'`]+|[\s」』"'`。．.、!！:：]+$/g, '') === '日報';

// 合言葉や会話を取り違えないよう、決まった形だけを受け付ける（\s は全角空白も含む）
export function parse(text) {
  const value = String(text || '').trim();
  let m;
  if ((m = value.match(/^日報登録\s+(\S+)(?:\s+(\S.{0,29}))?$/))) return { kind: 'register', code: m[1], name: m[2] };
  if ((m = value.match(/^日報名前\s+(\S.{0,29})$/))) return { kind: 'name', name: m[1] };
  if (value === '日報解除') return { kind: 'leave' };
  if (/^日報[\s:：]\s*\S/.test(value)) return { kind: 'report' };
  return { kind: 'chat' };
}

// ここから質問式。処理した場合は true を返す
async function converse(env, ev, type, userId, out) {
  const messageId = String(ev.message.id);
  const raw = String(ev.message.text).trim();
  const text = isStart(raw) ? '日報' : raw;
  if (type !== 'user') {
    if (text !== '日報') return false;
    out.replies.push({ token: ev.replyToken, text: '質問式の日報は、公式アカウントとの1対1で「日報」と送ってください。' });
    return true;
  }
  if (await env.DB.prepare('SELECT 1 FROM seen WHERE id = ?').bind(messageId).first()) return true; // 再送
  const done = () => env.DB.prepare('INSERT OR IGNORE INTO seen (id, at) VALUES (?, ?)').bind(messageId, Date.now()).run();
  const say = (message, quick) => out.replies.push({ token: ev.replyToken, text: message, quick });

  if (text === '日報取消') {
    const last = await env.DB.prepare(
      `SELECT id FROM messages WHERE user_id = ? AND unsent = 0 ORDER BY sent_at DESC LIMIT 1`).bind(userId).first();
    if (last) {
      await env.DB.prepare(`UPDATE messages SET unsent = 1, body = NULL, fields = NULL, state = 'pending', next_try_at = 0 WHERE id = ?`)
        .bind(last.id).run();
      out.submitted.push({ id: last.id, token: null });
    }
    say(last ? '最後に出した日報を取り消します。' : '取り消せる日報がありません。');
    await done();
    return true;
  }

  if (/^項目(一覧|追加|削除)(\s|$)/.test(text)) {
    say(await editQuestions(env, text));
    await done();
    return true;
  }

  // 同じ人の返事が同時に届いても取りこぼさないように、版が変わっていたら読み直す
  for (let attempt = 0; attempt < 3; attempt++) {
    const session = await env.DB.prepare('SELECT * FROM sessions WHERE user_id = ? AND updated_at > ?')
      .bind(userId, Date.now() - KEEP).first();
    if (!session) {
      if (text !== '日報') {
        // 言いかけのような短い言葉には、始め方だけを返す（記録はしない）
        if (raw.length <= 8 && raw.startsWith('日報') && parse(raw).kind === 'chat' && !/^日報(登録|名前|解除)/.test(raw)) {
          say('質問を始めるときは「日報」の2文字だけを送ってください。');
          await done();
          return true;
        }
        return false;
      }
      const fresh = { questions: (await currentQuestions(env)).list, answers: [], step: 0, editing: 0, started: ev.timestamp };
      await env.DB.prepare(
        `INSERT OR REPLACE INTO sessions (user_id, data, version, updated_at) VALUES (?, ?, 0, ?)`)
        .bind(userId, JSON.stringify(fresh), Date.now()).run();
      say(...prompt(fresh, '日報を始めます。途中でやめるときは「やめる」。'));
      await done();
      return true;
    }
    const d = JSON.parse(session.data);
    const total = d.questions.length;
    let note = '';
    if (text === 'やめる' || text === '中止') {
      await env.DB.prepare('DELETE FROM sessions WHERE user_id = ?').bind(userId).run();
      say('やめました。書きかけは消しました。');
      await done();
      return true;
    }
    if (text === '日報') {
      const old = jst(d.started).slice(0, 10) !== jst(ev.timestamp).slice(0, 10);
      note = old ? `${jst(d.started).slice(5, 10)}の書きかけの続きです。新しく書くときは「最初から」。` : '続きからです。';
    } else if (text === '最初から') {
      Object.assign(d, { answers: [], step: 0, editing: 0, started: ev.timestamp });
      note = '最初からやり直します。';
    } else if (text === '戻る') {
      d.step = Math.max(0, d.step - 1);
      d.editing = 0;
    } else if (d.step >= total) {
      const fix = text.match(/^(?:直す\s*([0-9０-９]{1,2})|([0-9０-９]{1,2})\s*を?直す)$/);
      const number = fix && Number((fix[1] || fix[2]).normalize('NFKC'));
      if (number >= 1 && number <= total) {
        Object.assign(d, { step: number - 1, editing: 1 });
      } else if (text === '提出') {
        const missing = d.questions.findIndex((q, i) => !d.answers[i]?.v);
        if (missing >= 0) {
          Object.assign(d, { step: missing, editing: 1 });
          note = '未入力の項目があります。';
        } else {
          const values = d.questions.map((q, i) => [q.name, d.answers[i].v]);
          const title = values.find(([name]) => name === '作業内容')?.[1] ?? values[0][1];
          const fields = JSON.stringify({ date: jst(d.started).slice(0, 10), values });
          const guard = 'SELECT 1 FROM sessions WHERE user_id = ? AND version = ?';
          const [inserted] = await env.DB.batch([
            env.DB.prepare(
              `INSERT OR IGNORE INTO messages (id, body, fields, sent_at, user_id, talk)
               SELECT ?, ?, ?, ?, ?, ? WHERE EXISTS (${guard})`)
              .bind(messageId, title, fields, ev.timestamp, userId, TALK.user, userId, session.version),
            env.DB.prepare('DELETE FROM sessions WHERE user_id = ? AND version = ?').bind(userId, session.version),
          ]);
          if (!inserted.meta.changes) continue;
          out.submitted.push({ id: messageId, token: ev.replyToken });
          await done();
          return true;
        }
      } else {
        note = '「提出」「直す 番号」「やめる」のどれかを送ってください。';
      }
    } else if (text.length > MAX_ANSWER) {
      note = `長すぎます。${MAX_ANSWER}文字以内で送ってください。`;
    } else {
      d.answers[d.step] = { v: String(ev.message.text).trim(), id: messageId };
      d.step = d.editing ? total : d.step + 1;
      d.editing = 0;
    }
    const saved = await env.DB.prepare(
      'UPDATE sessions SET data = ?, version = version + 1, updated_at = ? WHERE user_id = ? AND version = ?')
      .bind(JSON.stringify(d), Date.now(), userId, session.version).run();
    if (!saved.meta.changes) continue;
    say(...prompt(d, note));
    await done();
    return true;
  }
  throw new Error('session busy'); // 500を返してLINEの再送に任せる
}

// 書きかけの回答を送信取消した場合は、その回答を消す
async function forgetAnswer(env, userId, messageId) {
  const session = await env.DB.prepare('SELECT data FROM sessions WHERE user_id = ?').bind(userId).first();
  if (!session) return;
  const d = JSON.parse(session.data);
  const i = d.answers.findIndex((a) => a?.id === messageId);
  if (i < 0) return;
  d.answers[i] = null;
  await env.DB.prepare('UPDATE sessions SET data = ?, version = version + 1 WHERE user_id = ?')
    .bind(JSON.stringify(d), userId).run();
}

function prompt(d, note) {
  const total = d.questions.length;
  const head = note ? `${note}\n` : '';
  if (d.step < total) {
    const q = d.questions[d.step];
    return [`${head}(${d.step + 1}/${total}) ${q.ask}`, [...(q.choices || []), ...(d.step ? ['戻る'] : []), 'やめる']];
  }
  const short = (v) => (!v ? '（未入力）' : v.length > 200 ? `${v.slice(0, 200)}…` : v);
  const list = d.questions.map((q, i) => `${i + 1}. ${q.name}：${short(d.answers[i]?.v)}`).join('\n');
  return [`${head}確認してください。\n${list}\n\nよければ「提出」。直すときは「直す 番号」。`,
    ['提出', ...d.questions.slice(0, 9).map((_q, i) => `直す ${i + 1}`), 'やめる']];
}

async function editQuestions(env, text) {
  const { list } = await currentQuestions(env);
  const numbered = (items) => items.map((q, i) => `${i + 1}. ${q.name}`).join('\n');
  if (text === '項目一覧') return `いまの質問です。\n${numbered(list)}`;
  const m = text.match(/^項目(追加|削除)\s+(\S+)\s+(\S{1,30})(?:\s+(\S[\s\S]{0,199}))?$/);
  if (!m) return '送り方：\n項目追加 合言葉 項目名\n項目削除 合言葉 項目名';
  const [, action, code, name, ask] = m;
  if (code !== String(env.ADMIN_CODE || env.REGISTER_CODE || '').trim()) return '合言葉が違うため、項目は変えていません。';
  let next;
  if (action === '追加') {
    if (list.some((q) => q.name === name)) return `「${name}」はもうあります。`;
    if (RESERVED.includes(name)) return `「${name}」は使えない名前です。`;
    if (list.length >= MAX_QUESTIONS) return `質問は${MAX_QUESTIONS}個までです。`;
    try {
      await ensureProperties(env, await dataSourceId(env), [name]);
    } catch (error) {
      console.error('add property failed:', String(error.message).slice(0, 100));
      return `Notionに項目を作れなかったため、追加していません。Notionの接続と、同じ名前の別の種類の項目がないかを確認してください。`;
    }
    next = [...list];
    // 備考・メモは最後のままにする
    next.splice(list.at(-1).name === '備考・メモ' ? list.length - 1 : list.length, 0, { name, ask: ask || `${name}は？` });
  } else {
    if (!list.some((q) => q.name === name)) return `「${name}」はありません。\n${numbered(list)}`;
    if (name === '作業内容') return '「作業内容」は一覧の見出しになるため、消せません。';
    next = list.filter((q) => q.name !== name);
    if (!next.length) return '最後の1つは消せません。';
  }
  await record(env, 'questions', JSON.stringify(next));
  return `${action}しました。次に書き始める日報から変わります。\n${numbered(next)}`
    + (action === '削除' ? '\nNotionの列と、これまでの記録は残ります。' : '');
}

// Notionに無い項目があれば、テキストの列を足す。同じ名前の別の種類があれば失敗にする
async function ensureProperties(env, dataSource, names) {
  const { properties = {} } = await notion(env, 'GET', `/data_sources/${dataSource}`);
  const wrong = names.find((name) => properties[name] && properties[name].type !== 'rich_text');
  if (wrong) throw new Error(`項目の種類が違います: ${wrong}`);
  const missing = names.filter((name) => !properties[name]);
  if (missing.length) {
    await notion(env, 'PATCH', `/data_sources/${dataSource}`,
      { properties: Object.fromEntries(missing.map((name) => [name, { rich_text: {} }])) });
  }
}

// LINEで変えた内容があればそれを、なければ QUESTIONS か最初の質問を使う
async function currentQuestions(env) {
  const saved = await env.DB.prepare(`SELECT value FROM meta WHERE key = 'questions'`).first();
  return questions(saved ? { QUESTIONS: saved.value } : env);
}

export function questions(env) {
  const raw = String(env.QUESTIONS || '').trim();
  if (!raw) return { list: DEFAULT_QUESTIONS, ok: true };
  try {
    const list = JSON.parse(raw);
    const names = new Set(list.map((q) => q.name));
    const valid = Array.isArray(list) && list.length >= 1 && list.length <= MAX_QUESTIONS && names.size === list.length
      && list.every((q) => typeof q.name === 'string' && q.name && !RESERVED.includes(q.name)
        && typeof q.ask === 'string' && q.ask && q.ask.length <= 500
        && (q.choices === undefined || (Array.isArray(q.choices) && q.choices.length <= 10
          && q.choices.every((c) => typeof c === 'string' && c && c.length <= 20))));
    if (valid) return { list, ok: true };
  } catch { /* 下で既定の質問を使う */ }
  return { list: DEFAULT_QUESTIONS, ok: false };
}

const canReply = (env) => Boolean(String(env.LINE_CHANNEL_ID || '').trim());

// 返信のたびに使う短時間の鍵を、チャネルIDとシークレットから発行する（長期の鍵は使わない）
async function lineToken(env) {
  const res = await fetch(`${LINE_API}/oauth2/v3/token`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'client_credentials',
      client_id: String(env.LINE_CHANNEL_ID).trim(),
      client_secret: String(env.LINE_CHANNEL_SECRET).trim(),
    }).toString(),
    signal: AbortSignal.timeout(10_000),
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok || !json.access_token) throw new Error(`LINE ${res.status} ${json.error || ''}`.trim());
  return json.access_token;
}

// 返信は通数に数えない reply を使う。失敗しても日報の記録は続ける
async function reply(env, { token, text, quick }) {
  if (!token || !canReply(env)) return;
  try {
    const message = { type: 'text', text: text.slice(0, 5000) };
    if (quick?.length) {
      message.quickReply = { items: quick.slice(0, 13).map((label) => (
        { type: 'action', action: { type: 'message', label: label.slice(0, 20), text: label } })) };
    }
    const res = await fetch(`${LINE_API}/v2/bot/message/reply`, {
      method: 'POST',
      headers: { authorization: `Bearer ${await lineToken(env)}`, 'content-type': 'application/json' },
      body: JSON.stringify({ replyToken: token, messages: [message] }),
      signal: AbortSignal.timeout(10_000),
    });
    await record(env, 'last_reply', res.ok ? `成功 ${jst(Date.now()).slice(11, 19)}` : `失敗 ${res.status} ${jst(Date.now()).slice(11, 19)}`);
    if (!res.ok) console.error('line reply failed:', res.status);
  } catch (error) {
    const reason = String(error?.message || error).slice(0, 100);
    console.error('line reply failed:', reason);
    await record(env, 'last_reply', `失敗 ${reason}`).catch(() => {});
  }
}

async function validSignature(body, signature, secret) {
  if (!signature) return false;
  let sig;
  try {
    sig = Uint8Array.from(atob(signature), (c) => c.charCodeAt(0));
  } catch {
    return false;
  }
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(secret.trim()),
    { name: 'HMAC', hash: 'SHA-256' }, false, ['verify']);
  return crypto.subtle.verify('HMAC', key, sig, body);
}

const ready = new WeakSet();
async function ensureSchema(env) {
  if (ready.has(env.DB)) return;
  // データベースが遠いと1往復が重いので、まとめて送る
  const results = await env.DB.batch([
    env.DB.prepare('CREATE TABLE IF NOT EXISTS sessions (user_id TEXT PRIMARY KEY, data TEXT NOT NULL, version INTEGER NOT NULL, updated_at INTEGER NOT NULL)'),
    env.DB.prepare('CREATE TABLE IF NOT EXISTS seen (id TEXT PRIMARY KEY, at INTEGER NOT NULL)'),
    env.DB.prepare('CREATE TABLE IF NOT EXISTS chats (id TEXT PRIMARY KEY, type TEXT NOT NULL)'),
    env.DB.prepare('CREATE TABLE IF NOT EXISTS names (user_id TEXT PRIMARY KEY, name TEXT NOT NULL)'),
    env.DB.prepare('CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value INTEGER NOT NULL)'),
    env.DB.prepare(
      `CREATE TABLE IF NOT EXISTS messages (
         id TEXT PRIMARY KEY, body TEXT, sent_at INTEGER NOT NULL,
         unsent INTEGER NOT NULL DEFAULT 0, state TEXT NOT NULL DEFAULT 'pending',
         user_id TEXT, talk TEXT, page_id TEXT, attempts INTEGER NOT NULL DEFAULT 0,
         next_try_at INTEGER NOT NULL DEFAULT 0, lock_until INTEGER NOT NULL DEFAULT 0, last_error TEXT, fields TEXT)`),
    env.DB.prepare('PRAGMA table_info(messages)'),
  ]);
  // 1.2.0で作った表には fields が無いので足す
  if (!results.at(-1).results.some((c) => c.name === 'fields')) {
    await env.DB.prepare('ALTER TABLE messages ADD COLUMN fields TEXT').run();
  }
  ready.add(env.DB);
}

async function processPending(env) {
  await ensureSchema(env);
  const now = Date.now();
  await env.DB.prepare(
    `INSERT INTO meta (key, value) VALUES ('last_cron', ?1) ON CONFLICT(key) DO UPDATE SET value = ?1`).bind(now).run();
  await env.DB.batch([
    env.DB.prepare('DELETE FROM sessions WHERE updated_at < ?').bind(now - KEEP),
    env.DB.prepare('DELETE FROM seen WHERE at < ?').bind(now - KEEP),
  ]);
  const { results } = await env.DB.prepare(
    `SELECT id FROM messages WHERE state = 'pending' AND next_try_at <= ?1 AND lock_until < ?1
     ORDER BY next_try_at, sent_at LIMIT ${BATCH}`).bind(now).all();
  for (const row of results) await processOne(env, row.id);
}

async function processOne(env, id) {
  // 2回まで：登録中に送信取消が届いた場合は、続けて取り消す
  for (let round = 0; round < 2; round++) {
    const now = Date.now();
    const row = await env.DB.prepare(
      `UPDATE messages SET lock_until = ?2, attempts = attempts + 1
       WHERE id = ?1 AND state = 'pending' AND lock_until < ?3 AND next_try_at <= ?3 RETURNING *`)
      .bind(id, now + LOCK_MS, now).first();
    if (!row) return false;
    try {
      const dataSource = await dataSourceId(env);
      if (row.unsent) {
        const pages = new Set(await findPages(env, dataSource, id));
        if (row.page_id) pages.add(row.page_id);
        for (const page of pages) await trashPage(env, page);
        await env.DB.prepare(`UPDATE messages SET state = 'done', lock_until = 0, last_error = NULL WHERE id = ?`)
          .bind(id).run();
        return true;
      }
      // 再試行のときは、前回すでに作られていないかを先に確認する（二重登録防止）
      let pageId = row.attempts > 1 ? (await findPages(env, dataSource, id))[0] : undefined;
      pageId ||= await createPage(env, dataSource, row);
      const after = await env.DB.prepare(
        `UPDATE messages SET page_id = ?2, body = NULL, fields = NULL, lock_until = 0, last_error = NULL,
           state = CASE WHEN unsent = 1 THEN 'pending' ELSE 'done' END
         WHERE id = ?1 RETURNING state`).bind(id, pageId).first();
      if (after?.state !== 'pending') return true;
    } catch (error) {
      // 失敗しても本文は消さず、間隔を空けて（最大1時間）成功するまで再試行する
      const wait = Math.min(60_000 * 2 ** Math.min(row.attempts - 1, 6), 3_600_000);
      const reason = String(error?.message || error).slice(0, 200);
      await env.DB.prepare('UPDATE messages SET lock_until = 0, next_try_at = ?2, last_error = ?3 WHERE id = ?1')
        .bind(id, Date.now() + wait, reason).run();
      console.error('notion sync failed:', reason);
      return false;
    }
  }
}

async function notion(env, method, path, body) {
  const res = await fetch(NOTION + path, {
    method,
    headers: {
      authorization: `Bearer ${String(env.NOTION_TOKEN || '').trim()}`,
      'notion-version': NOTION_VERSION,
      'content-type': 'application/json',
    },
    body: body && JSON.stringify(body),
    signal: AbortSignal.timeout(10_000),
  });
  const json = await res.json().catch(() => ({}));
  // 本文が混ざらないよう、ステータスとエラーコードだけを残す
  if (!res.ok) throw Object.assign(new Error(`Notion ${res.status} ${json.code || ''}`.trim()), { status: res.status });
  return json;
}

export function databaseId(value) {
  const path = String(value || '').trim().split('?')[0].replaceAll('-', '');
  return path.match(/[0-9a-f]{32}(?=\/?$)/i)?.[0] || '';
}

async function dataSourceId(env) {
  const id = databaseId(env.NOTION_DATABASE_ID);
  if (!id) throw new Error('NOTION_DATABASE_ID が正しくありません');
  const db = await notion(env, 'GET', `/databases/${id}`);
  if (!db.data_sources?.[0]?.id) throw new Error('データベースが見つかりません');
  return db.data_sources[0].id;
}

async function findPages(env, dataSource, messageId) {
  const res = await notion(env, 'POST', `/data_sources/${dataSource}/query`, {
    filter: { property: 'LINEメッセージID', rich_text: { equals: messageId } },
    page_size: 10,
  });
  return res.results.map((p) => p.id);
}

// Notionは1ブロック2000文字まで。絵文字の途中で切らずに分割する（連結すると原文と一致）
export function chunks(text, size = 2000) {
  const out = [];
  for (let i = 0; i < text.length;) {
    let end = Math.min(i + size, text.length);
    const last = text.charCodeAt(end - 1);
    if (end < text.length && last >= 0xd800 && last <= 0xdbff) end--;
    out.push(text.slice(i, end));
    i = end;
  }
  return out;
}

export function jst(ms) {
  return new Date(ms + 9 * 3_600_000).toISOString().slice(0, 19) + '+09:00';
}

const richText = (text) => chunks(text).map((content) => ({ type: 'text', text: { content } }));

async function createPage(env, dataSource, row) {
  const at = jst(row.sent_at);
  const known = row.user_id && await env.DB.prepare('SELECT name FROM names WHERE user_id = ?').bind(row.user_id).first();
  const sender = known?.name || (row.user_id ? `名前未登録（${row.user_id.slice(-4)}）` : '不明');
  const form = row.fields ? JSON.parse(row.fields) : null;
  const values = form?.values || [['作業内容', row.body]];
  const date = form?.date || at.slice(0, 10);
  const answers = Object.fromEntries(values.map(([name, value]) => [name, { rich_text: richText(value) }]));
  const body = {
    parent: { type: 'data_source_id', data_source_id: dataSource },
    properties: {
      日報: { title: richText(pageTitle(values, date)) },
      ...answers,
      日付: { date: { start: date } },
      送信日時: { date: { start: at } },
      作業者: { rich_text: richText(sender) },
      トーク: { rich_text: richText(row.talk || '') },
      LINEメッセージID: { rich_text: richText(row.id) },
    },
    children: sheet(values, sender),
  };
  try {
    return (await notion(env, 'POST', '/pages', body)).id;
  } catch (error) {
    if (error.status !== 400 || !Object.keys(answers).length) throw error;
    await ensureProperties(env, dataSource, Object.keys(answers)); // 質問を増やして列がまだ無い場合
    return (await notion(env, 'POST', '/pages', body)).id;
  }
}

// 一覧やカードの見出し。現場名と日付を大きく見せる
function pageTitle(values, date) {
  const site = values.find(([name]) => name === '現場名')?.[1].replace(/\s+/g, ' ').slice(0, 100);
  const day = new Date(`${date}T00:00:00Z`);
  return `${site || '日報'}　${day.getUTCMonth() + 1}/${day.getUTCDate()}（${'日月火水木金土'[day.getUTCDay()]}）`;
}

// 1件を開くと紙の日報のように読める本文。項目の値は列にも原文のまま入っている
const LOOK = {
  作業内容: ['🔨', 'gray_background', '作業内容'],
  KY危険予知: ['⚠️', 'yellow_background', 'KY（危険予知）'],
  '進捗・問題点': ['📈', 'blue_background', '進捗・問題点'],
  明日の予定: ['📅', 'green_background', '明日の予定'],
  '備考・メモ': ['📝', 'orange_background', 'メモ（問題点・備考）'],
};
const TOP = ['天候', '人数', '作業時間', '休憩時間']; // 上の1行にまとめる短い項目
function sheet(values, sender) {
  const block = (type, text, extra = {}) => ({ type, [type]: { rich_text: richText(text), ...extra } });
  const top = [`作業者：${sender}`, ...TOP.flatMap((name) => {
    const found = values.find(([n]) => n === name);
    return found ? [`${name}：${found[1].slice(0, 50)}`] : [];
  })].join('　｜　');
  const rest = values.filter(([name]) => name !== '現場名' && !TOP.includes(name))
    .sort(([a], [b]) => (a === '備考・メモ') - (b === '備考・メモ'));
  return [
    block('heading_2', top),
    { type: 'divider', divider: {} },
    ...rest.flatMap(([name, value]) => {
      const [emoji, color, label] = LOOK[name] || ['📌', 'gray_background', name];
      const lines = String(value).split('\n').map((line) => line.trim()).filter(Boolean)
        .map((line) => (/^[・•\-*]/.test(line) ? line : `・${line}`)).join('\n');
      return [
        block(name === '備考・メモ' ? 'heading_1' : 'heading_2', label),
        block('callout', lines, { icon: { type: 'emoji', emoji }, color }),
      ];
    }),
  ];
}

async function trashPage(env, pageId) {
  try {
    await notion(env, 'PATCH', `/pages/${pageId}`, { in_trash: true });
  } catch (error) {
    if (error.status === 404) return; // 管理者が先に削除した場合
    // すでにゴミ箱にあるページは更新できないので、その状態なら成功扱いにする
    const page = await notion(env, 'GET', `/pages/${pageId}`);
    if (!page.in_trash && !page.archived) throw error;
  }
}

async function sameText(a, b) {
  const digest = (t) => crypto.subtle.digest('SHA-256', new TextEncoder().encode(t));
  return crypto.subtle.timingSafeEqual(await digest(a), await digest(b));
}

// 設定確認ページ：/check?key=（SETUP_KEYの値）。秘密の値や日報の本文は表示しない。
async function check(url, env) {
  if (!env.SETUP_KEY || env.SETUP_KEY.length < 16 || !(await sameText(url.searchParams.get('key') || '', env.SETUP_KEY))) {
    return new Response('not found', { status: 404 });
  }
  const lines = [`日報キット ${VERSION}`];
  const mark = (ok, text) => lines.push(`${ok ? 'OK' : 'NG'}  ${text}`);
  for (const name of ['LINE_CHANNEL_SECRET', 'REGISTER_CODE', 'NOTION_TOKEN', 'NOTION_DATABASE_ID']) {
    mark(Boolean(env[name]), `${name} が設定されている`);
  }
  mark(registerCode(env).length >= MIN_CODE && !/\s/.test(registerCode(env)), `REGISTER_CODE は空白なしの${MIN_CODE}文字以上`);
  const asked = await ensureSchema(env).then(() => currentQuestions(env)).catch(() => questions(env));
  mark(asked.ok, `QUESTIONS（質問 ${asked.list.length}個）の形`);
  if (canReply(env)) {
    try {
      await lineToken(env);
      mark(true, '返信の設定（LINE_CHANNEL_ID）');
    } catch (error) {
      mark(false, `返信の設定（LINE_CHANNEL_ID）: ${error.message}`);
    }
  } else {
    lines.push('--  質問式は未設定（LINE_CHANNEL_ID を追加すると「日報」で質問が始まる）');
  }
  try {
    const source = await notion(env, 'GET', `/data_sources/${await dataSourceId(env)}`);
    mark(true, 'Notionの日報一覧に接続できる');
    const wanted = { ...Object.fromEntries(asked.list.map((q) => [q.name, 'rich_text'])), ...PROPS };
    for (const [name, type] of Object.entries(wanted)) {
      mark(source.properties?.[name]?.type === type, `項目「${name}」（種類: ${type}）`);
    }
  } catch (error) {
    mark(false, `Notionの接続: ${error.message}`);
  }
  try {
    await ensureSchema(env);
    const { results } = await env.DB.prepare(
      `SELECT last_error FROM messages WHERE state = 'pending' ORDER BY sent_at LIMIT 100`).all();
    mark(results.length === 0, `未登録の日報 ${results.length}件`);
    const talks = (await env.DB.prepare('SELECT type, COUNT(*) AS n FROM chats GROUP BY type').all()).results;
    lines.push(`    登録済みのトーク: ${talks.map((t) => `${TALK[t.type]} ${t.n}件`).join('、') || 'なし（LINEで「日報登録 合言葉」を送る）'}`);
    const reason = results.find((r) => r.last_error)?.last_error;
    if (reason) lines.push(`    直近の失敗理由: ${reason}`);
    const seen = Object.fromEntries((await env.DB.prepare(
      `SELECT key, value FROM meta WHERE key IN ('last_event', 'last_bad_code')`).all()).results.map((r) => [r.key, jst(r.value).slice(0, 19).replace('T', ' ')]));
    lines.push(`    LINEから最後に届いた時刻: ${seen.last_event || 'まだ無い'}`);
    if (seen.last_bad_code) lines.push(`    合言葉が違う「日報登録」を受けた時刻: ${seen.last_bad_code}`);
    const replied = await env.DB.prepare(`SELECT value FROM meta WHERE key = 'last_reply'`).first();
    if (replied) lines.push(`    最後の返信: ${replied.value}`);
    const failure = await env.DB.prepare(`SELECT value FROM meta WHERE key = 'last_failure'`).first();
    if (failure) lines.push(`    直近の受信処理の失敗: ${failure.value}`);
    const cron = await env.DB.prepare(`SELECT value FROM meta WHERE key = 'last_cron'`).first();
    mark(Boolean(cron) && Date.now() - cron.value < 15 * 60_000, '定期実行（Cron）が15分以内に動いた（設定直後は5分ほど待つ）');
  } catch {
    mark(false, 'D1データベース（バインディング名 DB）');
  }
  return new Response(lines.join('\n'), { headers: { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' } });
}
