'use strict';

/*
 * 宿舍杀 · 策略引擎模拟（不调用 DeepSeek）
 *
 * 用法：
 *   node sim-strategy.js kill-order [N] [--wolf=多动症]   # 比较好人身份击杀优先级
 *   node sim-strategy.js special [N]                     # 当前策略下不同狼特殊身份胜率
 *   node sim-strategy.js pathogen [N]                    # 病原体先杀后感染的不同节奏
 */

const E = require('./engine.js');
const MODE = process.argv[2] || 'kill-order';
const N = Math.max(100, Number(process.argv[3]) || 3000);
const ROOMS = ['A', 'B', 'C'];
const GOOD = ['情侣', '胆小鬼', '班长', '老师'];
const SPECIALS = ['多动症', '病原体', '缄默者', '占卜师'];

function shuffle(a) {
  a = a.slice();
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}
function alive(g, id) { return !!(g.players[id - 1] && g.players[id - 1].alive); }
function goodAlive(g, id) { return alive(g, id) && g.players[id - 1].role !== '狼'; }
function roomOf(g, id) { for (const r of ROOMS) if (g.rooms[r].includes(id)) return r; return null; }
function roleSeat(g, role) { const p = g.players.find(x => x.role === role); return p ? p.id : null; }
function opts(g) { return (g.step.options || []).filter(o => !o.disabled); }
function canEnter(g, id, room) { return E._internal.canEnter(g, id, room); }

function bestTargetSeat(g, priority) {
  for (const role of priority) {
    const id = roleSeat(g, role);
    if (id && goodAlive(g, id)) return id;
  }
  return null;
}

function bestRoom(g, priority) {
  const wolf = g.wolfId;
  const target = bestTargetSeat(g, priority);
  if (target) {
    const r = roomOf(g, target);
    if (r && canEnter(g, wolf, r)) return r;
  }
  // 没有优先目标时，去好人最多且能进的房间。
  let best = null, score = -1;
  for (const r of ROOMS) {
    if (!canEnter(g, wolf, r)) continue;
    const s = g.rooms[r].filter(id => id !== wolf && goodAlive(g, id)).length;
    if (s > score) { score = s; best = r; }
  }
  return best;
}

function targetInRoom(g, room, priority, wantHealthy) {
  const ids = (g.rooms[room] || []).filter(id => id !== g.wolfId && goodAlive(g, id));
  const pool = wantHealthy ? ids.filter(id => !g.players[id - 1].infected) : ids;
  for (const role of priority) {
    const id = roleSeat(g, role);
    if (id && pool.includes(id)) return id;
  }
  return pool.sort((a, b) => a - b)[0] || null;
}

function pick(g, priority, policy) {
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
    const wanted = policy.special || '多动症';
    const o = os.find(x => x.id === 'special:' + wanted);
    return o ? o.id : os[Math.floor(Math.random() * os.length)].id;
  }

  if (t === 'enter') {
    const id = g.step.data.playerId;
    if (id === g.wolfId) {
      const room = bestRoom(g, priority);
      const o = room && os.find(x => x.id === 'enter:' + room);
      if (o) return o.id;
    }
    const legal = os.filter(o => o.id.startsWith('enter:') && canEnter(g, id, o.id.slice(6)));
    const pool = legal.length ? legal : os.filter(o => o.id.startsWith('enter:'));
    return pool[Math.floor(Math.random() * pool.length)].id;
  }

  if (t === 'wolf_choice') {
    if (policy.mode === 'pathogen') {
      const myRoom = roomOf(g, g.wolfId);
      const healthy = myRoom ? (g.rooms[myRoom] || []).filter(x => x !== g.wolfId && goodAlive(g, x) && !g.players[x - 1].infected) : [];
      const shouldKill = g.round <= (policy.killNights || 0);
      const kill = first('wolf:kill');
      const infect = first('wolf:infect');
      if (shouldKill && kill) return kill;
      if (!shouldKill && infect && healthy.length) return infect;
      if (kill && healthy.length) return kill;
      if (infect && healthy.length) return infect;
    }
    if (g.wolfSpecial === '多动症') {
      const c = first('wolf:chuancin');
      if (c) return c;
    }
    if (g.wolfSpecial === '占卜师') {
      const p = first('wolf:prophet');
      if (p) return p;
    }
    if (g.wolfSpecial === '缄默者') {
      const y = first('wolf:yixing');
      if (y) return y;
    }
    return first('wolf:kill', 'wolf:scout', 'wolf:none') || os[0].id;
  }

  if (t === 'wolf_kill') {
    const target = targetInRoom(g, roomOf(g, g.wolfId), priority, false);
    return target ? 'kill:' + target : first('wolf:back', 'wolf:none') || os[0].id;
  }

  if (t === 'wolf_infect') {
    const target = targetInRoom(g, roomOf(g, g.wolfId), priority, true);
    return target ? 'infect:' + target : first('wolf:back') || os[0].id;
  }

  if (t === 'wolf_chuancin_room') {
    const target = bestTargetSeat(g, priority);
    const targetRoom = target && roomOf(g, target);
    if (targetRoom) {
      const o = os.find(x => x.id === 'chuancinroom:' + targetRoom);
      if (o) return o.id;
    }
    return first('chuancinroom:none') || os[0].id;
  }

  if (t === 'wolf_chuancin_kill') {
    const room = g.step.data.room;
    const target = targetInRoom(g, room, priority, false);
    return target ? 'chuancinkill:' + target : first('chuancinkill:none') || os[0].id;
  }

  if (t === 'wolf_prophet_target') {
    const target = bestTargetSeat(g, priority);
    return target ? 'prophettarget:' + target : first('wolf:back') || os[0].id;
  }
  if (t === 'wolf_prophet_role') {
    // 简化：按优先级猜一个身份；猜错就空刀。
    const target = Number(g.step.data.targetId);
    const actual = g.players[target - 1].role;
    return os.find(o => o.id === 'prophetrole:' + actual)?.id || first('wolf:back') || os[0].id;
  }
  if (t === 'wolf_yixing_target') {
    const target = targetInRoom(g, roomOf(g, g.wolfId), priority, false);
    return target ? 'yixing:' + target : first('wolf:back') || os[0].id;
  }
  if (t === 'skate_lock') return Math.random() < 0.7 ? first('lock:yes', 'lock:no') : first('lock:no', 'lock:yes');
  if (t === 'laod_act') return Math.random() < 0.5 ? first('vote:yes', 'vote:no') : first('vote:no', 'vote:yes');
  if (t === 'jle_act') {
    const poison = os.find(o => o.id.startsWith('poison:') && o.id !== 'poison:none');
    return poison ? poison.id : (first('mark:none', 'jle:done') || os[0].id);
  }
  if (t === 'zhangfei_patrol') return first('patrol:use', 'patrol:skip');
  return os[Math.floor(Math.random() * os.length)].id;
}

function runGame(priority, policy) {
  const roles = shuffle(['胆小鬼', '老师', '情侣', '班长', '狼']);
  const g = E.createGame(roles);
  let steps = 0;
  let kills = 0, infections = 0, firstKillRound = null;
  const seenRounds = new Set();
  while (!g.winner && steps++ < 1200) {
    if (g.step.type === 'day_announce' && !seenRounds.has(g.round)) {
      seenRounds.add(g.round);
      const dead = (g.night.deaths || []).filter(d => g.players[d - 1].role !== '狼');
      if (dead.length && firstKillRound == null) firstKillRound = g.round;
      kills += dead.length;
    }
    if (g.step.type === 'wolf_infect' && g.night) {
      // 感染数用最终玩家感染状态近似统计
    }
    const a = pick(g, priority, policy);
    if (!a) break;
    try { E.act(g, a); } catch (e) { break; }
  }
  infections = g.players.filter(p => p.infected).length;
  return { winner: g.winner, round: g.round, kills, infections, firstKillRound, special: g.wolfSpecial };
}

function perm(a) {
  if (a.length <= 1) return [a];
  const out = [];
  a.forEach((x, i) => {
    for (const rest of perm(a.slice(0, i).concat(a.slice(i + 1)))) out.push([x].concat(rest));
  });
  return out;
}

if (MODE === 'kill-order') {
  const arg = process.argv.find(x => x.startsWith('--wolf='));
  const special = arg ? arg.slice('--wolf='.length) : '多动症';
  const rows = [];
  for (const p of perm(GOOD)) {
    let wolf = 0, total = 0, kills = 0, rounds = 0;
    for (let i = 0; i < N; i++) {
      const r = runGame(p, { special, mode: 'normal' });
      if (!r.winner) continue;
      total++;
      kills += r.kills;
      rounds += r.round;
      if (r.winner === 'wolf') wolf++;
    }
    rows.push({ priority: p.join('>'), wolf, total, rate: 100 * wolf / Math.max(1, total), avgKills: kills / Math.max(1, total), avgRounds: rounds / Math.max(1, total) });
  }
  rows.sort((a, b) => b.rate - a.rate);
  console.log(`模式=kill-order 特殊身份=${special} N=${N}`);
  console.log('priority\twolfWin\trate\tavgKills\tavgRounds');
  for (const r of rows) console.log(`${r.priority}\t${r.wolf}\t${r.rate.toFixed(2)}%\t${r.avgKills.toFixed(2)}\t${r.avgRounds.toFixed(2)}`);
}

if (MODE === 'special') {
  const by = {};
  for (const special of SPECIALS) {
    let wolf = 0, total = 0, kills = 0, rounds = 0;
    for (let i = 0; i < N; i++) {
      const r = runGame(GOOD, { special, mode: 'normal' });
      if (!r.winner) continue;
      total++;
      kills += r.kills;
      rounds += r.round;
      if (r.winner === 'wolf') wolf++;
    }
    by[special] = { wolf, total, rate: 100 * wolf / Math.max(1, total), avgKills: kills / Math.max(1, total), avgRounds: rounds / Math.max(1, total) };
  }
  console.log(`模式=special N=${N}`);
  console.log('special\twolfWin\trate\tavgKills\tavgRounds');
  for (const [k, v] of Object.entries(by)) console.log(`${k}\t${v.wolf}\t${v.rate.toFixed(2)}%\t${v.avgKills.toFixed(2)}\t${v.avgRounds.toFixed(2)}`);
}

if (MODE === 'pathogen') {
  console.log(`模式=pathogen N=${N}（每档先用普通刀 K 晚，之后优先感染）`);
  console.log('killNights\twolfWin\trate\tavgKills\tavgInfections\tavgRounds');
  for (let k = 0; k <= 5; k++) {
    let wolf = 0, total = 0, kills = 0, inf = 0, rounds = 0;
    for (let i = 0; i < N; i++) {
      const r = runGame(GOOD, { special: '病原体', mode: 'pathogen', killNights: k });
      if (!r.winner) continue;
      total++;
      kills += r.kills;
      inf += r.infections;
      rounds += r.round;
      if (r.winner === 'wolf') wolf++;
    }
    console.log(`${k}\t${wolf}\t${(100 * wolf / Math.max(1, total)).toFixed(2)}%\t${(kills / Math.max(1, total)).toFixed(2)}\t${(inf / Math.max(1, total)).toFixed(2)}\t${(rounds / Math.max(1, total)).toFixed(2)}`);
  }
}
