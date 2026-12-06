(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
  } else {
    root.GameEngine = factory();
  }
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  var ROOMS = ['A', 'B', 'C'];
  var GOOD_ROLES = ['胆小鬼', '老师', '情侣', '班长'];
  var WOLF_ROLE = '狼';
  var WOLF_SPECIALS = ['多动症', '病原体', '缄默者', '占卜师'];

  // 7 晚选房顺序表（位置公平 + 20 种上下家关系全覆盖）
  var ORDER_TABLE = [
    [5, 2, 3, 1, 4],
    [2, 4, 1, 5, 3],
    [4, 3, 2, 5, 1],
    [1, 3, 5, 4, 2],
    [4, 5, 3, 1, 2],
    [2, 1, 5, 3, 4],
    [3, 1, 4, 2, 5]
  ];

  var ROLE_NAME = {
    胆小鬼: '胆小鬼（砸门）',
    老师: '老师（窥视）',
    情侣: '情侣（双生·标记）',
    班长: '班长（药剂·处决）',
    狼: '狼人'
  };

  var SPECIAL_NAME = {
    多动症: '多动症·串寝',
    病原体: '病原体·感染',
    缄默者: '缄默者·雾隐/移形',
    占卜师: '占卜师·预言'
  };

  function isJle(p) { return p.role === '情侣'; }
  function aliveCount(g) { return g.players.filter(function (p) { return p.alive; }).length; }
  function goodAlive(g) { return g.players.filter(function (p) { return p.alive && p.role !== WOLF_ROLE; }); }
  function healthyGood(g) { return g.players.filter(function (p) { return p.alive && p.role !== WOLF_ROLE && !p.infected; }); }
  function byId(g, id) { return g.players[id - 1]; }
  function roomOf(g, id) {
    for (var i = 0; i < ROOMS.length; i++) {
      if (g.rooms[ROOMS[i]].indexOf(id) !== -1) return ROOMS[i];
    }
    return null;
  }
  function beds(g, room) {
    return g.rooms[room].reduce(function (s, id) { return s + (isJle(byId(g, id)) ? 2 : 1); }, 0);
  }
  function canEnter(g, id, room) {
    if (g.locks[room]) return false;
    var need = isJle(byId(g, id)) ? 2 : 1;
    return beds(g, room) + need <= 3;
  }
  function fogActive(g, room) {
    var wolf = byId(g, g.wolfId);
    return wolf.alive && g.wolfSpecial === '缄默者' && aliveCount(g) >= 3 && g.rooms[room].indexOf(g.wolfId) !== -1;
  }
  function knockAnswer(g, room) {
    if (fogActive(g, room)) return '没人';
    return g.rooms[room].length > 0 ? '有人' : '没人';
  }
  function roommatesOf(g, id) {
    var room = roomOf(g, id);
    if (!room) return [];
    return g.rooms[room].filter(function (x) { return x !== id; }).slice().sort(function (a, b) { return a - b; });
  }
  function log(g, msg) { g.log.push({ round: g.round, phase: g.phase, msg: msg }); }
  function laodId(g) { return g.players.filter(function (p) { return p.role === '班长'; })[0].id; }
  function jleId(g) { return g.players.filter(function (p) { return p.role === '情侣'; })[0].id; }
  function skateId(g) { return g.players.filter(function (p) { return p.role === '胆小鬼'; })[0].id; }
  function zhangfeiId(g) { return g.players.filter(function (p) { return p.role === '老师'; })[0].id; }

  function createGame(roles) {
    if (!Array.isArray(roles) || roles.length !== 5) throw new Error('需要恰好 5 个角色');
    var seen = {};
    roles.forEach(function (r) {
      if (seen[r]) throw new Error('角色重复：' + r);
      seen[r] = true;
    });
    if (roles.indexOf(WOLF_ROLE) === -1) throw new Error('缺少狼人');
    GOOD_ROLES.forEach(function (r) { if (roles.indexOf(r) === -1) throw new Error('缺少好人身份：' + r); });

    var g = {
      players: roles.map(function (role, i) {
        return { id: i + 1, role: role, alive: true, infected: false };
      }),
      wolfId: roles.indexOf(WOLF_ROLE) + 1,
      wolfSpecial: null,
      specialState: { 串寝: { left: 2 }, 预言刀: { left: 2, lastRound: -10 }, 移形: { left: 2, marked: null, markRound: -10, usedThisRound: false } },
      round: 1,
      phase: 'setup',
      order: [],
      enterIdx: 0,
      rooms: { A: [], B: [], C: [] },
      locks: { A: false, B: false, C: false },
      skate: { lastLockRound: -10 },
      zhangfei: { peekUsed: false, peekBlockedTonight: false, patrolUsed: false },
      jle: { hasPoison: false, poisonUsed: false, markedTonight: null, lastMarked: null },
      laod: { potionUsed: false, declaredTonight: false, ticketUsed: false },
      pendingVote: false,
      wolfScoutLastRound: null,
      firstDeathRound: null,
      night: newNight(),
      nightOrders: {},
      pendingResult: null,
      lastWordsQueue: [],
      dayStage: 'none',
      winner: null,
      winReason: null,
      log: [],
      step: null,
      enterInfo: null,
      voteState: null
    };

    log(g, '游戏开始：5 名玩家已就位（4 好人 + 1 狼人）。');
    g.order = shuffledAlive(g);
    g.phase = 'night';
    wake(g, '请 狼人 睁眼', 'wolf_special', { playerId: g.wolfId });
    return g;
  }

  function newNight() {
    return {
      poisonVictim: null,
      wolfKill: null,
      infection: null,
      markTrigger: null,
      deaths: []
    };
  }

  function setStep(g, type, data) {
    g.step = { type: type, data: data || {} };
    buildOptions(g);
  }

  function wake(g, label, nextType, nextData) {
    setStep(g, 'wake', { label: label, nextType: nextType, nextData: nextData || {} });
  }

  function roomLabel(g, r) {
    var b = beds(g, r);
    var parts = [r + ' 房（' + b + '/3）'];
    if (g.locks[r]) parts.push('已锁门');
    return parts.join(' · ');
  }

  function buildOptions(g) {
    var s = g.step;
    var opts = [];
    var i, id;
    function push(o) { opts.push(o); }

    switch (s.type) {
      case 'wake':
        push({ id: 'wake:ok', label: '确认' });
        break;
      case 'wolf_special':
        WOLF_SPECIALS.forEach(function (sp) { push({ id: 'special:' + sp, label: SPECIAL_NAME[sp] }); });
        break;
      case 'knock':
        id = s.data.playerId;
        ROOMS.forEach(function (r) { push({ id: 'knock:' + r, label: '敲门 ' + r + ' 房' }); });
        if (byId(g, id).role === '老师' && !g.zhangfei.peekUsed && !g.zhangfei.peekBlockedTonight) {
          ROOMS.forEach(function (r) { push({ id: 'peek:' + r, label: '窥视 ' + r + ' 房（老师）' }); });
        }
        break;
      case 'zhangfei_patrol':
        push({ id: 'patrol:use', label: '使用追查' });
        push({ id: 'patrol:skip', label: '不用（留着以后查）' });
        break;
      case 'zhangfei_patrol_result':
        push({ id: 'patrolresult:ok', label: '知道了' });
        break;
      case 'confirm':
        push({ id: 'confirm:ok', label: '确认，去选房' });
        break;
      case 'feedback':
        push({ id: 'feedback:ok', label: '知道了' });
        break;
      case 'enter':
        ROOMS.forEach(function (r) { push({ id: 'enter:' + r, label: '进入 ' + r + ' 房' }); });
        break;
      case 'skate_lock':
        if (g.skate.lastLockRound !== g.round - 1) push({ id: 'lock:yes', label: '锁上 ' + s.data.room + ' 房' });
        push({ id: 'lock:no', label: '不锁门' });
        break;
      case 'jle_act':
        if (g.jle.hasPoison && !g.jle.poisonUsed) {
          roommatesOf(g, jleId(g)).forEach(function (x) { push({ id: 'poison:' + x, label: '毒 玩家' + x }); });
          push({ id: 'poison:none', label: '先不毒（保留毒药）' });
        } else if (!g.jle.hasPoison) {
          push({ id: 'mark:none', label: '不标记' });
          for (i = 1; i <= 5; i++) {
            if (!byId(g, i).alive) continue;
            var o = { id: 'mark:' + i, label: '标记 玩家' + i };
            if (g.jle.lastMarked === i) { o.disabled = true; o.label += '（昨晚标记过）'; }
            push(o);
          }
        } else {
          push({ id: 'jle:done', label: '主动技已失效（继续）' });
        }
        break;
      case 'wolf_choice':
        if (roommatesOf(g, g.wolfId).length >= 1) push({ id: 'wolf:kill', label: '普通杀人' });
        if (g.wolfSpecial === '病原体' && roommatesOf(g, g.wolfId).length > 0) push({ id: 'wolf:infect', label: '感染（标记，不死）' });        if (g.wolfSpecial === '多动症' && g.specialState['串寝'].left > 0) push({ id: 'wolf:chuancin', label: '串寝（去其他房杀人，剩 ' + g.specialState['串寝'].left + ' 次）' });
        if (g.wolfSpecial === '占卜师' && g.specialState['预言刀'].left > 0) push({ id: 'wolf:prophet', label: '预言（猜身份杀人，剩 ' + g.specialState['预言刀'].left + ' 次）' });
        if (g.wolfSpecial === '缄默者' && g.specialState['移形'].left > 0 &&
            !g.specialState['移形'].usedThisRound && roommatesOf(g, g.wolfId).length > 0) {
          push({ id: 'wolf:yixing', label: '移形（标记同房玩家，下个夜晚视为同房；剩 ' + g.specialState['移形'].left + ' 次）' });
        }
        if (g.wolfScoutLastRound === null || g.wolfScoutLastRound < g.round - 1) {
          push({ id: 'wolf:scout', label: '查看房间名单（放弃本夜刀/特殊技能）' });
        }
        push({ id: 'wolf:none', label: roommatesOf(g, g.wolfId).length > 0 ? '空刀（不杀）' : '不行动' });
        break;
      case 'wolf_scout_room':
        ROOMS.forEach(function (r) { if (r !== roomOf(g, g.wolfId)) push({ id: 'scoutroom:' + r, label: '查看 ' + r + ' 房名单' }); });
        push({ id: 'wolf:back', label: '返回' });
        break;
      case 'wolf_scout_result':
        push({ id: 'scoutresult:ok', label: '知道了' });
        break;
      case 'wolf_kill':
        var killTargets = roommatesOf(g, g.wolfId).slice();
        var yx = g.specialState['移形'];
        if (g.wolfSpecial === '缄默者' && yx.marked && yx.markRound === g.round - 1 &&
            byId(g, yx.marked).alive && killTargets.indexOf(yx.marked) === -1) {
          killTargets.push(yx.marked);
        }
        killTargets.sort(function (a, b) { return a - b; });
        killTargets.forEach(function (x) { push({ id: 'kill:' + x, label: '杀死 玩家' + x + (x === yx.marked && yx.markRound === g.round - 1 ? '（移形视为同房）' : '') }); });
        push({ id: 'wolf:back', label: '返回' });
        break;
      case 'wolf_yixing_target':
        roommatesOf(g, g.wolfId).forEach(function (x) { push({ id: 'yixing:' + x, label: '标记 玩家' + x }); });
        push({ id: 'wolf:back', label: '返回' });
        break;
      case 'wolf_infect':
        roommatesOf(g, g.wolfId).forEach(function (x) { push({ id: 'infect:' + x, label: '感染 玩家' + x }); });
        push({ id: 'wolf:back', label: '返回' });
        break;
      case 'wolf_chuancin_room':
        ROOMS.forEach(function (r) { if (r !== roomOf(g, g.wolfId)) push({ id: 'chuancinroom:' + r, label: '串寝 ' + r + ' 房' }); });
        push({ id: 'chuancinroom:none', label: '不串了（当夜不杀人）' });
        break;
      case 'wolf_chuancin_kill':
        g.rooms[s.data.room].forEach(function (x) { push({ id: 'chuancinkill:' + x, label: '杀死 玩家' + x }); });
        push({ id: 'chuancinkill:none', label: '不杀' });
        break;
      case 'wolf_prophet_target':
        for (i = 1; i <= 5; i++) if (i !== g.wolfId) push({ id: 'prophettarget:' + i, label: '猜 玩家' + i });
        push({ id: 'wolf:back', label: '返回' });
        break;
      case 'wolf_prophet_role':
        GOOD_ROLES.forEach(function (r) { push({ id: 'prophetrole:' + r, label: '身份是 ' + r }); });
        push({ id: 'wolf:back', label: '返回' });
        break;
      case 'laod_act':
        if (!g.laod.ticketUsed) push({ id: 'vote:yes', label: '声明明天开票' });
        push({ id: 'vote:no', label: '不声明' });
        break;
      case 'day_announce':
      case 'day_discuss':
        push({ id: 'day:continue', label: '继续' });
        break;
      case 'day_review':
        push({ id: 'review:done', label: '继续' });
        break;
      case 'day_lastwords':
        push({ id: 'lastwords:done', label: '发言结束' });
        break;
      case 'day_vote':
        g.players.filter(function (x) { return x.alive; }).forEach(function (x) { push({ id: 'vote:' + x.id, label: '投给 玩家' + x.id }); });
        push({ id: 'vote:none', label: '弃票' });
        break;
      case 'game_over':
        break;
    }
    s.options = opts;
  }

  function stepText(g) {
    var s = g.step;
    var id, occupants;
    switch (s.type) {
      case 'wake':
        return s.data.label;
      case 'wolf_special':
        return '第一晚，选房之前：狼人（玩家' + g.wolfId + '）化身，选择一种特殊身份（永久生效）。';
      case 'knock':
        id = s.data.playerId;
        return '第 ' + g.round + ' 晚 · 敲门阶段。玩家' + id + '（' + byId(g, id).role + '）睁眼，选择敲哪个房间。';
      case 'zhangfei_patrol':
        return '老师（追查）：' + (pendingDeaths(g).length > 0 ? '今晚有人遇害。' : '今晚无人遇害。') + ' 是否使用追查查看所有发现死者的房间？（首个死者后的下一晚起才可用；全局限一次，用了就没了）';
      case 'zhangfei_patrol_result':
        return s.data.text || '';
      case 'confirm':
        return s.data.text || '';
      case 'feedback':
        return s.data.text || '';
      case 'enter':
        return '玩家' + s.data.playerId + ' 选择进入一个房间（满房/锁门会提示“不可进入”，需重选）。';
      case 'skate_lock':
        return '胆小鬼 已成功进入 ' + s.data.room + ' 房，是否锁门？';
      case 'jle_act':
        if (g.jle.hasPoison && !g.jle.poisonUsed) {
          occupants = roommatesOf(g, jleId(g));
          return '情侣 睁眼：你同房名单为 [' + (occupants.length ? occupants.join('、') : '无') + ']，可选择毒杀其中一人（毒药优先于狼刀），或先保留。';
        }
        if (!g.jle.hasPoison) {
          return '情侣 睁眼：可标记 1 名存活玩家（含自己，可选不标记；不能连续两晚标记同一人）。标记者获得遗言；被标记者被狼刀杀死时，情侣 失去标记、获得毒药。';
        }
        return '情侣 的主动技已失效（毒药已用）。';
      case 'wolf_choice':
        occupants = roommatesOf(g, g.wolfId);
        return '狼人睁眼：你同房玩家为 [' + (occupants.length ? occupants.join('、') : '无') + ']。选择行动。';
      case 'wolf_kill': return '狼人：选择要杀死的同房玩家。';
      case 'wolf_yixing_target': return '缄默者·移形：选择一名同房玩家，下个夜晚视为与你同房。';
      case 'wolf_prophet_target': return '占卜师·预言：选择一名玩家（不能猜自己；不受房间限制，但目标在被锁房间会直接失效并消耗次数）。';
      case 'wolf_infect': return '病原体：选择要感染的同房玩家（感染不公布、不死亡）。';
      case 'wolf_chuancin_room': return '多动症·串寝：选择要串寝的另一个房间（不知道是否锁门、有没有人；失败则本夜不能再杀人）。';
      case 'wolf_chuancin_kill':
        occupants = g.rooms[s.data.room].slice().sort(function (a, b) { return a - b; });
        return s.data.room + ' 房内有：[' + (occupants.length ? occupants.join('、') : '无') + ']。选择杀死其中一人，或不杀。';
      case 'wolf_prophet_target': return '占卜师·预言：猜一名玩家（不能猜自己）。';
      case 'wolf_prophet_role': return '占卜师·预言：猜 玩家' + s.data.targetId + ' 的具体好人身份。';
      case 'wolf_scout_room': return '狼人侦察：选择要查看名单的房间（本夜不普通杀人，也不用特殊技能；结合自己房间和排除法可掌握全体房间名单）。';
      case 'wolf_scout_result': return s.data.text || '';
      case 'laod_act':
        {
          var voteTxt = g.laod.ticketUsed ? '处分已消耗，本局不能再开票。' : '是否声明明天白天开票？';
          return '班长 睁眼：' + voteTxt;
        }
      case 'day_announce':
        return dayAnnounceText(g);
      case 'day_lastwords': return '玩家' + s.data.playerId + ' 发表遗言（其他人不能说话）。';
      case 'day_discuss': return '白天按昨夜睁眼顺序轮流发言（每人 1 分钟打字，可提前结束发言）。';
      case 'day_review': return (s.data && s.data.reviewType === 'lastwords')
        ? '遗言结束：留 30 秒查看遗言，然后进入' + (s.data.next === 'dawn' ? '天亮公告。' : '下一夜。')
        : '发言结束：留 30 秒查看本日发言，然后' + (s.data && s.data.next === 'vote' ? '进入投票。' : '进入下一夜。');
      case 'day_vote': return '公开投票：玩家' + s.data.voterId + ' 请投票（存活玩家每人 1 票，可弃票）。';
      case 'game_over': return '游戏结束。';
      default: return '';
    }
  }

  // 纯计算：今晚最终死亡/感染结果（含班长被动免疫，但不改动状态）
  function nightOutcome(g) {
    var poisonDeath = g.night.poisonVictim;
    var wolfDeath = g.night.wolfKill;
    var infect = g.night.infection;
    var lid = laodId(g);
    var immune = false;
    if (!g.laod.potionUsed && byId(g, lid).alive) {
      if (poisonDeath === lid || wolfDeath === lid) {
        if (poisonDeath === lid) poisonDeath = null;
        if (wolfDeath === lid) wolfDeath = null;
        immune = true;
      } else if (infect === lid) {
        infect = null;
        immune = true;
      }
    }
    var deaths = [];
    if (poisonDeath) deaths.push(poisonDeath);
    if (wolfDeath && deaths.indexOf(wolfDeath) === -1) deaths.push(wolfDeath);
    return { deaths: deaths, infection: infect, immune: immune };
  }

  function pendingDeaths(g) { return nightOutcome(g).deaths; }

  function patrolText(g) {
    var d = pendingDeaths(g);
    if (d.length === 0) return '老师（追查）：无人遇害（追查已消耗）。';
    var rooms = [];
    d.forEach(function (id) { var r = roomOf(g, id); if (r && rooms.indexOf(r) === -1) rooms.push(r); });
    rooms.sort();
    return '老师（追查）：发现死者的房间：' + rooms.map(function (r) { return r + ' 房'; }).join('、') + '。';
  }

  function dayAnnounceText(g) {
    var d = g.night.deaths.slice().sort(function (a, b) { return a - b; });
    var txt = '第 ' + g.round + ' 天白天。';
    if (d.length === 0) {
      txt += '昨晚平安夜，无人死亡。';
    } else {
      txt += '昨晚发现死者：';
      txt += '玩家' + d.join('、') + '。';
    }
    if (g.night.markTrigger) {
      txt += ' 昨晚被 情侣 标记的玩家 ' + g.night.markTrigger + ' 被狼杀，需发表遗言。';
    }
    if (g.pendingVote) txt += ' 班长 已开票，今天白天将进行投票。';
    return txt;
  }

  function shuffledAlive(g) {
    var ids = g.players.filter(function (p) { return p.alive; }).map(function (p) { return p.id; });
    for (var i = ids.length - 1; i > 0; i--) {
      var j = Math.floor(Math.random() * (i + 1));
      var t = ids[i];
      ids[i] = ids[j];
      ids[j] = t;
    }
    return ids;
  }

  function beginNight(g) {
    g.phase = 'night';
    // 第一夜沿用开局时已经展示的随机顺序；之后每夜重新随机
    if (g.round === 1 && g.order.length) {
      g.order = g.order.filter(function (id) { return byId(g, id).alive; });
    } else {
      // 初始顺序只在开局随机一次；之后每夜整体后移一位，死者自动跳过
      var prev = g.order.slice();
      if (prev.length > 1) prev.push(prev.shift());
      g.order = prev.filter(function (id) { return byId(g, id).alive; });
      if (!g.order.length) g.order = shuffledAlive(g);
    }
    g.nightOrders = g.nightOrders || {};
    g.nightOrders[g.round] = g.order.slice();
    g.enterIdx = 0;
    g.rooms = { A: [], B: [], C: [] };
    g.locks = { A: false, B: false, C: false };
    g.jle.markedTonight = null;
    g.laod.declaredTonight = false;
    g.zhangfei.peekBlockedTonight = false;
    g.night = newNight();
    g.lastWordsQueue = [];
    g.dayStage = 'none';
    g.specialState['移形'].usedThisRound = false;
    log(g, '—— 第 ' + g.round + ' 晚开始 ——');
    if (g.order.length === 0) { resolveNight(g); return; }
    wake(g, '请 玩家' + g.order[0] + ' 睁眼', 'knock', { playerId: g.order[0] });
  }

  function nextKnockOrSpecial(g) {
    if (g.enterIdx < g.order.length) {
      wake(g, '请 玩家' + g.order[g.enterIdx] + ' 睁眼', 'knock', { playerId: g.order[g.enterIdx] });
      return;
    }
    // 全部进房：胆小鬼 锁门后直接进入 情侣
    nextJle(g);
  }

  function nextJle(g) {
    var jid = jleId(g);
    if (byId(g, jid).alive && (g.jle.hasPoison || !g.jle.poisonUsed)) {
      wake(g, '请 情侣 睁眼', 'jle_act', { playerId: jid });
      return;
    }
    nextWolf(g);
  }

  function nextWolf(g) {
    if (byId(g, g.wolfId).alive) { wake(g, '请 狼人 睁眼', 'wolf_choice', {}); return; }
    nextLaod(g);
  }

  function nextLaod(g) {
    if (byId(g, laodId(g)).alive) { wake(g, '请 班长 睁眼', 'laod_act', { playerId: laodId(g) }); return; }
    nextPatrol(g);
  }

  function nextPatrol(g) {
    if (byId(g, zhangfeiId(g)).alive && !g.zhangfei.patrolUsed &&
        g.firstDeathRound !== null && g.round > g.firstDeathRound) {
      wake(g, '请 老师 睁眼', 'zhangfei_patrol', { playerId: zhangfeiId(g) });
      return;
    }
    resolveNight(g);
  }

  function resolveNight(g) {
    var outcome = nightOutcome(g);
    if (outcome.immune) {
      g.laod.potionUsed = true;
      log(g, '班长 的解药自动触发，免疫了这次遇害或感染。');
    }

    // 感染
    if (outcome.infection) {
      byId(g, outcome.infection).infected = true;
      log(g, '病原体感染了玩家' + outcome.infection + '（被感染者本人不知情）。');
    }

    // 死亡结算
    var deaths = outcome.deaths;
    deaths.forEach(function (id) { byId(g, id).alive = false; });
    if (deaths.length && g.firstDeathRound === null) g.firstDeathRound = g.round;

    // 标记触发 → 获得毒药（被标记者被狼刀杀死且实际死亡）
    var markTrigger = null;
    if (g.jle.markedTonight && g.night.wolfKill === g.jle.markedTonight && deaths.indexOf(g.jle.markedTonight) !== -1) {
      markTrigger = g.jle.markedTonight;
    }
    if (markTrigger && byId(g, jleId(g)).alive) {
      g.jle.hasPoison = true;
      log(g, '情侣 标记的玩家被狼刀杀死，情侣 获得毒药（此后不可再标记）。');
    }

    g.night.deaths = deaths;
    g.night.markTrigger = markTrigger;

    // 班长 当晚被杀：即使已经声明开票，开票也不生效
    if (g.laod.declaredTonight && !byId(g, laodId(g)).alive) {
      g.pendingVote = false;
      g.laod.declaredTonight = false;
      log(g, '班长 当晚被杀死，开票声明失效，今天不进入投票。');
    }

    log(g, deaths.length === 0 ? '昨晚平安夜。' : '昨晚死亡：玩家' + deaths.slice().sort(function (a, b) { return a - b; }).join('、') + '。');

    evaluateNightResult(g);
    g.phase = 'day';
    g.dayStage = 'announce';
    if (markTrigger) g.lastWordsQueue.push(markTrigger);
    setStep(g, 'day_announce', {});
  }

  function evaluateNightResult(g) {
    var wolf = byId(g, g.wolfId);
    if (!wolf.alive) { g.pendingResult = { side: 'good', reason: '狼人已死，好人胜利。' }; return; }
    if (goodAlive(g).length === 0) { g.pendingResult = { side: 'wolf', reason: '所有好人死亡，狼人胜利。' }; return; }
    if (g.wolfSpecial === '病原体' && healthyGood(g).length === 0) {
      g.pendingResult = { side: 'wolf', reason: '病原体感染达成：所有存活好人均已感染，狼人胜利。' };
      return;
    }
    g.pendingResult = null;
  }

  function announceDawn(g) {
    if (g.pendingResult) { win(g, g.pendingResult.side, g.pendingResult.reason); return; }
    if (g.round >= 7 && goodAlive(g).length >= 1) { win(g, 'good', '撑过 7 个夜晚，第 7 天白天到来且存活好人 ≥ 1，好人胜利。'); return; }
    var alive = g.players.filter(function (p) { return p.alive; });
    if (alive.length === 2 && byId(g, g.wolfId).alive && goodAlive(g).length === 1) {
      g.duel = true;
      g.pendingVote = false;
      g.laod.declaredTonight = false;
      g.dayStage = 'duel';
      g.round += 1;
      log(g, '【决斗】只剩狼人和一名好人，跳过讨论，直接进入夜晚。');
      beginNight(g);
      return;
    }
    g.dayStage = 'discuss';
    setStep(g, 'day_discuss', {});
  }

  function win(g, side, reason) {
    g.winner = side;
    g.winReason = reason;
    g.phase = 'over';
    log(g, '【游戏结束】' + reason);
    setStep(g, 'game_over', {});
  }

  function beginDayVote(g) {
    g.dayStage = 'vote';
    g.voteState = {
      voters: g.players.filter(function (p) { return p.alive; }).map(function (p) { return p.id; }),
      idx: 0,
      votes: {}
    };
    if (g.voteState.voters.length === 0) { resolveVote(g); return; }
    setStep(g, 'day_vote', { voterId: g.voteState.voters[0] });
  }

  function resolveVote(g) {
    var votes = g.voteState.votes;
    var tally = {};
    var v, id;
    for (v in votes) { id = votes[v]; if (id) tally[id] = (tally[id] || 0) + 1; }
    var max = 0;
    for (id in tally) if (tally[id] > max) max = tally[id];
    var top = [];
    for (id in tally) if (tally[id] === max) top.push(Number(id));

    var resultText = '投票结果：';
    g.voteState.voters.forEach(function (vid) {
      var t = votes[vid];
      resultText += ' 玩家' + vid + ' → ' + (t ? ('玩家' + t) : '弃票') + '；';
    });
    log(g, resultText);

    if (max > 0 && top.length === 1) {
      var outId = top[0];
      byId(g, outId).alive = false;
      if (g.firstDeathRound === null) g.firstDeathRound = g.round;
      log(g, '玩家' + outId + ' 被票死出局（不公布身份）。');
      if (outId === g.wolfId) { win(g, 'good', '狼人被票死，好人胜利。'); return; }
      g.pendingVote = false;
      g.laod.ticketUsed = true;
      if (g.wolfSpecial === '病原体' && byId(g, g.wolfId).alive && healthyGood(g).length === 0) {
        win(g, 'wolf', '最后一个未死且未被感染的好人被投票出局，狼人立即胜利。');
        return;
      }
      if (goodAlive(g).length === 0) { win(g, 'wolf', '所有好人死亡，狼人胜利。'); return; }
      setStep(g, 'day_lastwords', { playerId: outId, reason: 'vote' });
    } else {
      log(g, '平票或无人得票：无人出局。');
      g.pendingVote = false;
      g.dayStage = 'end';
      endDay(g);
    }
  }

  function endDay(g) {
    if (g.winner) return;
    g.round += 1;
    beginNight(g);
  }

  function act(g, actionId) {
    if (g.winner) return;
    var s = g.step;
    var parts = actionId.split(':');
    var kind = parts[0];
    var arg = parts[1];
    var id, room, target, role, jid, occupants, outId;

    switch (s.type) {
      case 'wake':
        if (kind === 'wake' && arg === 'ok') {
          setStep(g, s.data.nextType, s.data.nextData);
        }
        break;

      case 'wolf_special':
        if (kind === 'special') {
          g.wolfSpecial = arg;
          log(g, '狼人选择特殊身份：' + SPECIAL_NAME[arg] + '。');
          beginNight(g);
        }
        break;

      case 'knock':
        id = s.data.playerId;
        room = arg;
        if (kind === 'knock') {
          var ans = knockAnswer(g, room);
          log(g, '玩家' + id + ' 敲门 ' + room + ' 房：' + ans + '。');
          g.enterInfo = { playerId: id, knockedRoom: room, knockedAnswer: ans, peekedRoom: null, peekedOccupants: null };
          setStep(g, 'confirm', { playerId: id, text: '玩家' + id + ' 敲门 ' + room + ' 房：' + ans });
        } else if (kind === 'peek') {
          if (fogActive(g, room)) {
            g.zhangfei.peekBlockedTonight = true;
            log(g, '老师 窥视 ' + room + ' 房：没人（雾隐，次数未消耗，本晚不能再窥视）。');
            g.enterInfo = { playerId: id, knockedRoom: null, knockedAnswer: null, peekedRoom: room, peekedOccupants: [] };
            setStep(g, 'confirm', { playerId: id, text: '老师 窥视 ' + room + ' 房：没人（次数未消耗，本晚不能再窥视）' });
            return;
          }
          occupants = g.rooms[room].slice().sort(function (a, b) { return a - b; });
          if (occupants.length === 0) {
            g.zhangfei.peekBlockedTonight = true;
            log(g, '老师 窥视 ' + room + ' 房：没人（次数未消耗，本晚不能再窥视）。');
            g.enterInfo = { playerId: id, knockedRoom: null, knockedAnswer: null, peekedRoom: room, peekedOccupants: [] };
            setStep(g, 'confirm', { playerId: id, text: '老师 窥视 ' + room + ' 房：没人（次数未消耗，本晚不能再窥视）' });
          } else {
            g.zhangfei.peekUsed = true;
            log(g, '老师 窥视 ' + room + ' 房：有 ' + occupants.length + ' 人：玩家' + occupants.join('、') + '（不透露身份）。');
            g.enterInfo = { playerId: id, knockedRoom: null, knockedAnswer: null, peekedRoom: room, peekedOccupants: occupants };
            setStep(g, 'confirm', { playerId: id, text: '老师 窥视 ' + room + ' 房：有 ' + occupants.length + ' 人：玩家' + occupants.join('、') + '（不透露身份）' });
          }
        }
        break;

      case 'zhangfei_patrol':
        if (kind === 'patrol') {
          if (arg === 'use') {
            g.zhangfei.patrolUsed = true;
            log(g, patrolText(g));
            setStep(g, 'zhangfei_patrol_result', { playerId: s.data.playerId, text: patrolText(g) });
          } else if (arg === 'skip') {
            log(g, '老师 不使用追查。');
            resolveNight(g);
          }
        }
        break;

      case 'zhangfei_patrol_result':
        if (kind === 'patrolresult') {
          resolveNight(g);
        }
        break;

      case 'confirm':
        if (kind === 'confirm' && arg === 'ok') setStep(g, 'enter', { playerId: s.data.playerId });
        break;

      case 'feedback':
        if (kind === 'feedback' && arg === 'ok') {
          if (s.data.next === 'laod') nextLaod(g);
          else setStep(g, s.data.next, s.data.nextData || {});
        }
        break;

      case 'enter':
        id = s.data.playerId;
        room = arg;
        if (!canEnter(g, id, room)) {
          log(g, '玩家' + id + ' 进入 ' + room + ' 房：不可进入（重选）。');
          setStep(g, 'enter', { playerId: id });
          return;
        }
        g.rooms[room].push(id);
        var info = g.enterInfo || {};
        var know = '';
        if (info.peekedRoom === room) know = '（他窥视过此房：' + (info.peekedOccupants.length ? '有玩家' + info.peekedOccupants.join('、') : '没人') + '）';
        else if (info.knockedRoom === room) know = '（他敲过此房：' + info.knockedAnswer + '）';
        else know = '（没敲过此房，不知道里面有没有人）';
        log(g, '玩家' + id + ' 进入 ' + room + ' 房' + know + '。');
        g.enterInfo = null;
        g.enterIdx += 1;
        if (byId(g, id).role === '胆小鬼' && byId(g, id).alive) {
          setStep(g, 'skate_lock', { room: room, playerId: id });
        } else {
          nextKnockOrSpecial(g);
        }
        break;

      case 'skate_lock':
        room = s.data.room;
        if (kind === 'lock' && arg === 'yes') {
          g.locks[room] = true;
          g.skate.lastLockRound = g.round;
          g.skateLock = { night: g.round, room: room, occupants: (g.rooms[room] || []).slice() };
          log(g, '胆小鬼 锁上了 ' + room + ' 房。');
        } else {
          log(g, '胆小鬼 没有锁门。');
        }
        nextKnockOrSpecial(g);
        break;

      case 'jle_act':
        jid = jleId(g);
        if (g.jle.hasPoison && !g.jle.poisonUsed) {
          if (kind === 'poison') {
            if (arg === 'none') {
              log(g, '情侣 保留毒药。');
              nextWolf(g);
            } else {
              target = Number(arg);
              g.night.poisonVictim = target;
              g.jle.poisonUsed = true;
              log(g, '情侣 对玩家' + target + ' 下毒。');
              nextWolf(g); // 即便毒到狼，狼仍睁眼杀人，天亮再公布
            }
          }
        } else if (!g.jle.hasPoison) {
          if (kind === 'mark') {
            if (arg === 'none') { g.jle.markedTonight = null; g.jle.lastMarked = null; log(g, '情侣 今晚不标记。'); }
            else {
              target = Number(arg);
              if (!byId(g, target).alive) { log(g, '不能标记已出局玩家。'); return; }
              if (target === g.jle.lastMarked) { log(g, '不能连续两晚标记同一人。'); return; }
              g.jle.markedTonight = target;
              g.jle.lastMarked = target;
              log(g, '情侣 标记了玩家' + target + '。');
            }
            nextWolf(g);
          }
        } else {
          if (kind === 'jle' && arg === 'done') nextWolf(g);
        }
        break;

      case 'wolf_choice':
        if (arg === 'kill') setStep(g, 'wolf_kill', {});
        else if (arg === 'infect') setStep(g, 'wolf_infect', {});
        else if (arg === 'chuancin') setStep(g, 'wolf_chuancin_room', {});
        else if (arg === 'prophet') setStep(g, 'wolf_prophet_target', {});
        else if (arg === 'yixing') setStep(g, 'wolf_yixing_target', {});
        else if (arg === 'scout') { g.wolfScoutLastRound = g.round; setStep(g, 'wolf_scout_room', {}); }
        else if (arg === 'none') {
          log(g, '狼人选择不行动。');
          nextLaod(g);
        } else if (arg === 'back') setStep(g, 'wolf_choice', {});
        break;

      case 'wolf_kill':
        if (kind === 'kill') { target = Number(arg); g.night.wolfKill = target; log(g, '狼人选择杀死玩家' + target + '。'); nextLaod(g); }
        else if (arg === 'back') setStep(g, 'wolf_choice', {});
        break;

      case 'wolf_yixing_target':
        if (kind === 'yixing') {
          target = Number(arg);
          var yxState = g.specialState['移形'];
          yxState.marked = target;
          yxState.markRound = g.round;
          yxState.left -= 1;
          yxState.usedThisRound = true;
          log(g, '缄默者·移形：标记玩家' + target + '，下个夜晚视为同房（剩 ' + yxState.left + ' 次）。');
          setStep(g, 'wolf_choice', {});
        } else if (arg === 'back') setStep(g, 'wolf_choice', {});
        break;

      case 'wolf_infect':
        if (kind === 'infect') { target = Number(arg); g.night.infection = target; log(g, '狼人选择感染玩家' + target + '。'); nextLaod(g); }
        else if (arg === 'back') setStep(g, 'wolf_choice', {});
        break;

      case 'wolf_chuancin_room':
        if (kind === 'chuancinroom') {
          if (arg === 'none') {
            log(g, '多动症·串寝 放弃串寝（当夜不杀人）。');
            nextLaod(g);
          } else {
            room = arg;
            if (g.locks[room]) {
              g.specialState['串寝'].left -= 1;
              log(g, '多动症·串寝 ' + room + ' 房被锁，串寝失败（本夜不能再杀人，剩 ' + g.specialState['串寝'].left + ' 次）。');
              setStep(g, 'feedback', { text: '多动症·串寝 ' + room + ' 房被锁，串寝失败：本夜不能再杀人，剩 ' + g.specialState['串寝'].left + ' 次。', next: 'laod' });
            } else if (g.rooms[room].length === 0) {
              g.specialState['串寝'].left -= 1;
              log(g, '多动症·串寝 ' + room + ' 房没人，串寝失败（本夜不能再杀人，剩 ' + g.specialState['串寝'].left + ' 次）。');
              setStep(g, 'feedback', { text: '多动症·串寝 ' + room + ' 房没人，串寝失败：本夜不能再杀人，剩 ' + g.specialState['串寝'].left + ' 次。', next: 'laod' });
            } else {
              occupants = g.rooms[room].slice().sort(function (a, b) { return a - b; });
              log(g, '多动症·串寝 窥视 ' + room + ' 房：玩家' + occupants.join('、') + '。');
              setStep(g, 'wolf_chuancin_kill', { room: room });
            }
          }
        }
        break;

      case 'wolf_chuancin_kill':
        if (kind === 'chuancinkill') {
          g.specialState['串寝'].left -= 1;
          if (arg === 'none') log(g, '多动症·串寝 选择不杀（本技能已消耗）。');
          else { target = Number(arg); g.night.wolfKill = target; log(g, '多动症·串寝 杀死玩家' + target + '。'); }
        }
        nextLaod(g);
        break;

      case 'wolf_prophet_target':
        if (kind === 'prophettarget') {
          var pTarget = Number(arg);
          var pRoom = roomOf(g, pTarget);
          if (pRoom && g.locks[pRoom]) {
            g.specialState['预言刀'].left -= 1;
            g.specialState['预言刀'].lastRound = g.round;
            log(g, '占卜师·预言：目标玩家' + pTarget + ' 在被锁的 ' + pRoom + ' 房，预言失效并消耗次数（剩 ' + g.specialState['预言刀'].left + ' 次）。');
            setStep(g, 'feedback', { text: '占卜师·预言：目标在被锁的 ' + pRoom + ' 房，预言失效并消耗次数（剩 ' + g.specialState['预言刀'].left + ' 次）。', next: 'laod' });
          } else {
            setStep(g, 'wolf_prophet_role', { targetId: pTarget });
          }
        } else if (arg === 'back') setStep(g, 'wolf_choice', {});
        break;

      case 'wolf_prophet_role':
        if (kind === 'prophetrole') {
          role = arg;
          target = s.data.targetId;
          g.specialState['预言刀'].left -= 1;
          g.specialState['预言刀'].lastRound = g.round;
          if (byId(g, target).role === role) {
            g.night.wolfKill = target;
            log(g, '占卜师·预言 猜中：玩家' + target + ' 死亡（等同被狼杀）。');
            nextLaod(g);
          } else {
            log(g, '占卜师·预言 猜错：空刀（本次已消耗）。');
            setStep(g, 'feedback', { text: '占卜师·预言 猜错：空刀（本次已消耗，剩 ' + g.specialState['预言刀'].left + ' 次）。', next: 'laod' });
          }
        } else if (arg === 'back') setStep(g, 'wolf_choice', {});
        break;

      case 'wolf_scout_room':
        if (kind === 'scoutroom') {
          room = arg;
          var ownRoom = roomOf(g, g.wolfId);
          var seen = g.rooms[room].slice().sort(function (a, b) { return a - b; });
          var third = ROOMS.filter(function (r) { return r !== ownRoom && r !== room; })[0];
          var ownList = ownRoom ? g.rooms[ownRoom].slice().sort(function (a, b) { return a - b; }) : [];
          var thirdList = third ? g.rooms[third].slice().sort(function (a, b) { return a - b; }) : [];
          var fmt = function (list) { return list.length ? '玩家' + list.join('、') : '没人'; };
          var text = '你查看了 ' + room + ' 房：' + fmt(seen) + '。'
            + (ownRoom ? ' 你所在的 ' + ownRoom + ' 房：' + fmt(ownList) + '。' : '')
            + (third ? ' 剩下 ' + third + ' 房（排除法）：' + fmt(thirdList) + '。' : '')
            + ' 本夜不杀人，也不用特殊技能。';
          log(g, '狼人侦察：' + text);
          setStep(g, 'wolf_scout_result', { text: text, room: room, third: third });
        } else if (kind === 'wolf' && arg === 'back') {
          setStep(g, 'wolf_choice', {});
        }
        break;

      case 'wolf_scout_result':
        if (kind === 'scoutresult') nextLaod(g);
        break;

      case 'laod_act':
        if (kind === 'vote') {
          if (arg === 'yes') { g.laod.declaredTonight = true; g.pendingVote = true; log(g, '班长 声明：明天白天开票。'); }
          else log(g, '班长 不声明开票。');
          nextPatrol(g);
        }
        break;

      case 'day_announce':
        if (kind === 'day') {
          if (g.lastWordsQueue.length > 0) {
            outId = g.lastWordsQueue.shift();
            g.dayStage = 'lastwords';
            setStep(g, 'day_lastwords', { playerId: outId, reason: 'mark' });
          } else {
            announceDawn(g);
          }
        }
        break;

      case 'day_lastwords':
        if (kind === 'lastwords') {
          log(g, '玩家' + s.data.playerId + ' 发表遗言。');
          if (g.lastWordsQueue.length > 0) {
            outId = g.lastWordsQueue.shift();
            setStep(g, 'day_lastwords', { playerId: outId, reason: 'vote' });
          } else if (s.data.reason === 'vote') {
            g.dayStage = 'review';
            setStep(g, 'day_review', { next: 'night', reviewType: 'lastwords' });
          } else {
            g.dayStage = 'review';
            setStep(g, 'day_review', { next: 'dawn', reviewType: 'lastwords' });
          }
        }
        break;

      case 'day_review':
        if (kind === 'review' && arg === 'done') {
          if (s.data && s.data.next === 'vote') beginDayVote(g);
          else if (s.data && s.data.next === 'dawn') announceDawn(g);
          else endDay(g);
        }
        break;

      case 'day_discuss':
        if (kind === 'day') {
          g.dayStage = 'review';
          setStep(g, 'day_review', { next: g.pendingVote ? 'vote' : 'night', reviewType: 'speech' });
        }
        break;

      case 'day_vote':
        if (kind === 'vote') {
          var vid = s.data.voterId;
          if (arg === 'none') { g.voteState.votes[vid] = null; log(g, '玩家' + vid + ' 弃票。'); }
          else { target = Number(arg); g.voteState.votes[vid] = target; log(g, '玩家' + vid + ' 投给玩家' + target + '。'); }
          g.voteState.idx += 1;
          if (g.voteState.idx < g.voteState.voters.length) setStep(g, 'day_vote', { voterId: g.voteState.voters[g.voteState.idx] });
          else resolveVote(g);
        }
        break;

      case 'game_over':
        break;
    }
  }

  function view(g) {
    return {
      round: g.round,
      phase: g.phase,
      wolfId: g.wolfId,
      wolfSpecial: g.wolfSpecial,
      specialState: g.specialState,
      orderTable: null,
      order: g.order.slice(),
      players: g.players.map(function (p) {
        return {
          id: p.id,
          role: p.role,
          roleName: ROLE_NAME[p.role],
          alive: p.alive,
          infected: p.infected,
          hasPoison: p.role === '情侣' && g.jle.hasPoison && !g.jle.poisonUsed,
          marked: p.id === g.jle.markedTonight,
          isWolf: p.id === g.wolfId
        };
      }),
      rooms: { A: g.rooms.A.slice(), B: g.rooms.B.slice(), C: g.rooms.C.slice() },
      beds: { A: beds(g, 'A'), B: beds(g, 'B'), C: beds(g, 'C') },
      locks: { A: g.locks.A, B: g.locks.B, C: g.locks.C },
      fog: { A: fogActive(g, 'A'), B: fogActive(g, 'B'), C: fogActive(g, 'C') },
      pendingVote: g.pendingVote,
      declaredTonight: g.laod.declaredTonight,
      potionUsed: g.laod.potionUsed,
      ticketUsed: g.laod.ticketUsed,
      zhangfeiPeekUsed: g.zhangfei.peekUsed,
      deaths: g.night.deaths.slice(),
      winner: g.winner,
      winReason: g.winReason,
      log: g.log.slice(),
      step: g.step
    };
  }

  return {
    ROOMS: ROOMS,
    GOOD_ROLES: GOOD_ROLES,
    WOLF_ROLE: WOLF_ROLE,
    WOLF_SPECIALS: WOLF_SPECIALS,
    ORDER_TABLE: ORDER_TABLE,
    ROLE_NAME: ROLE_NAME,
    SPECIAL_NAME: SPECIAL_NAME,
    createGame: createGame,
    act: act,
    view: view,
    stepText: stepText,
    _internal: {
      knockAnswer: knockAnswer,
      beds: beds,
      canEnter: canEnter,
      roommatesOf: roommatesOf,
      goodAlive: goodAlive,
      healthyGood: healthyGood,
      fogActive: fogActive,
      evaluateNightResult: evaluateNightResult
    }
  };
});
