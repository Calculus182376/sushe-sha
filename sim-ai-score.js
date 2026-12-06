'use strict';

/*
 * 宿舍杀 · 内置 AI 打分效果模拟（不调用 DeepSeek）
 *
 * 前提：所有玩家发言都说真话，因此把“死者房间/同房者”当作公开可核对信息。
 * 这比真实对局更理想，用于检查打分是否有区分度，而不是预测真实胜率。
 *
 * 用法：node sim-ai-score.js [N]
 */

const E = require('./engine.js');
const N = Math.max(100, Number(process.argv[2]) || 5000);
const ROOMS = ['A', 'B', 'C'];
const SPECIALS = ['病原体', '缄默者', '多动症', '占卜师'];

function shuffle(a) {
  a = a.slice();
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}
function alive(g, id) { return !!(g.players[id - 1] && g.players[id - 1].alive); }
function roomOf(g, id) { for (const r of ROOMS) if (g.rooms[r].includes(id)) return r; return null; }
function opts(g) { return (g.step.options || []).filter(o => !o.disabled); }

function randomAction(g) {
  const os = opts(g);
  return os.length ? os[Math.floor(Math.random() * os.length)].id : null;
}

function playerScores(g, observer) {
  const scores = {};
  const ids = g.players.map((p, i) => i + 1).filter(id => alive(g, id) && id !== observer);
  for (const id of ids) scores[id] = 20;
  for (const d of (g.night.deaths || [])) {
    const rr = roomOf(g, d);
    if (!rr) continue;
    const occ = (g.rooms[rr] || []).filter(x => x !== d && alive(g, x));
    const add = occ.length === 0 ? 15 : occ.length === 1 ? 30 : 18;
    for (const id of occ) {
      if (scores[id] != null) scores[id] = Math.min(100, scores[id] + add);
    }
  }
  return scores;
}

function roleScores(g, peacefulNights) {
  const s = { 病原体: 0, 缄默者: 0, 多动症: 0, 占卜师: 0 };
  const deaths = (g.night && g.night.deaths) || [];
  const fog = g.wolfSpecial === '缄默者' && ROOMS.some(r => E._internal.fogActive(g, r));
  const solo = deaths.some(d => {
    const rr = roomOf(g, d);
    return rr && (g.rooms[rr] || []).filter(id => id !== d && alive(g, id)).length === 0;
  });
  if (fog) s['缄默者'] = 60;
  else if (!deaths.length) s['病原体'] = 30;
  else if (solo) { s['多动症'] = 28; s['占卜师'] = 28; s['病原体'] = 22; }
  else { s['病原体'] = 20; s['多动症'] = 20; s['占卜师'] = 20; }
  if (deaths.some(d => (g.players[d - 1] && g.players[d - 1].role === '老师'))) s['占卜师'] += 15;
  return s;
}

function topOf(scores) {
  let best = null, max = -1;
  for (const [id, v] of Object.entries(scores)) {
    if (v > max) { max = v; best = Number(id); }
  }
  return best ? { id: best, score: max } : null;
}
function topRole(scores) {
  let best = [], max = -1;
  for (const r of SPECIALS) {
    const v = scores[r] || 0;
    if (v > max) { max = v; best = [r]; }
    else if (v === max) best.push(r);
  }
  return { role: best[Math.floor(Math.random() * best.length)], score: max };
}
function secondScore(scores, topId) {
  let max = -1;
  for (const [id, v] of Object.entries(scores)) {
    if (Number(id) === topId) continue;
    if (v > max) max = v;
  }
  return Math.max(0, max);
}

const thresholds = [30, 38, 44, 50, 54, 60, 66];
const vote = {};
for (const t of thresholds) vote[t] = { n: 0, hit: 0, rand: 0, day: 0 };
const roleStat = { n: 0, hit: 0, by: {} };
const playerStat = { n: 0, hit: 0, rand: 0, firstHit: 0, firstN: 0, byDay: {} };

for (let gi = 0; gi < N; gi++) {
  const roles = shuffle(['胆小鬼', '老师', '情侣', '班长', '狼']);
  const g = E.createGame(roles);
  let peaceful = 0, steps = 0, day = 0;
  let firstCorrect = false;
  while (!g.winner && steps++ < 1000) {
    if (g.step.type === 'day_announce') {
      day = g.round;
      const deaths = (g.night && g.night.deaths) || [];
      peaceful = deaths.length ? 0 : peaceful + 1;

      // 1) 玩家嫌疑：只看死者房间同房者（真话前提）
      const goodObservers = g.players.map((p, i) => i + 1)
        .filter(id => alive(g, id) && g.players[id - 1].role !== '狼');
      for (const obs of goodObservers) {
        const scores = playerScores(g, obs);
        const top = topOf(scores);
        if (!top) continue;
        const second = secondScore(scores, top.id);
        const margin = top.score - second;
        const rand = 1 / Math.max(1, Object.keys(scores).length);
        playerStat.n++;
        playerStat.rand += rand;
        if (top.id === g.wolfId) {
          playerStat.hit++;
          if (!firstCorrect) { playerStat.firstHit++; firstCorrect = true; }
        }
        const by = playerStat.byDay[day] || { n: 0, hit: 0 };
        by.n++;
        if (top.id === g.wolfId) by.hit++;
        playerStat.byDay[day] = by;

        for (const t of thresholds) {
          if (top.score + margin < t) continue;
          const s = vote[t];
          s.n++;
          s.rand += rand;
          s.day += day;
          if (top.id === g.wolfId) s.hit++;
        }
      }

      // 2) 狼特殊身份：按公开死亡/雾隐线索打分
      const rs = roleScores(g, peaceful);
      const tr = topRole(rs);
      roleStat.n++;
      if (tr.role === g.wolfSpecial) roleStat.hit++;
      roleStat.by[g.wolfSpecial] = roleStat.by[g.wolfSpecial] || { n: 0, hit: 0 };
      roleStat.by[g.wolfSpecial].n++;
      if (tr.role === g.wolfSpecial) roleStat.by[g.wolfSpecial].hit++;
    }
    const a = randomAction(g);
    if (!a) break;
    try { E.act(g, a); } catch (e) { break; }
  }
}

const pct = (a, b) => b ? (100 * a / b).toFixed(1) + '%' : '-';
console.log(`N=${N} 局`);
console.log('\n[玩家嫌疑 top1]');
console.log(`样本 ${playerStat.n}，命中 ${playerStat.hit} = ${pct(playerStat.hit, playerStat.n)}，随机基线 ${pct(playerStat.rand, playerStat.n)}`);
console.log(`至少一次在狼出局前指对：${playerStat.firstHit}/${N} = ${pct(playerStat.firstHit, N)}`);
console.log('day\tN\thit\trate');
for (const [d, s] of Object.entries(playerStat.byDay)) console.log(`${d}\t${s.n}\t${s.hit}\t${pct(s.hit, s.n)}`);

console.log('\n[投票启动阈值 top+margin >= T]');
console.log('T\tn\thit\taccuracy\trandom\tlift\tavgDay');
for (const t of thresholds) {
  const s = vote[t];
  if (!s.n) { console.log(`${t}\t0`); continue; }
  const acc = 100 * s.hit / s.n;
  const rnd = 100 * s.rand / s.n;
  console.log(`${t}\t${s.n}\t${s.hit}\t${acc.toFixed(1)}%\t${rnd.toFixed(1)}%\t${(acc - rnd).toFixed(1)}pp\t${(s.day / s.n).toFixed(2)}`);
}

console.log('\n[狼特殊身份 top1]');
console.log(`样本 ${roleStat.n}，命中 ${roleStat.hit} = ${pct(roleStat.hit, roleStat.n)}，随机基线 25.0%`);
for (const [r, s] of Object.entries(roleStat.by)) console.log(`${r}\t${s.n}\t${pct(s.hit, s.n)}`);
