'use strict';

/*
 * 宿舍杀 · 多人版服务器
 * - 零依赖：Node 原生 http + SSE
 * - 服务器是唯一裁判：身份、房间、夜间行动、投票全部在服务端计算
 * - 每个玩家只会收到「自己视角」的快照，不会收到别人的身份与私密行动
 *
 * 启动：node server.js   （默认端口 18080）
 */

const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const E = require('./engine.js');
// 监管 AI 必须在读取 DEEPSEEK_* 常量之前 require：它会加载同目录 .env
const SUPERVISOR = require('./supervisor.js');
const LOGIC = require('./logic-chains.js');

const PORT = Number(process.env.PORT || 18080);
const HOST = process.env.HOST || '0.0.0.0';
const PUBLIC_DIR = path.join(__dirname, 'public');
const NEED = 5;
const MAX_PLAYERS = 5;
const MAX_SPECTATORS = 3;
const ROOM_CAP = MAX_PLAYERS + MAX_SPECTATORS;
const EXCHANGE_MS = 60000;
const EXIT_MS = Number(process.env.EXIT_MS || 30000);
const LOBBY_CLEANUP_MS = Number(process.env.LOBBY_CLEANUP_MS || 60000);
const ANNOUNCE_MS = Number(process.env.ANNOUNCE_MS || 12000);
const LASTWORDS_MS = Number(process.env.LASTWORDS_MS || 60000);
const DEEPSEEK_API_KEY = process.env.DEEPSEEK_API_KEY || '';
const DEEPSEEK_BASE = (process.env.DEEPSEEK_BASE || 'https://api.deepseek.com').replace(/\/+$/, '');
const DEEPSEEK_MODEL = process.env.DEEPSEEK_MODEL || 'deepseek-chat';
const AI_TICK_MS = Number(process.env.AI_TICK_MS || 800);
const AI_SPEECH_DISPLAY_MS = Number(process.env.AI_SPEECH_DISPLAY_MS || 8000);
const AI_SPEECH_MAX_MS = Number(process.env.AI_SPEECH_MAX_MS || 40000);
const SPEECH_MS = Number(process.env.SPEECH_MS || 60000);
const REVIEW_MS = Number(process.env.REVIEW_MS || 30000);
const AI_MEMORY_FILE = process.env.AI_MEMORY_FILE || path.join(__dirname, 'data', 'ai-memory.json');
const TEST_MODE = process.env.TEST_MODE === '1';
const TEST_ROOT = process.env.TEST_ROOT || path.join(__dirname, '..');
const TEST_RELEASES_DIR = process.env.TEST_RELEASES_DIR || path.join(TEST_ROOT, 'releases');
const TEST_ADMIN_TOKEN = process.env.TEST_ADMIN_TOKEN || '';
const AI_REVIEWS_FILE = process.env.AI_REVIEWS_FILE || path.join(TEST_ROOT, 'data', 'ai-reviews.json');
let TEST_FEATURES = { reviews: true };
try {
  const featuresPath = path.join(__dirname, 'test-features.json');
  if (fs.existsSync(featuresPath)) TEST_FEATURES = JSON.parse(fs.readFileSync(featuresPath, 'utf8')) || { reviews: true };
} catch (e) { TEST_FEATURES = { reviews: true }; }
const TEST_REVIEWS_ENABLED = TEST_MODE && TEST_FEATURES.reviews !== false;
let aiReviews = [];
try {
  if (fs.existsSync(AI_REVIEWS_FILE)) {
    const parsed = JSON.parse(fs.readFileSync(AI_REVIEWS_FILE, 'utf8'));
    if (Array.isArray(parsed)) aiReviews = parsed;
  }
} catch (e) { aiReviews = []; }

function saveAIReviews() {
  try {
    fs.mkdirSync(path.dirname(AI_REVIEWS_FILE), { recursive: true });
    fs.writeFileSync(AI_REVIEWS_FILE, JSON.stringify(aiReviews.slice(-1000), null, 2));
  } catch (e) {
    console.error('AI reviews save failed:', e.message);
  }
}

let aiMemory = {};
try {
  const raw = fs.readFileSync(AI_MEMORY_FILE, 'utf8');
  const parsed = JSON.parse(raw);
  if (parsed && typeof parsed === 'object') aiMemory = parsed;
} catch (e) { aiMemory = {}; }

function saveAIMemory() {
  try {
    fs.mkdirSync(path.dirname(AI_MEMORY_FILE), { recursive: true });
    fs.writeFileSync(AI_MEMORY_FILE, JSON.stringify(aiMemory, null, 2));
  } catch (e) {
    console.error('AI memory save failed:', e.message);
  }
}

function aiMemoryText(name) {
  const m = aiMemory[name];
  const shared = aiMemory.__shared;
  const own = m && Array.isArray(m.lessons) ? m.lessons : [];
  const common = shared && Array.isArray(shared.lessons) ? shared.lessons : [];
  if (!own.length && !common.length) return '';
  const seen = new Set();
  const ownLines = [];
  for (const x of own.slice(0, 5)) {
    if (!x || seen.has(x)) continue;
    seen.add(x);
    ownLines.push('- ' + x);
  }
  const commonLines = [];
  for (const x of common.slice(0, 5)) {
    if (!x || seen.has(x)) continue;
    seen.add(x);
    commonLines.push('- ' + x);
  }
  let out = '你的跨局经验（只用于策略，绝对不要在本局发言中提及上一局的具体玩家、身份或夜间信息）：\n';
  if (ownLines.length) out += '个人经验：\n' + ownLines.join('\n') + '\n';
  if (commonLines.length) out += '共享经验：\n' + commonLines.join('\n');
  return out.trim();
}
const AI_MOCK = process.env.AI_MOCK === '1';
let aiSeq = 0;

const ROLE_ICON = { 狼: '🐺', 胆小鬼: '🛹', 老师: '🔍', 情侣: '👥', 班长: '👞' };
const ROOMS = ['A', 'B', 'C'];

/* ============================ 数据 ============================ */

const clients = new Map();   // token -> client
const rooms = new Map();     // code -> room
let matchQueue = [];         // token[]

function newClient(token, nickname) {
  return {
    token,
    nickname: normName(nickname) || ('玩家' + String(token).slice(0, 2).toUpperCase()),
    roomCode: null,
    role: null,          // player / spectator
    seat: 0,             // 玩家座位 1~5；观战为 0
    specSeat: 0,         // 观战席 1~3
    queued: false,
    streams: new Set()
  };
}

function ensureClient(token, nickname) {
  let c = clients.get(token);
  if (!c) { c = newClient(token, nickname); clients.set(token, c); }
  else if (nickname != null && String(nickname).trim()) c.nickname = normName(nickname);
  return c;
}

function normName(v) {
  return String(v == null ? '' : v).replace(/[\u0000-\u001f<>]/g, '').trim().slice(0, 12);
}

function newRoom(code, isMatch, hostToken) {
  return {
    code,
    isMatch: !!isMatch,
    hostToken,
    players: [],          // 玩家：{ role:'player', seat 1~5, token, nickname, returned }
    spectators: [],       // 观战：{ role:'spectator', specSeat 1~3, token, nickname, returned }
    game: null,
    endData: null,
    endSeats: null,       // token -> 本局结算时的原始座位（防止结算期间有人离开后座位重排）
    events: [],           // { seq, round, phase, actor, kind, text, at }
    notice: null,         // { lines: [], at }
    turnNotice: null,     // { seat, text }
    dayReady: new Set(),
    stepKey: '',
    timer: null,
    deadline: 0,
    exchange: null,       // { fromToken, fromRole, toRole, fromNickname, at, expiresAt }
    exchangeTimer: null,
    exitVote: null,       // { byToken, bySeat, byNickname, at, expiresAt, votes, timer }
    chat: [],             // 白天发言 { seat, nickname, text, at, round, isAI }
    speech: null,         // { round, order, index, current, deadline, timer, draft, aiBusy, aiDone }
    lastWordsTimer: null,
    ai: { actionKey: null, chatKey: '', posted: new Set(), readyAt: new Map(), chatBusy: false, enterTry: 0, lastEnter: null },
    createdAt: Date.now()
  };
}

function addPlayer(room, client) {
  if (room.players.length >= MAX_PLAYERS) throw httpError(409, '玩家席已满（5/5）');
  const used = new Set(room.players.map(p => p.seat));
  let seat = 1;
  while (used.has(seat)) seat++;
  const member = { role: 'player', seat, specSeat: 0, token: client.token, nickname: client.nickname, returned: !!client.isAI, isAI: !!client.isAI };
  room.players.push(member);
  client.roomCode = room.code;
  client.role = 'player';
  client.seat = seat;
  client.specSeat = 0;
  client.queued = false;
  return member;
}

function addSpectator(room, client) {
  if (room.spectators.length >= MAX_SPECTATORS) throw httpError(409, '观战席已满（3/3）');
  const used = new Set(room.spectators.map(s => s.specSeat));
  let specSeat = 1;
  while (used.has(specSeat)) specSeat++;
  const member = { role: 'spectator', seat: 0, specSeat, token: client.token, nickname: client.nickname, returned: false };
  room.spectators.push(member);
  client.roomCode = room.code;
  client.role = 'spectator';
  client.seat = 0;
  client.specSeat = specSeat;
  client.queued = false;
  return member;
}

function allMembers(room) {
  return room.players.concat(room.spectators);
}

function compactSeats(room) {
  room.players.sort((a, b) => a.seat - b.seat);
  room.players.forEach((p, i) => {
    p.seat = i + 1;
    p.specSeat = 0;
    const c = clients.get(p.token);
    if (c) { c.role = 'player'; c.seat = i + 1; c.specSeat = 0; }
  });
  room.spectators.sort((a, b) => a.specSeat - b.specSeat);
  room.spectators.forEach((s, i) => {
    s.specSeat = i + 1;
    s.seat = 0;
    const c = clients.get(s.token);
    if (c) { c.role = 'spectator'; c.seat = 0; c.specSeat = i + 1; }
  });
  syncAINames(room);
}

function syncAINames(room) {
  if (!room || !Array.isArray(room.players)) return;
  const humanNames = new Set(room.players.filter(p => !p.isAI).map(p => p.nickname));
  for (const p of room.players.filter(x => x.isAI)) {
    let name = 'AI-' + p.seat;
    if (humanNames.has(name)) {
      let k = 2;
      while (humanNames.has(name + '-' + k)) k++;
      name = name + '-' + k;
    }
    p.nickname = name;
    const c = clients.get(p.token);
    if (c) c.nickname = name;
  }
}

function memberOf(room, token) {
  return room.players.find(p => p.token === token)
    || room.spectators.find(s => s.token === token)
    || null;
}

function isConnected(p) {
  const c = clients.get(p.token);
  return !!(c && (c.isAI || c.streams.size));
}

function clearExchange(room) {
  if (room.exchangeTimer) { clearTimeout(room.exchangeTimer); room.exchangeTimer = null; }
  room.exchange = null;
}

function clearExitVote(room) {
  if (room.exitVote && room.exitVote.timer) clearTimeout(room.exitVote.timer);
  room.exitVote = null;
}

function clearSpeech(room) {
  if (room.speech && room.speech.timer) clearTimeout(room.speech.timer);
  room.speech = null;
}

function scheduleOfflineCleanup(room, member) {
  if (!room || !member || member.isAI) return;
  setTimeout(() => {
    if (!rooms.has(room.code)) return;
    const still = memberOf(room, member.token);
    if (!still) return;
    const c = clients.get(member.token);
    if (c && c.streams.size) return;
    // 游戏进行中保留座位等待重连；大厅/结算后 60 秒释放
    if (room.game && !room.game.winner) return;
    try { if (c) leaveRoom(c, true); } catch (e) { /* ignore */ }
  }, LOBBY_CLEANUP_MS);
}

/* ============================ 房间码 / 匹配 ============================ */

const CODE_CHARS = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
function makeCode() {
  let code;
  do {
    code = '';
    for (let i = 0; i < 6; i++) code += CODE_CHARS[crypto.randomInt(0, CODE_CHARS.length)];
  } while (rooms.has(code));
  return code;
}

function removeFromQueue(client) {
  const i = matchQueue.indexOf(client.token);
  if (i >= 0) matchQueue.splice(i, 1);
  client.queued = false;
}

function broadcastQueue() {
  matchQueue.forEach(token => {
    const c = clients.get(token);
    if (c) sendSnapshot(c);
  });
}

function tryMatch() {
  if (matchQueue.length < NEED) return;
  // 只匹配在线玩家
  const online = matchQueue
    .map(t => clients.get(t))
    .filter(c => c && c.streams.size && c.queued);
  if (online.length < NEED) return;
  const picked = online.slice(0, NEED);
  const pickedTokens = picked.map(c => c.token);
  matchQueue = matchQueue.filter(t => pickedTokens.indexOf(t) === -1);
  const code = makeCode();
  const room = newRoom(code, true, pickedTokens[0]);
  picked.forEach(c => {
    c.queued = false;
    addPlayer(room, c);
  });
  rooms.set(code, room);
  // 匹配模式满 5 人自动开局
  startGame(room);
  broadcastQueue();
}

/* ============================ 游戏流程 ============================ */

function roleSeat(g, role) {
  const p = g.players.find(x => x.role === role);
  return p ? p.id : null;
}

function activeSeat(g) {
  const s = g.step;
  switch (s.type) {
    case 'wake':
      return null;
    case 'wolf_special':
    case 'wolf_choice':
    case 'wolf_kill':
    case 'wolf_infect':
    case 'wolf_chuancin_room':
    case 'wolf_chuancin_kill':
    case 'wolf_prophet_target':
    case 'wolf_prophet_role':
    case 'wolf_yixing_target':
    case 'wolf_scout_room':
    case 'wolf_scout_result':
    case 'feedback':
      return g.wolfId;
    case 'laod_act':
      return roleSeat(g, '班长');
    case 'jle_act':
      return roleSeat(g, '情侣');
    case 'knock':
    case 'confirm':
    case 'enter':
    case 'skate_lock':
    case 'zhangfei_patrol':
    case 'zhangfei_patrol_result':
    case 'day_lastwords':
      return s.data && s.data.playerId ? s.data.playerId : null;
    case 'day_vote':
      return s.data && s.data.voterId ? s.data.voterId : null;
    default:
      return null;
  }
}

function roomOfSeat(g, seat) {
  for (let i = 0; i < ROOMS.length; i++) {
    if (g.rooms[ROOMS[i]].indexOf(seat) !== -1) return ROOMS[i];
  }
  return null;
}

function roomOf(g, seat) {
  return roomOfSeat(g, seat);
}

function stepKey(g) {
  try { return g.round + '|' + g.phase + '|' + g.step.type + '|' + JSON.stringify(g.step.data || {}); }
  catch (e) { return g.round + '|' + g.phase + '|' + g.step.type; }
}

function advanceWakes(room) {
  const g = room.game;
  let guard = 0;
  while (g && !g.winner && g.step.type === 'wake' && guard++ < 30) {
    const before = g.log.length;
    const st = g.step.type;
    const actor = activeSeat(g);
    E.act(g, 'wake:ok');
    recordLogs(room, before, st, actor);
  }
}

function startGame(room) {
  if (room.players.length !== NEED) throw new Error('需要 5 名玩家');
  room.players.forEach(p => { p.returned = false; });
  room.spectators.forEach(s => { s.returned = false; });
  clearExchange(room);
  room.players.sort((a, b) => a.seat - b.seat);
  const roles = shuffle(['胆小鬼', '老师', '情侣', '班长', '狼']);
  // 角色数组按座位顺序分配，玩家 1~5 对应 roles[0~4]
  const g = E.createGame(roles);
  room.game = g;
  room.gameId = room.code + ':' + Date.now();
  room.aiReviewStatus = {};
  room.aiSuspicion = {};
  room.aiRoomMaps = {};
  room.exposedSeats = new Set();
  room.roleClaims = {};
  room.exposedRoles = {};
  if (room.aiReviewTimer) { clearTimeout(room.aiReviewTimer); room.aiReviewTimer = null; }
  room.endData = null;
  room.endSeats = null;
  room.events = [];
  room.chat = [];
  room.speech = null;
  if (room.lastWordsTimer) { clearTimeout(room.lastWordsTimer); room.lastWordsTimer = null; }
  room.ai = { actionKey: null, chatKey: '', posted: new Set(), readyAt: new Map(), chatBusy: false, enterTry: 0, lastEnter: null, yemingKills: 0, wolfKilledRoles: [] };
  room.notice = null;
  room.turnNotice = null;
  room.dayReady = new Set();
  room.stepKey = '';
  room.finishedAt = 0;
  clearExitVote(room);
  recordLogs(room, 0, 'game_start', null);
  advanceWakes(room);
  afterStep(room);
  broadcastRoom(room);
  log(`[room ${room.code}] game started, seats: ` + room.players.map(p => p.seat + ':' + p.nickname).join(', '));
}

/* -------- 事件记录（用于玩家自己的记录 & 最终总记录） -------- */

const PUBLIC_RE = /^(游戏开始|—— 第|昨晚|投票结果|【游戏结束】)/;
const KIND_BY_STEP = {
  knock: 'room', enter: 'room',
  wolf_special: 'skill', skate_lock: 'skill',
  jle_act: 'skill', wolf_choice: 'skill', wolf_kill: 'skill', wolf_infect: 'skill',
  wolf_chuancin_room: 'skill', wolf_chuancin_kill: 'skill',
  wolf_prophet_target: 'skill', wolf_prophet_role: 'skill',
  wolf_scout_room: 'skill', wolf_scout_result: 'skill',
  laod_act: 'skill', zhangfei_patrol: 'skill', zhangfei_patrol_result: 'skill',
  feedback: 'skill',
  day_vote: 'vote',
  day_lastwords: 'talk'
};

function kindForStep(type) {
  return KIND_BY_STEP[type] || 'system';
}

function playerIdFromText(text) {
  const m = /^玩家(\d+)/.exec(text);
  return m ? Number(m[1]) : null;
}

function recordLogs(room, before, stepType, actor) {
  const g = room.game;
  if (!g) return;
  const fresh = g.log.slice(before);
  fresh.forEach(entry => {
    const text = entry.msg;
    let a = actor;
    let kind = kindForStep(stepType);
    let hidden = false;

    if (PUBLIC_RE.test(text) || /被票死出局/.test(text) || /平票或无人得票/.test(text)) {
      a = null;
      kind = 'system';
    } else if (text.indexOf('班长 的解药') === 0) {
      a = roleSeat(g, '班长');
      kind = 'skill';
      hidden = true; // 班长 不知道自己是否被解药救过；只进总记录，不进私人记录
    } else if (text.indexOf('病原体感染了') === 0) {
      a = g.wolfId;
      kind = 'skill';
    } else if (text.indexOf('情侣 标记的玩家') === 0) {
      a = roleSeat(g, '情侣');
      kind = 'skill';
    } else if (/发表遗言/.test(text)) {
      a = playerIdFromText(text);
      kind = 'talk';
    }

    const ev = {
      seq: room.events.length + 1,
      round: entry.round,
      phase: entry.phase,
      actor: a || null,
      kind,
      text,
      hidden,
      at: Date.now()
    };
    room.events.push(ev);

    if (text.indexOf('投票结果') === 0) {
      room.notice = { lines: [text], at: Date.now() };
    } else if (room.notice && Date.now() - room.notice.at < 6000 && (/被票死出局/.test(text) || /平票或无人得票/.test(text))) {
      room.notice.lines.push(text);
      room.notice.at = Date.now();
    }
  });
}

/* -------- 执行引擎动作 -------- */

function performEngineAction(room, actionId, actorSeatOverride) {
  const g = room.game;
  if (!g || g.winner) return false;
  if (room.paused) return false;
  const s = g.step;
  const before = g.log.length;
  const stepType = s.type;
  const actor = actorSeatOverride === undefined ? activeSeat(g) : actorSeatOverride;

  try {
    E.act(g, actionId);
    recordLogs(room, before, stepType, actor);
    advanceWakes(room);
  } catch (e) {
    // 引擎异常不能把整局卡死：记录原因并按异常结束本局，前端能立刻进入结算/重开。
    log(`[engine] ${room.code} step=${stepType} action=${actionId} failed: ${e.message}`);
    try {
      abortGame(room, '引擎执行异常：' + e.message);
    } catch (e2) {
      log(`[engine] abort failed: ${e2.message}`);
    }
    return false;
  }

  // 进房失败提示
  if (stepType === 'enter' && String(actionId).indexOf('enter:') === 0 &&
      g.step.type === 'enter' && activeSeat(g) === actor) {
    room.turnNotice = { seat: actor, text: '无法进入该房间（可能已满或已锁门），请重新选择。' };
  } else if (room.turnNotice && room.turnNotice.seat === actor) {
    room.turnNotice = null;
  }

  finishIfNeeded(room);
  afterStep(room);
  broadcastRoom(room);
  return true;
}

function finishIfNeeded(room) {
  const g = room.game;
  if (!g || !g.winner || room.endData) return;
  clearExitVote(room);
  clearSpeech(room);
  if (room.lastWordsTimer) { clearTimeout(room.lastWordsTimer); room.lastWordsTimer = null; }
  room.endData = buildEndData(room);
  room.endSeats = new Map(room.players.map(p => [p.token, p.seat]));
  room.finishedAt = Date.now();
  room.players.forEach(p => { p.returned = !!p.isAI; });
  room.spectators.forEach(s => { s.returned = false; });
  clearExchange(room);
  clearRoomTimer(room);
  allMembers(room).forEach(m => {
    if (m.isAI) return;
    const c = clients.get(m.token);
    if (!c || !c.streams.size) scheduleOfflineCleanup(room, m);
  });
  log(`[room ${room.code}] game over: ${g.winner} — ${g.winReason}`);
  queueAIReflections(room);
}

function testReviewsFor(gameId, aiSeat) {
  return aiReviews.filter(r => r.gameId === gameId && Number(r.aiSeat) === Number(aiSeat));
}

function parseAIReview(raw) {
  const text = String(raw || '').trim();
  const m = text.match(/\{[\s\S]*\}/);
  if (!m) return null;
  try {
    const obj = JSON.parse(m[0]);
    return {
      update: !!obj.update,
      reply: String(obj.reply || '').trim().slice(0, 300),
      lessons: Array.isArray(obj.lessons)
        ? obj.lessons.map(x => String(x || '').trim()).filter(Boolean).slice(0, 3)
        : []
    };
  } catch (e) {
    return null;
  }
}

function buildAIReviewMessages(room, member, reviewList) {
  const g = room.game;
  const gp = g.players[member.seat - 1];
  const identity = (room.endData && room.endData.identities || []).find(x => x.seat === member.seat) || {};
  const reviews = reviewList.map((r, i) =>
    `${i + 1}. 玩家${r.bySeat || '?'}（${r.byNickname || '匿名'}）评分 ${r.rating}/5：${r.comment || '（只评分，无文字）'}`
  ).join('\n') || '（暂无文字点评）';
  const mem = aiMemory[member.nickname];
  const current = mem && mem.lessons && mem.lessons.length
    ? mem.lessons.slice(0, 5).map(x => '- ' + x).join('\n')
    : '（你目前还没有跨局策略记录）';
  const system = `你是《宿舍杀》的 AI 玩家 ${member.nickname}。本局已结束。
本局身份：${gp.role}；结果：${identity.won ? '胜利' : '失败'}。
玩家对你本局表现的点评如下：
${reviews}

你当前的跨局策略：
${current}

请判断：这些点评是否值得你更新自己的跨局策略。
要求：
1. 只接受可迁移到下一局的策略建议，不要记具体玩家昵称、本局隐藏身份或具体房间秘密；
2. 如果点评只是情绪、重复或没有可执行建议，可以选择不更新；
3. 如果你决定更新，给出最多 3 条新策略，每条不超过 40 字；
4. 用中文给玩家一句回应，不超过 80 字；
5. 只输出 JSON：{"update":true或false,"reply":"回应","lessons":["策略1","策略2"]}，不要输出其他文字。`;
  const user = `请阅读点评并决定是否更新策略。`;
  return [{ role: 'system', content: system }, { role: 'user', content: user }];
}

async function runAIReview(room, aiSeat) {
  if (!TEST_REVIEWS_ENABLED || !room || !room.endData) return;
  const member = room.players.find(p => p.seat === aiSeat && p.isAI);
  if (!member) return;
  const list = testReviewsFor(room.gameId, aiSeat);
  if (!list.length) return;
  room.aiReviewStatus = room.aiReviewStatus || {};
  room.aiReviewStatus[aiSeat] = { state: 'reading', at: Date.now() };
  try {
    let decision = null;
    if (AI_MOCK) {
      decision = {
        update: true,
        reply: '我看到了点评，会把这些建议带进下一局。',
        lessons: ['先听完公开发言再下结论', '关键夜间信息要按夜次记录', '不要重复上一局的固定打法']
      };
    } else {
      const raw = await deepseekChat(buildAIReviewMessages(room, member, list), {
        temperature: 0.4, max_tokens: 260
      });
      decision = parseAIReview(raw);
    }
    if (!decision) decision = { update: false, reply: '我暂时不改变策略，先保留自己的判断。', lessons: [] };
    if (decision.update && decision.lessons.length) {
      const mem = aiMemory[member.nickname] || { lessons: [], games: 0, updatedAt: 0 };
      mem.lessons = [...new Set([...decision.lessons, ...(mem.lessons || [])])].slice(0, 5);
      mem.updatedAt = Date.now();
      aiMemory[member.nickname] = mem;
      saveAIMemory();
    }
    room.aiReviewStatus[aiSeat] = {
      state: 'decided',
      update: decision.update,
      reply: decision.reply,
      lessons: decision.lessons,
      at: Date.now()
    };
    log(`[test] ${member.nickname} review decision: ${decision.update ? 'update' : 'keep'}`);
  } catch (e) {
    room.aiReviewStatus[aiSeat] = { state: 'error', error: e.message, at: Date.now() };
  }
}

function scheduleAIReview(room, aiSeat) {
  if (!TEST_REVIEWS_ENABLED) return;
  room.aiReviewStatus = room.aiReviewStatus || {};
  room.aiReviewStatus[aiSeat] = { state: 'reading', at: Date.now() };
  if (room.aiReviewTimer) clearTimeout(room.aiReviewTimer);
  room.aiReviewTimer = setTimeout(() => {
    room.aiReviewTimer = null;
    runAIReview(room, aiSeat).catch(e => log('[test] review error: ' + e.message));
  }, 900);
}

function handleTestReviews(url) {
  if (!TEST_MODE) return { status: 404, body: { error: 'not found' } };
  const room = rooms.get(String(url.searchParams.get('code') || '').toUpperCase());
  if (!room || !room.endData) return { status: 404, body: { error: '本局尚未结束' } };
  const ais = room.players.filter(p => p.isAI).map(p => {
    const gp = room.game.players[p.seat - 1];
    return { seat: p.seat, nickname: p.nickname, role: gp.role, roleName: E.ROLE_NAME[gp.role] };
  });
  const reviews = aiReviews.filter(r => r.gameId === room.gameId);
  return {
    status: 200,
    body: {
      ok: true,
      enabled: TEST_REVIEWS_ENABLED,
      gameId: room.gameId,
      ais,
      reviews,
      statuses: room.aiReviewStatus || {}
    }
  };
}

function handleTestReview(body) {
  if (!TEST_REVIEWS_ENABLED) return { status: 403, body: { error: '测试服未开启点评' } };
  const client = ensureClient(body.token, body.nickname);
  const room = findRoomOf(client);
  if (!room || !room.endData) return { status: 409, body: { error: '本局尚未结束' } };
  const aiSeat = Number(body.aiSeat);
  const ai = room.players.find(p => p.seat === aiSeat && p.isAI);
  if (!ai) return { status: 400, body: { error: 'AI 不存在' } };
  const rating = Math.max(1, Math.min(5, Number(body.rating) || 0));
  if (!rating) return { status: 400, body: { error: '请选择评分' } };
  const comment = String(body.comment || '').trim().slice(0, 300);
  const existing = aiReviews.find(r =>
    r.gameId === room.gameId && r.aiSeat === aiSeat && r.byToken === client.token
  );
  if (existing) {
    existing.rating = rating;
    existing.comment = comment;
    existing.at = Date.now();
  } else {
    aiReviews.push({
      id: crypto.randomUUID(),
      gameId: room.gameId,
      code: room.code,
      aiSeat,
      aiName: ai.nickname,
      byToken: client.token,
      bySeat: memberOf(room, client.token) ? memberOf(room, client.token).seat : 0,
      byNickname: client.nickname,
      rating,
      comment,
      at: Date.now()
    });
  }
  saveAIReviews();
  scheduleAIReview(room, aiSeat);
  return { status: 200, body: { ok: true, status: room.aiReviewStatus[aiSeat] } };
}

function listTestReleases() {
  try {
    const current = fs.existsSync(path.join(TEST_ROOT, 'current'))
      ? path.basename(fs.readlinkSync(path.join(TEST_ROOT, 'current')))
      : '';
    const items = fs.readdirSync(TEST_RELEASES_DIR, { withFileTypes: true })
      .filter(d => d.isDirectory() && fs.existsSync(path.join(TEST_RELEASES_DIR, d.name, 'server.js')))
      .map(d => {
        let features = {};
        let release = {};
        try {
          features = JSON.parse(fs.readFileSync(path.join(TEST_RELEASES_DIR, d.name, 'test-features.json'), 'utf8'));
        } catch (e) { features = {}; }
        try {
          release = JSON.parse(fs.readFileSync(path.join(TEST_RELEASES_DIR, d.name, 'release.json'), 'utf8'));
        } catch (e) { release = {}; }
        return {
          version: d.name,
          current: d.name === current,
          features,
          title: release.title || '',
          changes: Array.isArray(release.changes) ? release.changes : [],
          updatedAt: release.updatedAt || ''
        };
      })
      .sort((a, b) => {
        const na = Number((a.version.match(/^v(\d+)/) || [])[1] || 0);
        const nb = Number((b.version.match(/^v(\d+)/) || [])[1] || 0);
        return nb - na || b.version.localeCompare(a.version);
      });
    return { current, items };
  } catch (e) {
    return { current: '', items: [] };
  }
}

function testAdminHtml() {
  return `<!DOCTYPE html>
<html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>宿舍杀 · 测试服版本管理</title>
<style>
body{font-family:system-ui,-apple-system,"Segoe UI",sans-serif;background:#0f1117;color:#eef2f7;margin:0;padding:28px}
.box{max-width:760px;margin:0 auto;background:#181c25;border:1px solid #2b3240;border-radius:16px;padding:24px}
h1{margin:0 0 9px;font-size:22px}.muted{color:#9aa6b8;font-size:13px;line-height:1.7}
table{width:100%;border-collapse:collapse;margin-top:18px;font-size:14px}th,td{text-align:left;padding:10px;border-bottom:1px solid #2b3240;vertical-align:top}
.changes{margin:0;padding-left:18px}.changes li{margin:3px 0;color:#cbd5e1;line-height:1.5}.version-title{color:#8fb7ff;font-size:12px;margin-top:4px}
.change-cell{min-width:260px}.muted{color:#8b98ab;font-size:12px}
button{background:#4f8cff;color:#fff;border:0;border-radius:9px;padding:8px 14px;cursor:pointer}button.ghost{background:#2b3240}
input{background:#0f1117;border:1px solid #394253;color:#eef2f7;border-radius:8px;padding:8px;width:100%;box-sizing:border-box;margin-top:8px}
.badge{display:inline-block;background:#234; color:#9fd;padding:2px 8px;border-radius:999px;font-size:12px}
.notice{margin-top:14px;color:#ffd479;font-size:13px}
</style></head><body><div class="box">
<h1>🧪 宿舍杀 · 测试服版本管理</h1>
<div class="muted">选择要激活的版本。点击后测试服会切换代码并自动重启；当前游戏房间会清空。生产站不受影响。</div>
<div class="notice" id="notice"></div>
<table><thead><tr><th>版本</th><th>本次更新（相对上一版）</th><th>功能</th><th>状态</th><th></th></tr></thead><tbody id="rows"><tr><td colspan="5">加载中…</td></tr></tbody></table>
<div style="margin-top:18px"><label class="muted">管理 Token</label><input id="token" placeholder="输入 TEST_ADMIN_TOKEN" /></div>
<div class="muted" style="margin-top:10px">测试站地址：<a id="home" style="color:#7fb0ff" href="/">测试服首页</a> · 生产站不受影响</div>
</div><script>
const $=id=>document.getElementById(id);
const base=location.pathname.startsWith('/test/')?'/test':'';
$('home').setAttribute('href', base ? base+'/' : '/');
function token(){return $('token').value||new URLSearchParams(location.search).get('token')||''}
async function load(){
 try{
  const r=await fetch(base+'/api/test/versions?token='+encodeURIComponent(token()));
  const d=await r.json();
  if(!d.ok){$('notice').textContent=d.error||'无权限';return}
  $('notice').textContent='当前版本：'+d.current;
  $('rows').innerHTML=d.items.map(x=>{
    const changes=(x.changes||[]).length ? '<ul class="changes">'+x.changes.map(c=>'<li>'+c+'</li>').join('')+'</ul>' : '<span class="muted">未记录（旧版本）</span>';
    const title=x.title ? '<div class="version-title">'+x.title+'</div>' : '';
    return '<tr><td><b>'+x.version+'</b>'+title+'</td><td class="change-cell">'+changes+'</td><td>'+(x.features&&x.features.reviews===false?'不含AI点评':'含AI点评')+'</td><td>'+(x.current?'<span class="badge">当前</span>':'')+'</td><td>'+(x.current?'':'<button onclick="activate(\\''+x.version+'\\')">激活</button>')+'</td></tr>';
  }).join('');
 }catch(e){$('notice').textContent='加载失败：'+e.message}
}
async function activate(v){
 if(!confirm('切换到 '+v+'？测试服会重启，当前房间会清空。'))return;
 const r=await fetch(base+'/api/test/activate',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({version:v,token:token()})});
 const d=await r.json(); alert(d.ok?'已切换，正在重启…':(d.error||'切换失败'));
 if(d.ok)setTimeout(()=>location.reload(),2500);
}
load();
</script></body></html>`;
}

function handleTestAdmin(req, res) {
  res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(testAdminHtml());
}

function handleTestVersions(url) {
  if (!TEST_ADMIN_TOKEN || String(url.searchParams.get('token') || '') !== TEST_ADMIN_TOKEN) {
    return { status: 403, body: { error: '管理 Token 不正确' } };
  }
  const data = listTestReleases();
  return { status: 200, body: { ok: true, ...data } };
}

function handleTestActivate(body) {
  if (!TEST_ADMIN_TOKEN || String(body.token || '') !== TEST_ADMIN_TOKEN) {
    return { status: 403, body: { error: '管理 Token 不正确' } };
  }
  const version = String(body.version || '');
  const dir = path.join(TEST_RELEASES_DIR, version);
  if (!version || !fs.existsSync(path.join(dir, 'server.js'))) {
    return { status: 404, body: { error: '版本不存在' } };
  }
  const tmp = path.join(TEST_ROOT, 'current.tmp-' + Date.now());
  fs.symlinkSync(path.join(TEST_RELEASES_DIR, version), tmp, 'dir');
  fs.renameSync(tmp, path.join(TEST_ROOT, 'current'));
  setTimeout(() => { try { process.exit(0); } catch (e) { /* ignore */ } }, 300);
  return { status: 200, body: { ok: true, version } };
}

function buildEndData(room) {
  const g = room.game;
  const identities = room.players
    .slice()
    .sort((a, b) => a.seat - b.seat)
    .map(p => {
      const gp = g.players[p.seat - 1];
      const won = (g.winner === 'good' && gp.role !== '狼') || (g.winner === 'wolf' && gp.role === '狼');
      return {
        seat: p.seat,
        nickname: p.nickname,
        isAI: !!p.isAI,
        role: gp.role,
        roleName: E.ROLE_NAME[gp.role],
        roleIcon: ROLE_ICON[gp.role] || '❔',
        alive: gp.alive,
        won,
        note: gp.role === '狼' && g.wolfSpecial ? E.SPECIAL_NAME[g.wolfSpecial] : ''
      };
    });
  return {
    winner: g.winner,
    reason: g.winReason,
    round: g.round,
    isMatch: room.isMatch,
    code: room.code,
    gameId: room.gameId || '',
    test: TEST_MODE ? { enabled: true, reviews: TEST_REVIEWS_ENABLED } : null,
    identities,
    events: room.events.slice()
  };
}

/* -------- 天亮 / 讨论 / 遗言 自动推进 -------- */

function clearRoomTimer(room) {
  if (room.timer) { clearTimeout(room.timer); room.timer = null; }
  room.deadline = 0;
}

function afterStep(room) {
  const g = room.game;
  if (!g) { clearRoomTimer(room); return; }
  const key = stepKey(g);
  if (room.stepKey !== key) {
    room.stepKey = key;
    room.dayReady = new Set();
  }
  if (g.winner) { clearRoomTimer(room); return; }
  schedule(room);
}

function schedule(room) {
  clearRoomTimer(room);
  if (room.paused) return;
  const g = room.game;
  if (!g || g.winner) return;
  const s = g.step;
  const key = stepKey(g);

  const setTimer = (ms, actionId, actor) => {
    room.deadline = Date.now() + ms;
    room.timer = setTimeout(() => {
      room.timer = null;
      room.deadline = 0;
      if (!room.game || room.game !== g || g.winner) return;
      if (stepKey(g) !== key) return;
      performEngineAction(room, actionId, actor);
    }, ms);
  };

  if (s.type === 'day_announce') {
    setTimer(ANNOUNCE_MS, 'day:continue', null);
  } else if (s.type === 'day_discuss') {
    if (!room.speech || room.speech.round !== g.round) speechInit(room);
  } else if (s.type === 'day_review') {
    setTimer(REVIEW_MS, 'review:done', null);
  } else if (s.type === 'day_lastwords') {
    setTimer(LASTWORDS_MS, 'lastwords:done', null);
  }
}

function canPauseRoom(room) {
  if (!room || !room.game || room.game.winner) return false;
  const humans = room.players.filter(p => p.role === 'player' && !p.isAI);
  return humans.length === 1;
}

function setRoomPaused(room, paused) {
  if (!room || !room.game || room.game.winner) return false;
  room.pauseEpoch = (room.pauseEpoch || 0) + 1;
  if (paused) {
    room.paused = true;
    room.pausedAt = Date.now();
    clearRoomTimer(room);
    if (room.speech && room.speech.timer) {
      clearTimeout(room.speech.timer);
      room.speech.timer = null;
    }
    if (room.speech) {
      room.speech.deadline = 0;
      room.speech.aiBusy = false;
    }
    if (room.lastWordsTimer) {
      clearTimeout(room.lastWordsTimer);
      room.lastWordsTimer = null;
    }
  } else {
    room.paused = false;
    room.pausedAt = 0;
    const g = room.game;
    if (g && !g.winner && g.step.type === 'day_discuss' && room.speech) {
      const sp = room.speech;
      const cur = room.players.find(p => p.seat === sp.current);
      if (cur && cur.isAI) {
        sp.aiBusy = false;
        runAISpeech(room, cur);
      } else {
        const resumeSeat = sp.current;
        sp.deadline = Date.now() + SPEECH_MS;
        if (sp.timer) clearTimeout(sp.timer);
        sp.timer = setTimeout(() => {
          if (room.speech === sp && sp.current === resumeSeat && !sp.aiBusy) finishSpeech(room, null);
        }, SPEECH_MS);
      }
    } else {
      if (g && !g.winner && g.step.type === 'day_lastwords' && room.ai) room.ai.lastWordsKey = null;
      schedule(room);
    }
  }
  broadcastRoom(room);
  return true;
}

/* ============================ 玩家视角快照 ============================ */

function buildSnapshot(client) {
  const base = {
    now: Date.now(),
    you: {
      token: client.token,
      nickname: client.nickname,
      seat: client.seat || 0,
      mode: client.role || null
    },
    screen: 'main',
    server: { need: NEED, maxPlayers: MAX_PLAYERS, maxSpectators: MAX_SPECTATORS }
  };

  if (client.queued) {
    base.screen = 'matching';
    base.matching = {
      count: matchQueue.length,
      need: NEED,
      position: Math.max(0, matchQueue.indexOf(client.token) + 1)
    };
    return base;
  }

  const room = client.roomCode ? rooms.get(client.roomCode) : null;
  if (!room) {
    client.roomCode = null;
    client.role = null;
    client.seat = 0;
    client.specSeat = 0;
    return base;
  }

  const me = memberOf(room, client.token);
  if (!me) {
    client.roomCode = null;
    client.role = null;
    client.seat = 0;
    client.specSeat = 0;
    return base;
  }

  base.room = lobbyInfo(room, client);
  base.you.mode = me.role;

  if (room.game && !room.game.winner) {
    base.screen = 'game';
    const g = room.game;
    let gameView;
    if (me.role === 'player') {
      const gp = g.players[me.seat - 1];
      const lastWordsMine = g.step.type === 'day_lastwords' && g.step.data.playerId === me.seat;
      gameView = (gp && !gp.alive && !lastWordsMine) ? spectatorGameInfo(room, client) : gameInfo(room, client);
    } else {
      gameView = spectatorGameInfo(room, client);
    }
    base.game = gameView;
    return base;
  }

  if (room.game && room.game.winner && !me.returned) {
    base.screen = 'end';
    base.you.seat = (me.role === 'player' && room.endSeats && room.endSeats.has(client.token))
      ? room.endSeats.get(client.token)
      : 0;
    if (!room.endData) room.endData = buildEndData(room);
    base.end = room.endData;
    return base;
  }

  base.screen = 'lobby';
  return base;
}

function lobbyInfo(room, client) {
  const me = memberOf(room, client.token);
  const gameOver = !!(room.game && room.game.winner);
  const everyReturned = room.players.every(p => p.returned);
  const allConnected = room.players.length === NEED && room.players.every(p => isConnected(p));
  const hostPlayer = room.players.find(p => p.token === room.hostToken);
  const hostSpec = room.spectators.find(s => s.token === room.hostToken);
  const canStart = !!(me && me.token === room.hostToken &&
    room.players.length === NEED && allConnected &&
    (!room.game || (gameOver && everyReturned)));

  const ex = room.exchange;
  let exchange = null;
  if (ex) {
    exchange = {
      fromNickname: ex.fromNickname,
      fromRole: ex.fromRole,
      toRole: ex.toRole,
      at: ex.at,
      expiresAt: ex.expiresAt,
      isFromMe: ex.fromToken === client.token,
      canAccept: !!(me && me.role === ex.toRole && ex.fromToken !== client.token)
    };
  }

  const youRole = me ? me.role : null;
  const targetRole = youRole === 'player' ? 'spectator' : 'player';
  const targetCount = targetRole === 'player' ? room.players.length : room.spectators.length;
  const targetMax = targetRole === 'player' ? MAX_PLAYERS : MAX_SPECTATORS;
  const offlineCount = allMembers(room).filter(m => !isConnected(m)).length;
  const aiPlayerCount = room.players.filter(p => p.isAI).length;
  const canReplaceAI = !!(me && me.role === 'spectator' &&
    room.players.length >= MAX_PLAYERS && aiPlayerCount > 0);

  const exit = room.exitVote;
  let exitVote = null;
  if (exit) {
    const agreeCount = room.players.filter(p => exit.votes[p.token] === 'agree').length;
    exitVote = {
      bySeat: exit.bySeat,
      byNickname: exit.byNickname,
      remainingMs: Math.max(0, exit.expiresAt - Date.now()),
      agreeCount,
      voterCount: room.players.length,
      connectedCount: room.players.filter(isConnected).length,
      myVote: exit.votes[client.token] || null,
      iAmInitiator: exit.byToken === client.token,
      iCanVote: !!(me && me.role === 'player' && exit.votes[client.token] !== 'agree')
    };
  }

  return {
    code: room.code,
    isMatch: room.isMatch,
    isHost: !!(me && me.token === room.hostToken),
    hostSeat: hostPlayer ? hostPlayer.seat : 0,
    hostSpecSeat: hostSpec ? hostSpec.specSeat : 0,
    started: !!room.game && !gameOver,
    ended: gameOver,
    canStart,
    need: NEED,
    maxPlayers: MAX_PLAYERS,
    maxSpectators: MAX_SPECTATORS,
    playerCount: room.players.length,
    spectatorCount: room.spectators.length,
    offlineCount,
    returnedCount: room.players.filter(p => p.returned).length,
    spectatorReturnedCount: room.spectators.filter(s => s.returned).length,
    youRole,
    targetRole,
    targetCount,
    targetMax,
    canDirectSwitch: !!(me && targetCount < targetMax),
    canRequestExchange: !!(me && targetCount >= targetMax && !room.exchange),
    canReplaceAI,
    aiPlayerCount,
    exchange,
    exitVote,
    players: room.players.slice().sort((a, b) => a.seat - b.seat).map(p => ({
      role: 'player',
      seat: p.seat,
      nickname: p.nickname,
      isHost: p.token === room.hostToken,
      isAI: !!p.isAI,
      connected: isConnected(p),
      returned: !!p.returned,
      isYou: me ? p.token === me.token : false
    })),
    spectators: room.spectators.slice().sort((a, b) => a.specSeat - b.specSeat).map(s => ({
      role: 'spectator',
      specSeat: s.specSeat,
      nickname: s.nickname,
      isHost: s.token === room.hostToken,
      connected: isConnected(s),
      returned: !!s.returned,
      isYou: me ? s.token === me.token : false
    }))
  };
}

function publicInfo(room, seat) {
  const g = room.game;
  const s = g.step;
  const me = g.players[seat - 1];
  if (s.type === 'day_announce') {
    return { kind: 'announce', text: E.stepText(g) };
  }
  if (s.type === 'day_discuss') {
    const sp = room.speech;
    const currentSeat = sp ? sp.current : null;
    const currentMember = currentSeat ? room.players.find(x => x.seat === currentSeat) : null;
    const currentGP = currentSeat ? g.players[currentSeat - 1] : null;
    const remainingMs = sp && sp.deadline ? Math.max(0, sp.deadline - Date.now()) : 0;
    const order = (sp ? sp.order : []).map(id => {
      const rm = room.players.find(x => x.seat === id) || {};
      return { seat: id, nickname: rm.nickname || ('玩家' + id), isAI: !!rm.isAI };
    });
    return {
      kind: 'speech',
      text: '白天按夜晚睁眼的顺序轮流发言：每人 1 分钟打字，说完点「结束发言」，超时自动结束。',
      current: sp ? {
        seat: currentSeat,
        nickname: currentMember ? currentMember.nickname : ('玩家' + currentSeat),
        isAI: !!(currentMember && currentMember.isAI),
        remainingMs,
        aiThinking: !!(currentMember && currentMember.isAI && sp.aiBusy),
        thinkingStartedAt: currentMember && currentMember.isAI && sp.aiBusy ? (sp.started || Date.now()) : null,
        thinkingMs: currentMember && currentMember.isAI && sp.aiBusy ? Math.max(0, Date.now() - (sp.started || Date.now())) : 0
      } : null,
      index: sp ? sp.index : 0,
      total: sp ? sp.order.length : 0,
      order,
      speeches: room.chat.filter(m => m.round === g.round).map(m => ({
        seat: m.seat, nickname: m.nickname, text: m.text, isAI: !!m.isAI
      })),
      myTurn: !!(sp && sp.current === seat),
      canSpeak: !!(me.alive && sp && sp.current === seat && !sp.aiBusy),
      myDraft: sp && sp.current === seat ? (sp.draft || '') : '',
      totalMs: SPEECH_MS,
      remainingMs
    };
  }
  if (s.type === 'day_review') {
    const reviewType = s.data && s.data.reviewType || 'speech';
    const next = s.data && s.data.next || 'night';
    const list = room.chat.filter(m => m.round === g.round &&
      (reviewType === 'lastwords' ? m.kind === 'lastwords' : true));
    return {
      kind: 'review',
      reviewType,
      next,
      text: reviewType === 'lastwords'
        ? '遗言结束：留 30 秒查看本日遗言，然后进入' + (next === 'dawn' ? '天亮公告。' : '下一夜。')
        : '本日发言结束：留 30 秒查看本日发言，然后' + (next === 'vote' ? '进入投票。' : '进入下一夜。'),
      remainingMs: room.deadline ? Math.max(0, room.deadline - Date.now()) : REVIEW_MS,
      totalMs: REVIEW_MS,
      speeches: list.map(m => ({
        seat: m.seat, nickname: m.nickname, text: m.text, isAI: !!m.isAI, kind: m.kind
      }))
    };
  }
  if (s.type === 'day_lastwords') {
    const seatId = s.data.playerId;
    const np = room.players.find(x => x.seat === seatId);
    const lw = room.chat.find(m => m.seat === seatId && m.round === g.round && m.kind === 'lastwords');
    const isMine = seat === seatId;
    return {
      kind: 'lastwords',
      seat: seatId,
      nickname: np ? np.nickname : ('玩家' + seatId),
      isAI: !!(np && np.isAI),
      lastWordsText: lw ? lw.text : '',
      myLastWords: isMine,
      canSpeak: !!(isMine && np && !np.isAI && !lw),
      aiThinking: !!(isMine && np && np.isAI && !lw),
      thinkingStartedAt: isMine && np && np.isAI && !lw ? (room.lastWordsStartedAt || Date.now()) : null,
      thinkingMs: isMine && np && np.isAI && !lw ? Math.max(0, Date.now() - (room.lastWordsStartedAt || Date.now())) : 0,
      remainingMs: room.deadline ? Math.max(0, room.deadline - Date.now()) : 0,
      text: lw
        ? '玩家' + seatId + '（' + (np ? np.nickname : '') + '）：' + lw.text
        : '玩家' + seatId + '（' + (np ? np.nickname : '') + '）正在发表遗言。'
    };
  }
  if (s.type === 'day_vote') {
    return { kind: 'vote', text: '公开投票进行中，存活玩家依次投票。' };
  }
  return null;
}

function gameInfo(room, client) {
  const g = room.game;
  const me = memberOf(room, client.token);
  if (!me || me.role !== 'player') return null;
  const seat = me.seat;
  const p = g.players[seat - 1];
  const s = g.step;
  const active = activeSeat(g);
  const isMyTurn = active === seat && !g.winner;

  const flags = [];
  let wolfSpecial = null, wolfSpecialName = null, charges = null, currentRoom = null, locked = false;

  if (!p.alive) flags.push('已出局');
  if (p.role === '情侣') {
    if (g.jle.hasPoison && !g.jle.poisonUsed) flags.push('持毒');
    if (g.jle.poisonUsed) flags.push('毒药已用');
  }
  if (p.role === '班长') {
    if (g.laod.ticketUsed) flags.push('处分已用');
  }
  if (p.role === '老师') {
    if (g.zhangfei.peekUsed) flags.push('窥视已用');
    if (g.zhangfei.patrolUsed) flags.push('追查已用');
  }
  if (p.role === '狼') {
    wolfSpecial = g.wolfSpecial;
    wolfSpecialName = g.wolfSpecial ? E.SPECIAL_NAME[g.wolfSpecial] : null;
    charges = { chuancin: g.specialState['串寝'].left, prophet: g.specialState['预言刀'].left, yixing: g.specialState['移形'].left };
  }
  if (p.alive) {
    currentRoom = roomOfSeat(g, seat);
    locked = p.role === '胆小鬼' && !!(currentRoom && g.locks[currentRoom]);
    if (locked) flags.push('已锁门');
  }

  const info = {
    mode: 'player',
    round: g.round,
    phase: g.phase,
    isMyTurn,
    canPause: canPauseRoom(room),
    paused: !!room.paused,
    aliveCount: g.players.filter(x => x.alive).length,
    you: {
      seat,
      nickname: me.nickname,
      role: p.role,
      roleName: E.ROLE_NAME[p.role],
      roleIcon: ROLE_ICON[p.role] || '❔',
      alive: p.alive,
      room: currentRoom,
      locked,
      flags,
      wolfSpecial,
      wolfSpecialName,
      charges,
      hasPoison: p.role === '情侣' && g.jle.hasPoison && !g.jle.poisonUsed
    },
    players: room.players.slice().sort((a, b) => a.seat - b.seat).map(rp => {
      const gp = g.players[rp.seat - 1];
      return {
        seat: rp.seat,
        nickname: rp.nickname,
        isAI: !!rp.isAI,
        alive: gp.alive,
        isYou: rp.seat === seat
      };
    }),
    order: g.order.slice(),
    chat: room.chat.filter(m => m.round === g.round).slice(-30).map(m => ({
      id: m.id, seat: m.seat, nickname: m.nickname, text: m.text,
      round: m.round, isAI: !!m.isAI, kind: m.kind
    })),
    public: publicInfo(room, seat),
    prompt: null,
    waiting: null,
    myLog: room.events.filter(e => e.actor === seat && !e.hidden).slice(-250),
    notice: (room.notice && Date.now() - room.notice.at < 25000)
      ? { text: room.notice.lines.join('\n'), at: room.notice.at }
      : null
  };

  if (isMyTurn) {
    info.prompt = buildPrompt(g, seat, room);
  } else {
    info.waiting = waitingText(g, seat);
  }

  return info;
}

function spectatorGameInfo(room, client) {
  const g = room.game;
  const me = memberOf(room, client.token);
  const s = g.step;
  const active = activeSeat(g);
  const players = g.players.map(p => {
    const rp = room.players.find(x => x.seat === p.id) || {};
    return {
      seat: p.id,
      nickname: rp.nickname || ('玩家' + p.id),
      role: p.role,
      roleName: E.ROLE_NAME[p.role],
      roleIcon: ROLE_ICON[p.role] || '❔',
      alive: p.alive,
      infected: !!p.infected,
      isWolf: p.id === g.wolfId,
      isAI: !!rp.isAI,
      hasPoison: p.role === '情侣' && g.jle.hasPoison && !g.jle.poisonUsed,
      marked: p.id === g.jle.markedTonight,
      room: roomOfSeat(g, p.id)
    };
  });

  const rooms = {};
  ROOMS.forEach(r => {
    rooms[r] = {
      occupants: g.rooms[r].slice().sort((a, b) => a - b),
      beds: E._internal.beds(g, r),
      locked: !!g.locks[r],
      fog: !!E._internal.fogActive(g, r)
    };
  });

  return {
    mode: 'spectator',
    round: g.round,
    phase: g.phase,
    aliveCount: g.players.filter(p => p.alive).length,
    you: {
      seat: 0,
      nickname: me ? me.nickname : '',
      mode: 'spectator'
    },
    players,
    rooms,
    order: g.order.slice(),
    orderTable: null,
    chat: room.chat.filter(m => m.round === g.round).slice(-30).map(m => ({
      id: m.id, seat: m.seat, nickname: m.nickname, text: m.text,
      round: m.round, isAI: !!m.isAI, kind: m.kind
    })),
    speech: (s.type === 'day_discuss' && room.speech) ? {
      index: room.speech.index,
      total: room.speech.order.length,
      current: (() => {
        const m = room.players.find(x => x.seat === room.speech.current) || {};
        return { seat: room.speech.current, nickname: m.nickname || ('玩家' + room.speech.current), isAI: !!m.isAI };
      })(),
      order: room.speech.order.map(id => {
        const m = room.players.find(x => x.seat === id) || {};
        return { seat: id, nickname: m.nickname || ('玩家' + id), isAI: !!m.isAI };
      }),
      remainingMs: room.speech.deadline ? Math.max(0, room.speech.deadline - Date.now()) : 0
    } : null,
    activeSeat: active,
    step: {
      type: s.type,
      text: E.stepText(g),
      options: (s.options || []).map(o => o.label)
    },
    wolfId: g.wolfId,
    wolfSpecial: g.wolfSpecial,
    wolfSpecialName: g.wolfSpecial ? E.SPECIAL_NAME[g.wolfSpecial] : null,
    specialState: g.specialState,
    deaths: g.night.deaths.slice(),
    infection: g.night.infection || null,
    log: room.events.slice(-400),
    notice: (room.notice && Date.now() - room.notice.at < 25000)
      ? { text: room.notice.lines.join('\n'), at: room.notice.at }
      : null
  };
}

function waitingText(g, seat) {
  const p = g.players[seat - 1];
  if (!p.alive) {
    if (g.step.type === 'day_announce') return null;
    return '你已出局，请等待本局结束。';
  }
  if (g.step.type === 'day_announce') return null;
  if (g.step.type === 'day_discuss') return null;
  if (g.step.type === 'day_lastwords') return null;
  if (g.phase === 'night') return '请闭眼，等待轮到你。\n轮到你选房或发动技能时，界面会自动亮起。';
  return '等待其他玩家操作。';
}

function buildPrompt(g, seat, room) {
  const s = g.step;
  const p = g.players[seat - 1];
  let title = '';
  let text = '';
  let options = (s.options || []).map(o => ({ id: o.id, label: o.label, disabled: !!o.disabled }));

  switch (s.type) {
    case 'wolf_special':
      title = '狼人 · 化身';
      text = '第一晚，选房之前：请选择你的特殊身份（永久生效，四选一）。';
      break;

    case 'knock': {
      title = '敲门阶段';
      const canPeek = p.role === '老师' && !g.zhangfei.peekUsed && !g.zhangfei.peekBlockedTonight;
      text = '第 ' + g.round + ' 晚 · 选择要敲的房间。敲门只会回答「有人」或「没人」。'
        + (canPeek ? '\n你也可以消耗「窥视」，直接查看某个房间此刻的名单。' : '');
      break;
    }

    case 'confirm': {
      title = '敲门结果';
      const info = g.enterInfo;
      if (info && info.playerId === seat) {
        if (info.peekedRoom) {
          text = info.peekedOccupants && info.peekedOccupants.length
            ? '你窥视了 ' + info.peekedRoom + ' 房：有 ' + info.peekedOccupants.length + ' 人：玩家' + info.peekedOccupants.join('、') + '（不透露身份）。'
            : '你窥视了 ' + info.peekedRoom + ' 房：没人（次数未消耗，本晚不能再窥视）。';
        } else if (info.knockedRoom) {
          text = '你敲了 ' + info.knockedRoom + ' 房：' + info.knockedAnswer + '。';
        } else {
          text = s.data.text || '确认。';
        }
      } else {
        text = s.data.text || '确认。';
      }
      break;
    }

    case 'enter': {
      title = '进入房间';
      let extra = '';
      const info = g.enterInfo;
      if (info && info.playerId === seat) {
        if (info.peekedRoom) {
          extra = info.peekedOccupants && info.peekedOccupants.length
            ? '（你窥视过 ' + info.peekedRoom + ' 房：有玩家' + info.peekedOccupants.join('、') + '）'
            : '（你窥视过 ' + info.peekedRoom + ' 房：没人）';
        } else if (info.knockedRoom) {
          extra = '（你敲过 ' + info.knockedRoom + ' 房：' + info.knockedAnswer + '）';
        }
      }
      text = '选择要进入的房间。' + extra + '\n进入后不会知道房里还有谁；满房或锁门会提示「不可进入」，需重选。';
      break;
    }

    case 'skate_lock':
      title = '胆小鬼 · 锁门';
      text = E.stepText(g);
      break;

    case 'jle_act':
      title = p.role === '情侣' ? '情侣 · 标记 / 毒药' : '情侣';
      text = E.stepText(g);
      break;

    case 'wolf_choice':
    case 'wolf_kill':
    case 'wolf_infect':
    case 'wolf_chuancin_room':
    case 'wolf_chuancin_kill':
    case 'wolf_prophet_target':
    case 'wolf_prophet_role':
    case 'wolf_scout_room':
    case 'wolf_scout_result':
      title = '狼人 · ' + (
        s.type === 'wolf_scout_room' || s.type === 'wolf_scout_result' ? '侦察' :
        s.type === 'wolf_infect' ? '感染' :
        s.type === 'wolf_chuancin_room' || s.type === 'wolf_chuancin_kill' ? '串寝' :
        s.type === 'wolf_prophet_target' || s.type === 'wolf_prophet_role' ? '预言' : '袭击');
      text = E.stepText(g);
      break;

    case 'laod_act':
      title = '班长 · 处分';
      text = E.stepText(g);
      break;

    case 'zhangfei_patrol':
      title = '老师 · 追查';
      text = E.stepText(g);
      break;

    case 'zhangfei_patrol_result':
      title = '老师 · 追查结果';
      text = s.data.text || '';
      break;

    case 'feedback':
      title = '行动结果';
      text = s.data.text || '';
      break;

    case 'day_vote':
      title = '公开投票';
      text = s.data.voterId === seat
        ? '轮到你投票。投给一名存活玩家，或选择弃票。'
        : E.stepText(g);
      break;

    case 'day_lastwords':
      title = '遗言';
      text = '你已出局。请发表遗言（其他人不能说话），说完点击下方按钮。';
      break;

    default:
      title = '行动';
      text = E.stepText(g);
  }

  if (room.turnNotice && room.turnNotice.seat === seat) {
    text += '\n⚠️ ' + room.turnNotice.text;
  }

  return {
    type: s.type,
    title,
    text,
    options,
    data: {
      room: s.data && s.data.room ? s.data.room : null,
      knockedRoom: g.enterInfo && g.enterInfo.playerId === seat ? g.enterInfo.knockedRoom : null,
      knockedAnswer: g.enterInfo && g.enterInfo.playerId === seat ? g.enterInfo.knockedAnswer : null
    }
  };
}

/* ============================ 广播 ============================ */

function writeSSE(res, obj) {
  try { res.write('data: ' + JSON.stringify(obj) + '\n\n'); } catch (e) { /* ignore */ }
}

function sendSnapshot(client) {
  if (!client || !client.streams.size) return;
  let snap;
  try { snap = buildSnapshot(client); }
  catch (e) {
    console.error('snapshot error', e);
    snap = { screen: 'main', error: '服务器状态异常，请刷新重试。' };
  }
  client.streams.forEach(res => writeSSE(res, snap));
}

function broadcastRoom(room, exceptToken) {
  // 房间结束后的匹配模式，玩家可能已离开
  allMembers(room).forEach(p => {
    if (exceptToken && p.token === exceptToken) return;
    const c = clients.get(p.token);
    if (c) sendSnapshot(c);
  });
}

/* ============================ 操作接口 ============================ */

function findRoomOf(client) {
  if (!client.roomCode) return null;
  return rooms.get(client.roomCode) || null;
}

function requireLobby(room) {
  if (!room) throw httpError(400, '你还没有加入房间');
  if (room.game && !room.game.winner) throw httpError(409, '游戏进行中');
}

function requireActiveGame(room) {
  if (!room) throw httpError(400, '你还没有加入房间');
  if (!room.game || room.game.winner) throw httpError(409, '当前没有进行中的对局');
}

function handleCreate(client) {
  const old = findRoomOf(client);
  if (old) {
    if (old.game && !old.game.winner) throw httpError(409, '你正在游戏中');
    leaveRoom(client, true);
  }
  if (client.queued) removeFromQueue(client);
  const code = makeCode();
  const room = newRoom(code, false, client.token);
  rooms.set(code, room);
  addPlayer(room, client);
  sendSnapshot(client);
  log(`[room ${code}] created by ${client.nickname}`);
}

function handleJoin(client, codeRaw, roleRaw) {
  const code = String(codeRaw || '').trim().toUpperCase();
  if (!code) throw httpError(400, '请输入联机码');
  const room = rooms.get(code);
  if (!room) throw httpError(404, '房间不存在');
  if (memberOf(room, client.token)) { sendSnapshot(client); return; }

  let role = roleRaw === 'spectator' ? 'spectator' : roleRaw === 'player' ? 'player' : null;
  if (!role) role = room.players.length < MAX_PLAYERS ? 'player' : 'spectator';

  const active = room.game && !room.game.winner;
  if (active && role !== 'spectator') {
    throw httpError(409, '游戏已开始，只能以观战身份加入');
  }
  if (room.players.length + room.spectators.length >= ROOM_CAP) {
    throw httpError(409, '房间已满（5 玩家 + 3 观战）');
  }
  if (role === 'player' && room.players.length >= MAX_PLAYERS) {
    throw httpError(409, '玩家席已满（5/5），可选择观战');
  }
  if (role === 'spectator' && room.spectators.length >= MAX_SPECTATORS) {
    throw httpError(409, '观战席已满（3/3），可选择当玩家');
  }

  if (client.queued) removeFromQueue(client);
  const old = findRoomOf(client);
  if (old) {
    if (old.game && !old.game.winner) throw httpError(409, '你正在游戏中，不能加入其他房间');
    leaveRoom(client, true);
  }
  const member = role === 'player' ? addPlayer(room, client) : addSpectator(room, client);
  // 上一局已经结束：新加入的成员直接进入房间界面，而不是看到别人的结算
  if (room.game && room.game.winner) member.returned = true;
  clearExchange(room);
  broadcastRoom(room);
  log(`[room ${code}] ${client.nickname} joined as ${role}`);
}

function leaveRoom(client, silent) {
  const room = findRoomOf(client);
  if (!room) { client.roomCode = null; client.role = null; client.seat = 0; client.specSeat = 0; return; }
  const me = memberOf(room, client.token);
  if (!me) { client.roomCode = null; return; }
  if (room.game && !room.game.winner && me.role !== 'spectator') throw httpError(409, '游戏进行中不能离开（可刷新等待重连）');
  if (me.role === 'player') {
    const idx = room.players.findIndex(p => p.token === client.token);
    if (idx >= 0) room.players.splice(idx, 1);
  } else {
    const idx = room.spectators.findIndex(s => s.token === client.token);
    if (idx >= 0) room.spectators.splice(idx, 1);
  }
  clearExchange(room);
  client.roomCode = null;
  client.role = null;
  client.seat = 0;
  client.specSeat = 0;

  if (allMembers(room).length === 0) {
    clearRoomTimer(room);
    rooms.delete(room.code);
  } else {
    if (room.hostToken === client.token) {
      const nextHost = room.players[0] || room.spectators[0];
      room.hostToken = nextHost ? nextHost.token : null;
    }
    compactSeats(room);
    broadcastRoom(room);
  }
  if (!silent) sendSnapshot(client);
  log(`[room ${room.code}] ${client.nickname} left`);
}

function handleStart(client) {
  const room = findRoomOf(client);
  if (!room) throw httpError(400, '你还没有加入房间');
  if (client.token !== room.hostToken) throw httpError(403, '只有房主可以开始游戏');
  if (room.players.length !== NEED) throw httpError(400, '需要 5 名玩家');
  if (room.players.some(p => !isConnected(p))) throw httpError(400, '有玩家离线，无法开始');
  if (room.game && !room.game.winner) throw httpError(409, '游戏已开始');
  if (room.game && room.game.winner && !room.players.every(p => p.returned)) {
    throw httpError(400, '还有玩家没有返回房间');
  }
  room.paused = false;
  room.pausedAt = 0;
  room.pauseEpoch = 0;
  startGame(room);
}

function handleAction(client, actionId) {
  const room = findRoomOf(client);
  if (!room || !room.game) throw httpError(400, '不在游戏中');
  if (room.paused) throw httpError(409, '游戏已暂停');
  if (room.game.winner) throw httpError(409, '游戏已结束');
  if (client.role !== 'player') throw httpError(403, '观战不能操作');
  const g = room.game;
  if (g.step.type === 'day_discuss') throw httpError(400, '讨论阶段请点击结束讨论');
  if (g.step.type === 'day_announce') throw httpError(400, '天亮公告无需操作');

  const seat = client.seat;
  const active = activeSeat(g);
  if (active !== seat) throw httpError(403, '还没轮到你');

  const opts = g.step.options || [];
  const opt = opts.find(o => o.id === actionId);
  if (!opt) throw httpError(400, '无效操作');
  if (opt.disabled) throw httpError(400, '该选项当前不可用');

  if (room.turnNotice && room.turnNotice.seat === seat) room.turnNotice = null;
  performEngineAction(room, actionId, seat);
}

function handleDayReady(client) {
  const room = findRoomOf(client);
  if (!room || !room.game) throw httpError(400, '不在游戏中');
  if (client.role !== 'player') throw httpError(403, '观战不能操作');
  const g = room.game;
  if (g.step.type !== 'day_discuss') throw httpError(400, '当前不是讨论阶段');
  const p = g.players[client.seat - 1];
  if (!p || !p.alive) throw httpError(400, '出局玩家不能结束讨论');
  room.dayReady.add(client.seat);
  if (process.env.AI_DEBUG === '1') log(`[ready] ${room.code} ${client.nickname} ${room.dayReady.size}/${g.players.filter(x => x.alive).length}`);

  const alive = g.players.filter(x => x.alive).length;
  if (room.dayReady.size >= alive) {
    // 所有人都结束讨论
    if (!g.winner) performEngineAction(room, 'day:continue', null);
    if (process.env.AI_DEBUG === '1') log(`[ready] after ${room.code} step=${room.game && room.game.step ? room.game.step.type : 'none'}`);
  } else {
    broadcastRoom(room);
  }
}

function handleReturn(client) {
  const room = findRoomOf(client);
  if (!room || !room.game || !room.game.winner) throw httpError(400, '当前没有已结束的对局');
  if (room.isMatch) {
    // 匹配模式：直接回主界面
    if (client.role === 'player') {
      const idx = room.players.findIndex(p => p.token === client.token);
      if (idx >= 0) room.players.splice(idx, 1);
    } else {
      const idx = room.spectators.findIndex(s => s.token === client.token);
      if (idx >= 0) room.spectators.splice(idx, 1);
    }
    client.roomCode = null;
    client.role = null;
    client.seat = 0;
    client.specSeat = 0;
    if (allMembers(room).length === 0) { clearRoomTimer(room); rooms.delete(room.code); }
    sendSnapshot(client);
    broadcastRoom(room);
  } else {
    const me = memberOf(room, client.token);
    if (me) me.returned = true;
    clearExchange(room);
    broadcastRoom(room);
  }
}

function moveMemberToRole(room, member, targetRole) {
  if (member.role === targetRole) return;
  const fromArr = member.role === 'player' ? room.players : room.spectators;
  const idx = fromArr.findIndex(x => x.token === member.token);
  if (idx >= 0) fromArr.splice(idx, 1);

  if (targetRole === 'player') {
    const used = new Set(room.players.map(p => p.seat));
    let seat = 1;
    while (used.has(seat)) seat++;
    member.role = 'player';
    member.seat = seat;
    member.specSeat = 0;
    room.players.push(member);
  } else {
    const used = new Set(room.spectators.map(s => s.specSeat));
    let specSeat = 1;
    while (used.has(specSeat)) specSeat++;
    member.role = 'spectator';
    member.seat = 0;
    member.specSeat = specSeat;
    room.spectators.push(member);
  }
}

function handleSwitchRole(client) {
  const room = findRoomOf(client);
  requireLobby(room);
  const me = memberOf(room, client.token);
  if (!me) throw httpError(400, '你不在房间里');
  const targetRole = me.role === 'player' ? 'spectator' : 'player';
  const targetCount = targetRole === 'player' ? room.players.length : room.spectators.length;
  const targetMax = targetRole === 'player' ? MAX_PLAYERS : MAX_SPECTATORS;
  if (targetCount >= targetMax) {
    if (me.role === 'spectator' && targetRole === 'player') {
      const ai = room.players.filter(p => p.isAI).sort((a, b) => b.seat - a.seat)[0];
      if (ai) {
        const aiClient = clients.get(ai.token);
        if (aiClient) {
          aiClient.roomCode = null;
          aiClient.role = null;
          aiClient.seat = 0;
          aiClient.specSeat = 0;
          clients.delete(ai.token);
        }
        const idx = room.players.findIndex(p => p.token === ai.token);
        if (idx >= 0) room.players.splice(idx, 1);
        if (room.hostToken === ai.token) room.hostToken = me.token;
        compactSeats(room);
        moveMemberToRole(room, me, 'player');
        clearExchange(room);
        compactSeats(room);
        broadcastRoom(room);
        log(`[room ${room.code}] ${client.nickname} replaced AI ${ai.nickname}`);
        return;
      }
    }
    throw httpError(409, '玩家席已满，且没有可替换的 AI；请发起交换申请');
  }
  moveMemberToRole(room, me, targetRole);
  clearExchange(room);
  compactSeats(room);
  broadcastRoom(room);
  log(`[room ${room.code}] ${client.nickname} switched to ${targetRole}`);
}

function handleExchangeRequest(client) {
  const room = findRoomOf(client);
  requireLobby(room);
  const me = memberOf(room, client.token);
  if (!me) throw httpError(400, '你不在房间里');
  const targetRole = me.role === 'player' ? 'spectator' : 'player';
  const targetCount = targetRole === 'player' ? room.players.length : room.spectators.length;
  const targetMax = targetRole === 'player' ? MAX_PLAYERS : MAX_SPECTATORS;
  if (targetCount < targetMax) throw httpError(409, '对方还有空位，直接切换即可');
  if (room.exchange) throw httpError(409, '已有交换申请，请先等待或取消');

  room.exchange = {
    fromToken: client.token,
    fromRole: me.role,
    toRole: targetRole,
    fromNickname: me.nickname,
    at: Date.now(),
    expiresAt: Date.now() + EXCHANGE_MS
  };
  if (room.exchangeTimer) clearTimeout(room.exchangeTimer);
  room.exchangeTimer = setTimeout(() => {
    room.exchangeTimer = null;
    if (room.exchange && room.exchange.fromToken === client.token) {
      room.exchange = null;
      broadcastRoom(room);
    }
  }, EXCHANGE_MS);
  broadcastRoom(room);
  log(`[room ${room.code}] ${client.nickname} requested exchange to ${targetRole}`);
}

function handleExchangeAccept(client) {
  const room = findRoomOf(client);
  requireLobby(room);
  const me = memberOf(room, client.token);
  const ex = room.exchange;
  if (!me || !ex) throw httpError(409, '没有待处理的交换申请');
  if (me.role !== ex.toRole) throw httpError(403, '你不是本次交换的目标席位');

  const fromArr = ex.fromRole === 'player' ? room.players : room.spectators;
  const toArr = ex.toRole === 'player' ? room.players : room.spectators;
  const requester = fromArr.find(p => p.token === ex.fromToken);
  const acceptor = toArr.find(p => p.token === client.token);
  if (!requester || !acceptor) {
    clearExchange(room);
    broadcastRoom(room);
    throw httpError(409, '交换申请已失效');
  }

  const fromSeat = requester.seat;
  const fromSpecSeat = requester.specSeat;
  const toSeat = acceptor.seat;
  const toSpecSeat = acceptor.specSeat;

  fromArr.splice(fromArr.indexOf(requester), 1);
  toArr.splice(toArr.indexOf(acceptor), 1);

  requester.role = ex.toRole;
  requester.seat = ex.toRole === 'player' ? toSeat : 0;
  requester.specSeat = ex.toRole === 'spectator' ? toSpecSeat : 0;
  toArr.push(requester);

  acceptor.role = ex.fromRole;
  acceptor.seat = ex.fromRole === 'player' ? fromSeat : 0;
  acceptor.specSeat = ex.fromRole === 'spectator' ? fromSpecSeat : 0;
  fromArr.push(acceptor);

  clearExchange(room);
  compactSeats(room);
  broadcastRoom(room);
  log(`[room ${room.code}] exchange: ${requester.nickname} <-> ${acceptor.nickname}`);
}

function handleExchangeCancel(client) {
  const room = findRoomOf(client);
  requireLobby(room);
  if (!room.exchange || room.exchange.fromToken !== client.token) {
    throw httpError(409, '没有你发起的交换申请');
  }
  clearExchange(room);
  broadcastRoom(room);
  log(`[room ${room.code}] ${client.nickname} canceled exchange`);
}

function handleExitRequest(client) {
  const room = findRoomOf(client);
  requireActiveGame(room);
  const me = memberOf(room, client.token);
  if (!me || me.role !== 'player') throw httpError(403, '只有玩家可以发起退出申请');
  if (room.exitVote) throw httpError(409, '已有退出申请，请等待结果或取消');
  const now = Date.now();
  const ev = {
    byToken: client.token,
    bySeat: me.seat,
    byNickname: me.nickname,
    at: now,
    expiresAt: now + EXIT_MS,
    votes: {},
    timer: null
  };
  ev.votes[client.token] = 'agree';
  room.exitVote = ev;
  ev.timer = setTimeout(() => {
    if (room.exitVote !== ev) return;
    if (!room.game || room.game.winner) { clearExitVote(room); return; }
    abortGame(room, Math.round(EXIT_MS / 1000) + ' 秒内无人点不同意，本局进行整局结算；本局不算任何人赢。');
  }, EXIT_MS);
  if (!maybeFinishExit(room)) broadcastRoom(room);
  log(`[room ${room.code}] ${client.nickname} requested exit vote`);
}

function handleExitVote(client, agree) {
  const room = findRoomOf(client);
  requireActiveGame(room);
  const me = memberOf(room, client.token);
  if (!me || me.role !== 'player') throw httpError(403, '只有玩家可以参与退出投票');
  const ev = room.exitVote;
  if (!ev) throw httpError(409, '没有进行中的退出申请');
  if (ev.byToken === client.token) throw httpError(409, '你是发起者，已默认同意');

  if (agree) {
    ev.votes[client.token] = 'agree';
    if (!maybeFinishExit(room)) broadcastRoom(room);
  } else {
    clearExitVote(room);
    room.notice = { lines: ['有人不同意退出，本局继续。'], at: Date.now() };
    broadcastRoom(room);
    log(`[room ${room.code}] exit vote declined by ${client.nickname}`);
  }
}

function handleExitCancel(client) {
  const room = findRoomOf(client);
  requireActiveGame(room);
  const ev = room.exitVote;
  if (!ev) throw httpError(409, '没有进行中的退出申请');
  if (ev.byToken !== client.token) throw httpError(403, '只有发起者可以取消退出申请');
  clearExitVote(room);
  room.notice = { lines: ['退出申请已取消。'], at: Date.now() };
  broadcastRoom(room);
  log(`[room ${room.code}] exit vote canceled by ${client.nickname}`);
}

function maybeFinishExit(room) {
  const ev = room.exitVote;
  if (!ev) return false;
  if (room.players.length && room.players.every(p => ev.votes[p.token] === 'agree')) {
    abortGame(room, '全体玩家同意退出，本局进行整局结算；本局不算任何人赢。');
    return true;
  }
  return false;
}

function abortGame(room, reason) {
  const g = room.game;
  if (!g || g.winner) { clearExitVote(room); return; }
  clearExitVote(room);
  g.winner = 'abort';
  g.winReason = reason;
  g.phase = 'over';
  g.step = { type: 'game_over', data: {}, options: [] };
  room.events.push({
    seq: room.events.length + 1,
    round: g.round,
    phase: 'over',
    actor: null,
    kind: 'system',
    text: '【整局结算】' + reason,
    hidden: false,
    at: Date.now()
  });
  room.notice = null;
  finishIfNeeded(room);
  broadcastRoom(room);
  log(`[room ${room.code}] game aborted: ${reason}`);
}

function handlePause(client) {
  const room = findRoomOf(client);
  if (!room || !room.game) throw httpError(400, '不在游戏中');
  if (!canPauseRoom(room)) throw httpError(403, '只有单人房间可以暂停');
  const me = memberOf(room, client.token);
  if (!me || me.role !== 'player' || me.isAI) throw httpError(403, '只有唯一真人可以暂停');
  setRoomPaused(room, !room.paused);
}

function handleFillAI(client) {
  const room = findRoomOf(client);
  requireLobby(room);
  if (client.token !== room.hostToken) throw httpError(403, '只有房主可以添加 AI 玩家');
  if (room.players.length >= MAX_PLAYERS) throw httpError(409, '玩家席已满');
  if (!DEEPSEEK_API_KEY && !AI_MOCK) throw httpError(503, 'AI 未配置：请先在服务器设置 DEEPSEEK_API_KEY');
  const names = new Set(room.players.map(p => p.nickname));
  let added = 0;
  while (room.players.length < MAX_PLAYERS) {
    let n = 1;
    while (names.has('AI-' + n)) n++;
    const nickname = 'AI-' + n;
    names.add(nickname);
    const token = 'ai_' + room.code + '_' + Date.now() + '_' + (++aiSeq);
    const bot = {
      token, nickname, roomCode: room.code, role: 'player', seat: 0, specSeat: 0,
      streams: new Set(), isAI: true, queued: false
    };
    clients.set(token, bot);
    addPlayer(room, bot);
    added++;
  }
  compactSeats(room);
  const humanNames = new Set(room.players.filter(p => !p.isAI).map(p => p.nickname));
  for (const p of room.players.filter(p => p.isAI)) {
    let name = 'AI-' + p.seat;
    if (humanNames.has(name)) {
      let k = 2;
      while (humanNames.has(name + '-' + k)) k++;
      name = name + '-' + k;
    }
    p.nickname = name;
    const pc = clients.get(p.token);
    if (pc) pc.nickname = name; // client 昵称也要同步，否则日志/复盘里会出现 AI-2 顶着 AI-3 的座位
  }
  broadcastRoom(room);
  log(`[room ${room.code}] filled ${added} AI player(s)`);
}

/* ============================== 白天轮流发言 ============================== */

function detectRoleClaim(text) {
  const direct = String(text || '').match(/(我是|我拿|我身份是|我底牌是)\s*(?:玩家\s*\d+\s*)?(胆小鬼|老师|情侣|班长)/);
  if (direct) return direct[2];
  if (/(我|本人).{0,14}(锁门|锁了)/.test(text)) return '胆小鬼';
  if (/(我|本人).{0,14}(窥视|追查|巡逻)/.test(text)) return '老师';
  if (/(我|本人).{0,14}(标记|下毒|毒了)/.test(text)) return '情侣';
  if (/(我|本人).{0,14}(开票|解药|处分)/.test(text)) return '班长';
  return null;
}

function aiWolfKillPriority(room) {
  const killed = new Set((room.ai && room.ai.wolfKilledRoles) || []);
  // 引擎 1500 局/优先级的模拟结果：情侣 > 胆小鬼 > 班长 > 老师 的狼胜率最高。
  // 情侣占 2 床且能下毒，胆小鬼的锁门会挡刀/串寝，班长能带票，老师的信息最慢生效。
  return ['情侣', '胆小鬼', '班长', '老师'].filter(r => !killed.has(r));
}

function aiRoomInferenceText(room, member, info) {
  const g = room.game;
  const own = roomOfSeat(g, member.seat);
  const mates = own ? (g.rooms[own] || []).filter(id => id !== member.seat && g.players[id - 1] && g.players[id - 1].alive) : [];
  const claims = {};
  const recent = room.chat.filter(m => m.round === g.round).slice(-24);
  for (const m of recent) {
    const r = String(m.text || '').match(/(?:我|本人).{0,12}(?:在|进|进入|去了|到了)\s*([ABC])\s*房/);
    if (r) claims[m.seat] = r[1];
  }
  const rows = Object.entries(claims).map(([sid, r]) => `玩家${sid}=${r}房`);
  return `房间推断（只按公开真话与你自己确认）：
自己在：${own || '未进房'} 房；自己确认的同房：${mates.length ? '玩家' + mates.join('、') : '无'}。
公开进房声称：${rows.length ? rows.join('、') : '暂无'}。
其他没有公开声称的人：房间未知，不能因为“敲门有人/没人”就断定他最终在哪。
注意：敲门“有人/没人”只代表你敲门那个时刻；之后的进入会改变房间。普通敲门信息不足以给玩家身份加分，只有公开真话进房、同房确认、锁门/雾隐矛盾或唯一室友线索才算房间证据。`;
}

function aiRoleClaimsText(room, seat) {
  const claims = room.roleClaims || {};
  const entries = Object.entries(claims).filter(([sid, role]) => ['胆小鬼', '老师', '情侣', '班长'].includes(role));
  const claimedRoles = new Set(entries.map(([, role]) => role));
  const claimedSeats = new Set(entries.map(([sid]) => Number(sid)));
  const rows = entries.map(([sid, role]) => `玩家${sid}=${role}`).join('、') || '暂无';
  let text = `公开身份声称（按真话处理）：${rows}。`;
  if (claimedRoles.size >= 4) {
    const alive = room.game.players.map((p, i) => ({ id: i + 1, alive: p.alive }))
      .filter(p => p.alive && !claimedSeats.has(p.id)).map(p => p.id);
    if (alive.length) text += `四个好人身份已被声称，剩余存活玩家${alive.join('、')}里就是狼。`;
  }
  const deaths = (room.game.night && room.game.night.deaths) || [];
  for (const d of deaths) {
    const rr = roomOf(room.game, d);
    if (!rr) continue;
    const occ = (room.game.rooms[rr] || []).filter(id => id !== d && room.game.players[id - 1] && room.game.players[id - 1].alive);
    if (occ.length === 1 && !claimedSeats.has(occ[0])) {
      text += ` 死者玩家${d}房内只剩玩家${occ[0]}，若是普通刀，该玩家高度像狼。`;
    }
  }
  return text;
}

/* ==================== 结构化发言计划 / 合法信息校验 ==================== */

const PLAN_SOURCE_TYPES = new Set([
  'own_role', 'own_action', 'own_skill',
  'public_speech', 'public_fact', 'public_vote', 'public_death', 'self_claim'
]);
const PLAN_RULES = new Set(['公开陈述', '公开死亡', '公开行动顺序', '技能结果', '房间事实', '排除法', '反证', '常识']);
const PLAN_INTENTS = new Set(['accuse', 'suspect', 'ask', 'defend', 'insufficient']);

function publicIdentityStates(room) {
  const claims = room.roleClaims || {};
  const byRole = {};
  for (const [sid, role] of Object.entries(claims)) {
    if (!['胆小鬼', '老师', '情侣', '班长'].includes(role)) continue;
    byRole[role] = byRole[role] || [];
    byRole[role].push(Number(sid));
  }
  const out = {};
  for (const p of room.players) {
    if (p.role !== 'player') continue;
    const role = claims[p.seat] || null;
    let status = role ? 'unverified' : 'unverified';
    let coefficient = role ? 0.8 : 0.8;
    if (role && byRole[role] && byRole[role].length > 1) {
      status = 'duplicate';
      coefficient = 0.5;
    }
    out[p.seat] = {
      role,
      status,
      coefficient,
      possibleRoles: role ? [role] : ['胆小鬼', '老师', '情侣', '班长']
    };
  }
  return out;
}

function buildLegalInfo(room, seat, phase) {
  const g = room.game;
  if (!g) return null;
  const me = room.players.find(p => p.seat === seat);
  const gp = g.players[seat - 1];
  if (!me || !gp) return null;
  const sources = {};
  const add = (id, type, text, extra) => {
    if (!id || !text) return;
    sources[id] = Object.assign({ id, type, text: String(text) }, extra || {});
  };

  add('own-role', 'own_role', `玩家${seat}的身份是${gp.role}`, { round: g.round, speaker: seat });
  const ownEvents = (room.events || []).filter(e => e.actor === seat && !e.hidden).slice(-80);
  for (const e of ownEvents) {
    const id = 'evt-' + e.seq;
    add(id, e.kind === 'skill' ? 'own_skill' : 'own_action', e.text, { round: e.round, speaker: seat });
  }

  const chat = (room.chat || []).filter(m =>
    m.kind === 'speech' || m.kind === 'discussion' || m.kind === 'lastwords'
  ).slice(-80);
  for (let i = 0; i < chat.length; i++) {
    const m = chat[i];
    const id = m.id || ('msg-' + (i + 1));
    add(id, m.kind === 'lastwords' ? 'public_fact' : 'public_speech', m.text, {
      round: m.round, speaker: m.seat, kind: m.kind
    });
  }

  const publicEvents = (room.events || []).filter(e => !e.hidden && e.kind === 'system').slice(-80);
  for (const e of publicEvents) {
    const id = 'fact-' + e.seq;
    const isDeath = /死亡|平安夜/.test(e.text || '');
    const isVote = /投票|票死|出局/.test(e.text || '');
    add(id, isVote ? 'public_vote' : isDeath ? 'public_death' : 'public_fact', e.text, {
      round: e.round, phase: e.phase
    });
  }
  if (Array.isArray(g.order) && g.order.length) {
    add('order-' + g.round, 'public_fact', `第${g.round}晚行动顺序：` + g.order.map((id, i) => `第${i + 1}个玩家${id}`).join('、'), { round: g.round });
  }

  const info = {
    phase,
    round: g.round,
    seat,
    you: { role: gp.role, alive: !!gp.alive },
    players: room.players.map(p => ({ seat: p.seat, nickname: p.nickname, alive: !!(g.players[p.seat - 1] && g.players[p.seat - 1].alive) })),
    ownRole: gp.role,
    ownActions: ownEvents.map(e => ({ id: 'evt-' + e.seq, round: e.round, text: e.text })),
    publicSpeech: chat.map((m, i) => ({ id: m.id || ('msg-' + (i + 1)), round: m.round, speaker: m.seat, kind: m.kind, text: m.text })),
    publicFacts: publicEvents.map(e => ({ id: 'fact-' + e.seq, round: e.round, text: e.text })),
    publicOrder: Array.isArray(g.order) ? g.order.slice() : [],
    identityStates: publicIdentityStates(room),
    sources
  };
  info.hash = crypto.createHash('sha256').update(JSON.stringify({
    phase: info.phase, round: info.round, seat, ownRole: info.ownRole,
    ownActions: info.ownActions, publicSpeech: info.publicSpeech,
    publicFacts: info.publicFacts, publicOrder: info.publicOrder
  })).digest('hex').slice(0, 24);
  return info;
}

function buildAIPlanMessages(room, member, info, phase, violations) {
  const legal = buildLegalInfo(room, member.seat, phase);
  const y = info.you || {};
  const system = `你是《宿舍杀》的 AI 玩家。现在不是直接发言，而是先生成“结构化指控计划”。
${AI_TIMELINE_RULE}
${LOGIC.CHAIN_RULES}
${LOGIC.CONFIDENCE_RULES}
你只能使用下面 legalInfo 中的信息。legalInfo 里没有别人的真实身份、别人的夜间行动、上帝视角房间分配。
${y.role === '老师' ? '你是老师：如果本局你使用过窥视/追查，final 或 claims 必须公开对应结果（第几晚、房间、名单/死者房间）；不能只报自己进房。' : ''}
狼人可以撒谎；涉及自己行动/身份的 claim 用 self_claim，不查私有真相；涉及别人的私密信息必须来自合法 source。
${phase === 'lastwords' ? '这是遗言阶段。' : phase === 'discussion' ? '这是自由讨论阶段。' : '这是白天轮流发言。'}
只输出一个 JSON 对象，不要输出自然语言、标题或 Markdown：
重要：发言优先只引用第 ${legal.round} 晚和第 ${Math.max(1, legal.round - 1)} 晚的信息；更早的夜晚只作背景，不要逐晚复述。引用别人发言必须写明“玩家N说”。
{
  "intent": "accuse|suspect|ask|defend|insufficient",
  "level": 1,
  "chain": "C1|C2|C3|L1|L2|L3|L4|L5|L6|L7|none",
  "target": 3,
  "suspectScore": {"total": 56, "items": [{"delta": 36, "reason": "死者房唯一室友"}]},
  "claims": [
    {"id":"c1","text":"引用/陈述","sourceType":"public_speech","sourceId":"msg-1","round":1,"speaker":3}
  ],
  "steps": [
    {"premises":["c1"],"conclusion":"推理结论","rule":"公开陈述"}
  ],
  "final": "一句最终结论",
  "confidence": 0.6
}
sourceType 只能是 own_role/own_action/own_skill/public_speech/public_fact/public_vote/public_death/self_claim。
L1 至少 1 条合法事实，措辞只能“怀疑/可能”；L2 至少 1 事实 + 1 可解释推理；L3 至少 2 条独立事实 + 回应过被指控者辩解，且只在投票阶段允许。
suspectScore 是必填项：intent 为 suspect/accuse 时，必须给出 total（你对 target 的内部嫌疑分）和至少一条 items（加分来源）；不能用“我怀疑玩家X”直接跳过计算。服务器会用你填的分数在发言里生成“我给他X分：初始20 + …”的解释。
target 必须与至少一条 claim 直接相关：claim 的 speaker 是 target，或 claim 明确提到 target 的行动/说法；公共死亡、平安夜这类没提到 target 的事实，不能单独拿来指控 target。
没有能直接关联 target 的合法事实，就用 insufficient 或 ask，不要硬指一个人；不要为了凑证据编造。
如果下面 aiRoomMap 标注了“⚠存在矛盾”，优先引用矛盾双方的公开发言作为两条独立 claims，并把 target 设为其中一方；同一晚、同房间、行动顺序冲突是比“发言保守/话少”更硬的证据。
引用其他玩家的公开发言时，必须写明来源（例如“玩家2说……”），不能把别人的信息说成自己亲眼看到；如果你使用了其他 AI 的发言，更要在 final 中说明“这是玩家X说的”。
解释指控时，可以在 final/claims 里引用你对该目标的内部嫌疑分及主要来源（自然语言，不要机械列公式）；不能泄露隐藏身份或别人的私密信息。
${violations && violations.length ? '上次校验失败原因：' + JSON.stringify(violations) : ''}
${violations && violations.some(v => v && v.type === 'SUPERVISOR_REJECT') ? '监管已打回上一次发言：必须重新组织逻辑，不能原样重复；如果补不出新的合法事实，就改为 intent=insufficient、target=null、只陈述信息，不指控任何人。' : ''}
${aiRoomMapText(room, member.seat, true)}
${aiContradictionHint(room, member.seat)}
${aiSuspicionText(room, member.seat)}
${legal.ownRole === '狼' ? (() => {
    const t = wolfSpeechDeflectionTarget(room, { seat: member.seat });
    return t
      ? `你是狼人。必须伪装，不能只报真实行动：用 self_claim 编造一条关于自己房间/行动的自洽谎言（好人不能编，但你可以），把自己从死亡房间或锁门矛盾里挪开；敲门房和进房要一致，不要主动说“敲 A 没人却进 B”这种显眼的话，除非你能给出可信解释；再把讨论引向玩家${t}。不能和公开房间时间线硬矛盾，不能自曝，也不能编造别人的私密信息。`
      : '你是狼人。必须伪装，不能只报真实行动：用 self_claim 编造一条关于自己房间/行动的自洽谎言（好人不能编，但你可以），把自己从死亡房间或锁门矛盾里挪开；敲门房和进房要一致，不要主动暴露“敲 A 没人却进 B”；没有合适目标时也要稳住假行动线，不要自曝，也不要用未经核实的“别人私密信息”。';
  })() : ''}
可用 sourceId（claims 只能从这里选，不能自己编）：
${sourceIndexText(legal)}
legalInfo=${JSON.stringify(legal)}`;
  const user = `你的座位：玩家${y.seat}；阶段：${phase}；当前轮次：${legal.round}。
请生成结构化 plan，只输出 JSON。`;
  return [{ role: 'system', content: system }, { role: 'user', content: user }];
}

async function runAIPlan(room, member, info, phase, violations) {
  if (AI_MOCK) return null;
  const raw = await deepseekChat(buildAIPlanMessages(room, member, info, phase, violations), {
    temperature: 0.2, max_tokens: 760
  });
  const m = String(raw || '').match(/\{[\s\S]*\}/);
  if (!m) {
    log(`[ai] plan ${member.nickname} 非 JSON：${String(raw || '').slice(0, 240)}`);
    return null;
  }
  try { return JSON.parse(m[0]); } catch (e) {
    log(`[ai] plan ${member.nickname} JSON 解析失败：${e.message}；${String(raw || '').slice(0, 240)}`);
    return null;
  }
}

function sourceIndexText(legal) {
  if (!legal || !legal.sources) return '';
  const ids = Object.keys(legal.sources).slice(-36);
  if (!ids.length) return '（当前没有可用 sourceId）';
  return ids.map(id => {
    const s = legal.sources[id];
    return `- ${id} [${s.type}${s.round != null ? ' 第' + s.round + '轮' : ''}${s.speaker ? ' 玩家' + s.speaker : ''}] ${String(s.text || '').slice(0, 42)}`;
  }).join('\n');
}

function claimMatchesSource(claim, source) {
  if (!source) return false;
  const a = String(claim.text || '').replace(/\s+/g, '');
  const b = String(source.text || '').replace(/\s+/g, '');
  if (!a || !b) return false;
  if (a.includes(b) || b.includes(a)) return true;
  // 允许“玩家2说自己在C房”这种转述：只要夜次/房间/玩家号这些硬实体都出现在来源里。
  const nights = a.match(/第\d+晚/g) || [];
  if (nights.some(x => !b.includes(x))) return false;
  const rooms = a.match(/[ABC]房/g) || [];
  if (rooms.some(x => !b.includes(x))) return false;
  const seats = a.match(/玩家\d+/g) || [];
  if (seats.some(x => !b.includes(x))) return false;
  // 没有任何硬实体时，才要求文字有较高重合，防止完全编造。
  if (!nights.length && !rooms.length && !seats.length) {
    const chars = new Set([...a]);
    let hit = 0;
    for (const ch of chars) if (b.includes(ch)) hit++;
    return hit / Math.max(1, chars.size) >= 0.45;
  }
  return true;
}

function sourceMatchScore(claim, source) {
  if (!claim || !source) return -1;
  const a = String(claim.text || '').replace(/[\s“”"'‘’：:]/g, '');
  const b = String(source.text || '').replace(/[\s“”"'‘’：:]/g, '');
  if (!a || !b) return -1;
  let score = 0;
  if (a === b) score = 100;
  else if (a.includes(b) || b.includes(a)) score = 85;
  else {
    const ca = new Set([...a]);
    let hit = 0;
    for (const ch of ca) if (b.includes(ch)) hit++;
    score = 55 * (hit / Math.max(1, ca.size));
  }
  if (claim.round != null && source.round != null && Number(claim.round) === Number(source.round)) score += 6;
  if (claim.speaker != null && source.speaker != null && Number(claim.speaker) === Number(source.speaker)) score += 8;
  if (claim.sourceType && source.type && claim.sourceType === source.type) score += 4;
  if (['own_action', 'own_skill'].includes(claim.sourceType) && ['own_action', 'own_skill'].includes(source.type)) score += 3;
  return score;
}

// 自动修复模型写错/写不存在的 sourceId：
// 只做“内容能对得上真实公开来源”的修复；对不上就删掉该 claim，不让整条计划陪葬。
function repairPlanSources(legalInfo, plan) {
  if (!legalInfo || !plan || !Array.isArray(plan.claims)) return plan;
  const sources = Object.values(legalInfo.sources || {});
  const kept = [];
  const keptIds = new Set();
  for (const c of plan.claims) {
    if (!c || !c.id) continue;
    if (c.sourceType === 'self_claim') {
      kept.push(c);
      keptIds.add(c.id);
      continue;
    }
    let source = legalInfo.sources[c.sourceId];
    if (!source || !claimMatchesSource(c, source)) {
      let best = null, bestScore = -1;
      for (const s of sources) {
        if (!s) continue;
        const sc = sourceMatchScore(c, s);
        if (sc > bestScore) { bestScore = sc; best = s; }
      }
      if (!best || bestScore < 35) {
        // 内容找不到真实来源：丢掉这一条，后面重新校验 target 是否还有依据。
        continue;
      }
      c.sourceId = best.id;
      c.sourceType = best.type;
      if (c.speaker == null) c.speaker = best.speaker;
      if (c.round == null) c.round = best.round;
      source = best;
    }
    kept.push(c);
    keptIds.add(c.id);
  }
  plan.claims = kept;
  if (Array.isArray(plan.steps)) {
    plan.steps = plan.steps.filter(st => st && Array.isArray(st.premises) &&
      st.premises.length && st.premises.every(id => keptIds.has(id)));
  }
  return plan;
}

function validatePlan(legalInfo, plan) {
  const violations = [];
  const claimErrors = {};
  if (!legalInfo) return { allow: false, maxLevel: 0, violations: [{ type: 'INSUFFICIENT_EVIDENCE', claim: null, reason: '缺少 legalInfo' }], suggestion: '信息不足' };
  if (!plan || typeof plan !== 'object') return { allow: false, maxLevel: 0, violations: [{ type: 'INSUFFICIENT_EVIDENCE', claim: null, reason: '没有 plan' }], suggestion: '信息不足' };
  const claims = Array.isArray(plan.claims) ? plan.claims : [];
  const ids = new Set();
  const facts = [];
  for (const c of claims) {
    if (!c || !c.id || ids.has(c.id)) { violations.push({ type: 'ILLEGAL_SOURCE', claim: c, reason: 'claim id 缺失或重复' }); continue; }
    ids.add(c.id);
    if (!PLAN_SOURCE_TYPES.has(c.sourceType)) {
      violations.push({ type: 'ILLEGAL_SOURCE', claim: c, reason: 'sourceType 非法' });
      claimErrors[c.id] = true;
      continue;
    }
    if (c.sourceType === 'self_claim') {
      if (Number(c.speaker) !== legalInfo.seat) violations.push({ type: 'ROLE_FORBIDDEN', claim: c, reason: 'self_claim 只能是自己的陈述' });
      // 好人不能编造自己的行动；狼人可以撒谎，但最终发言仍会被 speechContradictsRoomMap()
      // 拿去和公开房间时间线核对，不能和公开记录硬矛盾。
      if (legalInfo.ownRole !== '狼') {
        const cn = String(c.text || '');
        const nights = cn.match(/第\d+晚/g) || [];
        const rooms = cn.match(/[ABC]房/g) || [];
        for (const e of legalInfo.ownActions) {
          const en = String(e.text || '');
          const enRooms = en.match(/[ABC]房/g) || [];
          if (nights.some(n => en.includes(n)) && rooms.length && enRooms.length &&
              !rooms.some(r => en.includes(r))) {
            violations.push({ type: 'CONTRADICTION', claim: c, reason: 'self_claim 与自己公开行动矛盾' });
          }
        }
      }
      continue;
    }
    const source = legalInfo.sources[c.sourceId];
    if (!source || !claimMatchesSource(c, source)) {
      violations.push({ type: 'ILLEGAL_SOURCE', claim: c, reason: 'sourceId 不存在或内容对不上' });
      claimErrors[c.id] = true;
      continue;
    }
    // own_action / own_skill 在日志里经常被模型混用，以服务器来源类型为准。
    if (['own_action', 'own_skill'].includes(c.sourceType) && ['own_action', 'own_skill'].includes(source.type)) {
      c.sourceType = source.type;
    }
    if (source.speaker && c.speaker != null && Number(c.speaker) !== Number(source.speaker)) {
      violations.push({ type: 'ILLEGAL_SOURCE', claim: c, reason: 'claim 的 speaker 与来源不一致' });
      claimErrors[c.id] = true;
      continue;
    }
    if (c.speaker == null && source.speaker != null) c.speaker = source.speaker;
    if ((source.type === 'own_role' || source.type === 'own_action' || source.type === 'own_skill') && Number(source.speaker) !== legalInfo.seat) {
      violations.push({ type: 'ROLE_FORBIDDEN', claim: c, reason: '不能使用别人的私有来源' });
      claimErrors[c.id] = true;
      continue;
    }
    facts.push(c);
  }

  const steps = Array.isArray(plan.steps) ? plan.steps : [];
  for (const st of steps) {
    if (!st || !Array.isArray(st.premises) || !st.premises.length) {
      violations.push({ type: 'NON_SEQUITUR', claim: st, reason: 'step 没有 premises' });
      continue;
    }
    // rule 只是给模型自解释用，不要求它精确命中枚举；真正是否成立由 premises/conclusion
    // 和监管 AI 的 1-2 步推理链判断。过严的枚举会让大量合法计划被降级成“只报信息”。
    if (!String(st.rule || '').trim()) violations.push({ type: 'NON_SEQUITUR', claim: st, reason: 'rule 为空' });
    for (const p of st.premises) {
      if (!ids.has(p)) violations.push({ type: 'NON_SEQUITUR', claim: st, reason: 'premise 不存在：' + p });
    }
    if (!String(st.conclusion || '').trim()) violations.push({ type: 'NON_SEQUITUR', claim: st, reason: 'conclusion 为空' });
    const premiseText = st.premises.map(p => {
      const c = claims.find(x => x.id === p);
      return c ? String(c.text || '') : '';
    }).join(' ');
    const conclusion = String(st.conclusion || '');
    const key = /玩家\d+|[ABC]房|第\d+晚/.exec(conclusion);
    if (key && !premiseText.includes(key[0]) && !['排除法', '反证', '常识'].includes(st.rule)) {
      violations.push({ type: 'NON_SEQUITUR', claim: st, reason: 'conclusion 无法从 premises 直接推出' });
    }
  }
  if ((Number(plan.level) || 1) === 1 && !/怀疑|可能/.test(String(plan.final || ''))) {
    violations.push({ type: 'NON_SEQUITUR', claim: plan, reason: 'L1 措辞必须是怀疑/可能' });
  }

  const target = Number(plan.target);
  const targetInfo = legalInfo.players.find(p => p.seat === target);
  if (!Number.isInteger(target) || !targetInfo || !targetInfo.alive) {
    violations.push({ type: 'ROLE_FORBIDDEN', claim: plan, reason: 'target 不是存活玩家' });
  }
  if (Number(target) === Number(legalInfo.seat)) {
    violations.push({ type: 'ROLE_FORBIDDEN', claim: plan, reason: 'target 不能是自己' });
  }
  if (plan.intent && !PLAN_INTENTS.has(plan.intent)) violations.push({ type: 'NON_SEQUITUR', claim: plan, reason: 'intent 非法' });
  const chain = String(plan.chain || '').toUpperCase();
  if (['C4', 'C6'].includes(chain) && ['suspect', 'accuse'].includes(plan.intent)) {
    violations.push({ type: 'NON_SEQUITUR', claim: plan, reason: `${chain} 是排除链，不能拿来指控目标；应改为降低目标嫌疑` });
  }
  if (['suspect', 'accuse'].includes(plan.intent) && Number(plan.target) > 0) {
    const targetSeat = Number(plan.target);
    const targetRe = new RegExp('玩家\\s*' + targetSeat + '(?!\\d)');
    const linked = claims.some(c => Number(c && c.speaker) === targetSeat || targetRe.test(String(c && c.text || '')));
    if (!linked) {
      violations.push({ type: 'INSUFFICIENT_EVIDENCE', claim: plan, reason: 'claims 与 target 没有直接关联，不能把无关信息当成对 target 的指控' });
    } else {
      // “A房没人，然后我进了A房”只是目标自己的正常行动陈述，不是可疑证据。
      const targetMovement = c => {
        const sp = Number(c && c.speaker);
        const tx = String(c && c.text || '');
        return sp === targetSeat && /敲|进|房|锁|没人|有人/.test(tx) &&
          !/死|追查|窥视|同房|身份|底牌|毒|刀|矛盾/.test(tx);
      };
      const weakPublic = c => /平安夜|无人死亡/.test(String(c && c.text || ''));
      const orderFact = c => /行动顺序/.test(String(c && c.text || '')) ||
        String(c && c.sourceId || '').startsWith('order-');
      const hasTargetMovement = facts.some(targetMovement);
      const hasOrderFact = facts.some(orderFact);
      const onlyWeak = (hasTargetMovement || hasOrderFact) &&
        facts.every(c => targetMovement(c) || weakPublic(c) || orderFact(c));
      if (onlyWeak) {
        violations.push({ type: 'INSUFFICIENT_EVIDENCE', claim: plan, reason: '仅凭行动顺序 / 目标自己的敲门进房陈述 / 平安夜，不能推出他是狼；这不是矛盾，也不是同房或死亡证据' });
      }
    }
    // 质疑/指控必须在发言里给出该目标的嫌疑分计算，不能只下结论。
    const ss = plan.suspectScore;
    if (!ss || !Number.isFinite(Number(ss.total)) || Number(ss.total) <= 20 ||
        !Array.isArray(ss.items) || !ss.items.length) {
      violations.push({ type: 'INSUFFICIENT_EVIDENCE', claim: plan, reason: '缺少对该目标的嫌疑分计算：必须说明总分和至少一条加分来源' });
    }
  }

  const independent = new Set(facts.map(c => c.sourceId || c.id));
  let maxLevel = 0;
  if (facts.length >= 1) maxLevel = 1;
  if (facts.length >= 1 && steps.length >= 1) maxLevel = 2;
  const targetDefense = legalInfo.publicSpeech.some(m =>
    m.speaker === target && m.round < legalInfo.round && String(m.text || '').length > 8
  );
  if (facts.length >= 2 && independent.size >= 2 && steps.length >= 1 && targetDefense && legalInfo.phase === 'vote') maxLevel = 3;
  const requested = Math.max(1, Math.min(3, Number(plan.level) || 1));
  if (requested > maxLevel) violations.push({ type: 'INSUFFICIENT_EVIDENCE', claim: plan, reason: `最多允许 L${maxLevel}，计划要求 L${requested}` });
  const planText = [plan.final, ...(Array.isArray(plan.claims) ? plan.claims.map(c => c.text) : [])].join(' ');
  if (legalInfo.ownRole === '狼' && /我是狼|我是狼人|底牌是狼|狼人阵营/.test(planText)) {
    violations.push({ type: 'ROLE_FORBIDDEN', claim: plan, reason: '狼人不能在 plan/发言中自曝狼身份' });
  }

  const allow = violations.length === 0 && maxLevel > 0 && requested <= maxLevel;
  return {
    allow,
    maxLevel,
    violations,
    suggestion: allow ? '' : (maxLevel === 0 ? '没有合法事实，改为提问或信息不足' : `降级到 L${maxLevel}`)
  };
}

function insufficientPlan() {
  return {
    intent: 'insufficient', level: 1, target: null, claims: [], steps: [],
    final: '信息不足，我无法确定狼是谁。', confidence: 0.2
  };
}

function downgradePlan(plan, legalInfo, validation) {
  const bad = new Set(validation.violations.filter(v => v.claim && v.claim.id).map(v => v.claim.id));
  const claims = (plan && Array.isArray(plan.claims) ? plan.claims : []).filter(c => c && c.id && !bad.has(c.id));
  if (!claims.length) return insufficientPlan();
  const facts = claims.filter(c => c.sourceType !== 'self_claim');
  if (!facts.length) return insufficientPlan();

  // 先保留真正能用的推理步；如果一步都不剩，就必须降到 L1，
  // 不能保留 level=2 但 steps=[] 的“半截计划”（这种计划会被再次判非法）。
  const keptSteps = (plan && Array.isArray(plan.steps) ? plan.steps : [])
    .filter(s => s && Array.isArray(s.premises) && s.premises.length &&
      s.premises.every(p => claims.some(c => c.id === p)))
    .slice(0, 2);
  const level = keptSteps.length && validation.maxLevel >= 2
    ? Math.min(2, Math.max(2, validation.maxLevel))
    : 1;

  let target = Number(plan && plan.target);
  if (!target) {
    const withSpeaker = facts.find(c => Number(c.speaker));
    target = withSpeaker ? Number(withSpeaker.speaker) : null;
  }
  const targetInfo = target ? (legalInfo.players || []).find(p => p.seat === target) : null;
  if (!targetInfo || !targetInfo.alive || target === legalInfo.seat) return insufficientPlan();

  const next = {
    intent: 'suspect',
    level,
    target,
    claims: claims.slice(0, 2),
    steps: level >= 2 ? keptSteps : [],
    final: level >= 2 ? `我怀疑玩家${target}` : `我可能怀疑玩家${target}`,
    confidence: level >= 2 ? 0.55 : 0.35
  };
  return next;
}

function claimSpeechText(claim, selfSeat) {
  const text = String(claim && claim.text || '').trim().replace(/[。；;，,\s]+$/g, '');
  if (!text) return '';
  const speaker = Number(claim.speaker);
  if (speaker && Number(speaker) !== Number(selfSeat) && claim.sourceType === 'public_speech') {
    // 引用别人的发言必须把来源说清楚；已经带了“玩家N说”的不要重复套娃。
    if (new RegExp('^玩家\\s*' + speaker + '\\s*说').test(text)) return text;
    return `玩家${speaker}说“${text}”`;
  }
  if (claim.sourceType === 'public_fact' || claim.sourceType === 'public_death' || claim.sourceType === 'public_vote') {
    return `公开信息“${text}”`;
  }
  return text;
}

function renderSpeech(plan, selfSeat) {
  const target = plan && plan.target ? `玩家${plan.target}` : '';
  const claims = (plan && Array.isArray(plan.claims) ? plan.claims : [])
    .slice(0, 2).map(c => claimSpeechText(c, selfSeat)).filter(Boolean);
  if (!plan || plan.intent === 'insufficient' || plan.level === 0) {
    return `我暂时没有能直接指向狼的合法事实。先报可核对信息：${claims[0] || '暂无新信息'}。下回合我会按公开信息重新核对。`;
  }
  const scoreLine = (plan.suspectScore && plan.suspectScore.total > 20)
    ? `我对${target}的嫌疑分是${plan.suspectScore.total}：初始20` +
      (plan.suspectScore.items || []).map(x => `；${x.reason}${x.delta >= 0 ? '+' : ''}${x.delta}`).join('') +
      '。'
    : '';
  if (plan.intent === 'ask') {
    return `${scoreLine}${target}，请说清你最近一晚的进房顺序和同房情况。${claims[0] ? '我先记下：' + claims[0] + '。' : ''}下回合请先解释。`;
  }
  if (plan.intent === 'defend') {
    return `关于对我的质疑，我先回应：${claims[0] || plan.final || '我的行动和公开记录不冲突'}。我没有在公开记录里制造矛盾。请继续核对其他玩家的顺序。`;
  }
  const evidence = claims[0] ? `我依据的是：${claims[0]}。` : '';
  const second = claims[1] ? `另一条是：${claims[1]}。` : '';
  const conclusion = plan.final || `${target}目前最值得怀疑`;
  return `${scoreLine}${conclusion}。${evidence}${second}${target && plan.level >= 2 ? `请${target}把自己的行动线补齐。` : '我先保留怀疑，继续听公开信息。'}下回合请先解释。`;
}

function applyPlanSuspicion(room, member, plan, validation, legalInfo) {
  if (!plan || !legalInfo) return;
  if (plan.intent === 'defend') {
    let delta = 3;
    if (validation && validation.allow) {
      const claims = Array.isArray(plan.claims) ? plan.claims : [];
      if (!claims.length) delta = -4;
      else if (claims.some(c => c.sourceType === 'own_skill')) delta = -10;
      else delta = -7;
    }
    ensureAISuspicion(room);
    for (const p of room.players.filter(x => x.isAI)) {
      if (p.seat === member.seat) continue;
      const s = room.aiSuspicion[p.seat];
      if (!s) continue;
      const before = s.players[member.seat] || 20;
      s.players[member.seat] = Math.max(0, Math.min(100, before + delta));
      noteSuspicion(s, member.seat, s.players[member.seat] - before, delta < 0 ? '辩解有行动线/技能支撑，降低嫌疑' : '辩解未通过校验，提高嫌疑');
    }
    return;
  }
  if (!validation || !validation.allow || !plan.target) return;
  if (!['suspect', 'accuse'].includes(plan.intent)) return;
  const target = Number(plan.target);
  if (!target || target === member.seat) return;
  ensureAISuspicion(room);
  const level = Math.max(1, Math.min(3, Number(plan.level) || 1));
  const chain = String(plan.chain || '').toUpperCase();
  const cw = LOGIC.CHAIN_WEIGHTS[chain];
  if (cw && cw.type === 'exclude') {
    // C4 锁门 / C6 独居是反向链：命中时应该降低目标嫌疑，而不是给他加分。
    for (const p of room.players.filter(x => x.isAI)) {
      if (p.seat === target) continue;
      const s = room.aiSuspicion[p.seat];
      if (!s) continue;
      const before = s.players[target] || 20;
      s.players[target] = Math.max(0, before + cw.points);
      noteSuspicion(s, target, s.players[target] - before, `${chain} 排除链：${cw.reason || '反向排除'}`);
    }
    return;
  }
  if (cw && cw.type === 'certain') {
    for (const p of room.players.filter(x => x.isAI)) {
      if (p.seat === target) continue;
      const s = room.aiSuspicion[p.seat];
      if (!s) continue;
      noteSuspicion(s, target, 100 - (s.players[target] || 20), `${chain} 必中链：身份冒充`);
      s.players[target] = 100;
    }
    return;
  }
  const base = cw && cw.type === 'suspect'
    ? cw.points
    : (level === 3 ? 18 : level === 2 ? 9 : 4);
  const idState = legalInfo.identityStates[target] || { coefficient: 0.8 };
  room.planAccusations = room.planAccusations || {};
  const key = `${member.seat}|${target}`;
  const old = room.planAccusations[key];
  const gap = old ? room.game.round - old.lastRound : 99;
  let factor = 1;
  if (gap <= 1) factor = old.count >= 2 ? 0 : 0.3;
  else if (old) factor = Math.pow(0.8, gap - 1);
  const phaseFactor = legalInfo.phase === 'lastwords' ? 0.7 : 1;
  const penaltyFactor = room.planPenaltyFactor && room.planPenaltyFactor[member.seat] ? room.planPenaltyFactor[member.seat] : 1;
  const points = base * (idState.coefficient || 0.8) * factor * phaseFactor * penaltyFactor;
  room.planAccusations[key] = { count: gap <= 1 ? (old ? old.count + 1 : 1) : 1, lastRound: room.game.round };
  room.planDaily = room.planDaily || {};
  const dayKey = `${room.game.round}|${target}`;
  const already = room.planDaily[dayKey] || 0;
  const add = Math.max(0, Math.min(points, 12 - already));
  room.planDaily[dayKey] = already + add;
  for (const p of room.players.filter(x => x.isAI)) {
    if (p.seat === target) continue;
    const s = room.aiSuspicion[p.seat];
    if (!s) continue;
    const before = s.players[target] || 20;
    s.players[target] = Math.max(0, Math.min(100, before + add));
    if (s.players[target] !== before) {
      noteSuspicion(s, target, s.players[target] - before, `结构化${chain || '指控'}（${plan.intent}）`);
    }
  }
}

function applyPlanViolation(room, member, plan, validation) {
  if (!validation || validation.allow) return;
  if (!validation.violations.some(v => v.type === 'ILLEGAL_SOURCE')) return;
  ensureAISuspicion(room);
  room.planPenaltyFactor = room.planPenaltyFactor || {};
  const prev = room.planPenaltyFactor[member.seat] || 1;
  room.planPenaltyFactor[member.seat] = prev <= 0.7 ? 0.4 : 0.7;
  for (const p of room.players.filter(x => x.isAI)) {
    if (p.seat === member.seat) continue;
    const s = room.aiSuspicion[p.seat];
    if (!s) continue;
    const beforeSelf = s.players[member.seat] || 20;
    s.players[member.seat] = Math.max(0, Math.min(100, beforeSelf + 12));
    noteSuspicion(s, member.seat, s.players[member.seat] - beforeSelf, '计划引用了非法来源');
    const target = Number(plan && plan.target);
    if (target && target !== member.seat && s.players[target] != null) {
      const level = Math.max(1, Math.min(3, Number(plan && plan.level) || 1));
      const withdraw = level === 3 ? 18 : 9;
      const before = s.players[target];
      s.players[target] = Math.max(0, before - withdraw);
      noteSuspicion(s, target, s.players[target] - before, '计划来源不成立，撤回部分指控分');
    }
  }
}

function planMeta(legalInfo, plan, validation) {
  return {
    hidden: true,
    legalInfoHash: legalInfo ? legalInfo.hash : null,
    plan,
    validation,
    at: Date.now()
  };
}

// 生成 plan → 结构化校验 → 必要时降级。监管审核在 generateAIPlan 里另外做。
async function buildValidatedPlan(room, member, info, phase, feedback) {
  const legal = buildLegalInfo(room, member.seat, phase);
  let plan = null;
  let validation = null;
  try {
    plan = await runAIPlan(room, member, info, phase, feedback);
    plan = repairPlanSources(legal, plan);
    plan = attachTeacherEvidence(room, member, plan, legal);
    plan = attachSuspicionEvidence(room, member, plan);
    validation = validatePlan(legal, plan);
    if (!validation.allow) {
      log(`[ai] plan ${member.nickname} 校验未过：${(validation.violations || []).map(v => v.reason).slice(0, 3).join(' | ')}`);
      const retry = await runAIPlan(room, member, info, phase, validation.violations);
      if (retry) {
        plan = repairPlanSources(legal, retry);
        plan = attachTeacherEvidence(room, member, plan, legal);
        plan = attachSuspicionEvidence(room, member, plan);
        validation = validatePlan(legal, plan);
        if (!validation.allow) {
          log(`[ai] plan ${member.nickname} 重试仍未过：${(validation.violations || []).map(v => v.reason).slice(0, 3).join(' | ')}`);
        }
      }
    }
  } catch (e) {
    log('[ai] plan failed: ' + e.message);
  }
  if (!validation || !validation.allow) {
    plan = downgradePlan(plan, legal, validation || { violations: [], maxLevel: 1 });
    plan = attachTeacherEvidence(room, member, plan, legal);
    plan = attachSuspicionEvidence(room, member, plan);
    validation = validatePlan(legal, plan);
  }
  return { plan, validation, legal };
}

function composePartialSpeech(base, verdict, legal) {
  let text = String((verdict && verdict.finalText) || base || '').trim();
  for (const r of (verdict && verdict.revise) || []) {
    if (r && r.text) text = text.split(r.text).join('');
  }
  text = text.replace(/[。；;，,\s]+$/g, '').trim();
  if (!text && verdict && Array.isArray(verdict.keep) && verdict.keep.length) {
    text = verdict.keep.join('；');
  }
  if (!text || !/[\u4e00-\u9fa5A-Za-z]/.test(text)) {
    return SUPERVISOR.renderInfoOnlySpeech(SUPERVISOR.infoOnlyPlan(legal), legal && legal.seat);
  }
  return text;
}

function supervisorInfoOnly(checked, verdict, reason) {
  const plan = SUPERVISOR.infoOnlyPlan(checked.legal);
  return {
    plan,
    validation: { allow: false, maxLevel: 1, violations: [], suggestion: reason || '监管打回后只陈述信息' },
    legal: checked.legal,
    text: SUPERVISOR.renderInfoOnlySpeech(plan, checked.legal && checked.legal.seat),
    infoOnly: true,
    supervisor: verdict || null
  };
}

async function generateAIPlan(room, member, info, phase) {
  room.planFailures = room.planFailures || {};
  const legal = buildLegalInfo(room, member.seat, phase);
  if (!legal) return { plan: insufficientPlan(), validation: { allow: false, maxLevel: 0, violations: [], suggestion: '无 legalInfo' }, legal, text: renderSpeech(insufficientPlan()) };

  ensureAISuspicion(room);
  let checked = await buildValidatedPlan(room, member, info, phase, null);
  if (!checked.validation || !checked.validation.allow) {
    // 结构化校验失败时不沉默：改为“只陈述信息”，仍然让监管看一遍
    room.planFailures[member.seat] = (room.planFailures[member.seat] || 0) + 1;
    checked = {
      plan: SUPERVISOR.infoOnlyPlan(legal),
      validation: { allow: false, maxLevel: 1, violations: [], suggestion: '结构化校验未通过，改为只陈述信息' },
      legal,
      infoOnly: true
    };
  } else {
    room.planFailures[member.seat] = 0;
  }

  const speechText = c => (c && (c.infoOnly || (c.plan && c.plan.infoOnly)))
    ? SUPERVISOR.renderInfoOnlySpeech(c.plan, c.legal && c.legal.seat)
    : renderSpeech(c.plan, c.legal && c.legal.seat);

  if (!SUPERVISOR.ENABLED) {
    return { plan: checked.plan, validation: checked.validation, legal: checked.legal, text: speechText(checked), infoOnly: !!checked.infoOnly };
  }

  // 监管前置闸门：该对象嫌疑已经低到阈值，直接停止指控，只陈述信息
  const preTarget = SUPERVISOR.isAccusation(checked.plan) ? Number(checked.plan.target) : 0;
  if (preTarget) {
    const s = SUPERVISOR.playerSuspicion(room, member.seat, preTarget);
    if (s != null && s <= SUPERVISOR.STOP_SUSPICION) {
      return supervisorInfoOnly(checked, null, `玩家${preTarget}的嫌疑值 ${s} 已低于阈值 ${SUPERVISOR.STOP_SUSPICION}，停止指控`);
    }
  }

  const maxAttempts = 1 + SUPERVISOR.MAX_RETRIES;
  const rejections = [];
  let verdict = null;
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    verdict = await SUPERVISOR.reviewPlan({
      room,
      legalInfo: checked.legal,
      plan: checked.plan,
      text: speechText(checked),
      phase,
      previousRejections: rejections
    });
    const accusation = SUPERVISOR.isAccusation(checked.plan);
    const target = accusation ? Number(checked.plan.target) : null;
    const beforeSuspicion = target ? SUPERVISOR.playerSuspicion(room, member.seat, target) : null;

    SUPERVISOR.recordDecision({
      room: room.code,
      round: checked.legal.round,
      phase,
      seat: member.seat,
      ai: member.nickname,
      intent: checked.plan.intent,
      level: checked.plan.level,
      target,
      attempt: attempt + 1,
      allow: !!verdict.allow,
      partial: !!verdict.partial,
      relaxed: !!verdict.relaxed,
      reason: verdict.reason,
      issues: verdict.issues,
      quickReasoning: verdict.quickReasoning,
      error: !!verdict.error,
      suspicionBefore: beforeSuspicion
    });
    log(`[supervisor] ${room.code} ${member.nickname} ${checked.plan.intent}${target ? '→玩家' + target : ''} ` +
      `${verdict.partial ? 'PARTIAL' : (verdict.allow ? (verdict.relaxed ? 'RELAX' : 'ALLOW') : 'REJECT')} ${verdict.reason}`);

    if (verdict.partial) {
      return {
        plan: checked.plan,
        validation: checked.validation,
        legal: checked.legal,
        text: composePartialSpeech(speechText(checked), verdict, checked.legal),
        infoOnly: !!checked.infoOnly,
        partial: true,
        supervisor: verdict
      };
    }
    if (verdict.allow) {
      return {
        plan: checked.plan,
        validation: checked.validation,
        legal: checked.legal,
        text: speechText(checked),
        infoOnly: !!checked.infoOnly,
        supervisor: verdict
      };
    }

    // 非指控：只有“泄露私密/编造事实”等 blocking 问题才重写；普通措辞问题记录后放行
    if (!accusation) {
      if (!verdict.blocking) {
        return {
          plan: checked.plan,
          validation: checked.validation,
          legal: checked.legal,
          text: speechText(checked),
          infoOnly: !!checked.infoOnly,
          supervisor: verdict
        };
      }
      rejections.push({ attempt: attempt + 1, reason: verdict.reason, issues: verdict.issues });
      if (attempt + 1 >= maxAttempts) break;
      const next = await buildValidatedPlan(room, member, info, phase, SUPERVISOR.rejectFeedback(verdict));
      if (!next.validation.allow) break;
      checked = next;
      continue;
    }

    // 指控被打回：降低“该 AI 对被指控对象”的嫌疑值
    const penalty = SUPERVISOR.lowerSuspicion(room, member.seat, target);
    const after = penalty ? penalty.after : null;
    const stop = after == null || after <= SUPERVISOR.STOP_SUSPICION;
    SUPERVISOR.recordDecision({
      room: room.code, round: checked.legal.round, phase, seat: member.seat,
      ai: member.nickname, intent: checked.plan.intent, target,
      type: 'SUSPICION_LOWERED',
      suspicionBefore: penalty ? penalty.before : beforeSuspicion,
      suspicionAfter: after,
      stopAccusing: stop,
      rejectCount: penalty ? penalty.count : null,
      reason: verdict.reason
    });
    log(`[supervisor] 打回 ${member.nickname} 对玩家${target}的指控：嫌疑 ` +
      `${penalty ? penalty.before : beforeSuspicion} → ${after}` +
      (stop ? `（≤ ${SUPERVISOR.STOP_SUSPICION}，停止指控）` : '（重新组织逻辑）'));

    if (stop) {
      return supervisorInfoOnly(checked, verdict,
        `玩家${target}的嫌疑值已降到 ${after}（阈值 ${SUPERVISOR.STOP_SUSPICION}），停止指控`);
    }

    rejections.push({ attempt: attempt + 1, reason: verdict.reason, issues: verdict.issues });
    if (attempt + 1 >= maxAttempts) break;
    const next = await buildValidatedPlan(room, member, info, phase, SUPERVISOR.rejectFeedback(verdict));
    if (!next.validation.allow) break;
    checked = next;

    // 重规划后可能换成别的对象；如果新对象嫌疑也已经很低，直接转信息发言
    const nextTarget = SUPERVISOR.isAccusation(checked.plan) ? Number(checked.plan.target) : 0;
    if (nextTarget) {
      const ns = SUPERVISOR.playerSuspicion(room, member.seat, nextTarget);
      if (ns != null && ns <= SUPERVISOR.STOP_SUSPICION) {
        return supervisorInfoOnly(checked, verdict,
          `玩家${nextTarget}的嫌疑值 ${ns} 已低于阈值 ${SUPERVISOR.STOP_SUSPICION}，停止指控`);
      }
    }
  }

  return supervisorInfoOnly(checked, verdict, '监管多次打回，改为只陈述信息');
}

/* ==================== 结构化发言计划结束 ==================== */

function speechAdd(room, member, text, kind, meta) {
  const g = room.game;
  if (!g || !member) return;
  const final = String(text || '').trim();
  if (!final) return;
  if ((kind || 'speech') === 'speech') {
    const im = final.match(/(我是|我拿|我抽到|我的身份是|我底牌是)\s*(?:玩家\s*\d+\s*)?(胆小鬼|老师|情侣|班长|狼人|狼|病原体|缄默者|多动症|占卜师)/);
    if (im) {
      if (!room.exposedSeats) room.exposedSeats = new Set();
      if (!room.exposedRoles) room.exposedRoles = {};
      room.exposedSeats.add(member.seat);
      room.exposedRoles[member.seat] = im[2] === '狼人' ? '狼' : im[2];
    }
  }
  room.chat.push({
    id: 'msg-' + (room.chat.length + 1),
    seat: member.seat,
    nickname: member.nickname,
    text: final,
    round: g.round,
    isAI: !!member.isAI,
    kind: kind || 'speech',
    at: Date.now(),
    accusation: meta && meta.hidden ? meta : undefined
  });
  room.events.push({
    seq: room.events.length + 1,
    round: g.round,
    phase: 'day',
    actor: member.seat,
    kind: (kind || 'speech') === 'lastwords' ? 'lastwords' : 'speech',
    text: member.nickname + '：' + final,
    hidden: false,
    at: Date.now()
  });
  if ((kind || 'speech') === 'speech') {
    try {
      const claimedRole = detectRoleClaim(final);
      if (claimedRole) room.roleClaims[member.seat] = claimedRole;
      updateAIRoomMapsFromSpeech(room, member, final);
      updateAISuspicionFromSpeech(room, member, final);
    } catch (e) {
      // 嫌疑值/房间图只是增强功能，任何异常都不能拖垮整局。
      log(`[ai] suspicion update failed: ${e.message}`);
    }
  }
}

function speechStart(room) {
  const sp = room.speech;
  const g = room.game;
  if (!sp || !g || g.winner) return;
  if (room.paused) return;
  if (sp.timer) { clearTimeout(sp.timer); sp.timer = null; }
  sp.draft = '';
  sp.aiBusy = false;
  sp.aiDone = false;
  sp.deadline = 0;
  sp.started = Date.now();
  if (sp.index >= sp.order.length) {
    room.speech = null;
    performEngineAction(room, 'day:continue', null);
    return;
  }
  const seat = sp.order[sp.index];
  const member = room.players.find(x => x.seat === seat);
  const gp = g.players[seat - 1];
  sp.current = seat;
  if (!member || !gp || !gp.alive) {
    sp.index += 1;
    speechStart(room);
    return;
  }
  if (member.isAI) {
    sp.aiBusy = true;
    runAISpeech(room, member);
  } else {
    sp.deadline = Date.now() + SPEECH_MS;
    sp.timer = setTimeout(() => {
      if (room.speech === sp && sp.current === seat && !sp.aiBusy) finishSpeech(room, null);
    }, SPEECH_MS);
  }
  broadcastRoom(room);
}

function speechInit(room) {
  const g = room.game;
  if (!g) return;
  const order = g.order.filter(id => g.players[id - 1] && g.players[id - 1].alive);
  if (!order.length) {
    room.speech = null;
    performEngineAction(room, 'day:continue', null);
    return;
  }
  room.speech = {
    round: g.round,
    order,
    index: 0,
    current: 0,
    deadline: 0,
    timer: null,
    draft: '',
    aiBusy: false,
    aiDone: false
  };
  speechStart(room);
}

function speechAdvance(room) {
  const sp = room.speech;
  if (!sp) return;
  sp.index += 1;
  if (sp.index >= sp.order.length) {
    clearSpeech(room);
    performEngineAction(room, 'day:continue', null);
    return;
  }
  speechStart(room);
}

function finishSpeech(room, text) {
  const sp = room.speech;
  const g = room.game;
  if (!sp || !g || g.winner || sp.aiBusy) return;
  const member = room.players.find(x => x.seat === sp.current);
  const final = String(text != null ? text : (sp.draft || '')).trim();
  if (final) speechAdd(room, member, final);
  if (sp.timer) { clearTimeout(sp.timer); sp.timer = null; }
  speechAdvance(room);
}

function handleSpeech(client, text) {
  const room = findRoomOf(client);
  if (!room || !room.game || room.game.winner) throw httpError(400, '当前没有进行中的对局');
  if (room.game.step.type !== 'day_discuss') throw httpError(400, '当前不是发言阶段');
  const sp = room.speech;
  if (!sp) throw httpError(400, '当前没有发言顺序');
  if (sp.current !== client.seat) throw httpError(409, '还没轮到你发言');
  const member = room.players.find(x => x.seat === client.seat);
  if (!member || member.isAI) throw httpError(403, 'AI 发言由系统处理');
  finishSpeech(room, String(text || '').slice(0, 1000));
}

function handleSpeechDraft(client, text) {
  const room = findRoomOf(client);
  if (!room || !room.game || room.game.step.type !== 'day_discuss') return;
  const sp = room.speech;
  if (!sp || sp.current !== client.seat || sp.aiBusy) return;
  const member = room.players.find(x => x.seat === client.seat);
  if (!member || member.isAI) return;
  sp.draft = String(text || '').slice(0, 1000);
}

function aiOwnConcreteLine(room, member) {
  const g = room.game;
  if (!g) return '我暂时没有可核对的新信息';
  const ev = (room.events || [])
    .filter(e => e.actor === member.seat && !e.hidden && e.round >= g.round - 1)
    .filter(e => !/狼人|杀死|袭击|感染|下毒|毒杀|刀了|侦察|不行动|空刀|多动症|病原体|缄默者|占卜师|串寝|移形|预言|不声明开票|不标记/.test(String(e.text || '')))
    .slice(-2)
    .map(e => String(e.text || '').trim().replace(/[。；;，,\s]+$/g, ''))
    .filter(Boolean);
  if (ev.length) return ev.join('；');
  const myRoom = roomOfSeat(g, member.seat);
  if (myRoom) return `我第${g.round}晚在${myRoom}房`;
  return '我暂时没有可核对的新信息';
}

function aiPublicOnlyLine(room, member) {
  const pub = (room.events || [])
    .filter(e => e.kind === 'system' && !e.hidden)
    .slice(-2)
    .map(e => String(e.text || '').trim().replace(/[。；;，,\s]+$/g, ''))
    .filter(Boolean);
  if (pub.length) return pub.join('；');
  return '我先把公开信息对齐，暂不展开自己的行动线';
}

function aiFallbackSpeech(room, member) {
  // 兜底必须是纯信息，不能临时新增一条未经监管审核的指控。
  // 狼人兜底不能复述真实夜间行动，否则等于自曝房间。
  const role = room.game && room.game.players[member.seat - 1] && room.game.players[member.seat - 1].role;
  if (role !== '狼' && !SUPERVISOR.ENABLED) {
    const top = aiSuspicionTop(room, member.seat);
    if (top && top.score > 20) {
      const ev = publicSuspicionItems(room, member.seat, top.seat);
      if (ev.total > 20 && ev.items.length) {
        return `我对玩家${top.seat}的嫌疑分是${ev.total}：初始20` +
          ev.items.map(x => `；${x.reason}${x.delta >= 0 ? '+' : ''}${x.delta}`).join('') +
          '。我先听他解释这一轮的行动线。';
      }
    }
  }
  const sourceLine = role === '狼' ? aiPublicOnlyLine(room, member) : aiOwnConcreteLine(room, member);
  const line = String(sourceLine || '').replace(/[。；;，,\s]+$/g, '').trim();
  const leads = ['先报可核对信息', '我这边能核对的只有', '先补一条行动线', '我先把公开行动对齐'];
  const lead = leads[(member.seat + (room.game ? room.game.round : 0)) % leads.length];
  if (!line) return '这轮我没有新的可核对信息，不新增指控。';
  return `${lead}：${line}。不新增指控，继续听公开信息。`;
}

function wolfDeceptionFallback(room, member) {
  const g = room.game;
  if (!g) return aiFallbackSpeech(room, member);
  const deaths = (g.night && g.night.deaths) || [];
  const deathRooms = new Set(deaths.map(d => roomOfSeat(g, d)).filter(Boolean));
  const ownRoom = roomOfSeat(g, member.seat);
  const candidates = ROOMS.filter(r => r !== ownRoom && !deathRooms.has(r) && !g.locks[r]);
  const fakeRoom = candidates[0] || ROOMS.find(r => r !== ownRoom) || 'A';
  const otherRoom = candidates.find(r => r !== fakeRoom) || (fakeRoom === 'A' ? 'B' : 'A');
  if (!room.ai) room.ai = {};
  const seq = room.ai.wolfFallbackSeq = (room.ai.wolfFallbackSeq || 0) + 1;
  let line;
  switch (seq % 4) {
    case 1:
      line = `我第${g.round}晚在${fakeRoom}房，房内只有我。`;
      break;
    case 2:
      line = `我第${g.round}晚敲${otherRoom}房有人，没进去，改去了${fakeRoom}房。`;
      break;
    case 3:
      line = `我第${g.round}晚进了${fakeRoom}房，没看到其他人。`;
      break;
    default:
      line = `我第${g.round}晚敲${fakeRoom}房没人，就进了${fakeRoom}房。`;
  }
  // 被谁咬了就反咬谁；没有人咬，再选当前最高嫌疑的好人。
  const accuser = [...(room.chat || [])].reverse().find(m =>
    m.seat !== member.seat && m.kind === 'speech' && extractAccusedSeats(m.text).has(member.seat));
  if (accuser) return `${line}我倾向玩家${accuser.seat}，他一直在带节奏。`;
  const top = aiSuspicionTop(room, member.seat);
  if (top && top.score > 20 && top.seat !== member.seat) {
    return `${line}我更怀疑玩家${top.seat}，他的行动线更对不上。`;
  }
  return `${line}我先听完再定。`;
}

function stripRepeatedPeace(room, member, text) {
  const words = ['空刀', '锁门', '保护', '解药'];
  const count = t => words.filter(w => t.includes(w)).length;
  if (count(text) < 2) return text;
  const prior = room.chat.filter(m => m.kind === 'speech' && m.isAI && m.seat !== member.seat).slice(-10);
  if (!prior.some(m => count(m.text) >= 2)) return text;
  // 只删“泛泛复述平安夜原因”的句子；带夜次/玩家号/房号的句子是有效信息，必须保留。
  const kept = String(text || '').split(/(?<=[。！？；])/).filter(Boolean).filter(s => {
    if (count(s) < 2) return true;
    if (/第\s*[1-7一二三四五六七]\s*(?:晚|夜)/.test(s)) return true;
    if (/玩家\s*[1-5]/.test(s)) return true;
    if (/[ABC]\s*房/.test(s)) return true;
    if (/第\s*[1-9一二三四五六七八九]\s*个/.test(s)) return true;
    return false;
  });
  return kept.join('').trim();
}

function speechSimilarity(a, b) {
  const clean = s => String(s || '').replace(/[\s，。！？；、,.!?;:："“”'']/g, '');
  const x = clean(a);
  const y = clean(b);
  if (!x || !y) return 0;
  if (x === y) return 1;
  if (x.includes(y) || y.includes(x)) return Math.min(x.length, y.length) / Math.max(x.length, y.length);
  const grams = s => {
    const out = new Set();
    for (let i = 0; i < s.length - 1; i++) out.add(s.slice(i, i + 2));
    return out;
  };
  const gx = grams(x), gy = grams(y);
  let inter = 0;
  for (const g of gx) if (gy.has(g)) inter++;
  return (2 * inter) / Math.max(1, gx.size + gy.size);
}

function avoidRepeatedSpeech(room, member, text) {
  const prior = room.chat
    .filter(m => m.kind === 'speech' && m.isAI && m.seat !== member.seat)
    .slice(-6);
  if (prior.some(m => speechSimilarity(m.text, text) >= 0.82)) return '';
  return text;
}

async function deepseekChatStream(messages, opts, onDelta) {
  if (!DEEPSEEK_API_KEY) throw new Error('DEEPSEEK_API_KEY 未配置');
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 60000);
  try {
    const res = await fetch(DEEPSEEK_BASE + '/chat/completions', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': 'Bearer ' + DEEPSEEK_API_KEY
      },
      body: JSON.stringify({
        model: DEEPSEEK_MODEL,
        messages,
        temperature: opts && opts.temperature != null ? opts.temperature : 0.8,
        max_tokens: opts && opts.max_tokens ? opts.max_tokens : 320,
        stream: true
      }),
      signal: controller.signal
    });
    if (!res.ok) {
      const body = await res.text().catch(() => '');
      throw new Error('DeepSeek HTTP ' + res.status + (body ? ' ' + body.slice(0, 120) : ''));
    }
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    let full = '';
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const chunks = buffer.split(/\r?\n\r?\n/);
      buffer = chunks.pop() || '';
      for (const block of chunks) {
        for (const line of block.split(/\r?\n/)) {
          if (!line.startsWith('data:')) continue;
          const data = line.slice(5).trim();
          if (!data || data === '[DONE]') continue;
          try {
            const obj = JSON.parse(data);
            const delta = obj.choices && obj.choices[0] && obj.choices[0].delta && obj.choices[0].delta.content;
            if (delta) {
              full += delta;
              if (onDelta) onDelta(delta);
            }
          } catch (e) { /* ignore malformed SSE chunk */ }
        }
      }
    }
    return full;
  } finally {
    clearTimeout(timer);
  }
}

function aiSanitizeWolfSelfAccusation(room, member, text) {
  const g = room.game;
  if (!g) return text;
  const seat = member.seat;
  const parts = String(text || '').split(/(?<=[。！？；])/);
  const kept = [];
  for (const raw of parts) {
    const s = raw.trim();
    if (!s) continue;
    // 只删除“把矛头指向自己”的句子，不能把“玩家2进入B房”这种纯事实也删掉。
    const selfMention = new RegExp('玩家\\s*' + seat + '(?!\\d)').test(s);
    const selfAccuse = /(是狼|像狼|最像|怀疑|投给|投|票|出他|出玩家|可疑|有问题|矛盾|解释)/.test(s);
    if (selfMention && selfAccuse) continue;
    kept.push(s);
  }
  let out = kept.join('').trim();
  if (!out) {
    const top = aiSuspicionTop(room, seat);
    // 监管开启时，清理后的兜底句不允许再临时新增一条未经审核的指控
    out = (top && !SUPERVISOR.ENABLED)
      ? `我第${g.round}晚的行动线没问题，我更怀疑玩家${top.seat}。`
      : `我第${g.round}晚的行动线没问题，暂不锁定。`;
  }
  return out;
}

function aiSpeechOrderText(room, member) {
  const sp = room.speech;
  if (!sp || !Array.isArray(sp.order)) return '';
  const lines = sp.order.map((id, i) => {
    const mark = i < sp.index ? '已发言' : (i === sp.index ? '你正在发言' : '未发言');
    return `${i + 1}. 玩家${id} ${mark}`;
  }).join('；');
  return `本日发言顺序：${lines}。你排在第 ${sp.index + 1} 个；可以向已发言玩家提问，照常把问题说完，但整段最后加一句“下回合请先解释”；不要写“请他现在发言/再说一次”，因为他已经发过言，本轮不会再轮到他。`;
}

function aiFixSpokenTargetQuestions(room, member, text) {
  const sp = room.speech;
  if (!sp || !Array.isArray(sp.order)) return text;
  const pos = {};
  sp.order.forEach((id, i) => { pos[id] = i; });
  const parts = String(text || '').split(/(?<=[。！？；])/);
  const kept = [];
  const earlierSeats = new Set();
  for (const raw of parts) {
    const s = raw.trim();
    if (!s) continue;
    const asks = /[？?]|请|说清|补|交代|回答|解释|核对|讲清|你第|你说|你进|你敲/.test(s);
    if (asks) {
      const targets = [...s.matchAll(/玩家\s*(\d+)|(\d+)\s*号/g)]
        .map(m => Number(m[1] || m[2]));
      const earlier = [...new Set(targets)].filter(id => pos[id] != null && pos[id] < sp.index);
      for (const id of earlier) earlierSeats.add(id);
    }
    kept.push(s);
  }
  let out = kept.join('').trim();
  if (earlierSeats.size && !out.includes('下回合请先解释')) {
    out += `（玩家${[...earlierSeats].sort((a, b) => a - b).join('、')}已发过言，下回合请先解释。）`;
  }
  return out || '这轮先记下，下回合请先解释。';
}

function wolfSpeechDeflectionTarget(room, member) {
  const ais = room.players.filter(p => p.isAI && p.seat !== member.seat);
  if (!ais.length) return null;
  let maxWolf = 0;
  const avg = {};
  for (const p of ais) {
    const s = room.aiSuspicion && room.aiSuspicion[p.seat];
    if (!s) continue;
    maxWolf = Math.max(maxWolf, s.players[member.seat] || 0);
    for (const q of room.players) {
      const gp = room.game && room.game.players[q.seat - 1];
      if (!gp || !gp.alive || q.seat === member.seat || q.seat === p.seat) continue;
      avg[q.seat] = (avg[q.seat] || 0) + (s.players[q.seat] || 0);
    }
  }
  if (maxWolf < 40) return null;
  let target = null;
  let best = -1;
  for (const [seat, total] of Object.entries(avg)) {
    const score = total / ais.length;
    // 目标要比狼自己的平均怀疑低至少 8 分，才有“转移”的空间；
    // 在这个前提下选“相对最高”的好人，发言才不会显得完全突兀。
    if (score + 8 <= maxWolf && score > best) { best = score; target = Number(seat); }
  }
  return target;
}

async function runAISpeech(room, member) {
  const sp = room.speech;
  if (!sp || sp.current !== member.seat) return;
  if (room.paused) return;
  const epoch = room.pauseEpoch || 0;
  let text = '';
  let planResult = null;
  try {
    const client = clients.get(member.token);
    if (!client) throw new Error('AI client missing');
    const info = gameInfo(room, client);
    planResult = await generateAIPlan(room, member, info, 'speech');
    text = planResult.text;
  } catch (e) {
    log('[ai] speech failed: ' + e.message);
  }
  if (!room.speech || room.speech !== sp || sp.current !== member.seat) return;
  if (sp.aiDone) return; // 已被 watchdog 用兜底发言接管，不能重复说一遍
  if (room.paused || (room.pauseEpoch || 0) !== epoch) { sp.aiBusy = false; return; }
  if (planResult && planResult.skipSpeech) {
    sp.aiBusy = false;
    sp.aiDone = true;
    sp.deadline = Date.now();
    if (sp.timer) clearTimeout(sp.timer);
    sp.timer = setTimeout(() => {
      if (room.speech === sp && sp.current === member.seat) speechAdvance(room);
    }, 120);
    broadcastRoom(room);
    return;
  }
  if (!text) text = aiFallbackSpeech(room, member);
  const role = room.game && room.game.players[member.seat - 1] && room.game.players[member.seat - 1].role;
  // 监管关闭时，狼人的 plan 失败会退化成“公开信息播报”，等于说废话；
  // 这里给狼一条本地生成的自洽假行动线，至少不会主动自曝真实房间。
  if (role === '狼' && !SUPERVISOR.ENABLED && (!planResult || planResult.infoOnly)) {
    text = wolfDeceptionFallback(room, member);
  }
  if (role === '狼' && speechContradictsRoomMap(room, member.seat, text)) {
    text = aiFallbackSpeech(room, member);
  }
  text = aiSanitizeIdentity(room, member.seat, text);
  text = stripRepeatedPeace(room, member, text);
  text = avoidRepeatedSpeech(room, member, text) || aiFallbackSpeech(room, member);
  text = aiFixSpokenTargetQuestions(room, member, text);
  if (role === '狼') {
    text = aiSanitizeWolfSelfAccusation(room, member, text);
    if (/我是狼|我是狼人|底牌是狼|狼人阵营/.test(text)) {
      text = aiFallbackSpeech(room, member);
    }
    // 监管开启时，禁止在审核通过后临时追加未经审核的指控。
    // 狼人的“转移怀疑”已经在生成 plan 时作为提示给监管审核，这里不再拼接。
    if (!SUPERVISOR.ENABLED) {
      const target = wolfSpeechDeflectionTarget(room, member);
      if (target && !text.includes('玩家' + target)) {
        const suffix = `我更怀疑玩家${target}，他的行动顺序更对不上。`;
        text = text.replace(/[。！？；]?$/, '。') + suffix;
      }
    }
  }
  // 不做硬截断：提示词已经要求 2-3 句，超长也保留完整语义，避免半句话被发出去。
  text = String(text || '').replace(/^[；;，,。！？\s]+|[；;，,。！？\s]+$/g, '').trim();
  if (!/[\u4e00-\u9fa5A-Za-z]/.test(text)) text = aiFallbackSpeech(room, member);
  const meta = planResult ? planMeta(planResult.legal, planResult.plan, planResult.validation) : null;
  speechAdd(room, member, text, 'speech', meta);
  if (planResult && planResult.validation && planResult.validation.allow) {
    applyPlanSuspicion(room, member, planResult.plan, planResult.validation, planResult.legal);
  } else if (planResult) {
    applyPlanViolation(room, member, planResult.plan, planResult.validation);
  }
  const g = room.game;
  if (!g || g.winner || g.step.type !== 'day_discuss') return;
  sp.aiBusy = false;
  sp.aiDone = true;
  sp.deadline = Date.now() + AI_SPEECH_DISPLAY_MS;
  sp.timer = setTimeout(() => {
    if (room.speech === sp && sp.current === member.seat) speechAdvance(room);
  }, AI_SPEECH_DISPLAY_MS);
  broadcastRoom(room);
}

/* ============================== AI 玩家 ============================== */

const AI_RULES = `《宿舍杀》5 人局：4 好人（胆小鬼、老师、情侣、班长）+ 1 狼人。
夜间按随机顺序敲门进房；好人有各自技能；狼人夜间可袭击或使用特殊技能。
白天公开讨论后，若班长发起投票，则进入投票，票高者出局；平票或无人得票时无人出局。好人要找出狼人，狼人要活到最后。
你只能使用自己收到的信息推理，不能知道别人的隐藏身份和夜间私密行动。
好人发言应尽量说真话；狼人可以撒谎、伪装、带节奏，但不能自曝，也不能编造别人的私密信息。`;

const AI_TIMELINE_RULE = `时间线规则（非常重要）：
1. 所有信息都属于具体的某一天/某一晚；房间锁门、房间人员、玩家存活状态都可能每晚变化。
2. 比较两个人的说法时，必须先对齐到同一晚。第1晚 C 房没锁，和第4晚 C 房锁了可以同时为真，不是矛盾。
3. 不要用后一晚的状态否定前一晚的观察，也不要把前一晚的状态套到后一晚。
4. **同一晚内行动也有先后顺序**：第1个敲门的人看到 C 房没锁，第4个敲门的人看到 C 房锁了，可以同时为真，因为中间可能有人锁了 C 房。不要把他们当成同一时刻的矛盾。
5. 引用任何夜间信息都要写明第几晚；引用房间状态时最好说明自己是第几个行动、谁在你之前/之后。
6. 如果不知道对方那一晚是第几个行动，不要直接判定对方说谎；先按行动顺序核对。
7. 推理时先整理时间线：第1晚谁第几个做了什么/看到什么，第2晚……，再判断谁的信息对不上、谁像狼。
8. 剩余玩家的身份不可能是已经出局玩家的身份；推理时不要给存活玩家分配已出局玩家的身份。
9. “A房没人，然后我进了A房”是正常陈述：敲门没人只代表敲门那一刻，之后进入会改变房间，不能当成矛盾。
10. 老师窥视/追查看到的是“自己行动顺序那一刻”的状态；别人在那之前敲门没人、之后进入，不矛盾。不知道对方是第几个行动时，先问顺序，不要直接判谎。
11. 平安夜不能单独指向任何玩家。它只能说明狼可能空刀/被解药/感染/特殊技能，不能作为“某人是狼”的证据。
12. 初始嫌疑值是20；没有高于20的合法证据时，不要指控，应该只报信息或提问。
13. 行动顺序本身不是证据。不能因为某人是第1个/最后一个行动就怀疑他；必须结合死亡、锁门、进房、同房名单或说法矛盾，才算线索。
14. “敲 A 房说没人、最后进了 B 房”不是硬矛盾，但如果没有解释，可以作为 L7 弱线索先追问；不能只凭这一条直接定狼，也不能要求他必须进 A。`;

async function deepseekChat(messages, opts) {
  if (!DEEPSEEK_API_KEY) throw new Error('DEEPSEEK_API_KEY 未配置');
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 30000);
  try {
    const res = await fetch(DEEPSEEK_BASE + '/chat/completions', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': 'Bearer ' + DEEPSEEK_API_KEY
      },
      body: JSON.stringify({
        model: DEEPSEEK_MODEL,
        messages,
        temperature: opts && opts.temperature != null ? opts.temperature : 0.7,
        max_tokens: opts && opts.max_tokens ? opts.max_tokens : 320,
        stream: false
      }),
      signal: controller.signal
    });
    if (!res.ok) {
      const body = await res.text().catch(() => '');
      throw new Error('DeepSeek HTTP ' + res.status + (body ? ' ' + body.slice(0, 120) : ''));
    }
    const data = await res.json();
    const text = data && data.choices && data.choices[0] &&
      data.choices[0].message && data.choices[0].message.content;
    return String(text || '').trim();
  } finally {
    clearTimeout(timer);
  }
}

function aiPrivateText(info) {
  const y = info.you || {};
  const camp = y.role === '狼' ? '狼人阵营' : '好人阵营';
  return `座位：玩家${y.seat}；昵称：${y.nickname || ''}；身份：${y.role}（${camp}）；` +
    `状态：${(y.flags || []).join('、') || '无'}；所在房间：${y.room || '未知'}` +
    (y.wolfSpecialName ? `；特殊身份：${y.wolfSpecialName}` : '');
}

function aiNightOrderText(info) {
  const order = info.order || [];
  const list = order.map((id, i) => `第${i + 1}个：玩家${id}`).join('、') || '（未知）';
  const pos = order.indexOf((info.you || {}).seat) + 1;
  return `本夜（第${info.round || '?'}晚）行动/敲门顺序：${list}${pos > 0 ? `；你是第${pos}个` : ''}。同一晚内，后面行动的人看到的房间状态可能已经被前面的人改变。`;
}

function aiPublicText(room, info) {
  const players = (info.players || []).map(p =>
    `玩家${p.seat} ${p.nickname}${p.isAI ? '(AI)' : ''}${p.alive ? '' : '（出局）'}`
  ).join('、') || '无';
  const pub = room.events.filter(e => e.kind === 'system').slice(-20).map(e =>
    `第${e.round}回合${e.phase === 'night' ? '夜间' : '白天'}：${e.text}`
  ).join('\n') || '（暂无公开事件）';
  const my = (info.myLog || []).slice(-20).map(e =>
    `第${e.round}回合${e.phase === 'night' ? '夜间' : '白天'}：${e.text}`
  ).join('\n') || '（暂无你的私人记录）';
  const chat = room.chat.slice(-10).map(m => `第${m.round}天 ${m.nickname}：${m.text}`).join('\n') || '（还没有人发言）';
  return `公开玩家：${players}\n公开信息：\n${pub}\n${aiNightOrderText(info)}\n你的私人记录：\n${my}\n之前的公开发言：\n${chat}`;
}

function aiMockChat(room, member) {
  const last = room.chat[room.chat.length - 1];
  const pub = room.events.filter(e => e.kind === 'system').slice(-2).map(e => e.text).join('；');
  return `我是${member.nickname}。先报公开信息：${pub || '目前没有新的死亡公告'}。` +
    `我的初步判断是先看昨夜死亡和投票关系；${last ? '上一位说“' + String(last.text).slice(0, 60) + '”，我补充一下：他的结论只能作为参考，不能直接当身份依据。' : '我会先听其他人的信息再修正。'}` +
    `如果后续信息有变化，我会明确修正自己的判断。`;
}

function aiPrivateLogText(info, speechOnly) {
  const gRound = Number(info.round) || 0;
  const logs = (info.myLog || [])
    .filter(e => !speechOnly || e.round >= gRound - 1 ||
      ((info.you || {}).role === '老师' && /窥视|追查|巡逻/.test(String(e.text || ''))))
    .slice(-30).map(e =>
      `第${e.round}回合${e.phase === 'night' ? '夜间' : '白天'}：${e.text}`
    ).join('\n');
  return logs || '（暂无你的私密记录）';
}

function aiSpeechText(room, info, speechOnly) {
  const g = room.game;
  const gRound = g ? g.round : (Number(info.round) || 0);
  const players = (info.players || []).map(p =>
    `玩家${p.seat} ${p.nickname}${p.isAI ? '(AI)' : ''}${p.alive ? '' : '（出局）'}`
  ).join('、') || '无';
  const pub = room.events
    .filter(e => e.kind === 'system' && (!speechOnly || e.round >= gRound - 1))
    .slice(-20).map(e =>
      `第${e.round}回合${e.phase === 'night' ? '夜间' : '白天'}：${e.text}`
    ).join('\n') || '（暂无公开事件）';
  const chat = room.chat
    .filter(m => !speechOnly || m.round === gRound)
    .slice(-10).map(m => `第${m.round}天 ${m.nickname}：${m.text}`).join('\n') || '（还没有人发言）';
  const deaths = (g && g.night && g.night.deaths) || [];
  const lastNight = deaths.length
    ? `上一夜结果：玩家${deaths.slice().sort((a, b) => a - b).join('、')}死亡。`
    : '上一夜结果：平安夜（无人死亡）。';
  return `公开玩家：${players}\n公开信息（带时间线）：\n${pub}\n${aiNightOrderText(info)}\n${lastNight}\n之前的公开发言（带发言日）：\n${chat}`;
}

const AI_SUSPICION_THRESHOLD = 60;
const AI_IDENTITY_HIDE_THRESHOLD = 30;
// 死亡房间同房者加分（平衡校准：单人房更硬，多人房略降）。
const AI_DEATH_SINGLE_BONUS = 36;
const AI_DEATH_MULTI_BONUS = 22;
const AI_DEATH_LOW_BONUS = 15;
// 这里只放“狼人特殊身份”。班长是好人身份，不能混进狼身份嫌疑里。
const AI_ROLE_SUSPICION_KEYS = ['病原体', '缄默者', '多动症', '占卜师'];
const AI_ROLE_STYLE = {
  胆小鬼: '关注锁门、进房、同房名单和房间顺序；语气谨慎，多问“你第几个进/锁”，喜欢用房间时间线找矛盾。',
  老师: '关注追查、窥视、死亡房间和夜间名单；证据型，喜欢列时间线和死亡窗口，结论明确。',
  情侣: '关注标记对象、毒药、被标记者的死亡；话少但针对性强，倾向抓一个点追问到底。',
  班长: '关注开票纪律、解药和投票集中；主持型，喜欢给全场排序、压票和总结，语气强势。',
  狼: '伪装成好人，站在好人视角分析，但不要暴露狼身份；可以带节奏、撒谎，但不要和房间时间线硬矛盾。'
};

function ensureAISuspicion(room) {
  if (!room.aiSuspicion) room.aiSuspicion = {};
  for (const p of room.players.filter(x => x.isAI)) {
    if (!room.aiSuspicion[p.seat]) {
      const players = {};
      for (let i = 1; i <= 5; i++) players[i] = i === p.seat ? 0 : 20;
      const roles = {};
      AI_ROLE_SUSPICION_KEYS.forEach(k => { roles[k] = 0; });
      room.aiSuspicion[p.seat] = { seat: p.seat, players, roles, breakdown: {}, peacefulNights: 0, dayApplied: 0 };
    }
  }
}

function noteSuspicion(s, seat, delta, reason) {
  if (!s || !seat || !delta) return;
  s.breakdown = s.breakdown || {};
  const arr = s.breakdown[seat] || (s.breakdown[seat] = []);
  arr.push({ delta: Number(delta), reason: String(reason || '') });
  if (arr.length > 8) arr.splice(0, arr.length - 8);
}

function aiFogClue(room, seat) {
  ensureAIRoomMaps(room);
  const map = room.aiRoomMaps[seat];
  if (!map) return false;
  const groups = {};
  for (const f of map.facts) {
    if (f.order == null) continue;
    const key = f.night + '|' + f.room;
    groups[key] = groups[key] || [];
    groups[key].push(f);
  }
  for (const arr of Object.values(groups)) {
    const empties = arr.filter(f => f.kind === 'knock' && f.value === 'empty');
    const occupants = arr.filter(f => (f.kind === 'enter' || (f.kind === 'state' && f.value === 'occupied')) && f.order != null);
    if (empties.some(k => occupants.some(o => o.order < k.order))) return true;
  }
  return false;
}

function aiKnownDeathRoom(room, seat, deadId) {
  const g = room.game;
  if (!g) return null;
  const rr = roomOf(g, deadId);
  if (!rr) return null;
  const self = g.players[seat - 1];
  if (!self || !self.alive) return null;
  if (roomOfSeat(g, seat) === rr) {
    return (g.rooms[rr] || []).filter(id => id !== deadId && g.players[id - 1] && g.players[id - 1].alive);
  }
  if (self.role === '老师') {
    const own = (room.events || []).filter(e => e.actor === seat && e.round === g.round);
    if (own.some(e => e.text && (e.text.includes('窥视 ' + rr + ' 房') || e.text.includes('发现死者的房间：' + rr)))) {
      return (g.rooms[rr] || []).filter(id => id !== deadId && g.players[id - 1] && g.players[id - 1].alive);
    }
  }
  if (self.role === '狼' && (g.night.wolfKill === deadId || g.night.infection === deadId)) {
    return (g.rooms[rr] || []).filter(id => id !== deadId && g.players[id - 1] && g.players[id - 1].alive);
  }
  ensureAIRoomMaps(room);
  const map = room.aiRoomMaps[seat];
  if (map && (map.facts || []).some(f => f.night === g.round && f.room === rr)) {
    return (g.rooms[rr] || []).filter(id => id !== deadId && g.players[id - 1] && g.players[id - 1].alive);
  }
  return null;
}

function applyAISuspicionDay(room, s) {
  const g = room.game;
  if (!g || g.phase !== 'day' || !g.night) return;
  if (s.dayApplied >= g.round) return;
  s.dayApplied = g.round;
  const deaths = g.night.deaths || [];
  if (room.ai && room.ai.lastKillRound !== g.round) {
    room.ai.lastKillRound = g.round;
    if (g.night.wolfKill && deaths.includes(g.night.wolfKill)) {
      const dead = g.players[g.night.wolfKill - 1];
      if (dead && dead.role && !room.ai.wolfKilledRoles.includes(dead.role)) {
        room.ai.wolfKilledRoles.push(dead.role);
      }
    }
  }
  // 角色嫌疑按“当天证据”重置，避免旧平安夜把病原体分数越堆越高
  for (const k of AI_ROLE_SUSPICION_KEYS) s.roles[k] = 0;
  s.peacefulNights = deaths.length ? 0 : (s.peacefulNights || 0) + 1;

  const fogClue = aiFogClue(room, s.seat);
  let soloDeath = false;
  for (const d of deaths) {
    const rr = roomOf(g, d);
    if (!rr) continue;
    const known = aiKnownDeathRoom(room, s.seat, d);
    if (!known) continue;
    if (known.length === 0) soloDeath = true;
  }

  if (fogClue) {
    s.roles['缄默者'] = 60;
  } else if (!deaths.length) {
    // 平安夜可能是病原体选择感染/空刀，也可能是普通空刀；不能直接排除其他特殊身份。
    s.roles['病原体'] = 30;
  } else if (soloDeath) {
    // 单人房死亡：多动症串寝和占卜师预言都能造成，公开信息通常无法区分，给同分。
    s.roles['多动症'] = 28;
    s.roles['占卜师'] = 28;
    s.roles['病原体'] = 22;
  } else {
    // 普通死亡也可能是病原体“杀”造成的，不能因为不是平安夜就排除病原体。
    s.roles['病原体'] = 20;
    s.roles['多动症'] = 20;
    s.roles['占卜师'] = 20;
  }

  // 暴露身份的人死亡 → 占卜师嫌疑提升
  if (deaths.some(d => room.exposedSeats && room.exposedSeats.has(d))) {
    s.roles['占卜师'] = Math.min(100, s.roles['占卜师'] + 15);
  }

  // 锁着的空房不直接指向某个狼种：锁门只阻挡进入，和狼人身份没有必然关系。

  // 真话身份声称：四人身份齐全时，剩余存活玩家就是狼
  const claims = room.roleClaims || {};
  const claimedRoles = new Set(Object.values(claims));
  const claimedSeats = new Set(Object.keys(claims).map(Number));
  if (claimedRoles.size >= 4) {
    for (const p of room.players) {
      const gp = g.players[p.seat - 1];
      if (!gp || !gp.alive || p.seat === s.seat) continue;
      if (!claimedSeats.has(p.seat)) {
        noteSuspicion(s, p.seat, 100 - (s.players[p.seat] || 20), '四个好人身份齐全，剩余未声称者直接定狼');
        s.players[p.seat] = 100;
      }
    }
  }

  // 真话模式校准：只对该 AI 合法知道的死者房间加同房嫌疑
  for (const d of deaths) {
    const rr = roomOf(g, d);
    if (!rr) continue;
    const known = aiKnownDeathRoom(room, s.seat, d);
    if (!known) continue;
    if (!known.length) continue;
    const add = known.length === 1 ? AI_DEATH_SINGLE_BONUS : AI_DEATH_MULTI_BONUS;
    for (const id of known) {
      if (id === s.seat) continue;
      const before = s.players[id] || 20;
      s.players[id] = Math.min(100, before + add);
      noteSuspicion(s, id, s.players[id] - before, known.length === 1 ? '死者房间唯一室友' : '死者房间同房者');

    }
  }

  // 胆小鬼 锁了有人的房间：只有当时在该房间的 AI 才知道房内人
  const sl = g.skateLock;
  if (sl && sl.night === g.round - 1 && sl.occupants && sl.occupants.length &&
      roomOfSeat(g, s.seat) === sl.room &&
      deaths.length && deaths.some(d => !sl.occupants.includes(d))) {
    for (const id of sl.occupants) {
      if (s.players[id] != null) {
        const before = s.players[id];
        s.players[id] = Math.max(0, before - 10);
        noteSuspicion(s, id, s.players[id] - before, '胆小鬼锁门房内，排除嫌疑');
      }
    }
  }

  // 死者房间为空或房内人的嫌疑较低 → 只对该 AI 合法知道的房间生效
  for (const d of deaths) {
    const rr = roomOf(g, d);
    if (!rr) continue;
    const known = aiKnownDeathRoom(room, s.seat, d);
    if (!known) continue;
    const low = known.length === 0 || known.every(id => (s.players[id] || 20) < 40);
    if (low) {
      for (const id of known) {
        const before = s.players[id] || 20;
        s.players[id] = Math.min(100, before + AI_DEATH_LOW_BONUS);
        noteSuspicion(s, id, s.players[id] - before, '死者房内其他人的嫌疑仍偏低，追加同房嫌疑');
      }
    }
  }
}

function extractAccusedSeats(text) {
  const out = new Set();
  const t = String(text || '');
  const add = v => {
    const n = /^\d+$/.test(String(v)) ? Number(v) : cnNum(String(v));
    if (n >= 1 && n <= 5) out.add(n);
  };
  const patterns = [
    /(?:怀疑|认为|投给|投|票|出|是狼|像狼)[^。！？；\n]{0,12}?(?:玩家\s*([1-5一二三四五])|([1-5一二三四五])\s*号)/g,
    /玩家\s*([1-5一二三四五])\s*号?[^。！？；\n]{0,12}?(?:是狼|像狼|最像狼|要投|该出|有问题|可疑|在撒谎)/g,
    /([1-5一二三四五])\s*号[^。！？；\n]{0,12}?(?:是狼|像狼|最像狼|要投|该出|有问题|可疑|在撒谎)/g
  ];
  for (const re of patterns) {
    let m;
    while ((m = re.exec(t))) {
      const idx = m.index;
      const clause = t.slice(Math.max(0, idx - 18), Math.min(t.length, idx + m[0].length + 18));
      if (/(不是狼|不像狼|不怀疑|别投|保他|保玩家|捞)/.test(clause)) continue;
      add(m[1] || m[2]);
    }
  }
  return out;
}

function updateAISuspicionFromSpeech(room, speaker, text) {
  const g = room.game;
  if (!g || !speaker) return;
  ensureAISuspicion(room);
  const accused = extractAccusedSeats(text);
  for (const p of room.players.filter(x => x.isAI && x.seat !== speaker.seat)) {
    const s = room.aiSuspicion[p.seat];
    if (!s) continue;
    applyAISuspicionDay(room, s);
    let delta = 0;
    if (/(我不是狼|我是好人|相信我|别投我|我真的是好人|我拿的是好人)/.test(text)) delta += 0;
    if (/(我怀疑|我认为|投给|他是狼|狼是|出他|票他)/.test(text)) delta += 0;
    if (/(第[一二三四五六七八九十\d]+晚|第[一二三四五六七八九十\d]+个|敲|进房|锁|看到|名单)/.test(text)) delta += 0;
    if (/(不知道|没信息|没什么|先听|跳过|过)/.test(text)) delta += 0;
    if (/(先听公开信息|先听大家的发言|暂时没有补充|目前不锁定任何人|暂时不锁定|再给判断)/.test(text)) delta += 30;
    if (text.length < 10) delta += 0;
    s.players[speaker.seat] = Math.max(0, Math.min(100, (s.players[speaker.seat] || 20) + delta));
    for (const id of accused) {
      if (id === p.seat || id === speaker.seat) continue;
      const gp = g.players[id - 1];
      if (!gp || !gp.alive) continue;
      // 被公开指控就应该提高被指控者的嫌疑，而不是只在 40 分以上才加。
      // 同一轮同一指控者只加一次，避免刷屏式重复发言把分数堆爆。
      s.accusedMarks = s.accusedMarks || {};
      const mark = `${g.round}|${speaker.seat}|${id}`;
      if (s.accusedMarks[mark]) continue;
      s.accusedMarks[mark] = 1;
      const targetScore = s.players[id] || 20;
      const accuserScore = s.players[speaker.seat] || 20;
      const bump = accuserScore >= targetScore ? 3 : 6;
      s.players[id] = Math.min(100, targetScore + bump);
      noteSuspicion(s, id, s.players[id] - targetScore, `被玩家${speaker.seat}公开指控`);
    }
    if (accused.has(p.seat) && speaker.seat !== p.seat) {
      // 被公开点名怀疑时，AI 会对指控者产生一点反压，不让自己完全被动挨打。
      const before = s.players[speaker.seat] || 20;
      s.players[speaker.seat] = Math.min(100, before + 4);
      noteSuspicion(s, speaker.seat, s.players[speaker.seat] - before, `玩家${speaker.seat}点名怀疑我，反向加压`);
    }
    if (/(病原体|缄默者|多动症|占卜师)/.test(text) && /(我是|我拿|底牌|特殊)/.test(text)) {
      const m = text.match(/病原体|缄默者|多动症|占卜师/);
      if (m) s.roles[m[0]] = Math.min(100, s.roles[m[0]] + 3);
    }
  }
}

function aiSuspicionTop(room, seat) {
  ensureAISuspicion(room);
  const s = room.aiSuspicion[seat];
  if (!s) return null;
  applyAISuspicionDay(room, s);
  const g = room.game;
  let top = null;
  for (const p of room.players) {
    const gp = g && g.players[p.seat - 1];
    if (!gp || !gp.alive || p.seat === seat) continue;
    const score = s.players[p.seat] || 0;
    if (!top || score > top.score) top = { seat: p.seat, nickname: p.nickname, score };
  }
  return top;
}

function aiSuspicionSecond(room, seat, topSeat) {
  ensureAISuspicion(room);
  const s = room.aiSuspicion[seat];
  if (!s) return null;
  const g = room.game;
  let second = null;
  for (const p of room.players) {
    const gp = g && g.players[p.seat - 1];
    if (!gp || !gp.alive || p.seat === seat || p.seat === topSeat) continue;
    const score = s.players[p.seat] || 0;
    if (!second || score > second.score) second = { seat: p.seat, score };
  }
  return second;
}

function publicAccuserCount(room, target) {
  const g = room.game;
  if (!g || !target) return 0;
  const set = new Set();
  for (const m of (room.chat || [])) {
    if (m.round !== g.round || m.kind !== 'speech') continue;
    if (m.seat === target) continue;
    if (extractAccusedSeats(m.text).has(target)) set.add(m.seat);
  }
  return set.size;
}

function aiShouldOpenVote(room, seat) {
  const top = aiSuspicionTop(room, seat);
  if (!top) return false;
  const second = aiSuspicionSecond(room, seat, top.seat);
  const margin = Math.max(0, top.score - (second ? second.score : 0));
  // 公开讨论本身能推动投票：2 人以上点名，或 1 人点名且嫌疑已高于基线，就值得开票。
  const accusers = publicAccuserCount(room, top.seat);
  if (accusers >= 2) return true;
  if (accusers >= 1 && top.score >= 26) return true;
  return top.score + margin >= 54;
}

function ensureAIRoomMaps(room) {
  if (!room.aiRoomMaps) room.aiRoomMaps = {};
  for (const p of room.players.filter(x => x.isAI)) {
    if (!room.aiRoomMaps[p.seat]) room.aiRoomMaps[p.seat] = { facts: [], contradictions: [] };
  }
}

function cnNum(s) {
  const map = { '一': 1, '二': 2, '三': 3, '四': 4, '五': 5, '六': 6, '七': 7, '八': 8, '九': 9 };
  return /^\d+$/.test(s) ? Number(s) : (map[s] || null);
}

function extractRoomFacts(text, g, speakerOrder) {
  const facts = [];
  if (!text) return facts;
  // 注意：发言顺序（第几个说话）不等于夜间行动顺序（第几个敲门）。
  // 没有明确说“第几个行动/进房”时 order 必须是 null，否则会把两个真话误判成矛盾。
  let night = g.round;
  let order = null;
  const clauses = String(text).split(/[；;。！？\n，,]/).map(x => x.trim()).filter(Boolean);
  for (const clause of clauses) {
    const nm = clause.match(/第\s*([1-7一二三四五六七])\s*(?:晚|夜)/);
    if (nm) { night = cnNum(nm[1]); order = null; }
    else if (/昨晚|昨夜|今晚|今夜/.test(clause)) { night = g.round; order = null; }
    const om = clause.match(/第\s*([1-9一二三四五六七八九])\s*个(?!发言)/);
    if (om) order = cnNum(om[1]);
    const re = /([ABC])\s*房/g;
    let m;
    const seen = new Set();
    while ((m = re.exec(clause))) {
      const room = m[1];
      let kind = null;
      let value = null;
      const unlocked = /没锁|未锁|不锁|没上锁|未上锁/.test(clause);
      const locked = /锁(?:上|了|住|门)|已锁|上锁|锁\s*[ABC]\s*房/.test(clause);
      if (unlocked) kind = 'unlock';
      else if (locked) kind = 'lock';
      else if (/进(?:入|了|去)?/.test(clause) && !/没进|不进|未进/.test(clause)) kind = 'enter';
      else if (/敲/.test(clause)) {
        kind = 'knock';
        if (/没人|没有人/.test(clause)) value = 'empty';
        else if (/有人|有玩家/.test(clause)) value = 'occupied';
      } else if (/没人|没有人|有人|有玩家/.test(clause)) {
        kind = 'state';
        value = /没人|没有人/.test(clause) ? 'empty' : 'occupied';
      }
      if (!kind) continue;
      const key = `${night}|${room}|${kind}|${value || ''}|${order || ''}`;
      if (seen.has(key)) continue;
      seen.add(key);
      facts.push({ night, room, kind, value, order, sourceSeat: null, text: clause });
    }
  }
  return facts;
}

// 返回 true 表示两条“真话”在同一晚、同一房间、可比较的行动顺序上不可能同时成立。
// 只比较明确说出“第几个行动”的事实；发言顺序不能拿来代替行动顺序。
function roomFactConflict(a, b) {
  if (!a || !b) return false;
  if (a.night !== b.night || a.room !== b.room) return false;
  if (a.sourceSeat != null && b.sourceSeat != null && a.sourceSeat === b.sourceSeat) return false;
  if (a.order == null || b.order == null) return false;
  // 先锁后进：进的人不可能进去。
  if (a.kind === 'lock' && b.kind === 'enter' && a.order < b.order) return true;
  if (a.kind === 'enter' && b.kind === 'lock' && b.order < a.order) return true;
  // 门一旦锁上，本夜不会自动解锁；先有人报告没锁、之后又报告锁上，是正常的。
  if (a.kind === 'lock' && b.kind === 'unlock' && a.order <= b.order) return true;
  if (a.kind === 'unlock' && b.kind === 'lock' && b.order <= a.order) return true;
  // 房间里已经有人之后，不可能又变成“没人”；反过来“先没人、后进入”是正常的。
  if (a.kind === 'state' && a.value === 'empty' && b.kind === 'enter' && b.order < a.order) return true;
  return false;
}

function updateAIRoomMapsFromSpeech(room, member, text) {
  const g = room.game;
  if (!g || !member || !room.speech) return;
  ensureAIRoomMaps(room);
  ensureAISuspicion(room);
  const order = room.speech.index + 1;
  const ownOrder = Array.isArray(g.order) ? g.order.indexOf(member.seat) + 1 : 0;
  const facts = extractRoomFacts(text, g, order).map(f => {
    // 如果这句话是在说自己的行动，而没说“第几个”，可以用公开的本夜行动顺序补上；
    // 如果说的是别人，不能拿说话者的顺序硬套。
    const others = [...String(f.text || '').matchAll(/玩家\s*(\d+)/g)]
      .map(m => Number(m[1])).filter(id => id !== member.seat);
    const factOrder = f.order != null ? f.order : (ownOrder > 0 && !others.length ? ownOrder : null);
    return { ...f, order: factOrder, sourceSeat: member.seat };
  });
  for (const p of room.players.filter(x => x.isAI)) {
    const map = room.aiRoomMaps[p.seat];
    if (!map) continue;
    const su = room.aiSuspicion[p.seat];
    for (const fact of facts) {
      let conflict = null;
      for (const old of map.facts) {
        if (roomFactConflict(fact, old)) { conflict = old; break; }
      }
      if (conflict && su) {
        const key = `${conflict.night}|${conflict.room}|${conflict.sourceSeat}|${fact.sourceSeat}`;
        if (!map.contradictions.includes(key)) {
          map.contradictions.push(key);
          // 绝对矛盾：两边都较大幅度提高，避免只冤一方。
          const b1 = su.players[conflict.sourceSeat] || 30;
          const b2 = su.players[fact.sourceSeat] || 30;
          su.players[conflict.sourceSeat] = Math.min(100, b1 + 24);
          su.players[fact.sourceSeat] = Math.min(100, b2 + 24);
          noteSuspicion(su, conflict.sourceSeat, su.players[conflict.sourceSeat] - b1, '房间时间线与另一名玩家绝对矛盾');
          noteSuspicion(su, fact.sourceSeat, su.players[fact.sourceSeat] - b2, '房间时间线与另一名玩家绝对矛盾');
        }
      }
      map.facts.push(fact);
    }
  }
}

function aiContradictionHint(room, seat) {
  ensureAIRoomMaps(room);
  const map = room.aiRoomMaps[seat];
  if (!map || !map.contradictions.length) {
    return '当前没有可用的“绝对矛盾”线索。没有绝对矛盾时，不要硬指控；只报信息或提问。';
  }
  const out = [];
  for (const key of map.contradictions.slice(-3)) {
    const [night, room, a, b] = key.split('|');
    const facts = map.facts.filter(f => Number(f.night) === Number(night) && f.room === room &&
      [Number(a), Number(b)].includes(Number(f.sourceSeat)));
    const lines = facts.map(f => `玩家${f.sourceSeat}说“${f.text}”`).join('；');
    out.push(`第${night}晚 ${room}房：${lines}。这两条在行动顺序上不可能同时为真，target 可选玩家${a}或玩家${b}，用这两条公开发言做两条 claims。`);
  }
  return out.join('\n');
}

function aiRoomMapText(room, seat, speechOnly) {
  ensureAIRoomMaps(room);
  const map = room.aiRoomMaps[seat];
  if (!map || !map.facts.length) return '你的房间时间线：目前还没有可整理的公开房间信息。';
  const gRound = room.game ? room.game.round : 0;
  const nights = {};
  for (const f of map.facts) {
    if (speechOnly && f.night < gRound - 1) continue;
    nights[f.night] = nights[f.night] || {};
    nights[f.night][f.room] = nights[f.night][f.room] || [];
    nights[f.night][f.room].push(f);
  }
  const lines = [];
  for (const night of Object.keys(nights).map(Number).sort((a, b) => a - b)) {
    lines.push(`第${night}晚：`);
    for (const room of ['A', 'B', 'C']) {
      const facts = (nights[night][room] || []).slice().sort((a, b) => (a.order || 99) - (b.order || 99));
      if (!facts.length) continue;
      const txt = facts.map(f => {
        const ord = f.order ? `第${f.order}个 ` : '';
        if (f.kind === 'lock') return `${ord}玩家${f.sourceSeat} 锁门`;
        if (f.kind === 'enter') return `${ord}玩家${f.sourceSeat} 进入`;
        if (f.kind === 'knock') return `${ord}玩家${f.sourceSeat} 敲门${f.value === 'empty' ? '：没人' : f.value === 'occupied' ? '：有人' : ''}`;
        return `${ord}玩家${f.sourceSeat} 说${f.value === 'empty' ? '没人' : '有人'}`;
      }).join('；');
      const conflict = map.contradictions.some(k => k.startsWith(`${night}|${room}|`));
      lines.push(`  ${room}房：${txt}${conflict ? ' ⚠存在矛盾' : ''}`);
    }
  }
  return `你的房间时间线（根据公开发言整理；同一晚锁门只阻止锁门之后的进入）：\n${lines.join('\n')}`;
}

function aiMustHideIdentity(room, seat) {
  ensureAISuspicion(room);
  if (room.exposedSeats && room.exposedSeats.size >= 2) return true;
  const s = room.aiSuspicion[seat];
  if (!s) return false;
  applyAISuspicionDay(room, s);
  return (s.roles['占卜师'] || 0) >= AI_IDENTITY_HIDE_THRESHOLD;
}

function aiSanitizeIdentity(room, seat, text) {
  if (!aiMustHideIdentity(room, seat)) return text;
  const parts = String(text || '').split(/(?<=[。！？；])/);
  const kept = [];
  for (const raw of parts) {
    const s = raw.trim();
    if (!s) continue;
    if (/(我是(?:情侣|老师|班长|胆小鬼|占卜师|狼人|狼|好人)|我的身份|我的技能|我拿(?:的)?是|底牌|我抽到)/.test(s)) continue;
    kept.push(s);
  }
  const out = kept.join('').trim();
  if (out) return out;
  const fallbacks = [
    '我先报公开行动，不展开身份。',
    '这轮只核对房间和顺序，身份先不展开。',
    '我先按公开时间线说，身份信息暂不展开。'
  ];
  return fallbacks[seat % fallbacks.length];
}

function speechContradictsRoomMap(room, seat, text) {
  const g = room.game;
  if (!g || !room.speech) return false;
  ensureAIRoomMaps(room);
  const map = room.aiRoomMaps[seat];
  if (!map) return false;
  const ownOrder = Array.isArray(g.order) ? g.order.indexOf(seat) + 1 : 0;
  const facts = extractRoomFacts(text, g, room.speech.index + 1).map(f => {
    const others = [...String(f.text || '').matchAll(/玩家\s*(\d+)/g)]
      .map(m => Number(m[1])).filter(id => id !== seat);
    const factOrder = f.order != null ? f.order : (ownOrder > 0 && !others.length ? ownOrder : null);
    return { ...f, order: factOrder, sourceSeat: seat };
  });
  for (const fact of facts) {
    for (const old of map.facts) {
      if (old.sourceSeat !== seat && roomFactConflict(fact, old)) return true;
    }
  }
  return false;
}

function publicSuspicionItems(room, seat, target) {
  ensureAISuspicion(room);
  const s = room.aiSuspicion[seat];
  if (!s || !target) return { total: 0, items: [] };
  applyAISuspicionDay(room, s);
  const total = Number(s.players[target] || 0);
  const raw = Array.isArray(s.breakdown && s.breakdown[target]) ? s.breakdown[target] : [];
  const items = raw
    .filter(x => x && Number(x.delta) > 0 && !/监管|撤回|计划|辩解/.test(String(x.reason || '')))
    .slice(-4)
    .map(x => ({ delta: Number(x.delta), reason: String(x.reason || '公开线索') }));
  if (!items.length && total > 20) {
    items.push({ delta: total - 20, reason: '公开行动、死亡房间或房间时间线线索' });
  }
  return { total, items };
}

function attachTeacherEvidence(room, member, plan, legal) {
  if (!plan || !legal || legal.ownRole !== '老师') return plan;
  const skills = (legal.ownActions || [])
    .filter(e => /窥视|追查|巡逻/.test(String(e.text || '')))
    .slice(-2);
  if (!skills.length) return plan;
  plan.claims = Array.isArray(plan.claims) ? plan.claims : [];
  for (const e of skills) {
    if (plan.claims.some(c => String(c && c.text || '').includes(String(e.text || '').slice(0, 12)))) continue;
    plan.claims.unshift({
      id: 'teacher-' + e.id,
      text: e.text,
      sourceType: 'own_skill',
      sourceId: e.id,
      round: e.round,
      speaker: member.seat
    });
  }
  plan.claims = plan.claims.slice(0, 4);
  return plan;
}

function attachSuspicionEvidence(room, member, plan) {
  if (!plan || !['suspect', 'accuse'].includes(plan.intent)) return plan;
  const target = Number(plan.target);
  if (!target || target === member.seat) return plan;
  const ev = publicSuspicionItems(room, member.seat, target);
  if (ev.total > 20 && ev.items.length) {
    plan.suspectScore = { total: ev.total, items: ev.items };
  } else {
    // 模型自己填的分数不能绕过真实内部分数。
    delete plan.suspectScore;
  }
  return plan;
}

function aiAccusersText(room, seat) {
  const g = room.game;
  if (!g) return '';
  const rows = [];
  const seen = new Set();
  for (const m of (room.chat || []).slice(-24)) {
    if (m.seat === seat || m.kind !== 'speech') continue;
    if (!extractAccusedSeats(m.text).has(seat)) continue;
    if (seen.has(m.seat)) continue;
    seen.add(m.seat);
    rows.push(`玩家${m.seat}（${m.nickname}）说：“${String(m.text || '').slice(0, 80)}”`);
  }
  if (!rows.length) return '目前没有人公开怀疑你。';
  return `你正在被这些玩家公开怀疑，必须回应/解释，不能只报信息：\n${rows.join('\n')}`;
}

function aiSuspicionText(room, seat) {
  ensureAISuspicion(room);
  const s = room.aiSuspicion[seat];
  if (!s) return '';
  applyAISuspicionDay(room, s);
  const players = room.players
    .filter(p => p.seat !== seat)
    .map(p => {
      const gp = room.game && room.game.players[p.seat - 1];
      if (!gp || !gp.alive) return null;
      return `玩家${p.seat}（${p.nickname}）：${s.players[p.seat] || 0}`;
    })
    .filter(Boolean)
    .join('、');
  const top = aiSuspicionTop(room, seat);
  const roles = AI_ROLE_SUSPICION_KEYS
    .map(k => `${k} ${s.roles[k] || 0}`)
    .join('、');
  const topLine = top && top.score > 20
    ? `当前最高：玩家${top.seat}（${top.nickname}）${top.score}${top.score >= AI_SUSPICION_THRESHOLD ? '，已达到狼人阈值' : ''}`
    : '当前没有高于初始 20 分的目标：所有人都只是基线嫌疑，不能因为某人发言多、是班长或出现平安夜就怀疑他。';
  const comps = top && s.breakdown && Array.isArray(s.breakdown[top.seat])
    ? s.breakdown[top.seat].slice(-6)
    : [];
  const breakdownLine = comps.length
    ? `最高目标的分数构成（可在解释指控时用自然语言引用，不要机械列公式）：初始20；` +
      comps.map(x => `${x.reason}${x.delta >= 0 ? '+' : ''}${x.delta}`).join('；')
    : '';
  return `你的内部嫌疑值（可用于解释指控，但不要泄露隐藏身份/别人私密信息；可以自然语言引用分数和构成）：\n玩家嫌疑：${players || '无'}\n${topLine}\n${breakdownLine}\n狼身份嫌疑：${roles}\n连续平安夜：${s.peacefulNights || 0}\n${aiAccusersText(room, seat)}`;
}

function buildAIChatMessages(room, member, info) {
  const g = room.game;
  const y = info.you || {};
  const camp = y.role === '狼' ? '狼人阵营' : '好人阵营';
  const system = `${AI_RULES}
${AI_TIMELINE_RULE}
${LOGIC.CHAIN_RULES}
${LOGIC.CONFIDENCE_RULES}
你是《宿舍杀》里的 AI 玩家，正在白天的公开讨论。你本局的身份是「${y.role}」（${camp}）。
你的发言风格：${AI_ROLE_STYLE[y.role] || '结合公开信息给证据型推理。'}
${y.role === '老师' ? '你是老师：只要本局你使用过窥视或追查，就必须在发言中公开结果（第几晚、房间、名单/死者房间），不能只报自己进房；如果当前处于身份隐藏状态，才只谈公开信息。' : ''}
不要和上一位 AI 用同一个句式或同一套模板；用符合你身份关注点的说法。
${aiMustHideIdentity(room, member.seat) ? '当前处于身份隐藏状态（已暴露身份的人达到 2 个，或“占卜师”嫌疑过高）：你的公开发言不要暴露自己的身份、技能、底牌，也不要引用自己的夜间行动/房间信息；只谈公开信息。' : ''}
${aiSpeechOrderText(room, member)}
发言要求：
1. 你的身份、技能和底牌不要公开；但可以公开自己的夜间行动、房间、敲门/进房/锁门信息，必须带第几晚和第几个行动，方便别人核对；狼可以撒谎；
   引用别人的发言时必须说“玩家X说……”，不能把其他人的信息当成自己亲眼所见；如果你用了其他 AI 的公开信息，也要点名来源；
   解释指控时，可以展示你给该玩家的内部嫌疑分及其主要来源（如“我给他 56 分：初始 20 + 死者房唯一室友 36”），但要用自然语言，不能机械列公式，也不能把隐藏身份/别人私密信息写进去；
2. 结论先行：第一句直接给怀疑对象或判断；第二句只给一条最关键的新证据；第三句只问一个最关键的补充；不要逐晚复述；
3. 只谈第 ${g.round} 晚和第 ${Math.max(1, g.round - 1)} 晚；不要重复别人刚说过的内容，不要列流水账，不要用“我先听/暂时不锁定/没有补充”；
4. 如果没有新信息，只报自己这一晚的房间/行动，或直接说“我没有新信息”，不要硬凑；
5. 用中文 2-3 句，总共不超过 120 字，只输出发言，不要输出 JSON 或标题。
${aiMemoryText(member.nickname)}
${aiSuspicionText(room, member.seat)}
${aiRoomMapText(room, member.seat, true)}
${aiRoomInferenceText(room, member, info)}
${aiRoleClaimsText(room, member.seat)}
${y.role === '狼' ? `你是狼人：必须伪装，不要只复述真实行动。用一条自洽的假房间/行动线把自己从死亡房间或锁门矛盾里挪开；敲门房和进房要一致，不要主动说“敲 A 没人却进 B”这种显眼的话；可以撒谎，但不能和公开进入/锁门记录硬矛盾，也不能自曝。你的座位是玩家${y.seat}；绝不能在公开发言中怀疑、指认、投票自己，不能把玩家${y.seat}当成别人分析；如果证据指向自己，要为自己解释并把矛头引向其他玩家。不要连续多天用同一句“敲X没人进X”，可以换成“在X房没看到人”“敲X有人就改去Y”等自洽版本。` : ''}`;
  const user = `现在是第 ${g.round} 天讨论。你的座位是玩家${y.seat}（${y.nickname || ''}）。
${aiMustHideIdentity(room, member.seat) ? '当前处于身份隐藏状态：不要报告自己的身份、技能、底牌，也不要报告自己的夜间行动/房间信息；只谈公开信息。' : `你的夜间行动记录（只列最近两晚；可以选择公开；必须带第几晚/第几个行动；不要直接报身份/技能/底牌；狼可以撒谎）：\n${aiPrivateLogText(info, true)}`}
${aiSpeechText(room, info, true)}
请生成你这一轮的公开发言：必须要给可核对的信息，可以推理剩余玩家身份/狼。
比较信息时先对齐同一天/同一晚，不要用后一晚的锁门状态否定前一晚的观察。`;
  return [{ role: 'system', content: system }, { role: 'user', content: user }];
}

function buildAIActionMessages(info, room) {
  const y = info.you || {};
  const camp = y.role === '狼' ? '狼人阵营' : '好人阵营';
  const options = (info.prompt.options || []).map(o =>
    `- ${o.id}${o.disabled ? '（不可用）' : ''}：${o.label}`
  ).join('\n');
  const publicTimeline = room ? room.events.filter(e => e.kind === 'system').slice(-20).map(e =>
    `第${e.round}回合${e.phase === 'night' ? '夜间' : '白天'}：${e.text}`
  ).join('\n') : '';
  const system = `${AI_RULES}
${AI_TIMELINE_RULE}
你是《宿舍杀》里的 AI 玩家，现在轮到你行动。你本局的身份是「${y.role}」（${camp}）。
只输出一个 JSON 对象，格式：{"action":"选项id","reason":"一句话理由"}。
action 必须从给出的合法选项中选择，且不能选 disabled 的选项。不要输出 JSON 以外的任何文字。
敲门和进房不要固定 A 门或 B 房，应该在合法选项中随机/根据局势均衡选择，避免每局都敲 A、进 B。
如果你是好人：进房时优先进入你敲过且确认没人的房间；如果敲到“有人”，尽量避开那个房间，因为里面可能有狼。如果你是狼，可以按自己的策略选择。
如果你是 胆小鬼：优先根据局势锁门，不能连续两晚锁；锁门只挡人不挡刀，能挡串寝和预言。
如果你是狼人：缄默者优先移形（标记同房玩家，下个夜晚视为同房，不占普通刀）、病原体优先感染，其次普通击杀/串寝/预言；没有攻击手段再侦察拿房间信息，不要空刀；不要连续两晚侦察；同房有其他玩家时也可以出刀。
${info.prompt.type === 'day_vote' ? '这是投票阶段：不要随机选。必须复用你最近一次公开发言的结论；如果改票，reason 要明确写改票理由。不要投给你刚公开发言中明确说像好人的人。' : ''}
${aiMemoryText(y.nickname)}
${aiSuspicionText(room, y.seat)}
${aiRoomMapText(room, y.seat)}
${aiRoomInferenceText(room, { seat: y.seat }, info)}
${aiRoleClaimsText(room, y.seat)}
${y.role === '狼' ? `你的击杀优先级（已击杀身份会移除）：${aiWolfKillPriority(room).join(' > ')}。按这个顺序，已击杀身份从列表移除。` : ''}`;
  const user = `你的私密信息：${aiPrivateText(info)}
当前阶段：${info.prompt.title || ''}
提示：${info.prompt.text || ''}
公开信息时间线：
${publicTimeline || '（暂无）'}
${aiNightOrderText(info)}
之前的公开发言：
${(info.chat || []).map(m => `第${m.round}天 ${m.nickname}：${m.text}`).join('\n') || '（暂无）'}
合法选项：
${options}
请选择你的行动。`;
  return [{ role: 'system', content: system }, { role: 'user', content: user }];
}

function parseAIAction(raw, info) {
  const m = String(raw || '').match(/\{[\s\S]*\}/);
  if (!m) return null;
  try {
    const obj = JSON.parse(m[0]);
    const action = String(obj.action || '');
    if (!action) return null;
    const ok = (info.prompt.options || []).some(o => o.id === action && !o.disabled);
    return ok ? action : null;
  } catch (e) {
    return null;
  }
}

function aiFallbackAction(room, info) {
  const opts = (info.prompt.options || []).filter(o => !o.disabled);
  if (!opts.length) return null;
  if (info.prompt.type === 'knock') {
    const choices = opts.filter(o => o.id.startsWith('knock:') || o.id.startsWith('peek:'));
    if (choices.length) return choices[Math.floor(Math.random() * choices.length)].id;
  }
  if (info.prompt.type === 'enter') {
    const choices = opts.filter(o => o.id.startsWith('enter:'));
    if (choices.length) return choices[Math.floor(Math.random() * choices.length)].id;
  }
  if (info.prompt.type === 'skate_lock') {
    const yes = opts.find(o => o.id === 'lock:yes');
    if (yes) return yes.id;
  }
  if (AI_MOCK) {
    if (info.prompt.type === 'laod_act') {
      const yes = opts.find(o => o.id === 'vote:yes');
      if (yes) return yes.id;
    }
    if (info.prompt.type === 'day_vote') {
      const target = opts.find(o => o.id.startsWith('vote:') && o.id !== 'vote:none');
      if (target) return target.id;
    }
  }
  const safe = opts.find(o => /none|skip|不行动|弃票|不声明/.test(o.label));
  return (safe || opts[0]).id;
}

function aiRandomMove(room, info, seat) {
  const isKnock = info.prompt.type === 'knock';
  const prefixes = isKnock ? ['knock:', 'peek:'] : ['enter:'];
  const opts = (info.prompt.options || []).filter(o =>
    !o.disabled && prefixes.some(p => o.id.startsWith(p))
  );
  if (!opts.length) return null;
  if (!room.ai.lastMoves) room.ai.lastMoves = {};
  const key = seat + ':' + info.prompt.type;
  const last = room.ai.lastMoves[key];
  const pool = opts.length > 1 && Math.random() > 0.2 ? opts.filter(o => o.id !== last) : opts;
  const pick = pool[Math.floor(Math.random() * pool.length)];
  room.ai.lastMoves[key] = pick.id;
  return pick.id;
}

function aiChooseWolfSpecial(info) {
  const opts = (info.prompt.options || []).filter(o => !o.disabled && o.id.startsWith('special:'));
  if (!opts.length) return null;
  // 四个特殊身份都要能出现；不要长期排除缄默者，否则玩家几乎见不到雾隐/移形。
  return opts[Math.floor(Math.random() * opts.length)].id;
}

function aiChoose胆小鬼Lock(info) {
  const opts = (info.prompt.options || []).filter(o => !o.disabled);
  if (!opts.length) return null;
  const no = opts.find(o => o.id === 'lock:no');
  const yes = opts.find(o => o.id === 'lock:yes');
  if ((info.round || 1) <= 2 && no) return no.id;
  return yes ? yes.id : (no ? no.id : opts[0].id);
}

function teacherIsLate(room, seat) {
  const g = room.game;
  if (!g || !Array.isArray(g.order)) return false;
  const pos = g.order.indexOf(seat) + 1;
  return seat >= 4 || pos >= 4;
}

function aiChooseTeacherPeek(room, info, seat) {
  const opts = (info.prompt.options || []).filter(o => !o.disabled && o.id.startsWith('peek:'));
  if (!opts.length) return null;
  const g = room.game;
  const top = aiSuspicionTop(room, seat);
  if (top) {
    const tr = roomOfSeat(g, top.seat);
    const o = tr && opts.find(x => x.id === 'peek:' + tr);
    if (o) return o.id;
  }
  return opts[Math.floor(Math.random() * opts.length)].id;
}

function aiChooseJleAction(room, info, seat) {
  const g = room.game;
  if (!g) return aiFallbackAction(room, info);
  const opts = (info.prompt.options || []).filter(o => !o.disabled);
  const poisonOpts = opts.filter(o => o.id.startsWith('poison:') && o.id !== 'poison:none');
  if (poisonOpts.length) {
    // 有半数以上玩家公开指认同一个人，且自己对其嫌疑不低，就在能毒到的情况下直接毒。
    const alive = g.players.filter(p => p.alive).length;
    const need = Math.max(1, Math.ceil(alive / 2));
    const counts = {};
    for (const m of (room.chat || [])) {
      if (m.round !== g.round || m.kind !== 'speech' || m.seat === seat) continue;
      const accuser = g.players[m.seat - 1];
      if (!accuser || !accuser.alive) continue;
      for (const id of extractAccusedSeats(m.text)) {
        if (id === seat) continue;
        counts[id] = counts[id] || new Set();
        counts[id].add(m.seat);
      }
    }
    const s = room.aiSuspicion && room.aiSuspicion[seat];
    let best = null, bestCount = 0, bestScore = -1;
    for (const o of poisonOpts) {
      const id = Number(o.id.split(':')[1]);
      const cnt = counts[id] ? counts[id].size : 0;
      const score = s ? (s.players[id] || 20) : 20;
      if (cnt >= need && score >= 20 && (cnt > bestCount || (cnt === bestCount && score > bestScore))) {
        best = o.id; bestCount = cnt; bestScore = score;
      }
    }
    if (best) return best;
    return 'poison:none';
  }

  const markOpts = opts.filter(o => o.id.startsWith('mark:') && o.id !== 'mark:none');
  if (!markOpts.length) return aiFallbackAction(room, info);
  const claims = room.roleClaims || {};
  const claimedSeats = new Set(Object.keys(claims).map(Number));
  const lastMarked = g.jle && g.jle.lastMarked;
  const scoreOf = id => {
    const s = room.aiSuspicion && room.aiSuspicion[seat];
    return s ? (s.players[id] || 20) : 20;
  };
  // 优先标记报过身份的人；如果上一晚已经是同一人，换另一个报身份的。
  const claimed = markOpts
    .map(o => Number(o.id.split(':')[1]))
    .filter(id => id !== seat && claimedSeats.has(id) && id !== lastMarked);
  const otherClaimed = claimed.length ? claimed : markOpts
    .map(o => Number(o.id.split(':')[1]))
    .filter(id => id !== seat && claimedSeats.has(id));
  if (otherClaimed.length) {
    otherClaimed.sort((a, b) => scoreOf(b) - scoreOf(a));
    return 'mark:' + otherClaimed[0];
  }
  // 没有报身份的人，按用户要求标记嫌疑分最低的存活玩家。
  const others = markOpts
    .map(o => Number(o.id.split(':')[1]))
    .filter(id => id !== seat);
  others.sort((a, b) => scoreOf(a) - scoreOf(b));
  if (others.length) return 'mark:' + others[0];
  return opts.find(o => o.id.startsWith('mark:'))?.id || 'mark:none';
}

function aiChooseEnter(room, info, seat) {
  const allOpts = (info.prompt.options || []).filter(o => !o.disabled && o.id.startsWith('enter:'));
  if (!allOpts.length) return null;
  const g = room.game;
  const legal = allOpts.filter(o => E._internal.canEnter(g, seat, o.id.slice(6)));
  if (!legal.length) return allOpts[0].id;
  const ei = g && g.enterInfo;
  const isGood = (info.you || {}).role !== '狼';
  let pool = legal.slice();
  if (!isGood) {
    // 狼人知道自己的身份和公开信息，按击杀优先级选目标房间；这比纯随机进房更接近“会玩”。
    for (const role of aiWolfKillPriority(room)) {
      const target = g.players.find(p => p.role === role && p.alive);
      if (!target) continue;
      const tr = roomOfSeat(g, target.id);
      if (tr && legal.some(o => o.id === 'enter:' + tr)) return 'enter:' + tr;
    }
    const accuser = room.chat
      .filter(m => m.seat !== seat && extractAccusedSeats(m.text).has(seat))
      .map(m => m.seat)
      .find(id => {
        const tr = roomOfSeat(g, id);
        return tr && legal.some(o => o.id === 'enter:' + tr);
      });
    if (accuser) {
      const tr = roomOfSeat(g, accuser);
      if (tr) return 'enter:' + tr;
    }
  }
  if (isGood && ei && ei.playerId === seat) {
    if (ei.knockedRoom && ei.knockedAnswer === '没人') {
      const emptySelf = pool.find(o => o.id === 'enter:' + ei.knockedRoom);
      if (emptySelf) return emptySelf.id;
    }
    if (ei.peekedRoom && (!ei.peekedOccupants || ei.peekedOccupants.length === 0)) {
      const emptyPeek = pool.find(o => o.id === 'enter:' + ei.peekedRoom);
      if (emptyPeek) return emptyPeek.id;
    }
    if (ei.knockedRoom && ei.knockedAnswer === '有人') {
      pool = pool.filter(o => o.id !== 'enter:' + ei.knockedRoom);
    }
    if (ei.peekedRoom && ei.peekedOccupants && ei.peekedOccupants.length > 0) {
      pool = pool.filter(o => o.id !== 'enter:' + ei.peekedRoom);
    }
  }
  if (!pool.length) pool = legal.slice();
  if (!room.ai.lastMoves) room.ai.lastMoves = {};
  const key = seat + ':enter';
  const last = room.ai.lastMoves[key];
  const prefer = pool.length > 1 && Math.random() > 0.2 ? pool.filter(o => o.id !== last) : pool;
  const pick = prefer[Math.floor(Math.random() * prefer.length)];
  room.ai.lastMoves[key] = pick.id;
  return pick.id;
}

async function runAIAction(room, client, info) {
  const key = room.ai.actionKey;
  if (room.paused) { room.ai.actionKey = null; return; }
  const epoch = room.pauseEpoch || 0;
  if (process.env.AI_DEBUG === '1') log(`[ai-debug] runAIAction start ${client.nickname} type=${info.prompt.type}`);
  try {
    let action = null;
    // 这些步骤只是“知道了/确认”，不需要模型推理；走 API 只会增加卡住风险。
    const autoAck = (info.prompt.options || []).find(o =>
      !o.disabled && /^(confirm|feedback|patrolresult|scoutresult):/.test(o.id));
    if (autoAck) action = autoAck.id;
    if (!action && info.prompt.type === 'day_vote') {
      const top = aiSuspicionTop(room, client.seat);
      // 有高于初始 20 分的明确目标就按嫌疑投；不要等到 60 分才用推理结果。
      if (top && top.score > 20 && top.seat !== client.seat) {
        action = 'vote:' + top.seat;
      }
    }
    if (action) {
      // 内部嫌疑值已锁定目标，直接按锁定投票
    } else if (info.prompt.type === 'knock') {
      const krole = room.game && room.game.players[client.seat - 1] && room.game.players[client.seat - 1].role;
      if (krole === '老师' && teacherIsLate(room, client.seat)) {
        action = aiChooseTeacherPeek(room, info, client.seat);
      }
      if (!action) action = aiRandomMove(room, info, client.seat);
    } else if (info.prompt.type === 'enter') {
      action = aiChooseEnter(room, info, client.seat);
    } else if (info.prompt.type === 'laod_act') {
      action = aiShouldOpenVote(room, client.seat) ? 'vote:yes' : 'vote:no';
    } else if (info.prompt.type === 'wolf_special') {
      action = aiChooseWolfSpecial(info);
    } else if (info.prompt.type === 'wolf_choice') {
      const opts = info.prompt.options || [];
      const killOpt = opts.find(o => o.id === 'wolf:kill' && !o.disabled);
      const infectOpt = opts.find(o => o.id === 'wolf:infect' && !o.disabled);
      if (room.game && room.game.wolfSpecial === '病原体') {
        const yk = room.ai.yemingKills || 0;
        const healthy = room.game.players.filter(p => p.alive && p.role !== '狼' && !p.infected).length;
        // 引擎模拟：先刀 4 晚再转感染，狼胜率明显高于“先感染”或“刀 2 晚就感染”。
        // 但如果只剩 1 个健康好人，感染能直接达成病原体胜利，必须优先感染。
        if (healthy <= 1 && infectOpt) action = 'wolf:infect';
        else if (yk < 4) action = killOpt ? 'wolf:kill' : (infectOpt ? 'wolf:infect' : null);
        else action = infectOpt ? 'wolf:infect' : (killOpt ? 'wolf:kill' : null);
      }
      if (!action) {
        const priority = ['wolf:yixing', 'wolf:infect', 'wolf:kill', 'wolf:chuancin', 'wolf:prophet', 'wolf:scout'];
        const picked = priority.map(id => opts.find(o => o.id === id && !o.disabled)).find(Boolean);
        if (picked) action = picked.id;
      }
    } else if (info.prompt.type === 'wolf_kill') {
      const claims = room.roleClaims || {};
      const opts = info.prompt.options || [];
      for (const role of aiWolfKillPriority(room)) {
        const seat = Object.entries(claims).find(([, r]) => r === role);
        if (!seat) continue;
        const target = Number(seat[0]);
        const o = opts.find(x => x.id === 'kill:' + target && !x.disabled);
        if (o) { action = o.id; break; }
      }
      if (!action) {
        // 没有公开身份时，优先杀掉公开指控过狼的人：他们既在带节奏，也更可能在白天推动投票。
        const accusers = room.chat
          .filter(m => m.seat !== client.seat && extractAccusedSeats(m.text).has(client.seat))
          .map(m => m.seat);
        for (const target of [...new Set(accusers)]) {
          const o = opts.find(x => x.id === 'kill:' + target && !x.disabled);
          if (o) { action = o.id; break; }
        }
      }
    } else if (info.prompt.type === 'skate_lock') {
      action = aiChoose胆小鬼Lock(info);
    } else if (info.prompt.type === 'jle_act') {
      action = aiChooseJleAction(room, info, client.seat);
    } else if (info.prompt.type === 'zhangfei_patrol') {
      // 追查步骤只在“首个死者后的下一晚起、且未使用”出现，出现就使用。
      action = (info.prompt.options || []).find(o => o.id === 'patrol:use' && !o.disabled)?.id;
    } else if (info.prompt.type === 'wolf_infect') {
      action = (info.prompt.options || []).find(o => o.id.startsWith('infect:') && !o.disabled)?.id;
    } else if (info.prompt.type === 'wolf_chuancin_room') {
      action = (info.prompt.options || []).find(o => o.id.startsWith('chuancinroom:') && o.id !== 'chuancinroom:none' && !o.disabled)?.id;
    } else if (info.prompt.type === 'wolf_chuancin_kill') {
      action = (info.prompt.options || []).find(o => o.id.startsWith('chuancinkill:') && o.id !== 'chuancinkill:none' && !o.disabled)?.id;
    } else if (info.prompt.type === 'wolf_prophet_target') {
      action = (info.prompt.options || []).find(o => o.id.startsWith('prophettarget:') && !o.disabled)?.id;
    } else if (info.prompt.type === 'wolf_prophet_role') {
      action = (info.prompt.options || []).find(o => o.id.startsWith('prophetrole:') && !o.disabled)?.id;
    } else if (info.prompt.type === 'wolf_scout_room') {
      action = (info.prompt.options || []).find(o => o.id.startsWith('scoutroom:') && !o.disabled)?.id;
    } else if (info.prompt.type === 'wolf_yixing_target') {
      action = (info.prompt.options || []).find(o => o.id.startsWith('yixing:') && !o.disabled)?.id;
    } else if (AI_MOCK) {
      action = aiFallbackAction(room, info);
    } else {
      const raw = await deepseekChat(buildAIActionMessages(info, room), { temperature: 0.2, max_tokens: 220 });
      action = parseAIAction(raw, info);
    }
    if (!action) action = aiFallbackAction(room, info);
    if (!action) return;
    // AI 绝不能投自己：模型偶尔会输出 vote:自己的座位，这里强制改掉。
    if (info.prompt.type === 'day_vote' && action === 'vote:' + client.seat) {
      const top = aiSuspicionTop(room, client.seat);
      const opts = (info.prompt.options || []).filter(o =>
        !o.disabled && o.id.startsWith('vote:') && o.id !== 'vote:none' && o.id !== 'vote:' + client.seat);
      const alt = top ? opts.find(o => o.id === 'vote:' + top.seat) : null;
      action = alt ? alt.id : (opts.length ? opts[Math.floor(Math.random() * opts.length)].id : 'vote:none');
    }
    if (info.prompt.type === 'enter' && room.ai.lastEnter && action === 'enter:' + room.ai.lastEnter) {
      const alts = (info.prompt.options || []).filter(o => !o.disabled && o.id.startsWith('enter:') && o.id !== action);
      if (alts.length) action = alts[Math.floor(Math.random() * alts.length)].id;
    }
    if (!room.game || room.game.winner || activeSeat(room.game) !== client.seat) return;
    if (room.paused || (room.pauseEpoch || 0) !== epoch) { room.ai.actionKey = null; return; }
    if (process.env.AI_DEBUG === '1') log(`[ai-debug] runAIAction choose ${client.nickname} ${action}`);
    const beforeIdx = room.game.enterIdx;
    handleAction(client, action);
    if (info.prompt.type === 'wolf_kill' && action.startsWith('kill:')) {
      room.ai.yemingKills = (room.ai.yemingKills || 0) + 1;
    }    if (info.prompt.type === 'enter' && room.game && room.game.step && room.game.step.type === 'enter') {
      if (room.game.enterIdx === beforeIdx) room.ai.lastEnter = action.split(':')[1];
      else room.ai.lastEnter = null;
    } else if (info.prompt.type === 'enter') {
      room.ai.lastEnter = null;
    }
  } catch (e) {
    log('[ai] action failed: ' + e.message);
    try {
      const fallback = aiFallbackAction(room, info);
      if (fallback && room.game && !room.game.winner && activeSeat(room.game) === client.seat) {
        handleAction(client, fallback);
      }
    } catch (e2) {
      log('[ai] fallback failed: ' + e2.message);
    }
  } finally {
    if (room.ai.actionKey === key) room.ai.actionKey = null;
  }
}

async function runAIChat(room, member) {
  // 旧版自由讨论用的 AI 聊天已停用；现在由 runAISpeech 在轮到 AI 时发言。
}

function aiTick() {
  if (!DEEPSEEK_API_KEY && !AI_MOCK) return;
  for (const room of rooms.values()) {
    if (room.paused) continue;
    const g = room.game;
    if (!g || g.winner) continue;
    if (!room.players.some(p => p.isAI)) continue;
    if (!room.ai) room.ai = { actionKey: null, chatKey: '', posted: new Set(), readyAt: new Map(), chatBusy: false, enterTry: 0, lastEnter: null, yemingKills: 0, wolfKilledRoles: [] };

    if (g.step.type === 'day_lastwords') {
      const lwAI = room.players.find(p => p.seat === g.step.data.playerId && p.isAI);
      if (lwAI && room.ai.lastWordsKey !== stepKey(g)) {
        room.ai.lastWordsKey = stepKey(g);
        runAILastWords(room, lwAI);
      }
      continue;
    }

    if (g.step.type === 'day_discuss' && room.speech) {
      const sp = room.speech;
      const cur = room.players.find(p => p.seat === sp.current);
      if (cur && cur.isAI) {
        const age = sp.started ? Date.now() - sp.started : 0;
        const alreadySpoke = room.chat.some(m => m.kind === 'speech' && m.seat === cur.seat && m.round === g.round);
        if (!sp.aiDone && age > AI_SPEECH_MAX_MS) {
          // 硬超时兜底：即使 DeepSeek/监管接口长时间不返回，也必须让这一轮继续走。
          sp.aiBusy = false;
          if (!alreadySpoke) speechAdd(room, cur, aiFallbackSpeech(room, cur));
          sp.aiDone = true;
          sp.deadline = Date.now() + AI_SPEECH_DISPLAY_MS;
          if (sp.timer) clearTimeout(sp.timer);
          sp.timer = setTimeout(() => {
            if (room.speech === sp && sp.current === cur.seat) speechAdvance(room);
          }, AI_SPEECH_DISPLAY_MS);
          log(`[ai] ${room.code} ${cur.nickname} 发言超时，已用信息兜底并推进`);
          broadcastRoom(room);
          continue;
        }
        if (sp.aiDone && sp.deadline && Date.now() > sp.deadline + 5000) {
          speechAdvance(room);
          continue;
        }
      }
    }

    if (room.deadline && Date.now() > room.deadline + 15000) {
      const action = g.step.type === 'day_announce' ? 'day:continue'
        : g.step.type === 'day_review' ? 'review:done'
        : g.step.type === 'day_free' ? 'free:done'
        : g.step.type === 'day_lastwords' ? 'lastwords:done'
        : null;
      if (action) {
        performEngineAction(room, action, null);
        continue;
      }
    }

    if (room.ai.actionKey) {
      if (process.env.AI_DEBUG === '1') log(`[ai-debug] ${room.code} actionKey busy=${room.ai.actionKey} step=${g.step.type}`);
      continue;
    }
    const seat = activeSeat(g);
    if (!seat) {
      if (process.env.AI_DEBUG === '1') log(`[ai-debug] ${room.code} no active seat step=${g.step.type} round=${g.round}`);
      continue;
    }
    const ai = room.players.find(p => p.seat === seat && p.isAI);
    if (!ai) {
      if (process.env.AI_DEBUG === '1') log(`[ai-debug] ${room.code} active seat=${seat} is not AI step=${g.step.type}`);
      continue;
    }
    const c = clients.get(ai.token);
    if (!c) {
      if (process.env.AI_DEBUG === '1') log(`[ai-debug] ${room.code} AI ${ai.nickname} client missing`);
      continue;
    }
    const info = gameInfo(room, c);
    if (!info || !info.isMyTurn || !info.prompt) {
      if (process.env.AI_DEBUG === '1') log(`[ai-debug] ${room.code} AI ${ai.nickname} no prompt step=${g.step.type} isMyTurn=${info && info.isMyTurn}`);
      continue;
    }
    if (process.env.AI_DEBUG === '1') log(`[ai-debug] ${room.code} AI ${ai.nickname} act step=${g.step.type} options=${(info.prompt.options || []).map(o => o.id).join(',')}`);
    if (process.env.AI_DEBUG === '1') log(`[ai] ${room.code} step=${g.step.type} seat=${seat} options=${(info.prompt.options || []).map(o => o.id).join(',')}`);
    room.ai.actionKey = stepKey(g);
    runAIAction(room, c, info);
  }
}

function handleLastWords(client, text) {
  const room = findRoomOf(client);
  const g = room && room.game;
  if (!g || g.winner || g.step.type !== 'day_lastwords') throw httpError(400, '当前不是遗言阶段');
  if (g.step.data.playerId !== client.seat) throw httpError(409, '还没轮到你发表遗言');
  const member = room.players.find(x => x.seat === client.seat);
  if (!member || member.isAI) throw httpError(403, 'AI 遗言由系统处理');
  const final = String(text || '').trim();
  if (final) speechAdd(room, member, final, 'lastwords');
  if (room.timer) { clearTimeout(room.timer); room.timer = null; room.deadline = 0; }
  handleAction(client, 'lastwords:done');
}

async function runAILastWords(room, member) {
  const g = room.game;
  if (!g || g.step.type !== 'day_lastwords' || g.step.data.playerId !== member.seat) return;
  if (room.paused) return;
  const epoch = room.pauseEpoch || 0;
  const client = clients.get(member.token);
  let text = '';
  let planResult = null;
  room.lastWordsStartedAt = Date.now();
  try {
    if (!client) throw new Error('AI client missing');
    const info = gameInfo(room, client);
    planResult = await generateAIPlan(room, member, info, 'lastwords');
    text = planResult.text;
    text = String(text || '').replace(/^["'“”]+|["'“”]+$/g, '').trim();
    const role = g.players[member.seat - 1] && g.players[member.seat - 1].role;
    if (role === '狼') text = aiSanitizeWolfSelfAccusation(room, member, text);
  } catch (e) {
    log('[ai] last words failed: ' + e.message);
  }
  if (!room.game || room.game !== g || g.step.type !== 'day_lastwords' || g.step.data.playerId !== member.seat) return;
  if (room.paused || (room.pauseEpoch || 0) !== epoch) return;
  if (planResult && planResult.skipSpeech) {
    try { handleAction(client, 'lastwords:done'); } catch (e) { /* ignore */ }
    return;
  }
  if (!text) {
    const lwRole = g.players[member.seat - 1] && g.players[member.seat - 1].role;
    const lwLine = lwRole === '狼' ? aiPublicOnlyLine(room, member) : aiOwnConcreteLine(room, member);
    text = `我出局了，把可核对的信息留下：${lwLine}。不新增没有依据的指控。`;
  }
  text = String(text || '').replace(/^[；;，,。！？\s]+|[；;，,。！？\s]+$/g, '').trim();
  if (!/[\u4e00-\u9fa5A-Za-z]/.test(text)) text = `我出局了，公开信息留给你们核对。`;
  const meta = planResult ? planMeta(planResult.legal, planResult.plan, planResult.validation) : null;
  speechAdd(room, member, text, 'lastwords', meta);
  if (planResult && planResult.validation && planResult.validation.allow) {
    applyPlanSuspicion(room, member, planResult.plan, planResult.validation, planResult.legal);
  } else if (planResult) {
    applyPlanViolation(room, member, planResult.plan, planResult.validation);
  }
  broadcastRoom(room);
  if (room.lastWordsTimer) clearTimeout(room.lastWordsTimer);
  room.lastWordsTimer = setTimeout(() => {
    if (!room.game || room.game !== g || g.step.type !== 'day_lastwords' || g.step.data.playerId !== member.seat) return;
    try { handleAction(client, 'lastwords:done'); } catch (e) { /* ignore */ }
  }, AI_SPEECH_DISPLAY_MS);
}

function buildAILastWordsMessages(room, member, info) {
  const y = info.you || {};
  const camp = y.role === '狼' ? '狼人阵营' : '好人阵营';
  const alive = (info.players || []).filter(p => p.alive)
    .map(p => `玩家${p.seat}（${p.nickname}${p.isAI ? '，AI' : ''}）`).join('、') || '无';
  const publicText = aiPublicText(room, info);
  const system = `${AI_RULES}
${AI_TIMELINE_RULE}
你本局已经出局，现在正在发表遗言。你的身份是「${y.role}」（${camp}）。
遗言要求：
1. 明确承认你已经出局，不要再说“我还活着”或“现在只剩我”；
2. 结论先行：第一句给最后的怀疑/判断，第二句给一条最关键证据，第三句只提醒一个关键点；不要复述整局时间线；
3. 可以公开身份和夜间信息，但只讲最有用的那一条，并标明第几晚、第几个行动；
4. 如果你是狼人，可以撒谎或误导，但也要给夜次；
5. 用中文 2-3 句，总共不超过 160 字，只输出遗言，不要 JSON 或标题。
${aiMemoryText(member.nickname)}`;
  const user = `当前存活玩家：${alive}
你的私密信息：${aiPrivateText(info)}
${publicText}
请发表你的遗言。`;
  return [{ role: 'system', content: system }, { role: 'user', content: user }];
}

function parseAILessons(raw) {
  const text = String(raw || '').trim();
  const m = text.match(/\{[\s\S]*\}/);
  if (m) {
    try {
      const obj = JSON.parse(m[0]);
      if (obj && Array.isArray(obj.lessons)) {
        return obj.lessons.map(x => String(x || '').trim()).filter(Boolean).slice(0, 3);
      }
    } catch (e) { /* fall through */ }
  }
  return text.split(/\n+/).map(x => x.replace(/^[-*\d.、\s]+/, '').trim()).filter(Boolean).slice(0, 3);
}

function buildAIReflectionMessages(member, g, end, events, chat) {
  const identity = (end.identities || []).find(x => x.seat === member.seat) || {};
  const role = identity.role || (g.players[member.seat - 1] && g.players[member.seat - 1].role) || '未知';
  const won = !!identity.won;
  const ownEvents = events.filter(e => e.actor === member.seat).slice(-20).map(e => e.text).join('\n') || '（无）';
  const ownSpeeches = chat.filter(m => m.seat === member.seat).slice(-6).map(m => m.text).join('\n') || '（无）';
  const pub = events.filter(e => e.kind === 'system').slice(-20).map(e => e.text).join('\n') || '（无）';
  const system = `${AI_RULES}
你刚结束一局《宿舍杀》。请做一次赛后复盘，目的是让下一局更会玩。
只写 1-3 条可迁移到下一局的策略经验，不要写具体玩家昵称、不要写本局隐藏身份/夜间私密信息，不要写“这局谁是谁”。
每条不超过 40 字，输出 JSON：{"lessons":["经验1","经验2"]}，不要输出其他文字。`;
  const user = `你的身份：${role}；结果：${won ? '胜利' : '失败'}。
你的公开发言：
${ownSpeeches}
你的操作记录：
${ownEvents}
本局公开事件：
${pub}
请复盘。`;
  return [{ role: 'system', content: system }, { role: 'user', content: user }];
}

async function runAIReflection(room, member, g, end, events, chat) {
  let lessons = [];
  try {
    if (AI_MOCK) {
      const identity = (end.identities || []).find(x => x.seat === member.seat) || {};
      const role = identity.role || '';
      lessons = ['先听公开发言再下结论', '记录每一晚的信息，发言标明第几晚'];
      if (role === '胆小鬼') lessons.push('胆小鬼锁门要更积极，不要总是放弃');
      if (role === '狼') lessons.push('狼人别过早暴露，控制发言信息量');
      if (role === '情侣') lessons.push('情侣标记/毒药要结合局势使用');
      if (role === '老师') lessons.push('老师追查和窥视要在关键晚使用');
      if (role === '班长') lessons.push('班长处分要配合白天投票节奏');
    } else {
      const raw = await deepseekChat(buildAIReflectionMessages(member, g, end, events, chat), {
        temperature: 0.5, max_tokens: 220
      });
      lessons = parseAILessons(raw);
    }
  } catch (e) {
    log('[ai] reflection failed: ' + e.message);
    return;
  }
  lessons = [...new Set(lessons.filter(Boolean))].slice(0, 3);
  if (!lessons.length) return;
  const mem = aiMemory[member.nickname] || { lessons: [], games: 0, updatedAt: 0 };
  mem.games = (mem.games || 0) + 1;
  mem.lessons = [...lessons, ...mem.lessons.filter(x => !lessons.includes(x))].slice(0, 5);
  mem.updatedAt = Date.now();
  aiMemory[member.nickname] = mem;
  const shared = aiMemory.__shared || { lessons: [], updatedAt: 0 };
  shared.lessons = [...lessons, ...(shared.lessons || []).filter(x => !lessons.includes(x))].slice(0, 10);
  shared.updatedAt = Date.now();
  aiMemory.__shared = shared;
  saveAIMemory();
  log(`[ai] reflection saved for ${member.nickname}: ${lessons.join(' | ')}`);
}

function queueAIReflections(room) {
  const g = room.game;
  const end = room.endData;
  if (!g || !end || g.winner === 'abort') return;
  const ais = room.players.filter(p => p.isAI);
  if (!ais.length) return;
  const events = room.events.slice();
  const chat = room.chat.slice();
  ais.forEach(member => {
    runAIReflection(room, member, g, end, events, chat).catch(e => log('[ai] reflection error: ' + e.message));
  });
}

function handleCleanupOffline(client) {
  const room = findRoomOf(client);
  requireLobby(room);
  if (client.token !== room.hostToken) throw httpError(403, '只有房主可以清理离线成员');
  const offline = allMembers(room).filter(m => !isConnected(m));
  if (!offline.length) throw httpError(409, '当前没有离线成员');
  offline.forEach(m => {
    if (m.role === 'player') {
      const i = room.players.findIndex(p => p.token === m.token);
      if (i >= 0) room.players.splice(i, 1);
    } else {
      const i = room.spectators.findIndex(s => s.token === m.token);
      if (i >= 0) room.spectators.splice(i, 1);
    }
    const c = clients.get(m.token);
    if (c) { c.roomCode = null; c.role = null; c.seat = 0; c.specSeat = 0; }
  });
  clearExchange(room);
  compactSeats(room);
  if (allMembers(room).length === 0) {
    clearRoomTimer(room);
    rooms.delete(room.code);
  } else {
    broadcastRoom(room);
  }
  log(`[room ${room.code}] cleaned ${offline.length} offline member(s)`);
}

function handleDissolve(client) {
  const room = findRoomOf(client);
  if (!room) throw httpError(400, '你还没有加入房间');
  if (room.game && !room.game.winner) throw httpError(409, '游戏进行中不能解散');
  if (client.token !== room.hostToken) throw httpError(403, '只有房主可以解散房间');
  clearRoomTimer(room);
  clearExchange(room);
  rooms.delete(room.code);
  allMembers(room).forEach(p => {
    const c = clients.get(p.token);
    if (c) { c.roomCode = null; c.role = null; c.seat = 0; c.specSeat = 0; sendSnapshot(c); }
  });
  log(`[room ${room.code}] dissolved`);
}

/* ============================ HTTP ============================ */

function httpError(status, message) {
  const e = new Error(message);
  e.status = status;
  return e;
}

function json(res, status, body) {
  const data = JSON.stringify(body);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'Content-Length': Buffer.byteLength(data)
  });
  res.end(data);
}

function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', chunk => {
      size += chunk.length;
      if (size > (limit || 65536)) { reject(httpError(413, '请求过大')); req.destroy(); return; }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (!chunks.length) return resolve({});
      try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); }
      catch (e) { reject(httpError(400, '请求格式错误')); }
    });
    req.on('error', reject);
  });
}

const STATIC = {
  '/': ['index.html', 'text/html; charset=utf-8'],
  '/index.html': ['index.html', 'text/html; charset=utf-8'],
  '/styles.css': ['styles.css', 'text/css; charset=utf-8'],
  '/app.js': ['app.js', 'application/javascript; charset=utf-8'],
  '/favicon.svg': ['favicon.svg', 'image/svg+xml']
};

function serveStatic(req, res, pathname) {
  const hit = STATIC[pathname];
  if (!hit) { res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' }); res.end('Not found'); return; }
  fs.readFile(path.join(PUBLIC_DIR, hit[0]), (err, buf) => {
    if (err) { res.writeHead(404); res.end('Not found'); return; }
    res.writeHead(200, {
      'Content-Type': hit[1],
      'Cache-Control': pathname === '/' || pathname.endsWith('.html') ? 'no-store' : 'no-cache'
    });
    res.end(buf);
  });
}

function handleStream(req, res, url) {
  const token = url.searchParams.get('token');
  const nickname = url.searchParams.get('nickname');
  if (!token) { res.writeHead(400); res.end('missing token'); return; }

  const c = ensureClient(token, nickname);
  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache, no-transform',
    'Connection': 'keep-alive',
    'X-Accel-Buffering': 'no'
  });
  res.write('retry: 2000\n\n');
  c.streams.add(res);
  sendSnapshot(c);

  const room = findRoomOf(c);
  if (room) broadcastRoom(room, c.token);

  const hb = setInterval(() => { try { res.write(': ping\n\n'); } catch (e) { /* ignore */ } }, 20000);
  req.on('close', () => {
    clearInterval(hb);
    c.streams.delete(res);
    if (c.streams.size === 0) {
      const r = findRoomOf(c);
      if (r) broadcastRoom(r);
      if (c.queued) {
        setTimeout(() => {
          if (!c.streams.size && c.queued) { removeFromQueue(c); broadcastQueue(); }
        }, 4000);
      }
      if (r) {
        const m = memberOf(r, c.token);
        if (m) scheduleOfflineCleanup(r, m);
      }
    }
  });
}

const server = http.createServer(async (req, res) => {
  let url;
  try { url = new URL(req.url, 'http://' + (req.headers.host || 'localhost')); }
  catch (e) { res.writeHead(400); res.end('bad request'); return; }

  if (TEST_MODE && req.method === 'GET' && url.pathname === '/test-admin') {
    return handleTestAdmin(req, res);
  }

  if (TEST_MODE && req.method === 'GET' && url.pathname === '/api/test/versions') {
    const r = handleTestVersions(url);
    return json(res, r.status, r.body);
  }

  if (TEST_MODE && req.method === 'GET' && url.pathname === '/api/test/reviews') {
    const r = handleTestReviews(url);
    return json(res, r.status, r.body);
  }

  if (TEST_MODE && req.method === 'POST' && (url.pathname === '/api/test/review' || url.pathname === '/api/test/activate')) {
    let body;
    try { body = await readBody(req); }
    catch (e) { return json(res, e.status || 400, { error: e.message }); }
    const r = url.pathname === '/api/test/review' ? handleTestReview(body) : handleTestActivate(body);
    return json(res, r.status, r.body);
  }

  if (req.method === 'GET' && url.pathname === '/api/stream') {
    return handleStream(req, res, url);
  }

  if (req.method === 'GET' && (url.pathname === '/' || STATIC[url.pathname])) {
    return serveStatic(req, res, url.pathname);
  }

  if (req.method === 'POST' && url.pathname.indexOf('/api/') === 0) {
    let body;
    try { body = await readBody(req); }
    catch (e) { return json(res, e.status || 400, { error: e.message }); }

    const token = String(body.token || '');
    if (!token) return json(res, 400, { error: '缺少身份标识，请刷新页面' });
    const client = ensureClient(token, body.nickname);

    try {
      switch (url.pathname) {
        case '/api/profile': {
          if (body.nickname != null) client.nickname = normName(body.nickname) || client.nickname;
          const room = findRoomOf(client);
          if (room) {
            const p = memberOf(room, client.token);
            if (p) p.nickname = client.nickname;
            broadcastRoom(room);
          }
          sendSnapshot(client);
          return json(res, 200, { ok: true });
        }
        case '/api/create':
          handleCreate(client);
          return json(res, 200, { ok: true });
        case '/api/join':
          handleJoin(client, body.code, body.role);
          return json(res, 200, { ok: true });
        case '/api/switch_role':
          handleSwitchRole(client);
          return json(res, 200, { ok: true });
        case '/api/exchange/request':
          handleExchangeRequest(client);
          return json(res, 200, { ok: true });
        case '/api/exchange/accept':
          handleExchangeAccept(client);
          return json(res, 200, { ok: true });
        case '/api/exchange/cancel':
          handleExchangeCancel(client);
          return json(res, 200, { ok: true });
        case '/api/exit/request':
          handleExitRequest(client);
          return json(res, 200, { ok: true });
        case '/api/exit/vote':
          handleExitVote(client, !!body.agree);
          return json(res, 200, { ok: true });
        case '/api/exit/cancel':
          handleExitCancel(client);
          return json(res, 200, { ok: true });
        case '/api/fill_ai':
          handleFillAI(client);
          return json(res, 200, { ok: true });
        case '/api/pause':
          handlePause(client);
          return json(res, 200, { ok: true });
        case '/api/leave':
          leaveRoom(client, false);
          return json(res, 200, { ok: true });
        case '/api/start':
          handleStart(client);
          return json(res, 200, { ok: true });
        case '/api/action':
          handleAction(client, String(body.action || ''));
          return json(res, 200, { ok: true });
        case '/api/speech':
          handleSpeech(client, String(body.text || ''));
          return json(res, 200, { ok: true });
        case '/api/speech/draft':
          handleSpeechDraft(client, String(body.text || ''));
          return json(res, 200, { ok: true });
        case '/api/lastwords':
          handleLastWords(client, String(body.text || ''));
          return json(res, 200, { ok: true });
        case '/api/return':
          handleReturn(client);
          return json(res, 200, { ok: true });
        case '/api/dissolve':
          handleDissolve(client);
          return json(res, 200, { ok: true });
        case '/api/cleanup_offline':
          handleCleanupOffline(client);
          return json(res, 200, { ok: true });
        case '/api/match': {
          const room = findRoomOf(client);
          if (room && room.game && !room.game.winner) throw httpError(409, '你正在游戏中');
          if (room) leaveRoom(client, true);
          if (!client.queued) {
            removeFromQueue(client);
            client.queued = true;
            matchQueue.push(client.token);
          }
          broadcastQueue();
          tryMatch();
          return json(res, 200, { ok: true });
        }
        case '/api/cancel_match':
          removeFromQueue(client);
          broadcastQueue();
          sendSnapshot(client);
          return json(res, 200, { ok: true });
        default:
          return json(res, 404, { error: '接口不存在' });
      }
    } catch (e) {
      const status = e.status || 500;
      if (status >= 500) console.error(e);
      return json(res, status, { error: e.message || '服务器错误' });
    }
  }

  res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
  res.end('Not found');
});

server.listen(PORT, HOST, () => {
  const nets = require('os').networkInterfaces();
  const lan = [];
  Object.keys(nets).forEach(k => {
    (nets[k] || []).forEach(n => {
      if (n.family === 'IPv4' && !n.internal) lan.push(n.address);
    });
  });
  log('==============================================');
  log('  宿舍杀 · 多人版服务器已启动');
  log('  本机：  http://localhost:' + PORT);
  lan.forEach(ip => log('  局域网：http://' + ip + ':' + PORT));
  log('  需要 5 名玩家；联机码房间或匹配队列');
  log('==============================================');
});

function log(msg) {
  const t = new Date().toLocaleTimeString('zh-CN', { hour12: false });
  console.log('[' + t + '] ' + msg);
}

function shuffle(arr) {
  const a = arr.slice();
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    const t = a[i]; a[i] = a[j]; a[j] = t;
  }
  return a;
}

const aiTicker = setInterval(aiTick, AI_TICK_MS);
if (process.env.AI_DEBUG === '1') log('[ai] ticker started, AI_MOCK=' + AI_MOCK + ', key=' + (!!DEEPSEEK_API_KEY));

module.exports = {
  buildLegalInfo,
  publicIdentityStates,
  validatePlan,
  downgradePlan,
  renderSpeech,
  planMeta,
  applyPlanSuspicion,
  generateAIPlan,
  buildValidatedPlan,
  buildAIPlanMessages,
  supervisorInfoOnly,
  SUPERVISOR,
  server,
  aiTicker,
  _test: {
    activeSeat,
    extractRoomFacts,
    roomFactConflict,
    updateAIRoomMapsFromSpeech,
    aiContradictionHint,
    wolfDeceptionFallback,
    extractAccusedSeats,
    teacherIsLate,
    aiChooseJleAction,
    repairPlanSources,
    updateAISuspicionFromSpeech,
    applyAISuspicionDay
  }
};

