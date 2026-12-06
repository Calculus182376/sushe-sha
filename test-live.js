'use strict';

/*
 * 联机冒烟测试：1 个真人（脚本代打）+ 4 个内置 AI，跑一整局。
 * 需要先启动 server.js（建议用加速计时环境变量）。
 * 运行：node test-live.js http://127.0.0.1:18093
 */

const fs = require('fs');
const path = require('path');

const BASE = (process.argv[2] || 'http://127.0.0.1:18093').replace(/\/+$/, '');
const TOKEN = 'live-' + Date.now();
const NICK = '脚本真人';
const RUN_START = Date.now();
const seenAISpeeches = new Set();
const LOG = process.env.SUPERVISOR_LOG_FILE || path.join(__dirname, 'data', 'ai-supervisor.json');

const sleep = ms => new Promise(r => setTimeout(r, ms));

async function post(p, body) {
  const res = await fetch(BASE + p, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(Object.assign({ token: TOKEN }, body || {}))
  });
  const text = await res.text();
  let data = null;
  try { data = JSON.parse(text); } catch (e) { data = text; }
  if (!res.ok) throw new Error(p + ' ' + res.status + ' ' + (data && data.error || text));
  return data;
}

// 保持一条常驻 SSE：服务器用 streams.size 判断玩家是否在线，
// 如果只在需要时临时连一下，start 会报“有玩家离线”。
let streamAbort = null;
let latest = null;
let latestAt = 0;
const waiters = [];

function pushSnap(s) {
  latest = s;
  latestAt = Date.now();
  while (waiters.length) waiters.shift()(s);
}

async function openStream() {
  const ctrl = new AbortController();
  streamAbort = ctrl;
  const res = await fetch(BASE + '/api/stream?token=' + encodeURIComponent(TOKEN) +
    '&nickname=' + encodeURIComponent(NICK), { signal: ctrl.signal });
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buf = '';
  (async () => {
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buf += decoder.decode(value, { stream: true });
        let idx;
        while ((idx = buf.indexOf('\n\n')) >= 0) {
          const block = buf.slice(0, idx);
          buf = buf.slice(idx + 2);
          const line = block.split(/\r?\n/).find(l => l.startsWith('data: '));
          if (!line) continue;
          try { pushSnap(JSON.parse(line.slice(6))); } catch (e) { /* ignore */ }
        }
      }
    } catch (e) { /* aborted */ }
  })();
}

function snap(timeoutMs) {
  if (latest && Date.now() - latestAt > 0) {
    const s = latest;
    latest = null;
    return Promise.resolve(s);
  }
  return new Promise(resolve => {
    const timer = setTimeout(() => resolve(latest), timeoutMs || 2500);
    waiters.push(s => { clearTimeout(timer); latest = null; resolve(s); });
  });
}

let lastKey = '';
let actions = 0, speeches = 0, lastwords = 0;

async function play(s) {
  if (!s || s.screen !== 'game' || !s.game) return;
  const g = s.game;
  if (g.public && Array.isArray(g.public.speeches)) {
    for (const x of g.public.speeches) {
      if (x && x.isAI && x.text) seenAISpeeches.add(String(x.text));
    }
  }

  // 白天轮流发言/遗言是 public 阶段，不是 prompt；旧脚本误把 day_discuss 当 prompt，导致真人永远不说话。
  if (g.public && g.public.kind === 'speech' && g.public.myTurn && g.public.canSpeak) {
    const key = 'speech|' + g.round + '|' + (g.public.current && g.public.current.seat);
    if (key === lastKey) return;
    lastKey = key;
    speeches++;
    await post('/api/speech', { text: `第${g.round}天：我第1个行动，先按公开信息核对，暂时保留判断。` });
    return;
  }
  if (g.public && g.public.kind === 'lastwords' && g.public.myLastWords && g.public.canSpeak) {
    const key = 'lastwords|' + g.round + '|' + g.public.seat;
    if (key === lastKey) return;
    lastKey = key;
    lastwords++;
    await post('/api/lastwords', { text: '我出局了，把公开行动留给你们核对，别只凭语气投票。' });
    return;
  }

  const p = g.prompt;
  if (!p) return;

  // 其它步骤：有可选项就选第一个可用项
  const opts = (p.options || []).filter(o => !o.disabled);
  if (!opts.length) return;
  const key = 'action|' + g.round + '|' + p.type + '|' + (p.text || '') + '|' + JSON.stringify(opts.map(o => o.id));
  if (key === lastKey) return;
  lastKey = key;
  actions++;
  await post('/api/action', { action: opts[0].id });
}

(async () => {
  console.log('base =', BASE);
  await openStream();
  await sleep(300);
  await post('/api/create', { nickname: NICK });
  await sleep(500);
  await post('/api/fill_ai', {});
  await sleep(500);
  await post('/api/start', {});
  console.log('房间已创建，4 个 AI 已补位，已开局');

  const started = Date.now();
  let lastScreen = '';
  let end = null;
  while (Date.now() - started < Number(process.env.LIVE_MS || 300000)) {
    const s = await snap();
    if (!s) { await sleep(300); continue; }
    if (s.screen !== lastScreen) {
      lastScreen = s.screen;
      console.log('screen =', s.screen, s.game ? `round=${s.game.round} phase=${s.game.phase}` : '');
    }
    if (s.screen === 'end') { end = s; break; }
    try { await play(s); } catch (e) { console.log('[play]', e.message); }
    await sleep(350);
  }

  console.log('\n结果：');
  if (end) {
    console.log('winner =', end.end && end.end.winner, 'reason =', end.end && end.end.reason);
    console.log('identities =', (end.end && end.end.identities || []).map(x => `${x.seat}:${x.role}`).join(' '));
  } else {
    console.log(`未在 ${Math.round(Number(process.env.LIVE_MS || 300000) / 1000)}s 内结束（可能仍在跑）`);
  }
  console.log('本脚本动作：action=%d speech=%d lastwords=%d', actions, speeches, lastwords);

  let log = [];
  try { log = JSON.parse(fs.readFileSync(LOG, 'utf8')); } catch (e) { log = []; }
  const runLog = log.filter(x => Number(x.at) >= RUN_START);
  const reviews = runLog.filter(x => x.type !== 'SUSPICION_LOWERED');
  const lowers = runLog.filter(x => x.type === 'SUSPICION_LOWERED');
  console.log('监管审核：%d 次；ALLOW=%d；REJECT=%d；降嫌疑=%d',
    reviews.length, reviews.filter(x => x.allow).length, reviews.filter(x => !x.allow).length, lowers.length);
  console.log('AI 去重发言 %d 条：', seenAISpeeches.size);
  for (const t of [...seenAISpeeches].slice(-12)) console.log('  ·', t);
  for (const x of reviews.slice(-8)) {
    console.log(`  [${x.allow ? 'ALLOW' : 'REJECT'}] 玩家${x.seat} ${x.intent}${x.target ? '→' + x.target : ''} :: ${x.reason}`);
  }
  try { if (streamAbort) streamAbort.abort(); } catch (e) { /* ignore */ }
  process.exit(end ? 0 : 1);
})().catch(e => {
  console.error('LIVE TEST ERROR', e);
  process.exit(2);
});
