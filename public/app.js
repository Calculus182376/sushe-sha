'use strict';

(function () {
  /* ============================== 基础 ============================== */

  const app = document.getElementById('app');
  const toastEl = document.getElementById('toast');
  const modalRoot = document.getElementById('modal-root');

  const TOKEN_KEY = 'ss_token';
  const TOKEN_OVERRIDE_KEY = 'ss_token_override';
  const NICK_KEY = 'ss_nick';
  const MUTE_KEY = 'ss_muted';

  function newToken() {
    return (window.crypto && crypto.randomUUID)
      ? crypto.randomUUID()
      : ('t-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 10));
  }

  function hasTokenOverride() {
    return !!sessionStorage.getItem(TOKEN_OVERRIDE_KEY);
  }

  // ?new=1：给当前标签页一个全新的测试身份（不影响默认身份）
  try {
    const u = new URL(location.href);
    if (u.searchParams.get('new') === '1') {
      sessionStorage.setItem(TOKEN_OVERRIDE_KEY, newToken());
      u.searchParams.delete('new');
      history.replaceState(null, '', u.pathname + (u.search ? u.search : '') + u.hash);
    }
  } catch (e) { /* ignore */ }

  // 默认身份存 localStorage：关闭网页/浏览器后再次打开仍是同一个账号；
  // sessionStorage 只用于当前标签页的「测试身份」。
  let token = sessionStorage.getItem(TOKEN_OVERRIDE_KEY) || localStorage.getItem(TOKEN_KEY);
  if (!token) token = newToken();
  if (!sessionStorage.getItem(TOKEN_OVERRIDE_KEY)) {
    try { localStorage.setItem(TOKEN_KEY, token); } catch (e) { /* ignore */ }
  }

  let state = null;
  let connected = false;
  let busy = false;
  let muted = localStorage.getItem(MUTE_KEY) === '1';
  let toastTimer = null;
  let lastNoticeKey = '';
  let dismissedNotice = '';
  let lastSig = '';
  let discussTimer = null;
  let exitTimer = null;
  let speechTimer = null;
  let speechDraftTimer = null;
  let lastWordsTimer = null;
  let reviewTimer = null;
  let discussionTimer = null;

  function formatCountdown(ms) {
    const total = Math.max(0, Math.ceil((Number(ms) || 0) / 1000));
    const m = Math.floor(total / 60);
    const s = total % 60;
    return String(m).padStart(2, '0') + ':' + String(s).padStart(2, '0');
  }

  function stopDiscussCountdown() {
    if (discussTimer) { clearInterval(discussTimer); discussTimer = null; }
  }

  function startDiscussCountdown() {
    stopDiscussCountdown();
    const el = document.getElementById('discuss-countdown');
    if (!el) return;
    const base = Number(el.dataset.remaining) || 0;
    const t0 = Date.now();
    el.textContent = formatCountdown(base);
    discussTimer = setInterval(() => {
      const left = Math.max(0, base - (Date.now() - t0));
      el.textContent = formatCountdown(left);
      if (left <= 0) stopDiscussCountdown();
    }, 1000);
  }

  function stopExitCountdown() {
    if (exitTimer) { clearInterval(exitTimer); exitTimer = null; }
  }

  function startExitCountdown() {
    stopExitCountdown();
    const el = document.getElementById('exit-countdown');
    if (!el) return;
    const base = Number(el.dataset.remaining) || 0;
    const t0 = Date.now();
    el.textContent = formatCountdown(base);
    exitTimer = setInterval(() => {
      const left = Math.max(0, base - (Date.now() - t0));
      el.textContent = formatCountdown(left);
      if (left <= 0) stopExitCountdown();
    }, 1000);
  }

  function stopSpeechCountdown() {
    if (speechTimer) { clearInterval(speechTimer); speechTimer = null; }
  }

  function startSpeechCountdown() {
    stopSpeechCountdown();
    const el = document.getElementById('speech-countdown');
    if (!el || el.dataset.ai === '1') return;
    const base = Number(el.dataset.remaining) || 0;
    const t0 = Date.now();
    el.textContent = formatCountdown(base);
    speechTimer = setInterval(() => {
      const left = Math.max(0, base - (Date.now() - t0));
      el.textContent = formatCountdown(left);
      if (left <= 0) stopSpeechCountdown();
    }, 1000);
  }

  // AI 思考秒数：每 0.5s 刷新一次「AI 思考中 Ns」和对应的倒计时位
  function tickAIThink() {
    const line = document.getElementById('ai-think-line');
    if (!line || !line.dataset.thinkStart) return;
    const start = Number(line.dataset.thinkStart) || 0;
    const sec = Math.max(0, Math.floor((Date.now() - start) / 1000));
    const b = line.querySelector('b');
    if (b) b.textContent = sec + 's';
    const target = line.dataset.thinkTarget;
    const cd = target ? document.getElementById(target) : null;
    if (cd) cd.textContent = 'AI ' + sec + 's';
  }
  setInterval(tickAIThink, 500);

  function stopLastWordsCountdown() {
    if (lastWordsTimer) { clearInterval(lastWordsTimer); lastWordsTimer = null; }
  }

  function startLastWordsCountdown() {
    stopLastWordsCountdown();
    const el = document.getElementById('lastwords-countdown');
    if (!el || el.dataset.ai === '1') return;
    const base = Number(el.dataset.remaining) || 0;
    const t0 = Date.now();
    el.textContent = formatCountdown(base);
    lastWordsTimer = setInterval(() => {
      const left = Math.max(0, base - (Date.now() - t0));
      el.textContent = formatCountdown(left);
      if (left <= 0) stopLastWordsCountdown();
    }, 1000);
  }

  function stopReviewCountdown() {
    if (reviewTimer) { clearInterval(reviewTimer); reviewTimer = null; }
  }

  function stopDiscussionCountdown() {
    if (discussionTimer) { clearInterval(discussionTimer); discussionTimer = null; }
  }

  function startDiscussionCountdown() {
    stopDiscussionCountdown();
    const el = document.getElementById('discussion-countdown');
    if (!el) return;
    const base = Number(el.dataset.remaining) || 0;
    const t0 = Date.now();
    el.textContent = formatCountdown(base);
    discussionTimer = setInterval(() => {
      const left = Math.max(0, base - (Date.now() - t0));
      el.textContent = formatCountdown(left);
      if (left <= 0) stopDiscussionCountdown();
    }, 1000);
  }

  function startReviewCountdown() {
    stopReviewCountdown();
    const el = document.getElementById('review-countdown');
    if (!el) return;
    const base = Number(el.dataset.remaining) || 0;
    const t0 = Date.now();
    el.textContent = formatCountdown(base);
    reviewTimer = setInterval(() => {
      const left = Math.max(0, base - (Date.now() - t0));
      el.textContent = formatCountdown(left);
      if (left <= 0) stopReviewCountdown();
    }, 1000);
  }

  function snapshotSig(s) {
    try {
      // 只比较「当前屏幕真正用到的字段」，避免别人行动 / 上线状态变化时无意义地重绘
      const base = { screen: s.screen, you: s.you, error: s.error || null };
      if (s.screen === 'matching') base.matching = s.matching;
      else if (s.screen === 'lobby') base.room = s.room;
      else if (s.screen === 'game') {
        base.game = s.game;
        base.exitVote = s.room ? s.room.exitVote : null;
      }
      else if (s.screen === 'end') base.end = s.end;
      return JSON.stringify(base);
    } catch (e) {
      return '';
    }
  }

  const local = {
    nickname: localStorage.getItem(NICK_KEY) || '',
    joinOpen: false,
    joinCode: '',
    joinError: '',
    speechDraft: '',
    speechDraftKey: '',
    filter: 'all'
  };

  const ROLE_META = {
    狼: { icon: '🐺', name: '狼人', skill: '袭击 · 化身 · 侦察', cls: 'r-wolf' },
    胆小鬼: { icon: '🛹', name: '胆小鬼', skill: '锁门', cls: 'r-skate' },
    老师: { icon: '🔍', name: '老师', skill: '窥视 · 追查', cls: 'r-zhangfei' },
    情侣: { icon: '👥', name: '情侣', skill: '双生 · 标记 · 毒药', cls: 'r-jle' },
    班长: { icon: '👞', name: '班长', skill: '解药 · 处分', cls: 'r-laod' }
  };

  const SPECIAL_META = {
    多动症: { icon: '🚪', skill: '串寝' },
    病原体: { icon: '🦠', skill: '感染' },
    缄默者: { icon: '🥷', skill: '雾隐 · 移形' },
    占卜师: { icon: '🔮', skill: '预言' }
  };

  const SPECIAL_SHORT = {
    多动症: '限 2 次 · 盲选别房，进去杀人',
    病原体: '每晚选「杀」或「感染」，感染不公布',
    缄默者: '存活 ≥ 3 时，自己房间对外显示「没人」；另有移形 2 次',
    占卜师: '限 2 次 · 预言身份，猜中则杀；目标在锁房则失效'
  };

  const SPECIAL_DETAILS = {
    多动症: '全局限 2 次：在另外两间房盲选一间串寝（不知锁没锁），锁门或没人=失败，失败不恢复次数且本夜不能再杀人；用串寝当夜不能正常刀人。',
    病原体: '每晚自由选择杀或感染同房者；被感染者不知情；所有存活好人被杀或被感染时次日天亮狼胜。',
    缄默者: '被动雾隐：存活 ≥ 3 时，缄默者 所在房间对其他玩家的敲门/窥视显示「没人」，少于 3 人失效；主动移形限 2 次：杀人阶段标记一名同房玩家，下个夜晚的杀人阶段他视为与你同房，且不占用普通刀。',
    占卜师: '限 2 次：杀人阶段放弃普通刀，预言一名玩家身份，猜中则杀死；预言不受房间限制，但目标在被锁住的房间时预言直接失效并消耗次数。'
  };

  const RULES_BRIEF = `
    <p><b>玩家视角</b>：每个人只知道自己的身份、自己收到的私密结果，以及公开信息。别人的身份、进了哪个房间、用了什么技能，都不会出现在你的界面上。</p>
    <p><b>阵营</b>：5 名玩家 = 4 好人（胆小鬼 / 老师 / 情侣 / 班长）+ 1 狼人；3 个房间 A/B/C，每房上限 3 个床位（情侣 占 2 床）。</p>
    <p><b>每夜流程</b>：按每夜随机顺序依次敲门进房 → 胆小鬼 锁门 → 情侣（标记或毒药）→ 狼人（袭击或技能）→ 班长（开票）→ 老师（追查）→ 天亮。</p>
    <p><b>好人胜利</b>：狼人死亡（被杀 / 毒杀 / 票死），或活过 7 晚、第 7 天仍有好人存活。</p>
    <p><b>狼人胜利</b>：杀光所有好人；病原体感染达成（所有存活好人均被感染）也算。</p>
    <p><b>天亮</b>：只公布死者编号，不公布身份；老师「追查」前先知晓是否有人遇害。</p>
    <p><b>遗言</b>：被 情侣 标记的玩家被杀时发表遗言；被票死者也发表遗言。</p>
    <p><b>白天发言</b>：按昨夜睁眼顺序轮流发言；每人 1 分钟打字，点「结束发言」或超时自动进入下一位；轮到 AI 时自动显示 AI 发言气泡。发言结束先留 30 秒查看发言，再进入投票；出现遗言后留 30 秒查看遗言，再继续下一阶段。</p>
    <p><b>AI 信息</b>：AI 可以公开自己的身份、技能和夜间信息来证明身份/提供线索，但每条夜间信息必须标明第几晚，方便核对；AI 只能拿到自己的私密信息，对其他玩家身份/狼只能推理，不会共享隐藏信息。AI 遗言可以公开自己的信息。</p>
    <p><b>AI 时间线</b>：不同夜晚的锁门、房间人员和存活状态可以不同；同一晚内也有敲门/行动顺序，第 1 个敲门看到 C 没锁、第 4 个敲门看到 C 锁了可以同时为真。AI 会按夜次和行动顺序对齐信息，不会硬说成矛盾。</p>
    <p><b>死亡后</b>：玩家出局并发表完遗言后，自动转为观战者视角，可看全部身份和事件，但不能再操作。</p>
    <p><b>狼人侦察（通用）</b>：所有狼人都有，不是特殊身份。每晚可放弃普通刀和特殊技能，查看一个房间的名单；结合自己房间和排除法可掌握全体房间名单。</p>
    <p><b>老师追查</b>：出现第一个死者后的下一晚起才能使用；「窥视」不变。</p>
    <p><b>班长解药</b>：班长 不会收到「解药被使用」的提示，也不知道自己是否被救过、感染过或袭击过。</p>
  `;

  const SKILL_TABLE = [
    { role: '🐺 狼人', skills: [
      ['袭击', '主动：每夜得知同房名单并从中杀人'],
      ['化身', '主动：首夜学一种特殊身份'],
      ['侦察', '主动：每晚可放弃普通刀和特殊技能，查看一个房间的名单；结合自己房间和排除法可掌握全体房间名单'],
      ['多动症·串寝', SPECIAL_DETAILS['多动症']],
      ['病原体·感染', SPECIAL_DETAILS['病原体']],
      ['缄默者·雾隐/移形', SPECIAL_DETAILS['缄默者']],
      ['占卜师·预言', SPECIAL_DETAILS['占卜师']]
    ] },
    { role: '👞 班长', skills: [
      ['解药', '被动：首次感染或遇害时自动免疫；班长 不会收到「解药被使用」的提示，需自行判断'],
      ['处分', '主动：全局限一次，每晚可声明开票，将票高者淘汰，平票恢复、可弃票']
    ] },
    { role: '🛹 胆小鬼', skills: [
      ['锁门', '主动：每晚 1 次，锁自己进入的房间；后来者进不去；不能连续两晚；只挡人不挡刀，能挡串寝和预言。']
    ] },
    { role: '🔍 老师', skills: [
      ['窥视', '主动：全局限一次，敲门时改为看某房间此刻名单；查空恢复'],
      ['追查', '主动：全局限一次，出现第一个死者后的下一晚起才能使用；查前先知晓是否有人遇害，查则告知所有死者房间']
    ] },
    { role: '👥 情侣', skills: [
      ['双生', '被动：占 2 个床位'],
      ['标记', '主动：标记者获得遗言；不能连续两晚标记同一人；被标记者被狼刀杀害时 情侣 获得毒药'],
      ['毒药', '主动：每晚查看同房名单，可选一人下毒；用后失去毒药、不再得知同房信息']
    ] }
  ];

  /* ============================== 工具 ============================== */

  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, c => ({
      '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
    }[c]));
  }

  function seatVar(seat) { return '--p' + (seat || 1); }
  function seatColor(seat) { return 'var(--p' + (seat || 1) + ')'; }

  function roleMeta(role) { return ROLE_META[role] || { icon: '❔', name: role || '未知', skill: '', cls: '' }; }

  function nameOf(seat) {
    if (state && state.end && state.end.identities) {
      const x = state.end.identities.find(i => i.seat === seat);
      if (x) return x.nickname;
    }
    const list = (state && state.game && state.game.players)
      || (state && state.room && state.room.players)
      || [];
    const p = list.find(i => i.seat === seat);
    return p ? p.nickname : ('玩家' + seat);
  }

  function roundLabel(e) {
    if (!e) return '';
    if (e.phase === 'setup') return '开局';
    if (e.phase === 'over') return '终局';
    return '第' + (e.round || 1) + (e.phase === 'night' ? '夜' : '天');
  }

  function kindLabel(kind) {
    return { room: '选房', skill: '技能', vote: '投票', speech: '发言', talk: '发言', discussion: '讨论', lastwords: '遗言', system: '公开' }[kind] || '记录';
  }
  function kindIcon(kind) {
    return { room: '🚪', skill: '✦', vote: '🗳️', speech: '💬', talk: '💬', discussion: '🗣️', lastwords: '🕯️', system: '📜' }[kind] || '•';
  }

  const STEP_LABEL = {
    wake: '睁眼', wolf_special: '狼人化身', knock: '敲门', confirm: '敲门结果', enter: '进房',
    skate_lock: '胆小鬼 锁门', jle_act: '情侣 标记 / 毒药',
    wolf_choice: '狼人行动', wolf_kill: '狼人袭击', wolf_infect: '病原体感染',
    wolf_chuancin_room: '多动症串寝', wolf_chuancin_kill: '串寝杀人',
    wolf_prophet_target: '预言', wolf_prophet_role: '预言猜身份',
    wolf_scout_room: '狼人侦察', wolf_scout_result: '侦察结果',
    laod_act: '班长 处分', zhangfei_patrol: '老师追查', zhangfei_patrol_result: '追查结果',
    feedback: '行动结果', day_announce: '天亮公告', day_discuss: '白天轮流发言',
    day_free: '自由讨论',
    day_review: '查看发言',
    day_lastwords: '遗言', day_vote: '公开投票', game_over: '游戏结束'
  };

  function phaseLabel(g) {
    if (!g) return '';
    if (g.phase === 'night') return '第 ' + g.round + ' 夜';
    if (g.phase === 'day') return '第 ' + g.round + ' 天';
    return '';
  }

  function doorSvg() {
    return '<svg viewBox="0 0 64 88" width="58" height="80" aria-hidden="true">'
      + '<rect x="7" y="4" width="50" height="80" rx="7" fill="var(--skate-bg)" stroke="var(--primary)" stroke-width="2.5"/>'
      + '<rect x="15" y="14" width="34" height="17" rx="3" fill="none" stroke="var(--primary)" stroke-width="1.5" opacity=".5"/>'
      + '<rect x="15" y="47" width="34" height="20" rx="3" fill="none" stroke="var(--primary)" stroke-width="1.5" opacity=".5"/>'
      + '<circle cx="46" cy="44" r="3.5" fill="var(--primary)"/>'
      + '</svg>';
  }

  function arrowIcon() { return '<span class="ico">→</span>'; }

  function copyText(text) {
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(text).then(
        () => toast('已复制'),
        () => fallbackCopy(text)
      );
    } else fallbackCopy(text);
  }
  function fallbackCopy(text) {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.select();
    try { document.execCommand('copy'); toast('已复制'); }
    catch (e) { toast('复制失败，请手动选择'); }
    ta.remove();
  }

  function toast(text, kind) {
    if (!toastEl) return;
    toastEl.className = 'toast show' + (kind ? ' ' + kind : '');
    toastEl.innerHTML = '<span class="toast-dot"></span>' + esc(text);
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { toastEl.className = 'toast'; }, 2600);
  }

  /* ============================== 音效 ============================== */

  let actx = null;
  function ensureAudio() {
    try {
      if (!actx) actx = new (window.AudioContext || window.webkitAudioContext)();
      if (actx && actx.state === 'suspended') actx.resume();
    } catch (e) { actx = null; }
    return actx;
  }
  function tone(freq, dur, type, vol, delay) {
    if (muted) return;
    const c = ensureAudio();
    if (!c) return;
    const t = c.currentTime + (delay || 0);
    const o = c.createOscillator();
    const g = c.createGain();
    o.type = type || 'sine';
    o.frequency.value = freq;
    g.gain.setValueAtTime(0.0001, t);
    g.gain.exponentialRampToValueAtTime(vol || 0.05, t + 0.02);
    g.gain.exponentialRampToValueAtTime(0.0001, t + dur);
    o.connect(g); g.connect(c.destination);
    o.start(t); o.stop(t + dur + 0.02);
  }
  function sfxTurn() {
    tone(523.25, 0.18, 'sine', 0.045);
    tone(659.25, 0.22, 'sine', 0.04, 0.11);
    tone(783.99, 0.34, 'sine', 0.035, 0.22);
  }
  function sfxDawn() {
    tone(392, 0.5, 'triangle', 0.035);
    tone(523.25, 0.6, 'triangle', 0.03, 0.14);
    tone(659.25, 0.5, 'triangle', 0.025, 0.3);
  }
  function sfxEnd(win) {
    if (win) {
      [523.25, 659.25, 783.99, 1046.5].forEach((f, i) => tone(f, 0.5, 'triangle', 0.035, i * 0.12));
    } else {
      [392, 349.23, 293.66, 220].forEach((f, i) => tone(f, 0.55, 'triangle', 0.04, i * 0.14));
    }
  }
  function sfxClick() { tone(880, 0.05, 'square', 0.018); }

  function updateMuteButton() {
    const b = document.getElementById('btn-mute');
    if (b) { b.textContent = muted ? '🔇' : '🔊'; b.title = muted ? '打开音效' : '关闭音效'; }
  }

  /* ============================== 网络 ============================== */

  const BASE_PATH = (location.pathname === '/test' || location.pathname.startsWith('/test/')) ? '/test' : '';

  async function api(path, data) {
    const res = await fetch(BASE_PATH + path, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(Object.assign({ token, nickname: local.nickname || undefined }, data || {}))
    });
    let body = {};
    try { body = await res.json(); } catch (e) { /* ignore */ }
    if (!res.ok) throw new Error(body.error || ('请求失败（' + res.status + '）'));
    return body;
  }

  function connect() {
    const es = new EventSource(BASE_PATH + '/api/stream?token=' + encodeURIComponent(token)
      + '&nickname=' + encodeURIComponent(local.nickname || ''));
    es.onopen = () => { connected = true; render(); };
    es.onmessage = ev => {
      let next;
      try { next = JSON.parse(ev.data); } catch (e) { return; }
      const prev = state;
      state = next;
      connected = true;
      busy = false;
      handleEffects(prev, next);
      const sig = snapshotSig(next);
      if (sig !== lastSig) {
        lastSig = sig;
        render();
      }
    };
    es.onerror = () => {
      connected = false;
      render();
    };
    // AI 逐字增量：命名事件，不影响 onmessage 的快照处理
    es.addEventListener('ai-delta', ev => {
      let d;
      try { d = JSON.parse(ev.data); } catch (e) { return; }
      onAIDelta(d);
    });
  }

  function onAIDelta(d) {
    if (!d || !d.kind) return;
    if (state && state.screen === 'game' && state.game) {
      state.game.live = d.done ? null : {
        kind: d.kind, seat: d.seat, nickname: d.nickname, text: d.text || ''
      };
    }
    if (d.done) {
      const bubble = document.getElementById('ai-live-bubble');
      if (bubble) bubble.classList.remove('live');
      return;
    }
    const el = document.getElementById('ai-live-text');
    if (el) { el.textContent = d.text || ''; return; }
    // 第一段增量到达时还没有临时气泡：先渲染出骨架，后续直接改文本
    if (state && state.screen === 'game') render();
  }

  function handleEffects(prev, next) {
    if (!next) return;
    if (next.error) { toast(next.error, 'bad'); return; }

    const wasMyTurn = !!(prev && prev.screen === 'game' && prev.game && prev.game.isMyTurn);
    const isMyTurn = !!(next.screen === 'game' && next.game && next.game.isMyTurn);
    if (isMyTurn && !wasMyTurn) {
      sfxTurn();
      toast('轮到你行动');
    }

    if (next.screen === 'game' && prev && prev.screen === 'game'
      && prev.game && next.game && prev.game.phase === 'night' && next.game.phase === 'day') {
      sfxDawn();
    }

    if (next.screen === 'end' && (!prev || prev.screen !== 'end')) {
      local.filter = 'all';
      if (!next.end || next.end.winner !== 'abort') sfxEnd(next.end && next.end.winner === 'good');
    }

    if (next.screen === 'game' && next.game && next.game.notice) {
      const key = String(next.game.notice.text) + '|' + next.game.notice.at;
      if (key !== lastNoticeKey) {
        lastNoticeKey = key;
        dismissedNotice = '';
      }
    }
  }

  function checkNickname() {
    const el = document.getElementById('nickname');
    const n = (el ? el.value : local.nickname || '').trim();
    if (!n) {
      toast('先给自己起个昵称');
      if (el) el.focus();
      return null;
    }
    local.nickname = n.slice(0, 12);
    localStorage.setItem(NICK_KEY, local.nickname);
    return local.nickname;
  }

  async function withBusy(fn, btn, onError) {
    if (busy) return;
    busy = true;
    if (btn) btn.classList.add('is-loading');
    try { await fn(); }
    catch (e) {
      toast(e.message || '操作失败', 'bad');
      busy = false;
      if (onError) onError(e);
      render();
    }
    finally {
      // 成功时也必须复位；不能只依赖 SSE 快照，否则按钮可能一直处于 disabled。
      busy = false;
      if (btn) btn.classList.remove('is-loading');
      if (state && state.screen === 'lobby') render();
    }
  }

  /* ============================== 渲染入口 ============================== */

  function render() {
    stopDiscussCountdown();
    stopExitCountdown();
    stopSpeechCountdown();
    stopLastWordsCountdown();
    stopReviewCountdown();
    stopDiscussionCountdown();
    if (!state) {
      document.body.dataset.phase = 'day';
      document.body.dataset.screen = 'loading';
      app.innerHTML = '<div class="center-screen"><div class="panel loading-panel">'
        + '<div class="spinner"></div><h1>正在连接房间服务器…</h1>'
        + '<p class="muted">如果一直停在这里，请确认服务器已启动。</p></div></div>';
      return;
    }

    const night = state.screen === 'game' && state.game && state.game.phase === 'night';
    document.body.dataset.phase = night ? 'night' : 'day';
    document.body.dataset.screen = state.screen || 'main';

    switch (state.screen) {
      case 'matching': renderMatching(); break;
      case 'lobby': renderLobby(); break;
      case 'game': renderGame(); break;
      case 'end': renderEnd(); break;
      default: renderMain();
    }
    updateMuteButton();
  }

  /* ============================== 主界面 ============================== */

  function renderMain() {
    const nick = local.nickname || '';
    const onlineOpen = local.joinOpen;
    const conn = connected
      ? '<span class="conn-dot on"></span>服务器已连接'
      : '<span class="conn-dot"></span>正在重连…';

    app.innerHTML = `
      <div class="main-screen">
        <header class="topbar">
          <div class="brand">
            <div class="brand-mark">🐺</div>
            <div>
              <div class="brand-name">宿舍杀</div>
              <div class="brand-sub">玩家视角 · 5 人联机</div>
            </div>
          </div>
          <div class="topbar-right">
            <span class="conn">${conn}</span>
            <button class="icon-btn" data-ui="mute" id="btn-mute" title="音效">🔊</button>
          </div>
        </header>

        <section class="hero">
          <div class="eyebrow">SOCIAL DEDUCTION · 5 PLAYERS</div>
          <h1>今晚，谁在<br><em>敲门？</em></h1>
          <p class="hero-sub">三个房间，五个身份，一个狼人。<br>你只知道自己的秘密——以及别人愿意说出口的话。</p>
        </section>

        <div class="main-grid">
          <section class="panel setup-panel">
            <label class="field-label" for="nickname">你的昵称</label>
            <input id="nickname" class="text-input" maxlength="12" autocomplete="off"
              placeholder="输入昵称，例如：阿黄" value="${esc(nick)}" />
            <p class="tiny">昵称会显示给同一局的玩家。</p>

            <div class="identity-note">
              <span class="tiny">${hasTokenOverride()
                ? '当前标签页是测试身份；关闭后会回到默认身份。'
                : '同一浏览器会记住你的身份，关闭网页再打开会自动回到原来的房间。'}</span>
            </div>

            <div class="mode-grid">
              <button class="mode-card ${onlineOpen ? '' : 'mode-hot'}" data-ui="match" ${busy ? 'disabled' : ''}>
                <div class="mode-icon">⚡</div>
                <div class="mode-title">匹配模式</div>
                <div class="mode-desc">随机凑齐 5 人，满员自动开局。<br>结束后回到主界面。</div>
                <div class="mode-go">进入匹配 ${arrowIcon()}</div>
              </button>
              <button class="mode-card ${onlineOpen ? 'mode-hot' : ''}" data-ui="online">
                <div class="mode-icon">🔑</div>
                <div class="mode-title">联机模式</div>
                <div class="mode-desc">创建房间拿联机码，或输入朋友的码加入。<br>结束后回到房间。</div>
                <div class="mode-go">${onlineOpen ? '选择创建 / 加入' : '创建或加入房间'} ${arrowIcon()}</div>
              </button>
            </div>

            ${onlineOpen ? `
              <div class="online-sheet">
                <div class="online-sheet-head">
                  <span>联机模式</span>
                  <button class="link-btn" data-ui="online-close">收起</button>
                </div>
                <div class="online-actions">
                  <button class="primary" data-ui="create" ${busy ? 'disabled' : ''}>创建联机房间</button>
                  <div class="join-row">
                    <input id="join-code" class="code-input" maxlength="6" autocomplete="off"
                      placeholder="输入 6 位联机码" value="${esc(local.joinCode)}" />
                    <div class="join-btns">
                      <button data-ui="join-player" ${busy ? 'disabled' : ''}>加入玩家</button>
                      <button data-ui="join-spectator" ${busy ? 'disabled' : ''}>加入观战</button>
                    </div>
                  </div>
                </div>
                <p class="tiny">玩家席 5 人，观战席 3 人。满员后可进房发起交换申请。</p>
                ${local.joinError ? `<div class="form-error">
                  <div class="form-error-text">${esc(local.joinError)}</div>
                  <div class="form-error-actions">
                    ${/玩家席已满|只能以观战身份加入/.test(local.joinError) ? '<button class="small primary" data-ui="join-spectator">改为加入观战</button>' : ''}
                    ${/观战席已满/.test(local.joinError) ? '<button class="small primary" data-ui="join-player">改为加入玩家</button>' : ''}
                  </div>
                </div>` : ''}
              </div>
            ` : ''}

            <div class="main-actions">
              <button class="ghost" data-ui="rules">📖 基础规则</button>
              <button class="ghost" data-ui="ency">🧾 技能图鉴</button>
            </div>
          </section>

          <aside class="main-aside">
            <div class="panel note-panel">
              <div class="note-title">🕯️ 这是玩家视角</div>
              <ul class="note-list">
                <li>你只能看到<b>自己的身份</b>和<b>自己的事件记录</b>。</li>
                <li>别人选了什么房间、用了什么技能，<b>不会</b>出现在你的界面上。</li>
                <li>轮到你时，界面才会亮起；等待时只显示「闭眼等待」。</li>
                <li>游戏结束后，所有人会一起看到<b>总事件记录</b>和<b>身份表</b>。</li>
              </ul>
            </div>
            <div class="panel note-panel soft">
              <div class="note-title">🎧 建议</div>
              <p class="note-text">白天按夜晚睁眼顺序轮流打字发言，每人 1 分钟；轮到 AI 时自动显示 AI 气泡。软件内不提供自由聊天。</p>
              <p class="note-text">一个人测试？同一浏览器多个标签默认是同一个账号。在新标签页打开 <code>?new=1</code>，就能分别当 5 个玩家。</p>
            </div>
          </aside>
        </div>

        <footer class="foot">
          宿舍杀 · 玩家版 · 服务器裁判制 · 需要 5 名玩家
        </footer>
      </div>
    `;

    bindMain();
  }

  function bindMain() {
    const nickEl = document.getElementById('nickname');
    if (nickEl) {
      nickEl.addEventListener('input', () => {
        local.nickname = nickEl.value;
        localStorage.setItem(NICK_KEY, nickEl.value);
      });
    }
    const codeEl = document.getElementById('join-code');
    if (codeEl) {
      codeEl.addEventListener('input', () => {
        codeEl.value = codeEl.value.toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 6);
        local.joinCode = codeEl.value;
        local.joinError = '';
        const err = document.querySelector('.form-error');
        if (err) err.remove();
      });
      codeEl.addEventListener('keydown', e => { if (e.key === 'Enter') doJoin('player'); });
    }
  }

  async function doCreate() {
    const n = checkNickname();
    if (!n) return;
    local.joinError = '';
    await withBusy(async () => {
      await api('/api/create', { nickname: n });
      local.joinOpen = false;
    });
  }

  async function doJoin(role) {
    const n = checkNickname();
    if (!n) return;
    const el = document.getElementById('join-code');
    const code = ((el ? el.value : local.joinCode) || '').trim().toUpperCase();
    if (code.length !== 6) { toast('请输入 6 位联机码'); if (el) el.focus(); return; }
    await withBusy(async () => {
      await api('/api/join', { code, nickname: n, role: role || 'player' });
      local.joinError = '';
    }, null, e => {
      local.joinError = e.message || '加入失败';
    });
  }

  async function doMatch() {
    const n = checkNickname();
    if (!n) return;
    local.joinError = '';
    await withBusy(async () => {
      await api('/api/match', { nickname: n });
    });
  }

  /* ============================== 匹配 ============================== */

  function renderMatching() {
    const m = state.matching || { count: 0, need: 5, position: 0 };
    const dots = Array.from({ length: m.need }, (_, i) =>
      `<span class="queue-dot ${i < m.count ? 'on' : ''}"></span>`).join('');
    app.innerHTML = `
      <div class="center-screen">
        <div class="panel match-panel">
          <div class="match-orbit" aria-hidden="true"><span></span><span></span><span></span><i>🐺</i></div>
          <div class="eyebrow">MATCHMAKING</div>
          <h1>正在匹配</h1>
          <p class="muted">满 5 人自动开局。匹配结束后会回到主界面。</p>
          <div class="queue-dots">${dots}</div>
          <div class="queue-count"><b>${m.count}</b> / ${m.need}</div>
          <p class="tiny">${m.count < m.need ? '还在等其他玩家…' : '马上开局…'}</p>
          <button class="ghost" data-ui="cancel-match">取消匹配</button>
        </div>
      </div>
    `;
  }

  /* ============================== 房间 ============================== */

  function roleLabel(role) { return role === 'spectator' ? '观战' : '玩家'; }

  function roleSwitchHtml(r) {
    const ex = r.exchange;
    if (ex) {
      if (ex.isFromMe) {
        return `<div class="exchange-box mine">
          <div class="exchange-title">已发起交换申请</div>
          <div class="exchange-text">你想转为${roleLabel(ex.toRole)}，等待${roleLabel(ex.toRole)}席的成员接受。</div>
          <button class="ghost small" data-ui="exchange-cancel">取消申请</button>
        </div>`;
      }
      if (ex.canAccept) {
        return `<div class="exchange-box target">
          <div class="exchange-title">有交换申请</div>
          <div class="exchange-text"><b>${esc(ex.fromNickname)}</b> 想与你交换身份。点击接受，双方立即互换。</div>
          <button class="primary" data-ui="exchange-accept">接受交换</button>
        </div>`;
      }
      return `<div class="exchange-box waiting">
        <div class="exchange-title">交换申请进行中</div>
        <div class="exchange-text"><b>${esc(ex.fromNickname)}</b> 申请与${roleLabel(ex.toRole)}席交换，等待对方接受。</div>
      </div>`;
    }
    if (r.canDirectSwitch) {
      return `<div class="exchange-box">
        <div class="exchange-title">当前身份：${roleLabel(r.youRole)}</div>
        <div class="exchange-text">${roleLabel(r.targetRole)}席还有空位，可以直接切换。</div>
        <button class="primary" data-ui="switch-role">转为${roleLabel(r.targetRole)}</button>
      </div>`;
    }
    if (r.canReplaceAI) {
      return `<div class="exchange-box">
        <div class="exchange-title">当前身份：观战</div>
        <div class="exchange-text">玩家席已满，但场上有 ${r.aiPlayerCount} 个 AI。可以顶替一个 AI 直接成为玩家。</div>
        <button class="primary" data-ui="switch-role">顶替 AI 成为玩家</button>
      </div>`;
    }
    if (r.canRequestExchange) {
      return `<div class="exchange-box">
        <div class="exchange-title">当前身份：${roleLabel(r.youRole)}</div>
        <div class="exchange-text">${roleLabel(r.targetRole)}席已满（${r.targetCount}/${r.targetMax}）。发起交换申请，对方点击接受即可互换。</div>
        <button class="primary" data-ui="exchange-request">申请与${roleLabel(r.targetRole)}交换</button>
      </div>`;
    }
    return `<div class="exchange-box"><div class="exchange-text">当前无法切换身份。</div></div>`;
  }

  function renderLobby() {
    const r = state.room;
    if (!r) { renderMain(); return; }
    const players = r.players.slice().sort((a, b) => a.seat - b.seat);
    const spectators = r.spectators.slice().sort((a, b) => a.specSeat - b.specSeat);
    const filled = players.length;
    const total = players.length + spectators.length;

    const playerSlots = [];
    for (let i = 1; i <= r.maxPlayers; i++) {
      const p = players.find(x => x.seat === i);
      if (p) {
        playerSlots.push(`
          <div class="slot filled ${p.isYou ? 'is-you' : ''}" style="--pc:var(--p${p.seat})">
            <div class="slot-top"><span class="seat-dot"></span><span class="slot-seat">玩家 ${p.seat}</span></div>
            <div class="slot-name">${esc(p.nickname)}${p.isHost ? ' <span class="crown">房主</span>' : ''}</div>
            <div class="slot-tags">
              ${p.isYou ? '<span class="tag you">你</span>' : ''}
              ${p.isAI ? '<span class="tag ai">AI</span>' : ''}
              ${!p.connected ? '<span class="tag off">离线</span>' : '<span class="tag on">在线</span>'}
              ${r.ended && p.returned ? '<span class="tag back">已返回</span>' : ''}
            </div>
          </div>
        `);
      } else {
        playerSlots.push(`
          <div class="slot empty">
            <div class="slot-door">${doorSvg()}</div>
            <div class="slot-empty-text">等待玩家…</div>
          </div>
        `);
      }
    }

    const spectatorSlots = [];
    for (let i = 1; i <= r.maxSpectators; i++) {
      const s = spectators.find(x => x.specSeat === i);
      if (s) {
        spectatorSlots.push(`
          <div class="slot spectator-slot filled ${s.isYou ? 'is-you' : ''}" style="--pc:var(--muted)">
            <div class="slot-top"><span class="spec-eye">👁</span><span class="slot-seat">观战 ${s.specSeat}</span></div>
            <div class="slot-name">${esc(s.nickname)}${s.isHost ? ' <span class="crown">房主</span>' : ''}</div>
            <div class="slot-tags">
              ${s.isYou ? '<span class="tag you">你</span>' : ''}
              ${!s.connected ? '<span class="tag off">离线</span>' : '<span class="tag on">在线</span>'}
              ${r.ended && s.returned ? '<span class="tag back">已返回</span>' : ''}
            </div>
          </div>
        `);
      } else {
        spectatorSlots.push(`
          <div class="slot spectator-slot empty">
            <div class="spec-eye big">👁</div>
            <div class="slot-empty-text">等待观战…</div>
          </div>
        `);
      }
    }

    let startHtml = '';
    if (r.isHost) {
      if (filled < r.maxPlayers) {
        startHtml = `<div class="start-hint">还差 <b>${r.maxPlayers - filled}</b> 名玩家</div>
          <button class="ghost ai-fill-btn" data-ui="fill-ai" ${busy ? 'disabled' : ''}>🤖 加入AI玩家补位</button>`;
      } else if (!r.canStart && r.ended) {
        startHtml = `<div class="start-hint">等待其他玩家返回房间（${r.returnedCount}/${r.maxPlayers}）</div>`;
      } else if (!r.canStart) {
        startHtml = `<div class="start-hint">有玩家离线，暂时无法开始</div>`;
      } else {
        startHtml = `<button class="primary start-btn" data-ui="start" ${busy ? 'disabled' : ''}>开始游戏</button>
          <div class="start-hint ok">${r.maxPlayers} 名玩家已就位，${spectators.length} 人观战</div>`;
      }
    } else {
      startHtml = `<div class="start-hint">${filled >= r.maxPlayers ? '已满 5 名玩家，等待房主开始游戏' : '等待房主开始游戏'}</div>`;
    }

    const endedBanner = r.ended && r.returnedCount < r.maxPlayers
      ? '<div class="banner soft">上一局已结束。等待所有玩家返回房间后，房主可以再开一局。</div>' : '';

    app.innerHTML = `
      <div class="lobby-screen">
        <header class="topbar">
          <div class="brand">
            <div class="brand-mark">🐺</div>
            <div><div class="brand-name">宿舍杀</div><div class="brand-sub">联机房间 · 玩家 / 观战</div></div>
          </div>
          <div class="topbar-right">
            <span class="conn"><span class="conn-dot ${connected ? 'on' : ''}"></span>${connected ? '已连接' : '重连中…'}</span>
            <button class="icon-btn" data-ui="mute" id="btn-mute">🔊</button>
          </div>
        </header>

        ${endedBanner}

        <div class="lobby-grid">
          <section class="panel code-panel">
            <div class="eyebrow">INVITE CODE</div>
            <h2>联机码</h2>
            <div class="room-code">${esc(r.code)}</div>
            <button class="primary" data-ui="copy-code">复制联机码</button>
            <p class="tiny">玩家 5 席、观战 3 席，共 8 人。满员后可发起交换申请。</p>
            <div class="room-meta">
              <span class="dot-line"><i class="conn-dot on"></i>玩家 ${players.length}/${r.maxPlayers}</span>
              <span class="dot-line">👁 观战 ${spectators.length}/${r.maxSpectators}</span>
              <span class="dot-line">共 ${total} / ${r.maxPlayers + r.maxSpectators} 人</span>
              ${r.isHost && r.offlineCount > 0 ? `<button class="ghost small" data-ui="cleanup-offline">🧹 清理离线成员（${r.offlineCount}）</button>` : ''}
            </div>
          </section>

          <section class="panel slots-panel">
            <div class="panel-head">
              <h2>房间成员</h2>
              <span class="count-pill">你是${roleLabel(r.youRole)}</span>
            </div>

            ${roleSwitchHtml(r)}

            <div class="slot-section">
              <div class="slot-section-title"><span>🎮 玩家席</span><span>${players.length}/${r.maxPlayers}</span></div>
              <div class="slots player-slots">${playerSlots.join('')}</div>
            </div>

            <div class="slot-section">
              <div class="slot-section-title"><span>👁 观战席</span><span>${spectators.length}/${r.maxSpectators}</span></div>
              <div class="slots spectator-slots">${spectatorSlots.join('')}</div>
            </div>

            <div class="start-area">${startHtml}</div>
          </section>
        </div>

        <footer class="lobby-foot">
          <div class="foot-note">${r.isHost ? '你是房主：5 名玩家齐后可以开始；观战可以看主持人视角。' : '房主开始后，玩家进入自己的视角，观战进入主持人视角。'}</div>
          <div class="foot-actions">
            ${r.isHost ? '<button class="ghost danger" data-ui="dissolve">解散房间</button>' : ''}
            <button class="ghost" data-ui="leave">离开房间</button>
          </div>
        </footer>
      </div>
    `;
  }

  async function doStart() {
    await withBusy(async () => { await api('/api/start', {}); });
  }

  /* ============================== 游戏 ============================== */

  function exitVoteHtml(v, canVote) {
    if (!v) return '';
    let actions = '';
    if (canVote) {
      if (v.iAmInitiator) {
        actions = '<span class="tag on">你已同意</span><button class="ghost small" data-ui="exit-cancel">取消申请</button>';
      } else if (v.myVote === 'agree') {
        actions = '<span class="tag on">你已同意，等待其他人</span>';
      } else if (v.iCanVote) {
        actions = '<button class="small primary" data-ui="exit-agree">同意</button><button class="ghost small danger" data-ui="exit-disagree">不同意</button>';
      }
    } else {
      actions = '<span class="tag off">观战不可投票</span>';
    }
    return `<div class="exit-banner">
      <div class="exit-icon">🚪</div>
      <div class="exit-body">
        <div><b>玩家${v.bySeat} · ${esc(v.byNickname)}</b> 申请退出本局</div>
        <div class="tiny">同意 ${v.agreeCount}/${v.voterCount} · 剩余 <b id="exit-countdown" data-remaining="${v.remainingMs || 0}">${formatCountdown(v.remainingMs || 0)}</b>，无人点「不同意」则本局直接结束</div>
      </div>
      <div class="exit-actions">${actions}</div>
    </div>`;
  }

  function capturePageScroll() {
    const y = window.scrollY || document.documentElement.scrollTop || 0;
    const doc = document.documentElement;
    const total = Math.max(doc.scrollHeight, document.body ? document.body.scrollHeight : 0);
    const nearBottom = (window.innerHeight + y) >= (total - 48);
    return { y, nearBottom };
  }

  function restorePageScroll(scroll) {
    if (!scroll) return;
    const doc = document.documentElement;
    const total = Math.max(doc.scrollHeight, document.body ? document.body.scrollHeight : 0);
    const maxY = Math.max(0, total - window.innerHeight);
    const y = scroll.nearBottom ? maxY : Math.min(scroll.y, maxY);
    window.scrollTo(0, y);
  }

  function captureChatScrolls() {
    return Array.from(document.querySelectorAll('.ai-chat')).map(el => ({
      top: el.scrollTop,
      nearBottom: (el.scrollHeight - el.scrollTop - el.clientHeight) < 24
    }));
  }

  function restoreChatScrolls(scrolls) {
    const els = Array.from(document.querySelectorAll('.ai-chat'));
    els.forEach((el, i) => {
      const s = scrolls[i];
      if (!s) return;
      el.scrollTop = s.nearBottom ? el.scrollHeight : s.top;
    });
  }

  function renderGame() {
    const g = state.game;
    if (!g) { renderMain(); return; }
    if (g.mode === 'spectator') { renderSpectatorGame(g); return; }
    const pageScroll = capturePageScroll();
    const chatScrolls = captureChatScrolls();
    const you = g.you;

    const flags = (you.flags || []).map(f => `<span class="flag">${esc(f)}</span>`).join('');
    const wolfExtra = you.role === '狼' && you.wolfSpecial
      ? `<div class="role-extra">${SPECIAL_META[you.wolfSpecial] ? SPECIAL_META[you.wolfSpecial].icon : '✦'} ${esc(you.wolfSpecialName || '')}
          ${you.charges && you.wolfSpecial === '多动症' ? ` · 串寝剩 ${you.charges.chuancin}` : ''}
          ${you.charges && you.wolfSpecial === '占卜师' ? ` · 预言剩 ${you.charges.prophet}` : ''}
        </div>`
      : '';

    const orderChips = (g.order || []).map(seat => `
      <span class="order-chip ${seat === you.seat ? 'is-you' : ''}" style="--pc:var(--p${seat})">
        <span class="order-idx">${seat}</span><span class="order-name">${esc(nameOf(seat))}</span>
      </span>`).join('');
    const orderSeq = (g.order || []).map(seat => `${esc(nameOf(seat))}（${seat}）`).join(' → ');

    const playerRows = (g.players || []).map(p => `
      <div class="seat-row ${p.alive ? 'alive' : 'dead'} ${p.isYou ? 'is-you' : ''}" style="--pc:var(--p${p.seat})">
        <span class="seat-dot"></span>
        <span class="seat-name">玩家 ${p.seat} <span class="seat-nick">${esc(p.nickname)}</span></span>
        ${p.isAI ? '<span class="tag ai">AI</span>' : ''}
        ${p.isYou ? '<span class="tag you">你</span>' : ''}
        <span class="seat-status">${p.alive ? '存活' : '出局'}</span>
      </div>`).join('');

    const stage = renderStage(g);
    const exitBanner = exitVoteHtml(state.room && state.room.exitVote, true);
    const exitBtn = state.room && state.room.exitVote
      ? '<span class="tag on">退出申请中</span>'
      : '<button class="ghost small" data-ui="exit-request">退出本局</button>';
    const notice = g.notice && !dismissedNotice
      ? `<div class="notice-banner">
          <div class="notice-icon">📣</div>
          <div class="notice-body">${esc(g.notice.text)}</div>
          <button class="icon-btn small" data-ui="dismiss-notice" title="关闭">✕</button>
        </div>` : '';

    const oldLog = document.getElementById('my-log');
    const oldLogScroll = oldLog ? oldLog.scrollTop : null;
    const wasNearBottom = oldLog
      ? (oldLog.scrollHeight - oldLog.scrollTop - oldLog.clientHeight < 28)
      : true;

    app.innerHTML = `
      <div class="game-screen">
        <header class="game-top">
          <div class="brand compact">
            <div class="brand-mark">🐺</div>
            <div>
              <div class="brand-name">宿舍杀</div>
              <div class="brand-sub">联机码 <button class="code-link" data-ui="copy-code">${esc(state.room ? state.room.code : '')}</button></div>
            </div>
          </div>
          <div class="game-top-mid">
            <span class="phase-badge"><span class="dot"></span>${phaseLabel(g)}</span>
            <span class="phase-sub">${g.public && (g.public.kind === 'discuss' || g.public.kind === 'speech') ? '白天轮流发言' : g.public && g.public.kind === 'vote' ? '公开投票' : g.phase === 'night' ? '夜间行动' : '白天'}</span>
          </div>
          <div class="game-top-right">
            <span class="role-chip ${roleMeta(you.role).cls}" style="--pc:var(--p${you.seat})">
              ${roleMeta(you.role).icon} ${esc(roleMeta(you.role).name)}
            </span>
            ${exitBtn}
            <button class="icon-btn" data-ui="mute" id="btn-mute">🔊</button>
            <button class="icon-btn" data-ui="ency" title="技能图鉴">？</button>
          </div>
        </header>

        <div class="game-grid">
          <aside class="game-side">
            <div class="panel role-card" style="--pc:var(--p${you.seat})">
              <div class="role-card-top">
                <div class="role-big-icon">${roleMeta(you.role).icon}</div>
                <div>
                  <div class="eyebrow">你的身份</div>
                  <div class="role-name ${roleMeta(you.role).cls}">${esc(roleMeta(you.role).name)}</div>
                  <div class="role-skill">${esc(roleMeta(you.role).skill)}</div>
                </div>
              </div>
              <div class="role-meta">玩家 ${you.seat} · ${esc(you.nickname)}</div>
              ${you.room ? `<div class="role-room">🚪 你当前在 <b>${you.room} 房</b>${you.locked ? ' · 🔒 已锁门' : ''}</div>` : ''}
              ${wolfExtra}
              <div class="flags">${flags || '<span class="flag muted">无特殊状态</span>'}</div>
            </div>

            <div class="panel players-panel">
              <div class="panel-head"><h2>公开信息 · 玩家</h2><span class="tiny">存活状态</span></div>
              <div class="seat-list">${playerRows}</div>
              <p class="tiny">身份、房间与技能只有本人知道。</p>
            </div>

            <div class="panel order-panel">
              <div class="panel-head"><h2>${g.phase === 'night' ? '本夜' : '昨夜'}选房顺序</h2><span class="tiny">每夜随机</span></div>
              <div class="order-chips">${orderChips || '<span class="tiny">暂无</span>'}</div>
              <p class="order-sequence">行动顺序：${orderSeq || '待定'}</p>
              <p class="tiny">顺序只决定行动先后，不代表房间位置；每夜重新随机。</p>
            </div>
          </aside>

          <main class="game-main">
            ${exitBanner}
            ${notice}
            ${stage}
            <div class="panel log-panel private-log-panel">
              <div class="panel-head">
                <h2>我的事件记录</h2>
                <span class="tiny">只有你能看到</span>
              </div>
              <div class="log" id="my-log">${renderLogEntries(g.myLog || [], true)}</div>
            </div>
          </main>
        </div>
      </div>
    `;

    bindGame();
    const logEl = document.getElementById('my-log');
    if (logEl) {
      if (oldLogScroll === null || wasNearBottom) {
        logEl.scrollTop = logEl.scrollHeight;
      } else {
        logEl.scrollTop = oldLogScroll;
      }
    }
    restorePageScroll(pageScroll);
    restoreChatScrolls(chatScrolls);
    startDiscussCountdown();
    startExitCountdown();
    startSpeechCountdown();
    startLastWordsCountdown();
    startReviewCountdown();
    startDiscussionCountdown();
  }

  function renderSpectatorGame(g) {
    const pageScroll = capturePageScroll();
    const chatScrolls = captureChatScrolls();
    const oldSpecLog = document.getElementById('spec-log');
    const oldSpecScroll = oldSpecLog ? oldSpecLog.scrollTop : null;
    const specWasNearBottom = oldSpecLog
      ? (oldSpecLog.scrollHeight - oldSpecLog.scrollTop - oldSpecLog.clientHeight < 28)
      : true;
    const stepLabel = STEP_LABEL[g.step.type] || g.step.type;
    const exitBanner = exitVoteHtml(state.room && state.room.exitVote, false);
    const notice = g.notice && !dismissedNotice
      ? `<div class="notice-banner">
          <div class="notice-icon">📣</div>
          <div class="notice-body">${esc(g.notice.text)}</div>
          <button class="icon-btn small" data-ui="dismiss-notice" title="关闭">✕</button>
        </div>` : '';

    const playersHtml = (g.players || []).map(p => {
      const m = roleMeta(p.role);
      const flags = [];
      if (!p.alive) flags.push('<span class="flag dead">出局</span>');
      if (p.isWolf) flags.push('<span class="flag wolf">狼人</span>');
      if (p.infected) flags.push('<span class="flag infected">感染</span>');
      if (p.hasPoison) flags.push('<span class="flag poison">持毒</span>');
      if (p.marked) flags.push('<span class="flag marked">被标记</span>');
      return `<div class="spec-player ${p.alive ? '' : 'dead'}" style="--pc:var(--p${p.seat})">
        <span class="seat-dot"></span>
        <span class="spec-player-name">玩家 ${p.seat} · ${esc(p.nickname)}${p.isAI ? ' <span class="tag ai">AI</span>' : ''}</span>
        <span class="role-pill ${m.cls}">${m.icon} ${esc(m.name)}</span>
        <span class="spec-room-tag">${p.room ? p.room + ' 房' : '未进房'}</span>
        <span class="spec-flags">${flags.join('')}</span>
      </div>`;
    }).join('');

    const roomsHtml = ['A', 'B', 'C'].map(r => {
      const room = g.rooms[r];
      const occupants = room.occupants.map(id => {
        const p = g.players.find(x => x.seat === id);
        const m = p ? roleMeta(p.role) : { icon: '❔' };
        return `<span class="spec-occupant ${p ? m.cls : ''}">${m.icon} 玩家${id}${p ? ' · ' + esc(p.nickname) : ''}</span>`;
      }).join('') || '<span class="tiny">空房</span>';
      return `<div class="spec-room ${room.locked ? 'locked' : ''} ${room.fog ? 'fogged' : ''}">
        <div class="spec-room-head"><b>${r} 房</b><span class="tiny">${room.beds}/3 床</span></div>
        <div class="spec-room-tags">${room.locked ? '🔒 已锁' : ''} ${room.fog ? '💨 雾隐' : ''}</div>
        <div class="spec-occupants">${occupants}</div>
      </div>`;
    }).join('');

    const orderChips = (g.order || []).map(seat =>
      `<span class="order-chip" style="--pc:var(--p${seat})"><span class="order-idx">${seat}</span><span class="order-name">${esc(nameOf(seat))}</span></span>`
    ).join('');
    const orderSeq = (g.order || []).map(seat => `${esc(nameOf(seat))}（${seat}）`).join(' → ');

    const orderTable = g.orderTable ? `
      <details class="spec-order-details">
        <summary>查看七晚顺序表</summary>
        <table class="spec-order-table">
          <thead><tr><th>晚</th>${[1,2,3,4,5].map(i => `<th>${i}</th>`).join('')}</tr></thead>
          <tbody>${g.orderTable.map((row, ri) =>
            `<tr class="${ri + 1 === g.round ? 'current' : ''}"><th>第${ri + 1}晚</th>${row.map(seat => `<td title="玩家${seat}">${esc(nameOf(seat))}</td>`).join('')}</tr>`
          ).join('')}</tbody>
        </table>
      </details>` : '';

    const options = g.step.options && g.step.options.length
      ? `<div class="spec-options"><span class="spec-options-label">本步可选：</span>${g.step.options.map(o => `<span>${esc(o)}</span>`).join('')}</div>`
      : '';

    const specialInfo = g.wolfSpecialName || '未选择';
    const charges = g.specialState
      ? ` · 串寝剩 ${g.specialState['串寝'].left} · 预言剩 ${g.specialState['预言刀'].left}`
      : '';

    const logHtml = renderLogEntries(g.log || [], false);
    const chatHtml = (g.chat || []).map(m => `
      <div class="ai-bubble" style="--pc:var(--p${m.seat})">
        <div class="ai-bubble-head"><span class="ai-avatar">${m.isAI ? '🤖' : '💬'}</span><b>${esc(m.nickname)}</b>${m.isAI ? '<span class="tag ai">AI</span>' : ''}</div>
        <div class="ai-bubble-text">${esc(m.text)}</div>
      </div>`).join('');
    const speechHtml = g.speech ? `
      <div class="speech-order">${(g.speech.order || []).map((o, i) => `
        <span class="speech-order-chip ${i === g.speech.index ? 'current' : ''}" style="--pc:var(--p${o.seat})">
          <span class="order-idx">${o.seat}</span><span class="order-name">${esc(o.nickname)}</span>${o.isAI ? '<span class="tag ai">AI</span>' : ''}
        </span>`).join('')}</div>
      <div class="discuss-status">
        <span>发言 ${g.speech.index + 1}/${g.speech.total} · 当前 ${esc(g.speech.current.nickname)}${g.speech.current.isAI ? ' · AI' : ''}</span>
        <span class="discuss-countdown">⏳ <b id="speech-countdown" data-remaining="${g.speech.remainingMs || 0}">${formatCountdown(g.speech.remainingMs || 0)}</b></span>
      </div>` : '';

    app.innerHTML = `
      <div class="game-screen">
        <header class="game-top">
          <div class="brand compact">
            <div class="brand-mark">🐺</div>
            <div>
              <div class="brand-name">宿舍杀</div>
              <div class="brand-sub">联机码 <button class="code-link" data-ui="copy-code">${esc(state.room ? state.room.code : '')}</button></div>
            </div>
          </div>
          <div class="game-top-mid">
            <span class="phase-badge"><span class="dot"></span>${phaseLabel(g)}</span>
            <span class="phase-sub">观战 · 主持人视角</span>
          </div>
          <div class="game-top-right">
            <span class="role-chip observer">👁 观战 · 全信息</span>
            <button class="icon-btn" data-ui="mute" id="btn-mute">🔊</button>
            <button class="icon-btn" data-ui="ency" title="技能图鉴">？</button>
          </div>
        </header>

        <div class="game-grid">
          <aside class="game-side">
            <div class="panel spec-players-panel">
              <div class="panel-head"><h2>全身份 · 存活状态</h2><span class="tiny">主持人可见</span></div>
              <div class="spec-players">${playersHtml}</div>
            </div>

            <div class="panel spec-rooms-panel">
              <div class="panel-head"><h2>房间状态</h2><span class="tiny">A / B / C</span></div>
              <div class="spec-rooms">${roomsHtml}</div>
            </div>

            <div class="panel order-panel">
              <div class="panel-head"><h2>${g.phase === 'night' ? '本夜' : '昨夜'}选房顺序</h2><span class="tiny">每夜随机</span></div>
              <div class="order-chips">${orderChips || '<span class="tiny">暂无</span>'}</div>
              <p class="order-sequence">行动顺序：${orderSeq || '待定'}</p>
              ${orderTable}
            </div>
          </aside>

          <main class="game-main">
            ${exitBanner}
            ${notice}
            <div class="stage-card spec-stage">
              <div class="stage-kicker">👁 主持人视角 · 全信息</div>
              <div class="stage-title">${phaseLabel(g)} · ${esc(stepLabel)}</div>
              <div class="stage-text">${esc(g.step.text || '')}</div>
              ${speechHtml}
              ${chatHtml ? `<div class="ai-chat"><div class="ai-chat-title">💬 已发言</div>${chatHtml}</div>` : ''}
              ${options}
              <div class="host-meta">
                <span>狼人：玩家 ${g.wolfId}（${esc(specialInfo)}${charges}）</span>
                <span>今夜死亡：${g.deaths && g.deaths.length ? '玩家' + g.deaths.join('、') : '无'}</span>
                <span>感染：${g.infection ? '玩家' + g.infection : '无'}</span>
              </div>
              <div class="stage-foot">观战不能操作。所有身份、房间、技能和事件记录对你可见。</div>
            </div>

            <div class="panel log-panel">
              <div class="panel-head">
                <h2>全事件记录</h2>
                <span class="tiny">所有人的行动 · 实时</span>
              </div>
              <div class="log total-log" id="spec-log">${logHtml}</div>
            </div>
          </main>
        </div>
      </div>
    `;

    const logEl = document.getElementById('spec-log');
    if (logEl) {
      if (oldSpecScroll === null || specWasNearBottom) {
        logEl.scrollTop = logEl.scrollHeight;
      } else {
        logEl.scrollTop = oldSpecScroll;
      }
    }
    restorePageScroll(pageScroll);
    restoreChatScrolls(chatScrolls);
    startExitCountdown();
    startSpeechCountdown();
    startLastWordsCountdown();
    startReviewCountdown();
    startDiscussionCountdown();
    updateMuteButton();
  }

  function renderStage(g) {
    if (g.public && g.public.kind === 'announce') {
      return `<div class="stage-card announce-card">
        <div class="stage-kicker">☀️ 天亮公告</div>
        <div class="stage-title">${phaseLabel(g)}</div>
        <div class="stage-text">${esc(g.public.text)}</div>
        <div class="stage-foot">公告结束后自动进入白天讨论。</div>
      </div>`;
    }

    if (g.public && g.public.kind === 'speech') {
      const p = g.public;
      const current = p.current;
      const key = (state.room ? state.room.code : '') + '|' + g.round + '|' + (current ? current.seat : '');
      const draftText = (local.speechDraftKey === key) ? local.speechDraft : (p.myDraft || '');
      const order = (p.order || []).map((o, i) => {
        const spoken = (p.speeches || []).some(s => s.seat === o.seat);
        return `<span class="speech-order-chip ${i === p.index ? 'current' : ''} ${spoken ? 'spoken' : ''}" style="--pc:var(--p${o.seat})">
          <span class="order-idx">${o.seat}</span><span class="order-name">${esc(o.nickname)}</span>${o.isAI ? '<span class="tag ai">AI</span>' : ''}
        </span>`;
      }).join('');
      const speeches = (p.speeches || []).map(m => `
        <div class="ai-bubble" style="--pc:var(--p${m.seat})">
          <div class="ai-bubble-head"><span class="ai-avatar">${m.isAI ? '🤖' : '💬'}</span><b>${esc(m.nickname)}</b>${m.isAI ? '<span class="tag ai">AI</span>' : ''}</div>
          <div class="ai-bubble-text">${esc(m.text)}</div>
        </div>`).join('');
      const live = g.live && g.live.kind === 'speech' ? g.live : null;
      const liveText = live ? (live.text || (current && current.liveText) || '') : '';
      const liveBubble = live ? `
        <div class="ai-bubble live" id="ai-live-bubble" style="--pc:var(--p${live.seat})">
          <div class="ai-bubble-head"><span class="ai-avatar">🤖</span><b>${esc(live.nickname || '')}</b><span class="tag ai">${liveText ? '正在输入' : '思考中'}</span></div>
          <div class="ai-bubble-text" id="ai-live-text">${esc(liveText)}</div>
        </div>` : '';
      const thinkMs = (current && current.thinkingMs) || 0;
      const thinkStart = Date.now() - thinkMs;
      const mine = !!(p.myTurn && p.canSpeak && current && !current.isAI);
      const input = mine ? `<div class="speech-input-wrap">
        <textarea id="speech-input" maxlength="1000" placeholder="轮到你发言，输入内容…">${esc(draftText)}</textarea>
        <button class="primary" data-ui="speech-end" ${busy ? 'disabled' : ''}>结束发言</button>
      </div>` : '';
      const status = current && current.isAI
        ? (current.aiThinking
          ? `<span class="tag on" id="ai-think-line" data-think-start="${thinkStart}" data-think-target="speech-countdown">AI 思考中 <b>${Math.floor(thinkMs / 1000)}s</b></span>`
          : '<span class="tag on">AI 已发言，下一位准备中…</span>')
        : (mine ? '<span class="tag you">轮到你发言</span>' : `<span class="tag off">等待 ${current ? esc(current.nickname) : ''} 发言</span>`);
      return `<div class="stage-card speech-card">
        <div class="stage-kicker">💬 白天轮流发言</div>
        <div class="stage-title">第 ${(p.index || 0) + 1} / ${p.total || 0} 位 · ${current ? esc(current.nickname) : '—'}${current && current.isAI ? ' · AI' : ''}</div>
        <div class="stage-text">按夜晚睁眼的顺序轮流发言。每人 1 分钟打字，说完点「结束发言」，超时自动结束。</div>
        <div class="speech-order">${order || '<span class="tiny">暂无</span>'}</div>
        ${(speeches || liveBubble) ? `<div class="ai-chat"><div class="ai-chat-title">💬 已发言</div>${speeches}${liveBubble}</div>` : ''}
        ${input}
        <div class="discuss-status">
          <span>${status}</span>
          <span class="discuss-countdown">⏳ <b id="speech-countdown" data-remaining="${p.remainingMs || 0}"${current && current.aiThinking ? ' data-ai="1"' : ''}>${current && current.aiThinking ? 'AI ' + Math.floor(thinkMs / 1000) + 's' : formatCountdown(p.remainingMs || 0)}</b></span>
        </div>
        <div class="stage-foot">${mine ? '打完字后点「结束发言」；1 分钟到会自动进入下一位。' : (current && current.isAI ? 'AI 发言会逐字显示，说完自动进入下一位。' : '请听当前玩家发言，轮到你时会出现输入框。')}</div>
      </div>`;
    }

    if (g.public && g.public.kind === 'discuss') {
      const p = g.public;
      const chat = (g.chat || []).map(m => `
        <div class="ai-bubble" style="--pc:var(--p${m.seat})">
          <div class="ai-bubble-head"><span class="ai-avatar">🤖</span><b>${esc(m.nickname)}</b><span class="tag ai">AI</span></div>
          <div class="ai-bubble-text">${esc(m.text)}</div>
        </div>`).join('');
      return `<div class="stage-card discuss-card">
        <div class="stage-kicker">💬 白天讨论</div>
        <div class="stage-text">${esc(p.text)}</div>
        ${chat ? `<div class="ai-chat"><div class="ai-chat-title">💬 玩家发言</div>${chat}</div>` : ''}
        <div class="discuss-status">
          <span>已结束讨论 <b>${p.readyCount}</b> / ${p.aliveCount}</span>
          <span class="discuss-countdown">⏳ 讨论倒计时 <b id="discuss-countdown" data-remaining="${p.remainingMs || 0}">${formatCountdown(p.remainingMs || 0)}</b></span>
          ${p.canReady
            ? (p.myReady
              ? '<span class="tag on">你已结束讨论，等待其他人</span>'
              : `<button class="primary" data-ui="ready">结束讨论</button>`)
            : '<span class="tag off">你已出局，旁观讨论</span>'}
        </div>
        <div class="stage-foot">建议用语音或当面交流。所有人结束后进入下一阶段；超时会自动继续。</div>
      </div>`;
    }

    if (g.public && g.public.kind === 'discussion') {
      const p = g.public;
      const msgs = (p.messages || []).map(m => {
        const to = m.type === 'question' && m.targetSeat ? ` → 玩家${m.targetSeat}` : '';
        return `<div class="ai-bubble" style="--pc:var(--p${m.seat})">
          <div class="ai-bubble-head"><span class="ai-avatar">${m.isAI ? '🤖' : '💬'}</span><b>${esc(m.nickname)}</b><span class="tag">玩家${m.seat}</span>${m.type === 'answer' ? '<span class="tag">回答</span>' : to ? `<span class="tag">质问${to}</span>` : ''}</div>
          <div class="ai-bubble-text">${esc(m.text)}</div>
        </div>`;
      }).join('');
      const targets = (p.targets || []).map(t => `<option value="${t.seat}">玩家${t.seat} · ${esc(t.nickname)}${t.isAI ? '（AI）' : ''}</option>`).join('');
      const pending = p.myPending ? `<div class="discussion-pending">
        <div><b>玩家${p.myPending.bySeat} · ${esc(p.myPending.byNickname)}</b> 质问你：</div>
        <div class="discussion-pending-text">${esc(p.myPending.text)}</div>
        <textarea id="discussion-answer-input" maxlength="260" placeholder="回答/反驳这条质问…">${esc(local.discussionAnswerDraft || '')}</textarea>
        <button class="primary small" data-ui="discussion-answer" ${busy ? 'disabled' : ''}>回答/反驳</button>
      </div>` : '';
      const ask = p.canSpeak && targets ? `<div class="discussion-ask">
        <label class="field-label">质问对象（只能选存活玩家，不能选自己）</label>
        <select id="discussion-target">${targets}</select>
        <textarea id="discussion-input" maxlength="260" placeholder="写下你的问题，必须点明问谁…">${esc(local.discussionDraft || '')}</textarea>
        <button class="primary" data-ui="discussion-ask" ${busy ? 'disabled' : ''}>发送质问</button>
      </div>` : '';
      return `<div class="stage-card discussion-card">
        <div class="stage-kicker">💬 自由讨论</div>
        <div class="stage-title">2 分钟互相质问</div>
        <div class="stage-text">${esc(p.text || '自由讨论进行中。')}</div>
        <div class="discuss-status">
          <span>选择一个存活玩家质问；只有被质问的人可以回答/反驳</span>
          <span class="discuss-countdown">⏳ <b id="discussion-countdown" data-remaining="${p.remainingMs || 0}">${formatCountdown(p.remainingMs || 0)}</b></span>
        </div>
        ${msgs ? `<div class="ai-chat"><div class="ai-chat-title">💬 讨论记录</div>${msgs}</div>` : '<div class="tiny">还没有人发言。</div>'}
        ${pending}
        ${ask || '<div class="tiny">你当前只能观看讨论。</div>'}
        <div class="stage-foot">自由讨论结束后，留 30 秒查看讨论，再进入投票或下一夜。</div>
      </div>`;
    }

    if (g.public && g.public.kind === 'review') {
      const p = g.public;
      const bubbles = (p.speeches || []).map(m => `
        <div class="ai-bubble" style="--pc:var(--p${m.seat})">
          <div class="ai-bubble-head"><span class="ai-avatar">${m.isAI ? '🤖' : '💬'}</span><b>${esc(m.nickname)}</b>${m.isAI ? '<span class="tag ai">AI</span>' : ''}</div>
          <div class="ai-bubble-text">${esc(m.text)}</div>
        </div>`).join('');
      return `<div class="stage-card review-card">
        <div class="stage-kicker">${p.reviewType === 'lastwords' ? '💬 查看遗言' : p.reviewType === 'discussion' ? '💬 查看讨论' : '📖 查看发言'}</div>
        <div class="stage-title">${p.reviewType === 'lastwords' ? '遗言结束' : p.reviewType === 'discussion' ? '自由讨论结束' : '所有人发言结束'}</div>
        <div class="stage-text">${esc(p.text || '留 30 秒查看本日发言和遗言。')}</div>
        <div class="discuss-status">
          <span>请在倒计时内查看下面的${p.reviewType === 'lastwords' ? '遗言' : p.reviewType === 'discussion' ? '讨论' : '发言'}信息</span>
          <span class="discuss-countdown">⏳ <b id="review-countdown" data-remaining="${p.remainingMs || 0}">${formatCountdown(p.remainingMs || 0)}</b></span>
        </div>
        ${bubbles ? `<div class="ai-chat"><div class="ai-chat-title">${p.reviewType === 'lastwords' ? '💬 本日遗言' : p.reviewType === 'discussion' ? '💬 本日讨论' : '💬 本日全部发言'}</div>${bubbles}</div>` : ''}
        <div class="stage-foot">倒计时结束后自动进入下一阶段。</div>
      </div>`;
    }

    if (g.public && g.public.kind === 'lastwords') {
      const p = g.public;
      const mine = !!(p.myLastWords && p.canSpeak);
      const input = mine ? `<div class="speech-input-wrap">
        <textarea id="lastwords-input" maxlength="1000" placeholder="留下你的遗言…"></textarea>
        <button class="primary" data-ui="lastwords-end" ${busy ? 'disabled' : ''}>结束遗言</button>
      </div>` : '';
      const live = g.live && g.live.kind === 'lastwords' ? g.live : null;
      const liveText = live ? (live.text || p.liveText || '') : '';
      const shown = (p.lastWordsText || liveText) ? `<div class="ai-chat"><div class="ai-chat-title">💬 遗言</div>
        <div class="ai-bubble${liveText && !p.lastWordsText ? ' live' : ''}" id="ai-live-bubble" style="--pc:var(--p${p.seat})">
          <div class="ai-bubble-head"><span class="ai-avatar">${p.isAI ? '🤖' : '💬'}</span><b>${esc(p.nickname)}</b>${p.isAI ? '<span class="tag ai">AI</span>' : ''}</div>
          <div class="ai-bubble-text" id="ai-live-text">${esc(p.lastWordsText || liveText)}</div>
        </div></div>` : '';
      const thinkMs = p.thinkingMs || 0;
      return `<div class="stage-card lastwords-card">
        <div class="stage-kicker">💬 遗言</div>
        <div class="stage-title">玩家 ${p.seat} · ${esc(p.nickname)}${p.isAI ? ' · AI' : ''}</div>
        <div class="stage-text">${esc(p.text)}</div>
        ${shown}
        ${input}
        ${p.aiThinking ? `<span class="tag on" id="ai-think-line" data-think-start="${Date.now() - thinkMs}" data-think-target="lastwords-countdown">AI 思考中 <b>${Math.floor(thinkMs / 1000)}s</b></span>` : ''}
        <div class="discuss-status">
          <span>${mine ? '轮到你发表遗言' : (p.aiThinking ? 'AI 正在组织遗言' : '请听遗言')}</span>
          <span class="discuss-countdown">⏳ <b id="lastwords-countdown" data-remaining="${p.remainingMs || 0}"${p.aiThinking ? ' data-ai="1"' : ''}>${p.aiThinking ? 'AI ' + Math.floor(thinkMs / 1000) + 's' : formatCountdown(p.remainingMs || 0)}</b></span>
        </div>
        <div class="stage-foot">${mine ? '打完字后点「结束遗言」；超时会自动继续。' : '遗言结束后进入 30 秒查看发言阶段。'}</div>
      </div>`;
    }

    if (g.isMyTurn && g.prompt) {
      return renderPrompt(g.prompt, g);
    }

    if (g.public && g.public.kind === 'lastwords') {
      return `<div class="stage-card lastwords-card">
        <div class="stage-kicker">💬 遗言</div>
        <div class="stage-title">玩家 ${g.public.seat} · ${esc(g.public.nickname)}</div>
        <div class="stage-text">${esc(g.public.text)}</div>
        <div class="stage-foot">其他人不能说话。发言结束后自动继续。</div>
      </div>`;
    }

    if (g.public && g.public.kind === 'vote') {
      return `<div class="stage-card wait-card">
        <div class="wait-moon">🗳️</div>
        <div class="stage-title">公开投票进行中</div>
        <div class="stage-text">其他玩家正在投票。所有人投完后会公开票型与结果。</div>
      </div>`;
    }

    const text = g.waiting || '请闭眼，等待轮到你。';
    const dead = !g.you.alive;
    return `<div class="stage-card wait-card ${dead ? 'dead' : ''}">
      <div class="wait-moon">${dead ? '🕯️' : (g.phase === 'night' ? '🌙' : '☀️')}</div>
      <div class="stage-title">${dead ? '你已出局' : (g.phase === 'night' ? '请闭眼，等待轮到你' : '等待其他玩家')}</div>
      <div class="stage-text">${esc(text)}</div>
      ${dead
        ? '<div class="stage-foot">本局结束后可查看完整总事件记录与身份表。</div>'
        : '<div class="stage-foot">轮到你选房或发动技能时，这个界面会自动亮起；在此之前不会显示任何人的行动。</div>'}
    </div>`;
  }

  function renderPrompt(p, g) {
    const opts = (p.options || []).filter(o => !o.disabled);
    const inner = renderPromptOptions(p, g);
    return `<div class="stage-card prompt-card turn">
      <div class="turn-bar"><span class="pulse-dot"></span>轮到你行动<span class="turn-title">${esc(p.title || '')}</span></div>
      <div class="stage-text prompt-text">${esc(p.text || '')}</div>
      <div class="options">${inner}</div>
      <div class="stage-foot">本次操作会记录在「我的事件记录」里。</div>
    </div>`;
  }

  function renderPromptOptions(p, g) {
    const opts = p.options || [];
    if (!opts.length) return '';

    if (p.type === 'enter') return roomGrid(opts, 'enter', '进入');
    if (p.type === 'knock') return knockGrid(opts);
    if (p.type === 'wolf_special') return specialGrid(opts);
    if (p.type === 'wolf_prophet_role') return prophetGrid(opts);
    if (p.type === 'day_vote') return voteGrid(opts, g);

    return `<div class="btn-list">` + opts.map(o =>
      `<button class="option-btn" data-action="${esc(o.id)}" ${o.disabled ? 'disabled' : ''}>${esc(o.label)}</button>`
    ).join('') + `</div>`;
  }

  function roomGrid(opts, prefix, verb) {
    return `<div class="room-choice-grid">` + ['A', 'B', 'C'].map(r => {
      const o = opts.find(x => x.id === prefix + ':' + r);
      if (!o) return '';
      return `<button class="room-choice" data-action="${esc(o.id)}">
        <div class="room-door">${doorSvg()}<span class="room-letter">${r}</span></div>
        <div class="room-choice-name">${r} 房</div>
        <div class="room-choice-action">${verb}</div>
      </button>`;
    }).join('') + `</div>`;
  }

  function knockGrid(opts) {
    const knock = opts.filter(o => o.id.indexOf('knock:') === 0);
    const peek = opts.filter(o => o.id.indexOf('peek:') === 0);
    let html = `<div class="room-choice-grid">` + ['A', 'B', 'C'].map(r => {
      const o = knock.find(x => x.id === 'knock:' + r);
      if (!o) return '';
      return `<button class="room-choice" data-action="${esc(o.id)}">
        <div class="room-door">${doorSvg()}<span class="room-letter">${r}</span></div>
        <div class="room-choice-name">${r} 房</div>
        <div class="room-choice-action">敲门</div>
      </button>`;
    }).join('') + `</div>`;
    if (peek.length) {
      html += `<div class="peek-block"><div class="peek-title">👁 老师 · 窥视（消耗一次，直接看名单）</div>
        <div class="peek-grid">` + peek.map(o =>
          `<button class="ghost small" data-action="${esc(o.id)}">${esc(o.label)}</button>`).join('') + `</div></div>`;
    }
    return html;
  }

  function specialGrid(opts) {
    return `<div class="special-grid">` + opts.map(o => {
      const key = o.id.split(':')[1];
      const m = SPECIAL_META[key] || { icon: '✦', skill: '' };
      return `<button class="special-card" data-action="${esc(o.id)}" ${o.disabled ? 'disabled' : ''}>
        <div class="special-icon">${m.icon}</div>
        <div class="special-name">${esc(o.label)}</div>
        <div class="special-desc">${esc(SPECIAL_SHORT[key] || '')}</div>
      </button>`;
    }).join('') + `</div>
      <p class="tiny">详细效果可在右上角「？」技能图鉴里查看。</p>`;
  }

  function prophetGrid(opts) {
    return `<div class="special-grid">` + opts.map(o => {
      const role = o.id.split(':')[1];
      const m = roleMeta(role);
      return `<button class="special-card" data-action="${esc(o.id)}">
        <div class="special-icon">${m.icon}</div>
        <div class="special-name">${esc(m.name)}</div>
        <div class="special-desc">${esc(m.skill)}</div>
      </button>`;
    }).join('') + `</div>`;
  }

  function voteGrid(opts, g) {
    const alive = (g.players || []).filter(p => p.alive);
    const bySeat = {};
    alive.forEach(p => { bySeat[p.seat] = p; });
    let html = `<div class="vote-grid">`;
    opts.forEach(o => {
      if (o.id.indexOf('vote:') !== 0) return;
      const arg = o.id.slice(5);
      if (arg === 'none') {
        html += `<button class="vote-card abstain" data-action="${esc(o.id)}">
          <span class="vote-x">—</span><span class="vote-name">弃票</span></button>`;
      } else {
        const seat = Number(arg);
        const p = bySeat[seat] || { seat, nickname: nameOf(seat) };
        html += `<button class="vote-card" data-action="${esc(o.id)}" style="--pc:var(--p${seat})">
          <span class="seat-dot"></span><span class="vote-seat">玩家 ${seat}</span>
          <span class="vote-name">${esc(p.nickname)}</span></button>`;
      }
    });
    html += `</div><p class="tiny">票型会在所有人投完后公开。</p>`;
    return html;
  }

  function renderLogEntries(entries, mine) {
    if (!entries || !entries.length) {
      return `<div class="empty-log">${mine ? '还没有属于你的操作记录。<br>轮到你选房或发动技能后，这里会逐条亮起。' : '本局没有事件记录。'}</div>`;
    }
    return entries.map(e => {
      const isSystem = !e.actor || e.kind === 'system';
      const pc = isSystem ? 'var(--muted)' : 'var(--p' + e.actor + ')';
      const actor = isSystem ? '' : `<span class="log-actor" style="color:${pc}">${mine ? '你' : '玩家' + e.actor + ' · ' + esc(nameOf(e.actor))}</span>`;
      return `<div class="log-entry ev-${esc(e.kind)} ${isSystem ? 'is-system' : ''}" style="--pc:${pc}">
        <div class="log-meta">
          <span class="log-round">${roundLabel(e)}</span>
          ${actor}
          <span class="log-kind">${kindIcon(e.kind)} ${kindLabel(e.kind)}</span>
        </div>
        <div class="log-text">${esc(e.text)}</div>
      </div>`;
    }).join('');
  }

  function bindGame() {
    // 事件委托在 init 中统一绑定；发言输入需要单独监听
    const speechEl = document.getElementById('speech-input');
    if (speechEl) {
      speechEl.addEventListener('input', () => {
        if (!state || !state.game || !state.game.public || state.game.public.kind !== 'speech') return;
        const p = state.game.public;
        const key = (state.room ? state.room.code : '') + '|' + state.game.round + '|' + (p.current ? p.current.seat : '');
        local.speechDraftKey = key;
        local.speechDraft = speechEl.value;
        if (speechDraftTimer) clearTimeout(speechDraftTimer);
        speechDraftTimer = setTimeout(() => {
          api('/api/speech/draft', { text: speechEl.value }).catch(() => {});
        }, 450);
      });
    }
    const discussionEl = document.getElementById('discussion-input');
    if (discussionEl) {
      discussionEl.addEventListener('input', () => { local.discussionDraft = discussionEl.value; });
    }
    const discussionAnswerEl = document.getElementById('discussion-answer-input');
    if (discussionAnswerEl) {
      discussionAnswerEl.addEventListener('input', () => { local.discussionAnswerDraft = discussionAnswerEl.value; });
    }
  }

  /* ============================== 结算 ============================== */

  function renderEnd() {
    const e = state.end;
    if (!e) { renderMain(); return; }
    const good = e.winner === 'good';
    const aborted = e.winner === 'abort';
    const isSpectator = state.you.mode === 'spectator';
    const identities = e.identities.slice().sort((a, b) => a.seat - b.seat);

    const rows = identities.map(x => {
      const m = roleMeta(x.role);
      const isYou = x.seat === state.you.seat;
      return `<tr data-seat="${x.seat}" style="--pc:var(--p${x.seat})" class="${isYou ? 'is-you' : ''}">
        <td><span class="seat-dot"></span> 玩家 ${x.seat}</td>
        <td>${esc(x.nickname)}${x.isAI ? ' <span class="tag ai">AI</span>' : ''}${isYou ? ' <span class="tag you">你</span>' : ''}</td>
        <td><span class="role-pill ${m.cls}">${m.icon} ${esc(m.name)}</span>${x.note ? `<div class="tiny">${esc(x.note)}</div>` : ''}</td>
        <td>${aborted ? '<span class="tag off">无胜负</span>' : x.won ? '<span class="tag win">胜利</span>' : '<span class="tag lose">失败</span>'}</td>
        <td>${x.alive ? '<span class="tag alive">存活</span>' : '<span class="tag dead">出局</span>'}</td>
      </tr>`;
    }).join('');

    const legend = identities.map(x => `
      <span class="legend-player" style="--pc:var(--p${x.seat})">
        <span class="seat-dot"></span>玩家 ${x.seat} · ${esc(x.nickname)}
      </span>`).join('');

    const filtered = (e.events || []).filter(x => local.filter === 'all' || x.kind === local.filter);

    app.innerHTML = `
      <div class="end-screen">
        <header class="topbar">
          <div class="brand">
            <div class="brand-mark">🐺</div>
            <div><div class="brand-name">宿舍杀</div><div class="brand-sub">${isSpectator ? '观战 · ' : ''}${e.isMatch ? '匹配模式 · ' + (aborted ? '整局结算' : '本局结束') : '联机房间 ' + esc(e.code) + ' · ' + (aborted ? '整局结算' : '本局结束')}</div></div>
          </div>
          <div class="topbar-right">
            <button class="icon-btn" data-ui="mute" id="btn-mute">🔊</button>
          </div>
        </header>

        <section class="end-hero ${aborted ? 'abort' : good ? 'good' : 'wolf'}">
          <div class="end-icon">${aborted ? '🚪' : good ? '🛹' : '🐺'}</div>
          <div class="eyebrow">${aborted ? 'GAME ABORTED · NO WINNER' : good ? 'GOOD SIDE WINS' : 'WOLF WINS'}</div>
          <h1>${aborted ? '整局结算' : good ? '好人胜利' : '狼人胜利'}</h1>
          <p class="end-reason">${esc(e.reason)}</p>
          ${aborted ? '<p class="tiny end-spectator-note">本局无胜负，以下为完整身份与总事件记录。</p>' : ''}
          ${isSpectator ? '<p class="tiny end-spectator-note">你以观战身份观看本局；以上是完整身份与事件记录。</p>' : ''}
          <div class="end-stats">
            <span>${e.identities.length} 名玩家</span>
            <span>${(e.events || []).length} 条事件</span>
            <span>${e.round ? '第 ' + e.round + ' 回合' : ''}</span>
          </div>
        </section>

        <section class="panel identity-panel">
          <div class="panel-head"><h2>身份表</h2><span class="tiny">本局全部身份公开</span></div>
          <div class="table-wrap">
            <table class="identity-table">
              <thead><tr><th>座位</th><th>玩家</th><th>身份</th><th>结果</th><th>存活</th></tr></thead>
              <tbody>${rows}</tbody>
            </table>
          </div>
          <div class="legend-row">${legend}</div>
        </section>

        ${e.test && e.test.reviews ? `<section class="panel test-review-panel" id="test-review-panel">
          <div class="panel-head"><h2>💬 点评本局 AI</h2><span class="tiny">测试服 · 点评后 AI 会选择是否更新策略</span></div>
          <div class="test-review-help">你可以给每个 AI 打分并写下建议。AI 会阅读全部点评，然后自己决定是否把建议写进下一局策略；不一定会接受。</div>
          <div id="test-review-body"><p class="tiny">加载点评中…</p></div>
        </section>` : ''}

        <section class="panel total-panel">
          <div class="panel-head">
            <h2>总事件记录</h2>
            <span class="tiny">所有人的行动，按时间顺序</span>
          </div>
          <div class="filter-bar">
            ${filterBtn('all', '全部')}
            ${filterBtn('room', '🚪 选房')}
            ${filterBtn('skill', '✦ 技能')}
            ${filterBtn('vote', '🗳️ 投票')}
            ${filterBtn('speech', '💬 发言')}
            ${filterBtn('discussion', '🗣️ 讨论')}
            ${filterBtn('lastwords', '🕯️ 遗言')}
            ${filterBtn('system', '📜 公开')}
          </div>
          <div class="log total-log" id="total-log">${renderLogEntries(filtered, false)}</div>
          <p class="tiny">每条记录的颜色对应玩家；「选房」与「技能」使用不同底纹区分。</p>
        </section>

        <div class="end-actions">
          <button class="primary big" data-ui="return" ${busy ? 'disabled' : ''}>
            ${e.isMatch ? '返回主界面' : '返回房间'}
          </button>
          <button class="ghost" data-ui="copy-report">复制战报</button>
        </div>
        <p class="end-foot">${e.isMatch ? '匹配模式结束后回到主界面，可以重新匹配。' : '联机模式回到房间，房主可以再开一局。'}</p>
      </div>
    `;

    const logEl = document.getElementById('total-log');
    if (logEl) logEl.scrollTop = 0;
    if (e.test && e.test.reviews) initTestReviews(e);
    updateMuteButton();
  }

  async function initTestReviews(e) {
    const body = document.getElementById('test-review-body');
    if (!body) return;
    let pollTimer = null;
    let currentData = null;

    const statusHtml = (s) => {
      if (!s) return '<span class="tiny">AI 尚未阅读点评</span>';
      if (s.state === 'reading') return '<span class="test-review-reading">🤖 AI 正在阅读点评，并决定是否更新策略…</span>';
      if (s.state === 'error') return `<span class="test-review-error">AI 阅读失败：${esc(s.error || '未知错误')}</span>`;
      const lessons = (s.lessons || []).length
        ? `<div class="test-review-lessons">${s.lessons.map(x => `<div>· ${esc(x)}</div>`).join('')}</div>`
        : '';
      return `<div class="test-review-decision ${s.update ? 'updated' : 'kept'}">
        <b>${s.update ? 'AI 选择更新策略' : 'AI 选择保持当前策略'}</b>
        <div class="test-review-reply">${esc(s.reply || '')}</div>
        ${lessons}
      </div>`;
    };

    function render(d) {
      currentData = d;
      const ais = d.ais || [];
      if (!ais.length) { body.innerHTML = '<p class="tiny">本局没有 AI 玩家。</p>'; return; }
      const statuses = d.statuses || {};
      body.innerHTML = ais.map(ai => {
        const existing = (d.reviews || []).find(r => r.aiSeat === ai.seat && r.byToken === token);
        const all = (d.reviews || []).filter(r => r.aiSeat === ai.seat);
        const rating = existing ? existing.rating : 5;
        return `<div class="test-ai-card" data-test-ai="${ai.seat}">
          <div class="test-ai-head"><b>玩家 ${ai.seat} · ${esc(ai.nickname)}</b><span class="tag ai">AI</span><span class="role-pill">${esc(ai.roleName || ai.role)}</span><span class="tiny">已有 ${all.length} 条点评</span></div>
          <div class="test-ai-form">
            <label class="test-ai-rating">评分
              <select data-test-rating>
                ${[5,4,3,2,1].map(n => `<option value="${n}" ${n === rating ? 'selected' : ''}>${n} 分</option>`).join('')}
              </select>
            </label>
            <textarea data-test-comment maxlength="300" placeholder="写给这个 AI 的建议，例如：发言太急、信息要标清第几晚…">${existing ? esc(existing.comment || '') : ''}</textarea>
            <button class="primary small" data-test-submit>提交点评</button>
          </div>
          <div class="test-ai-status" data-test-status>${statusHtml(statuses[ai.seat])}</div>
        </div>`;
      }).join('');
    }

    async function refresh() {
      if (pollTimer) { clearTimeout(pollTimer); pollTimer = null; }
      try {
        const res = await fetch(BASE_PATH + '/api/test/reviews?code=' + encodeURIComponent(e.code || '') + '&gameId=' + encodeURIComponent(e.gameId || ''));
        const d = await res.json();
        if (!d.ok) { body.innerHTML = `<p class="tiny">${esc(d.error || '加载失败')}</p>`; return; }
        if (!d.enabled) { body.innerHTML = '<p class="tiny">当前测试版本未开启 AI 点评。</p>'; return; }
        render(d);
        const hasReading = Object.values(d.statuses || {}).some(s => s && s.state === 'reading');
        if (hasReading) pollTimer = setTimeout(refresh, 1500);
      } catch (err) {
        body.innerHTML = `<p class="tiny">加载点评失败：${esc(err.message)}</p>`;
      }
    }

    body.addEventListener('click', async (ev) => {
      const btn = ev.target.closest('[data-test-submit]');
      if (!btn) return;
      const card = btn.closest('[data-test-ai]');
      if (!card) return;
      const aiSeat = Number(card.getAttribute('data-test-ai'));
      const ratingEl = card.querySelector('[data-test-rating]');
      const commentEl = card.querySelector('[data-test-comment]');
      btn.disabled = true;
      btn.textContent = '提交中…';
      try {
        const res = await fetch(BASE_PATH + '/api/test/review', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            token,
            nickname: state.you.nickname || local.nickname,
            code: e.code,
            aiSeat,
            rating: Number(ratingEl.value),
            comment: commentEl.value
          })
        });
        const d = await res.json();
        if (!d.ok) throw new Error(d.error || '提交失败');
        btn.textContent = '已提交';
        await refresh();
      } catch (err) {
        btn.disabled = false;
        btn.textContent = '提交点评';
        const st = card.querySelector('[data-test-status]');
        if (st) st.innerHTML = `<span class="test-review-error">${esc(err.message)}</span>`;
      }
    });

    refresh();
  }

  function filterBtn(kind, label) {
    return `<button class="filter-btn ${local.filter === kind ? 'active' : ''}" data-ui="filter" data-filter="${kind}">${label}</button>`;
  }

  function buildReport(e) {
    const lines = [];
    lines.push('宿舍杀 · 战报');
    lines.push('结果：' + (e.winner === 'good' ? '好人胜利' : '狼人胜利') + ' — ' + e.reason);
    lines.push('');
    lines.push('身份：');
    e.identities.slice().sort((a, b) => a.seat - b.seat).forEach(x => {
      lines.push(`玩家${x.seat} ${x.nickname} — ${x.roleName}${x.note ? '（' + x.note + '）' : ''} — ${x.won ? '胜' : '负'} — ${x.alive ? '存活' : '出局'}`);
    });
    lines.push('');
    lines.push('事件：');
    (e.events || []).forEach(ev => {
      lines.push(`[${roundLabel(ev)}] ${ev.actor ? '玩家' + ev.actor : '公开'}：${ev.text}`);
    });
    return lines.join('\n');
  }

  /* ============================== 弹窗 ============================== */

  function skillTableHtml() {
    let h = '';
    SKILL_TABLE.forEach(row => {
      h += `<div class="skill-row"><div class="srole">${row.role}</div>`;
      row.skills.forEach(sk => {
        h += `<div class="skill"><b>${esc(sk[0])}</b>：${esc(sk[1])}</div>`;
      });
      h += `</div>`;
    });
    return h;
  }

  function showModal(title, bodyHtml) {
    modalRoot.innerHTML = `
      <div class="modal-overlay" data-modal-close="1">
        <div class="modal" role="dialog" aria-modal="true" aria-label="${esc(title)}">
          <div class="modal-head">
            <span>${esc(title)}</span>
            <span class="modal-btns">
              <button class="small" data-modal-close="1">关闭</button>
            </span>
          </div>
          <div class="modal-body">${bodyHtml}</div>
        </div>
      </div>`;
    function close() {
      modalRoot.innerHTML = '';
      document.removeEventListener('keydown', onKey);
    }
    function onKey(e) { if (e.key === 'Escape') close(); }
    modalRoot.addEventListener('click', e => {
      const t = e.target;
      if (t.closest('[data-modal-close]') || t.classList.contains('modal-overlay')) close();
    });
    document.addEventListener('keydown', onKey);
  }

  /* ============================== 交互 ============================== */

  async function onAction(actionId) {
    if (busy) return;
    ensureAudio();
    sfxClick();
    await withBusy(async () => { await api('/api/action', { action: actionId }); });
  }

  async function onUI(ui, el) {
    if (ui !== 'filter' && ui !== 'mute' && ui !== 'dismiss-notice' && ui !== 'rules' && ui !== 'ency'
      && ui !== 'online' && ui !== 'online-close' && ui !== 'copy-code') ensureAudio();

    switch (ui) {
      case 'match': await doMatch(); break;
      case 'online':
        local.joinOpen = !local.joinOpen;
        local.joinError = '';
        render();
        break;
      case 'online-close':
        local.joinOpen = false;
        local.joinError = '';
        render();
        break;
      case 'create': await doCreate(); break;
      case 'join-player': await doJoin('player'); break;
      case 'join-spectator': await doJoin('spectator'); break;
      case 'switch-role':
        await withBusy(async () => { await api('/api/switch_role', {}); });
        break;
      case 'exchange-request':
        await withBusy(async () => { await api('/api/exchange/request', {}); });
        break;
      case 'exchange-accept':
        await withBusy(async () => { await api('/api/exchange/accept', {}); });
        break;
      case 'exchange-cancel':
        await withBusy(async () => { await api('/api/exchange/cancel', {}); });
        break;
      case 'exit-request':
        if (window.confirm('向所有玩家发起退出申请？30 秒内无人点「不同意」，本局将直接进入整局结算。')) {
          await withBusy(async () => { await api('/api/exit/request', {}); });
        }
        break;
      case 'exit-agree':
        await withBusy(async () => { await api('/api/exit/vote', { agree: true }); });
        break;
      case 'exit-disagree':
        if (window.confirm('确定不同意退出？本局将继续进行。')) {
          await withBusy(async () => { await api('/api/exit/vote', { agree: false }); });
        }
        break;
      case 'exit-cancel':
        await withBusy(async () => { await api('/api/exit/cancel', {}); });
        break;
      case 'cancel-match':
        await withBusy(async () => { await api('/api/cancel_match', {}); });
        break;
      case 'copy-code':
        if (state.room && state.room.code) copyText(state.room.code);
        break;
      case 'start': await doStart(); break;
      case 'fill-ai':
        if (state.room) {
          const need = Math.max(0, state.room.maxPlayers - state.room.players.length);
          // 不再弹 window.confirm：部分内置浏览器/WebView 会直接返回 false，表现就是“点了没反应”。
          if (need > 0) {
            await withBusy(async () => {
              await api('/api/fill_ai', {});
              toast('已加入 AI 玩家，玩家席已补满');
            });
          }
        }
        break;
      case 'leave':
        if (window.confirm('确定离开房间吗？')) {
          await withBusy(async () => { await api('/api/leave', {}); });
        }
        break;
      case 'dissolve':
        if (window.confirm('确定解散房间吗？所有玩家会回到主界面。')) {
          await withBusy(async () => { await api('/api/dissolve', {}); });
        }
        break;
      case 'cleanup-offline':
        if (window.confirm('清理所有离线成员？他们重新进入时需要重新加入。')) {
          await withBusy(async () => { await api('/api/cleanup_offline', {}); });
        }
        break;
      case 'ready':
        await withBusy(async () => { await api('/api/day_ready', {}); });
        break;
      case 'speech-end': {
        const el = document.getElementById('speech-input');
        const text = el ? el.value : '';
        await withBusy(async () => {
          await api('/api/speech', { text });
          local.speechDraft = '';
          local.speechDraftKey = '';
        });
        break;
      }
      case 'lastwords-end': {
        const el = document.getElementById('lastwords-input');
        const text = el ? el.value : '';
        await withBusy(async () => { await api('/api/lastwords', { text }); });
        break;
      }
      case 'discussion-ask': {
        const targetEl = document.getElementById('discussion-target');
        const el = document.getElementById('discussion-input');
        const text = el ? el.value : '';
        const targetSeat = targetEl ? Number(targetEl.value) : 0;
        if (!targetSeat) { toast('请选择质问对象'); break; }
        if (!String(text).trim()) { toast('请先输入问题'); break; }
        await withBusy(async () => {
          await api('/api/discussion', { text, targetSeat });
          local.discussionDraft = '';
        });
        break;
      }
      case 'discussion-answer': {
        const el = document.getElementById('discussion-answer-input');
        const text = el ? el.value : '';
        if (!String(text).trim()) { toast('请先输入回答'); break; }
        await withBusy(async () => {
          await api('/api/discussion', { text, answer: true });
          local.discussionAnswerDraft = '';
        });
        break;
      }
      case 'return':
        await withBusy(async () => { await api('/api/return', {}); });
        break;
      case 'dismiss-notice':
        if (state.game && state.game.notice) dismissedNotice = String(state.game.notice.text) + '|' + state.game.notice.at;
        render();
        break;
      case 'mute':
        muted = !muted;
        localStorage.setItem(MUTE_KEY, muted ? '1' : '0');
        updateMuteButton();
        if (!muted) { ensureAudio(); tone(660, 0.1, 'sine', 0.04); }
        break;
      case 'rules':
        showModal('📖 基础规则 · 玩家版', RULES_BRIEF);
        break;
      case 'ency':
        showModal('🧾 角色技能图鉴', `<div class="skill-table">${skillTableHtml()}</div>`);
        break;
      case 'filter':
        local.filter = el.dataset.filter || 'all';
        renderEnd();
        break;
      case 'copy-report':
        if (state.end) copyText(buildReport(state.end));
        break;
      default:
        break;
    }
  }

  app.addEventListener('click', e => {
    const actionEl = e.target.closest('[data-action]');
    if (actionEl) {
      e.preventDefault();
      onAction(actionEl.getAttribute('data-action'));
      return;
    }
    const uiEl = e.target.closest('[data-ui]');
    if (uiEl) {
      e.preventDefault();
      onUI(uiEl.getAttribute('data-ui'), uiEl);
    }
  });

  app.addEventListener('input', e => {
    if (e.target.id === 'nickname') {
      local.nickname = e.target.value;
      localStorage.setItem(NICK_KEY, e.target.value);
    }
    if (e.target.id === 'join-code') {
      e.target.value = e.target.value.toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 6);
      local.joinCode = e.target.value;
    }
  });

  app.addEventListener('keydown', e => {
    if (e.target.id === 'join-code' && e.key === 'Enter') { e.preventDefault(); doJoin(); }
    if (e.target.id === 'nickname' && e.key === 'Enter') { e.preventDefault(); doMatch(); }
  });

  /* ============================== 初始化 ============================== */

  function buildStars() {
    const el = document.getElementById('stars');
    if (!el || el.childElementCount) return;
    let html = '';
    for (let i = 0; i < 42; i++) {
      html += '<span class="star" style="left:' + (Math.random() * 100).toFixed(2) + '%;top:' + (Math.random() * 100).toFixed(2)
        + '%;width:' + (1 + Math.random() * 2).toFixed(1) + 'px;height:' + (1 + Math.random() * 2).toFixed(1)
        + 'px;animation-delay:' + (Math.random() * 4).toFixed(2) + 's;"></span>';
    }
    el.innerHTML = html;
  }

  buildStars();
  render();
  connect();
})();

