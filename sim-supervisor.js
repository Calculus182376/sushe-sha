'use strict';

/*
 * 监管开关的“投票门槛”近似模拟（不调用 DeepSeek）。
 *
 * 说明：纯引擎没有“监管 AI”这个概念，监管只影响白天发言与敢不敢指控。
 * 这里用一个可解释的代理模型：
 *   - 无监管：好人 AI 只要有一点嫌疑就开票/投最高嫌疑（阈值 20）；
 *   - 有监管：只有 top+margin 达到阈值才开票/投票，否则弃票或随机；
 *   - 狼人始终按当前击杀优先级行动，并尽量投好人。
 * 它不是真实监管 AI 的胜率，只用来估计“收紧/放松指控门槛”对胜负的方向和量级。
 *
 * 用法：node sim-supervisor.js [N]
 */

const E = require('./engine.js');
const N = Math.max(500, Number(process.argv[2]) || 5000);
const ROOMS = ['A', 'B', 'C'];
const GOOD_PRIORITY = ['情侣', '胆小鬼', '班长', '老师'];
const W = {
  base: Number(process.env.SIM_BASE || 20),
  empty: Number(process.env.SIM_EMPTY || 10),
  single: Number(process.env.SIM_SINGLE || 36),
  multi: Number(process.env.SIM_MULTI || 22)
};
const OPEN_VOTE_SCORE = Number(process.env.SIM_OPEN || 54);
const VOTE_FLOOR = Number(process.env.SIM_VOTE_FLOOR || 20);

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
function roleSeat(g, role) { const p = g.players.find(x => x.role === role); return p ? p.id : null; }
function opts(g) { return (g.step.options || []).filter(o => !o.disabled); }
function canEnter(g, id, room) { return E._internal.canEnter(g, id, room); }

function bestTargetSeat(g) {
  for (const role of GOOD_PRIORITY) {
    const id = roleSeat(g, role);
    if (id && alive(g, id) && g.players[id - 1].role !== '狼') return id;
  }
  return null;
}
function bestRoom(g) {
  const wolf = g.wolfId;
  const target = bestTargetSeat(g);
  if (target) {
    const r = roomOf(g, target);
    if (r && canEnter(g, wolf, r)) return r;
  }
  let best = null, score = -1;
  for (const r of ROOMS) {
    if (!canEnter(g, wolf, r)) continue;
    const s = g.rooms[r].filter(id => id !== wolf && g.players[id - 1].role !== '狼').length;
    if (s > score) { score = s; best = r; }
  }
  return best;
}
function targetInRoom(g, room, wantHealthy) {
  const ids = (g.rooms[room] || []).filter(id => id !== g.wolfId && alive(g, id));
  const pool = wantHealthy ? ids.filter(id => !g.players[id - 1].infected) : ids;
  return pool.sort((a, b) => a - b)[0] || null;
}

function suspicionScores(g, observer) {
  const scores = {};
  const ids = g.players.map((p, i) => i + 1).filter(id => alive(g, id) && id !== observer);
  for (const id of ids) scores[id] = W.base;
  for (const d of (g.night.deaths || [])) {
    const rr = roomOf(g, d);
    if (!rr) continue;
    const occ = (g.rooms[rr] || []).filter(x => x !== d && alive(g, x));
    const add = occ.length === 0 ? W.empty : occ.length === 1 ? W.single : W.multi;
    for (const id of occ) if (scores[id] != null) scores[id] = Math.min(100, scores[id] + add);
  }
  return scores;
}
function topWithMargin(g, observer) {
  const scores = suspicionScores(g, observer);
  let top = null, max = -1;
  for (const [id, v] of Object.entries(scores)) if (v > max) { max = v; top = Number(id); }
  let second = 0;
  for (const [id, v] of Object.entries(scores)) {
    if (Number(id) === top) continue;
    second = Math.max(second, v);
  }
  return { top, score: max, margin: Math.max(0, max - second), random: 1 / Math.max(1, Object.keys(scores).length) };
}

function voteAction(g, voter, policy) {
  const os = opts(g);
  const aliveIds = g.players.map((p, i) => i + 1).filter(id => alive(g, id));
  const isWolf = voter === g.wolfId;
  if (isWolf) {
    // 狼尽量投一个好人；不知道身份时随机，不投自己。
    const good = aliveIds.filter(id => id !== voter);
    if (!good.length) return 'vote:none';
    return 'vote:' + good[Math.floor(Math.random() * good.length)];
  }
  const t = topWithMargin(g, voter);
  if (!t.top) return 'vote:none';
  if (t.score <= VOTE_FLOOR) {
    // 没有超过“有信息”底线，按实际服务器的兜底逻辑随机投一个存活玩家。
    const pool = aliveIds.filter(id => id !== voter);
    return pool.length ? 'vote:' + pool[Math.floor(Math.random() * pool.length)] : 'vote:none';
  }
  if (policy.supervisor && t.score + t.margin < policy.threshold) {
    // 监管档：没有达到门槛就不带票/不投，避免误伤。
    return 'vote:none';
  }
  return 'vote:' + t.top;
}

function pick(g, policy) {
  const os = opts(g);
  if (!os.length) return null;
  const t = g.step.type;
  const first = (...ids) => {
    for (const id of ids) {
      const o = os.find(x => x.id === id);
      if (o) return o.id;
    }
    return null;
  };

  if (t === 'wolf_special') {
    const o = os.find(x => x.id === 'special:多动症');
    return o ? o.id : os[Math.floor(Math.random() * os.length)].id;
  }
  if (t === 'enter') {
    const id = g.step.data.playerId;
    if (id === g.wolfId) {
      const r = bestRoom(g);
      const o = r && os.find(x => x.id === 'enter:' + r);
      if (o) return o.id;
    }
    const legal = os.filter(o => o.id.startsWith('enter:') && canEnter(g, id, o.id.slice(6)));
    const pool = legal.length ? legal : os.filter(o => o.id.startsWith('enter:'));
    return pool[Math.floor(Math.random() * pool.length)].id;
  }
  if (t === 'laod_act') {
    const laod = roleSeat(g, '班长');
    const tt = topWithMargin(g, laod);
    // 实际服务器里 aiShouldOpenVote() 始终用 54，与监管开关无关；监管只影响“敢不敢指控”。
    return (tt.score + tt.margin >= OPEN_VOTE_SCORE) ? 'vote:yes' : 'vote:no';
  }
  if (t === 'day_vote') return voteAction(g, Number(g.step.data.voterId), policy);
  if (t === 'wolf_choice') {
    if (g.wolfSpecial === '病原体') {
      const myRoom = roomOf(g, g.wolfId);
      const healthy = myRoom ? (g.rooms[myRoom] || []).filter(x => x !== g.wolfId && alive(g, x) && !g.players[x - 1].infected) : [];
      const yk = policy.yk || 0;
      const kill = first('wolf:kill');
      const infect = first('wolf:infect');
      if (healthy.length <= 1 && infect) return infect;
      if (yk < 4 && kill) return kill;
      if (infect && healthy.length) return infect;
      if (kill) return kill;
    }
    if (g.wolfSpecial === '多动症') {
      const c = first('wolf:chuancin');
      if (c) return c;
    }
    return first('wolf:kill', 'wolf:scout', 'wolf:none') || os[0].id;
  }
  if (t === 'wolf_kill') {
    const target = targetInRoom(g, roomOf(g, g.wolfId), false);
    return target ? 'kill:' + target : first('wolf:back', 'wolf:none') || os[0].id;
  }
  if (t === 'wolf_infect') {
    const target = targetInRoom(g, roomOf(g, g.wolfId), true);
    return target ? 'infect:' + target : first('wolf:back') || os[0].id;
  }
  if (t === 'wolf_chuancin_room') {
    const target = bestTargetSeat(g);
    const tr = target && roomOf(g, target);
    const o = tr && os.find(x => x.id === 'chuancinroom:' + tr);
    return o ? o.id : first('chuancinroom:none') || os[0].id;
  }
  if (t === 'wolf_chuancin_kill') {
    const target = targetInRoom(g, g.step.data.room, false);
    return target ? 'chuancinkill:' + target : first('chuancinkill:none') || os[0].id;
  }
  if (t === 'skate_lock') return Math.random() < 0.7 ? first('lock:yes', 'lock:no') : first('lock:no', 'lock:yes');
  if (t === 'jle_act') {
    const poison = os.find(o => o.id.startsWith('poison:') && o.id !== 'poison:none');
    return poison ? poison.id : (first('mark:none', 'jle:done') || os[0].id);
  }
  if (t === 'zhangfei_patrol') return first('patrol:use', 'patrol:skip');
  return os[Math.floor(Math.random() * os.length)].id;
}

function run(policy) {
  const g = E.createGame(shuffle(['胆小鬼', '老师', '情侣', '班长', '狼']));
  let steps = 0, yk = 0;
  while (!g.winner && steps++ < 1000) {
    const a = pick(g, { ...policy, yk });
    if (!a) break;
    if (g.step.type === 'day_vote' || g.step.type === 'laod_act') yk = yk;
    try { E.act(g, a); } catch (e) { break; }
  }
  return g.winner;
}

const configs = [
  { name: '无监管（弱嫌疑也开票）', supervisor: false, threshold: 20 },
  { name: '监管 40', supervisor: true, threshold: 40 },
  { name: '监管 48', supervisor: true, threshold: 48 },
  { name: '监管 54', supervisor: true, threshold: 54 },
  { name: '监管 60', supervisor: true, threshold: 60 },
  { name: '监管 66', supervisor: true, threshold: 66 }
];

console.log(`N=${N} 局/档（代理模型，不是真实 DeepSeek 对局）`);
console.log('config\twolfWin\trate\tgood\tother');
for (const c of configs) {
  let wolf = 0, good = 0, other = 0;
  for (let i = 0; i < N; i++) {
    const w = run(c);
    if (w === 'wolf') wolf++;
    else if (w === 'good') good++;
    else other++;
  }
  const total = wolf + good + other;
  console.log(`${c.name}\t${wolf}\t${(100 * wolf / total).toFixed(2)}%\t${good}\t${other}`);
}
