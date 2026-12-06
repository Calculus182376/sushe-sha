'use strict';

/*
 * 纯引擎随机对局胜率模拟（不调用 DeepSeek、不涉及监管/发言）。
 * 用法：
 *   node sim-engine.js            # 默认 20000 局
 *   node sim-engine.js 100000     # 10 万局
 *   node sim-engine.js 20000 --json
 */

const E = require('./engine.js');

const N = Math.max(1, Number(process.argv[2]) || 20000);
const JSON_OUT = process.argv.includes('--json');

function shuffle(a) {
  const x = a.slice();
  for (let i = x.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [x[i], x[j]] = [x[j], x[i]];
  }
  return x;
}

let games = 0, wolf = 0, good = 0, other = 0, errors = 0, stepsTotal = 0, roundsTotal = 0;
const bySpecial = {}, bySeat = {};

for (let i = 0; i < N; i++) {
  const roles = shuffle(['胆小鬼', '老师', '情侣', '班长', '狼']);
  const seat = roles.indexOf('狼') + 1;
  let g;
  try { g = E.createGame(roles); } catch (e) { errors++; continue; }
  games++;

  let steps = 0;
  while (!g.winner && steps++ < 1500) {
    const opts = (g.step.options || []).filter(o => !o.disabled);
    if (!opts.length) break;
    try { E.act(g, opts[Math.floor(Math.random() * opts.length)].id); }
    catch (e) { errors++; break; }
  }

  stepsTotal += steps;
  roundsTotal += g.round;
  if (!g.winner) { other++; continue; }

  const special = g.wolfSpecial || '未选';
  bySpecial[special] = bySpecial[special] || { games: 0, wolfWins: 0 };
  bySeat[seat] = bySeat[seat] || { games: 0, wolfWins: 0 };
  bySpecial[special].games++;
  bySeat[seat].games++;

  if (g.winner === 'wolf') { wolf++; bySpecial[special].wolfWins++; bySeat[seat].wolfWins++; }
  else if (g.winner === 'good') good++;
  else other++;
}

const p = wolf / games;
const se = Math.sqrt(p * (1 - p) / games);
const ci = [Math.max(0, p - 1.96 * se) * 100, Math.min(1, p + 1.96 * se) * 100];
const pct = (x, n) => n ? (100 * x / n).toFixed(2) + '%' : '0%';
const out = {
  games, errors,
  wolf, good, other,
  wolfRate: pct(wolf, games),
  goodRate: pct(good, games),
  ci95: [ci[0].toFixed(2) + '%', ci[1].toFixed(2) + '%'],
  avgSteps: (stepsTotal / games).toFixed(1),
  avgRounds: (roundsTotal / games).toFixed(2),
  bySpecial: Object.fromEntries(Object.entries(bySpecial).map(([k, v]) => [k, { games: v.games, wolfWins: v.wolfWins, rate: pct(v.wolfWins, v.games) }])),
  bySeat: Object.fromEntries(Object.entries(bySeat).map(([k, v]) => [k, { games: v.games, wolfWins: v.wolfWins, rate: pct(v.wolfWins, v.games) }]))
};

if (JSON_OUT) {
  console.log(JSON.stringify(out, null, 2));
} else {
  console.log(`随机对局：${games} 局，异常 ${errors} 局`);
  console.log(`狼人胜 ${wolf} 局 = ${out.wolfRate}`);
  console.log(`好人胜 ${good} 局 = ${out.goodRate}`);
  console.log(`95% 置信区间：${out.ci95.join(' – ')}`);
  console.log(`平均步数 ${out.avgSteps}，平均 ${out.avgRounds} 轮`);
  console.log('');
  console.log('按狼人特殊身份：');
  for (const [k, v] of Object.entries(out.bySpecial)) {
    console.log(`  ${k.padEnd(4, '　')} ${String(v.games).padStart(6)} 局，狼胜 ${String(v.wolfWins).padStart(4)} = ${v.rate}`);
  }
  console.log('');
  console.log('按狼人座位：');
  for (const [k, v] of Object.entries(out.bySeat)) {
    console.log(`  玩家${k}  ${String(v.games).padStart(6)} 局，狼胜 ${String(v.wolfWins).padStart(4)} = ${v.rate}`);
  }
  console.log('');
  console.log('注意：这是“所有选择都随机”的引擎基线，不包含真人/AI 发言与推理。');
}
