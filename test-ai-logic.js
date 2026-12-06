'use strict';

/*
 * 不调用 API 的 AI 逻辑单测：时间线、房间矛盾、同晚顺序、指控加嫌疑。
 * 运行：node test-ai-logic.js
 */

process.env.PORT = '0';
process.env.HOST = '127.0.0.1';
process.env.AI_MOCK = '1';
process.env.SUPERVISOR_ENABLED = '0';

const S = require('./server.js');

let pass = 0, fail = 0;
function check(name, cond, extra) {
  if (cond) { pass++; console.log('  ✓', name); }
  else { fail++; console.log('  ✗', name, JSON.stringify(extra || '').slice(0, 300)); }
}

function game() {
  return {
    round: 2,
    phase: 'day',
    wolfId: 5,
    order: [3, 1, 4, 2, 5],
    players: [
      { id: 1, role: '胆小鬼', alive: true },
      { id: 2, role: '老师', alive: true },
      { id: 3, role: '情侣', alive: true },
      { id: 4, role: '班长', alive: true },
      { id: 5, role: '狼', alive: true }
    ],
    rooms: { A: [1, 3], B: [2], C: [4, 5] },
    locks: { A: false, B: false, C: false },
    night: { deaths: [] },
    skateLock: null
  };
}

function room(g) {
  return {
    code: 'TSTAI',
    game: g,
    players: [
      { seat: 1, role: 'player', nickname: 'AI-1', isAI: true, token: 'a1' },
      { seat: 2, role: 'player', nickname: 'AI-2', isAI: true, token: 'a2' },
      { seat: 3, role: 'player', nickname: 'AI-3', isAI: true, token: 'a3' },
      { seat: 4, role: 'player', nickname: 'AI-4', isAI: true, token: 'a4' },
      { seat: 5, role: 'player', nickname: 'AI-5', isAI: true, token: 'a5' }
    ],
    chat: [],
    events: [],
    roleClaims: {},
    aiSuspicion: {},
    aiRoomMaps: {},
    speech: { index: 0, order: [1, 2, 3, 4, 5], current: 1 },
    exposedSeats: new Set()
  };
}

console.log('\n[1] 同一晚行动顺序/锁门矛盾');
{
  const g = game();
  const a = S._test.extractRoomFacts('第1晚我第1个锁了A房。', g, 1)[0];
  const b = S._test.extractRoomFacts('第1晚我第2个进了A房。', g, 1)[0];
  check('解析出锁门 order=1', a && a.kind === 'lock' && a.order === 1, a);
  check('解析出进房 order=2', b && b.kind === 'enter' && b.order === 2, b);
  check('先锁后进 = 绝对矛盾', S._test.roomFactConflict(a, b) === true);
  check('先锁后进反向比较也成立', S._test.roomFactConflict(b, a) === true);
}
{
  const g = game();
  const enter1 = S._test.extractRoomFacts('第1晚我第1个进A房。', g, 1)[0];
  const lock4 = S._test.extractRoomFacts('第1晚我第4个锁A房。', g, 1)[0];
  check('先进后锁 = 不矛盾', S._test.roomFactConflict(enter1, lock4) === false);
}
{
  const g = game();
  const unlock1 = S._test.extractRoomFacts('第1晚我第1个说A房没锁。', g, 1)[0];
  const lock4 = S._test.extractRoomFacts('第1晚我第4个锁A房。', g, 1)[0];
  const lock1 = S._test.extractRoomFacts('第1晚我第1个锁A房。', g, 1)[0];
  const unlock4 = S._test.extractRoomFacts('第1晚我第4个说A房没锁。', g, 1)[0];
  check('先没锁后锁 = 不矛盾', S._test.roomFactConflict(unlock1, lock4) === false);
  check('先锁后没锁 = 矛盾', S._test.roomFactConflict(lock1, unlock4) === true);
}
{
  const g = game();
  const x = S._test.extractRoomFacts('A房有人。', g, 1)[0];
  const y = S._test.extractRoomFacts('A房没人。', g, 1)[0];
  check('没说第几个时不硬判矛盾', S._test.roomFactConflict(x, y) === false);
}
{
  const g = game();
  const enter1 = S._test.extractRoomFacts('第1晚我第1个进A房。', g, 1)[0];
  const empty4 = S._test.extractRoomFacts('第1晚第4个A房没人。', g, 1)[0];
  check('先有人进入、后说没人 = 矛盾', S._test.roomFactConflict(empty4, enter1) === true);
  check('先没人、后有人进入 = 不矛盾', S._test.roomFactConflict(enter1, empty4) === false);
}

console.log('\n[2] 房间图/矛盾双方都加嫌疑');
{
  const g = game();
  const r = room(g);
  S._test.updateAIRoomMapsFromSpeech(r, r.players[0], '第1晚我第1个锁了C房。');
  S._test.updateAIRoomMapsFromSpeech(r, r.players[1], '第1晚我第2个进了C房，房内有人。');
  const map = r.aiRoomMaps[1];
  check('记录到矛盾', map && map.contradictions.length > 0, map && map.contradictions);
  check('矛盾双方嫌疑都被提高',
    r.aiSuspicion[1].players[1] >= 44 && r.aiSuspicion[1].players[2] >= 44,
    r.aiSuspicion[1].players);
  const hint = S._test.aiContradictionHint(r, 1);
  check('生成矛盾提示', /第1晚/.test(hint) && /玩家/.test(hint), hint);
}

console.log('\n[3] 被公开指控会提高被指控者嫌疑');
{
  const g = game();
  const r = room(g);
  S._test.updateAISuspicionFromSpeech(r, r.players[0], '我怀疑玩家5是狼，他第1晚的行动对不上。');
  const s = r.aiSuspicion[3];
  check('旁观 AI 对玩家5的嫌疑 > 20', s.players[5] > 20, s.players);
  const before = s.players[5];
  S._test.updateAISuspicionFromSpeech(r, r.players[0], '我再次怀疑玩家5。');
  check('同一轮同一指控者不重复刷分', s.players[5] === before, [before, s.players[5]]);
}

console.log('\n[3b] 所有夜间子步骤都有行动者（防卡死）');
{
  const g = game();
  g.step = { type: 'wolf_yixing_target', data: {} };
  check('移形选人步骤返回狼人座位', S._test.activeSeat(g) === 5, S._test.activeSeat(g));
  g.step = { type: 'wolf_infect', data: {} };
  check('感染选人步骤返回狼人座位', S._test.activeSeat(g) === 5, S._test.activeSeat(g));
  g.step = { type: 'wolf_scout_result', data: {} };
  check('侦察结果步骤返回狼人座位', S._test.activeSeat(g) === 5, S._test.activeSeat(g));
}

console.log('\n[3c] 情侣标记 / 毒药策略');
{
  const g = game();
  g.jle = { lastMarked: 2, hasPoison: false, poisonUsed: false };
  const r = room(g);
  r.roleClaims = { 2: '老师', 5: '班长' };
  r.aiSuspicion = { 4: { players: { 1: 20, 2: 50, 3: 30, 5: 40 }, roles: {} } };
  const info = { prompt: { options: [1, 2, 3, 5].map(id => ({ id: 'mark:' + id, disabled: false })).concat([{ id: 'mark:none', disabled: false }]) } };
  const action = S._test.aiChooseJleAction(r, info, 4);
  check('优先标记报身份且避开连续同一人', action === 'mark:5', action);
}
{
  const g = game();
  g.jle = { lastMarked: null, hasPoison: false, poisonUsed: false };
  const r = room(g);
  r.roleClaims = {};
  r.aiSuspicion = { 4: { players: { 1: 60, 2: 20, 3: 30, 5: 40 }, roles: {} } };
  const info = { prompt: { options: [1, 2, 3, 5].map(id => ({ id: 'mark:' + id, disabled: false })) } };
  check('没有报身份时标记嫌疑最低者', S._test.aiChooseJleAction(r, info, 4) === 'mark:2');
}
{
  const g = game();
  g.jle = { lastMarked: null, hasPoison: true, poisonUsed: false };
  const r = room(g);
  r.aiSuspicion = { 4: { players: { 1: 20, 2: 20, 3: 20, 5: 30 }, roles: {} } };
  r.chat = [
    { round: 2, kind: 'speech', seat: 1, text: '玩家5是狼' },
    { round: 2, kind: 'speech', seat: 2, text: '我也怀疑玩家5' },
    { round: 2, kind: 'speech', seat: 3, text: '玩家5有问题' }
  ];
  const info = { prompt: { options: [{ id: 'poison:5', disabled: false }, { id: 'poison:none', disabled: false }] } };
  check('半数指控且能毒到时用毒药', S._test.aiChooseJleAction(r, info, 4) === 'poison:5');
}

console.log('\n[3d] 老师位置判定');
{
  const g = game();
  const r = room(g);
  g.order = [1, 2, 3, 4, 5];
  check('玩家4/5 视为偏后', S._test.teacherIsLate(r, 4) && S._test.teacherIsLate(r, 5));
  check('玩家1/2 不视为偏后', !S._test.teacherIsLate(r, 1) && !S._test.teacherIsLate(r, 2));
}

console.log('\n[4] 信息兜底不泄露狼人私密行动');
{
  const g = game();
  const r = room(g);
  r.players[2].isAI = true;
  r.events = [
    { actor: 3, round: 2, phase: 'night', hidden: false, text: '多动症·串寝 A 房被锁，串寝失败' },
    { actor: 3, round: 2, phase: 'night', hidden: false, text: '玩家3 进入 A 房' }
  ];
  const legal = S.buildLegalInfo(r, 3, 'speech');
  const plan = S.SUPERVISOR.infoOnlyPlan(legal);
  const text = S.SUPERVISOR.renderInfoOnlySpeech(plan, 3);
  check('信息发言不包含多动症/串寝', !/多动症|串寝|狼人/.test(text), text);
  check('信息发言包含可核对进房', /A\s*房/.test(text), text);
}
{
  const g = game();
  const r = room(g);
  r.events = [
    { actor: 5, round: 2, phase: 'night', hidden: false, text: '玩家5 进入 A 房' },
    { actor: null, round: 2, phase: 'day', hidden: false, kind: 'system', text: '昨晚平安夜' }
  ];
  const legal = S.buildLegalInfo(r, 5, 'speech');
  const plan = S.SUPERVISOR.infoOnlyPlan(legal);
  const text = S.SUPERVISOR.renderInfoOnlySpeech(plan, 5);
  check('狼人信息兜底不复述真实进房', !/进入\s*A\s*房/.test(text), text);
  check('狼人信息兜底仍可报公开信息', /平安夜/.test(text), text);
}
{
  const g = game();
  g.night = { deaths: [3] };
  g.locks = { A: false, B: false, C: false };
  const r = room(g);
  const text = S._test.wolfDeceptionFallback(r, r.players[4]);
  check('狼人兜底不会敲A进B', !/敲\s*A\s*房[\s\S]*进入\s*B\s*房/.test(text), text);
  const fm = text.match(/敲([ABC])房[\s\S]*进(?:入|了)([ABC])房/);
  const selfRoom = /在[ABC]房/.test(text);
  check('狼人兜底给出自洽假行动线', (!!fm && fm[1] === fm[2]) || selfRoom, text);
}
{
  const s = S._test.extractAccusedSeats('我感觉玩家三是有问题的，这很明显是在骗人，我合理怀疑他是狼。');
  check('中文座位号也能识别为被指控', s.has(3), [...s]);
}
{
  const legal = {
    seat: 1, ownRole: '情侣', phase: 'speech', round: 2,
    players: [{ seat: 1, alive: true }, { seat: 2, alive: true }],
    sources: {
      'msg-3': { id: 'msg-3', type: 'public_speech', text: '玩家2进入B房', round: 1, speaker: 2 }
    }
  };
  const plan = {
    intent: 'suspect', level: 1, target: 2,
    claims: [{ id: 'c1', text: '玩家2进入B房', sourceType: 'public_speech', sourceId: 'msg-99', round: 1, speaker: 2 }],
    steps: [], final: '我怀疑玩家2'
  };
  S._test.repairPlanSources(legal, plan);
  check('错误 sourceId 按内容自动修复', plan.claims[0] && plan.claims[0].sourceId === 'msg-3', plan.claims);
}

console.log('\n========================================');
console.log(`通过 ${pass}/${pass + fail}`);
try { S.server.close(); } catch (e) { /* ignore */ }
clearInterval(S.aiTicker);
process.exit(fail ? 1 : 0);
