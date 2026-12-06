'use strict';

/*
 * 监管 AI 自测：不调用真实 DeepSeek，用本地假接口模拟“AI 计划”和“监管裁决”。
 * 运行：node test-supervisor.js
 */

const http = require('http');
const path = require('path');
const fs = require('fs');

let mode = 'reject-once';   // reject-once | always-reject | allow
let planMode = 'valid';     // valid | invalid
let supervisorCalls = 0;
let planCalls = 0;

function supervisorVerdict() {
  supervisorCalls++;
  if (mode === 'allow') {
    return {
      allow: true, blocking: false,
      reason: '证据链成立', quickReasoning: '玩家2第1晚在C房 → 需要解释同房情况 → 可以怀疑玩家2',
      issues: [], suggestedLevel: 1, confidence: 0.8
    };
  }
  if (mode === 'always-reject') {
    return {
      allow: false, blocking: true,
      reason: '只有一条房间声称，无法直接推出玩家2是狼',
      quickReasoning: '',
      issues: [{ type: 'NON_SEQUITUR', detail: 'claims 与 target 之间缺一步可解释推理' }],
      suggestedLevel: 1, confidence: 0.9
    };
  }
  if (supervisorCalls === 1) {
    return {
      allow: false, blocking: true,
      reason: '第一次：证据不足以指向玩家2',
      quickReasoning: '',
      issues: [{ type: 'INSUFFICIENT_EVIDENCE', detail: '只有房间声称，没有矛盾' }],
      suggestedLevel: 1, confidence: 0.9
    };
  }
  return {
    allow: true, blocking: false,
    reason: '重新组织后，证据链可以在两步内成立',
    quickReasoning: '玩家2第1晚在C房 → 与公开死亡事实核对 → 可以怀疑玩家2',
    issues: [], suggestedLevel: 1, confidence: 0.8
  };
}

function makePlan(legal) {
  planCalls++;
  if (planMode === 'invalid') {
    return {
      intent: 'suspect', level: 2, target: 99, claims: [],
      steps: [], final: '我怀疑玩家99'
    };
  }
  const source = Object.values(legal.sources || {}).find(s =>
    s && s.type === 'public_speech' && Number(s.speaker) === 2
  );
  if (!source) {
    return {
      intent: 'insufficient', level: 1, target: null, claims: [], steps: [],
      final: '我只陈述公开信息，不指控任何人。'
    };
  }
  return {
    intent: 'suspect', level: 1, target: 2,
    claims: [{
      id: 'c1', text: source.text, sourceType: 'public_speech',
      sourceId: source.id, round: source.round, speaker: 2
    }],
    steps: [],
    final: '我怀疑玩家2',
    confidence: 0.6
  };
}

const fake = http.createServer((req, res) => {
  let body = '';
  req.on('data', c => { body += c; });
  req.on('end', () => {
    let payload = {};
    try { payload = JSON.parse(body || '{}'); } catch (e) { payload = {}; }
    const system = ((payload.messages || []).find(m => m.role === 'system') || {}).content || '';
    let content;
    if (system.includes('独立监管 AI')) {
      content = JSON.stringify(supervisorVerdict());
    } else {
      const marker = system.lastIndexOf('legalInfo=');
      let legal = {};
      if (marker >= 0) {
        try { legal = JSON.parse(system.slice(marker + 'legalInfo='.length)); } catch (e) { legal = {}; }
      }
      content = JSON.stringify(makePlan(legal));
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({
      id: 'fake', object: 'chat.completion',
      choices: [{ index: 0, message: { role: 'assistant', content }, finish_reason: 'stop' }]
    }));
  });
});

const results = [];
function check(name, cond, extra) {
  results.push({ name, ok: !!cond, extra });
  if (!cond) console.log('  ✗', name, JSON.stringify(extra || '').slice(0, 300));
  else console.log('  ✓', name);
}

function makeRoom(suspicion) {
  const room = {
    code: 'TST001',
    game: {
      round: 2,
      phase: 'day',
      order: [1, 2, 3],
      players: [
        { id: 1, role: '胆小鬼', alive: true },
        { id: 2, role: '狼', alive: true },
        { id: 3, role: '老师', alive: true },
        { id: 4, role: '情侣', alive: false },
        { id: 5, role: '班长', alive: true }
      ]
    },
    players: [
      { seat: 1, role: 'player', nickname: 'AI-1', isAI: true, token: 'a1' },
      { seat: 2, role: 'player', nickname: 'AI-2', isAI: true, token: 'a2' },
      { seat: 3, role: 'player', nickname: 'AI-3', isAI: true, token: 'a3' },
      { seat: 4, role: 'player', nickname: 'AI-4', isAI: true, token: 'a4' },
      { seat: 5, role: 'player', nickname: 'AI-5', isAI: true, token: 'a5' }
    ],
    chat: [{
      id: 'msg-1', seat: 2, nickname: 'AI-2', isAI: true, kind: 'speech',
      round: 1, text: '我第1晚第2个进C房，看到C房只有我，C房当晚有人死亡。'
    }],
    events: [{
      seq: 1, round: 1, phase: 'day', actor: null, kind: 'system',
      text: '第1晚玩家4死亡。', hidden: false
    }],
    roleClaims: {},
    aiSuspicion: {
      1: { seat: 1, players: { 1: 0, 2: suspicion, 3: 20, 4: 20, 5: 20 }, roles: {} },
      2: { seat: 2, players: { 1: 20, 2: 0, 3: 20, 4: 20, 5: 20 }, roles: {} },
      3: { seat: 3, players: { 1: 20, 2: 20, 3: 0, 4: 20, 5: 20 }, roles: {} },
      4: { seat: 4, players: { 1: 20, 2: 20, 3: 20, 4: 0, 5: 20 }, roles: {} },
      5: { seat: 5, players: { 1: 20, 2: 20, 3: 20, 4: 20, 5: 0 }, roles: {} }
    }
  };
  return room;
}

(async () => {
  await new Promise(resolve => fake.listen(0, '127.0.0.1', resolve));
  const port = fake.address().port;
  const base = 'http://127.0.0.1:' + port;
  process.env.PORT = '0';
  process.env.HOST = '127.0.0.1';
  // 单测使用本地假接口，不需要真实 key；放占位符即可在干净仓库里跑通。
  process.env.DEEPSEEK_API_KEY = process.env.DEEPSEEK_API_KEY || 'test-key';
  process.env.SUPERVISOR_API_KEY = process.env.SUPERVISOR_API_KEY || 'test-key';
  process.env.SUPERVISOR_ENABLED = '1';
  process.env.DEEPSEEK_BASE = base;
  process.env.SUPERVISOR_BASE = base;
  process.env.SUPERVISOR_LOG_FILE = path.join(__dirname, '.tmp-supervisor-test.json');
  process.env.SUPERVISOR_MAX_RETRIES = '2';
  process.env.SUPERVISOR_REJECT_PENALTY = '12';
  process.env.SUPERVISOR_STOP_SUSPICION = '10';

  const SUP = require('./supervisor.js');
  const S = require('./server.js');

  console.log('\n[1] 规则与解析');
  check('规则包含全部 4 个狼人特殊身份',
    ['多动症', '病原体', '缄默者', '占卜师'].every(x => SUP.SUPERVISOR_RULES.includes(x)));
  check('规则包含胜负与 7 晚条件', SUP.SUPERVISOR_RULES.includes('第 7 天') && SUP.SUPERVISOR_RULES.includes('好人胜利'));
  check('规则包含 L1/L2/L3 证据等级', ['L1', 'L2', 'L3'].every(x => SUP.SUPERVISOR_RULES.includes(x)));

  const plan = {
    intent: 'suspect', level: 1, target: 2,
    claims: [{ id: 'c1', text: '玩家2说自己在C房', sourceType: 'public_speech', sourceId: 'msg-1', speaker: 2 }],
    final: '我怀疑玩家2'
  };
  check('parseVerdict 放行合法裁决', SUP.parseVerdict(JSON.stringify({
    allow: true, blocking: false, reason: '成立',
    quickReasoning: '玩家2说在C房 → 与死亡事实核对 → 怀疑玩家2',
    issues: []
  }), plan).allow === true);
  check('parseVerdict 防绕过：放行但无推理链 → 打回',
    SUP.parseVerdict(JSON.stringify({ allow: true, blocking: false, reason: '成立', issues: [] }), plan).allow === false);
  check('parseVerdict 放行但带硬违规 → 打回',
    SUP.parseVerdict(JSON.stringify({
      allow: true, reason: '成立', quickReasoning: '因为所以',
      issues: [{ type: 'IDENTITY_LEAK', detail: '泄露别人身份' }]
    }), plan).allow === false);
  check('局部拦截：partial 保留信息片段',
    (() => {
      const v = SUP.parseVerdict(JSON.stringify({
        verdict: 'partial', allow: false,
        keep: ['我第2个进B房，敲的是没人'],
        revise: [{ text: '玩家2肯定是狼', reason: '缺依据', suggestion: '改成我倾向玩家2' }],
        finalText: '我第2个进B房，敲的是没人。我倾向玩家2。',
        reason: '表态片段缺依据'
      }), plan);
      return v.partial === true && v.allow === false && /我第2个进B房/.test(v.finalText);
    })());
  check('C4 锁门是排除链，不能用于指控',
    SUP.parseVerdict(JSON.stringify({
      allow: true, chain: 'C4', score: 8, reason: '锁门',
      quickReasoning: '玩家2在锁门房', issues: []
    }), plan).allow === false);
  check('逻辑链得分 <5 不放行',
    SUP.parseVerdict(JSON.stringify({
      allow: true, chain: 'C2', score: 4, reason: '两室友',
      quickReasoning: '玩家2和玩家3在死者房', issues: []
    }), plan).allow === false);
  check('标准力度：L1 软问题可放行',
    SUP.parseVerdict(JSON.stringify({
      allow: true, reason: '证据偏弱但能解释', quickReasoning: '玩家2在C房，且C房当晚有死亡',
      issues: [{ type: 'INSUFFICIENT_EVIDENCE', detail: '不够强' }]
    }), plan).allow === true);
  const softReject = {
    allow: false, blocking: true, reason: '只有一条房间声称',
    quickReasoning: '玩家2在C房，但无法排除其他可能',
    issues: [{ type: 'INSUFFICIENT_EVIDENCE', detail: '证据弱' }]
  };
  check('标准力度：监管说“证据弱”也可放行 L1/L2 怀疑',
    SUP.relaxSuspectVerdict(softReject, plan).allow === true &&
    SUP.relaxSuspectVerdict(softReject, plan).relaxed === true);
  const unrelatedPlan = {
    ...plan,
    target: 5,
    claims: [{ id: 'c1', text: '玩家3进了A房', sourceType: 'public_speech', sourceId: 'msg-1', speaker: 3 }]
  };
  check('标准力度：claims 与 target 完全无关仍然不放行',
    SUP.relaxSuspectVerdict(softReject, unrelatedPlan).allow === false &&
    SUP.planMentionsTarget(unrelatedPlan) === false);
  check('标准力度：硬违规仍然不放行',
    SUP.relaxSuspectVerdict({
      ...softReject,
      issues: [{ type: 'ILLEGAL_SOURCE', detail: '编造来源' }]
    }, plan).allow === false);
  check('严格模式可关闭软放行', (() => {
    const old = process.env.SUPERVISOR_RELAX_SUSPECT;
    process.env.SUPERVISOR_RELAX_SUSPECT = '0';
    delete require.cache[require.resolve('./supervisor.js')];
    const strict = require('./supervisor.js');
    const out = strict.relaxSuspectVerdict(softReject, plan).allow;
    if (old == null) delete process.env.SUPERVISOR_RELAX_SUSPECT;
    else process.env.SUPERVISOR_RELAX_SUSPECT = old;
    delete require.cache[require.resolve('./supervisor.js')];
    return out === false;
  })());
  check('parseVerdict 非指控缺推理链不误伤',
    SUP.parseVerdict(JSON.stringify({ allow: true, reason: '信息发言', issues: [] }),
      { intent: 'insufficient', target: null }).allow === true);
  check('parseVerdict 坏 JSON 对指控保守打回',
    SUP.parseVerdict('not json', plan).allow === false);

  console.log('\n[2] 嫌疑值降低与信息发言');
  const room0 = makeRoom(60);
  const pen = SUP.lowerSuspicion(room0, 1, 2);
  check('60 打回一次 → 48', pen.before === 60 && pen.after === 48, pen);
  check('低于阈值判定', SUP.playerSuspicion(room0, 1, 2) === 48 && 48 > SUP.STOP_SUSPICION);
  const infoPlan = SUP.infoOnlyPlan(S.buildLegalInfo(room0, 1, 'speech'));
  const infoText = SUP.renderInfoOnlySpeech(infoPlan);
  check('信息发言没有 target', infoPlan.target == null && infoPlan.intent === 'insufficient', infoPlan);
  check('信息发言只陈述、不指控', !/怀疑|指控玩家|是狼/.test(infoText), infoText);

  console.log('\n[3] 生成计划：打回一次 → 降嫌疑 → 重新组织 → 放行');
  mode = 'reject-once'; supervisorCalls = 0; planCalls = 0;
  let room = makeRoom(60);
  let out = await S.generateAIPlan(room, room.players[0], { you: { seat: 1 } }, 'speech');
  check('监管第二次放行', out.supervisor && out.supervisor.allow === true, out.supervisor);
  check('最终发言包含对玩家2的怀疑', /玩家2/.test(out.text), out.text);
  check('被指控对象嫌疑 60 → 48', SUP.playerSuspicion(room, 1, 2) === 48, SUP.playerSuspicion(room, 1, 2));
  check('至少重新生成过一次 plan', planCalls >= 2, planCalls);

  console.log('\n[4] 嫌疑已低：直接停止指控，只陈述信息');
  mode = 'always-reject'; supervisorCalls = 0; planCalls = 0;
  room = makeRoom(21);
  out = await S.generateAIPlan(room, room.players[0], { you: { seat: 1 } }, 'speech');
  check('返回信息发言', out.infoOnly === true, out.infoOnly);
  check('21 打回一次 → 9（≤ 10 阈值）', SUP.playerSuspicion(room, 1, 2) === 9, SUP.playerSuspicion(room, 1, 2));
  check('信息发言不包含“怀疑玩家2”', !/怀疑玩家2|玩家2是狼/.test(out.text), out.text);

  console.log('\n[5] 高嫌疑但一直被打回：重试上限后转信息发言');
  mode = 'always-reject'; supervisorCalls = 0; planCalls = 0;
  room = makeRoom(100);
  out = await S.generateAIPlan(room, room.players[0], { you: { seat: 1 } }, 'speech');
  check('最多 1+2 次审核', supervisorCalls === 3, supervisorCalls);
  check('100 打回三次 → 64', SUP.playerSuspicion(room, 1, 2) === 64, SUP.playerSuspicion(room, 1, 2));
  check('重试耗尽后只陈述信息', out.infoOnly === true && !/怀疑玩家2/.test(out.text), out.text);

  console.log('\n[6] 监管放行时正常发言');
  mode = 'allow'; supervisorCalls = 0; planCalls = 0;
  room = makeRoom(60);
  out = await S.generateAIPlan(room, room.players[0], { you: { seat: 1 } }, 'speech');
  check('一次审核即放行', supervisorCalls === 1, supervisorCalls);
  check('发言包含合法依据', /我依据的是/.test(out.text), out.text);

  console.log('\n[7] 结构化校验失败：不沉默，改为信息发言且不扣嫌疑');
  mode = 'allow'; planMode = 'invalid'; supervisorCalls = 0; planCalls = 0;
  room = makeRoom(60);
  out = await S.generateAIPlan(room, room.players[0], { you: { seat: 1 } }, 'speech');
  check('返回信息发言', out.infoOnly === true, out.infoOnly);
  check('没有把玩家99发出去', !/玩家99/.test(out.text), out.text);
  check('无效计划不扣嫌疑', SUP.playerSuspicion(room, 1, 2) === 60, SUP.playerSuspicion(room, 1, 2));
  check('信息发言也经过监管', supervisorCalls >= 1, supervisorCalls);
  planMode = 'valid';

  try { fs.unlinkSync(process.env.SUPERVISOR_LOG_FILE); } catch (e) { /* ignore */ }
  fake.close();
  try { S.server.close(); } catch (e) { /* ignore */ }
  clearInterval(S.aiTicker);
  const passed = results.filter(r => r.ok).length;
  console.log('\n========================================');
  console.log(`通过 ${passed}/${results.length}`);
  console.log('监管裁决记录数：', SUP.recentDecisions(100).length);
  console.log('========================================');
  process.exitCode = passed === results.length ? 0 : 1;
  setTimeout(() => process.exit(process.exitCode), 100).unref();
})().catch(e => {
  console.error('TEST ERROR', e);
  process.exit(2);
});
