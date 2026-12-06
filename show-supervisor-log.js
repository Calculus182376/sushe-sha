'use strict';

/*
 * 查看监管 AI 最近的审核记录。
 * 用法：
 *   node show-supervisor-log.js         # 最近 30 条
 *   node show-supervisor-log.js 100     # 最近 100 条
 *   node show-supervisor-log.js --json  # 原始 JSON
 */

const fs = require('fs');
const path = require('path');

const file = process.env.SUPERVISOR_LOG_FILE || path.join(__dirname, 'data', 'ai-supervisor.json');
let rows = [];
try {
  rows = JSON.parse(fs.readFileSync(file, 'utf8'));
} catch (e) {
  console.error('读不到监管日志：' + file);
  console.error('先跑一局，或确认 SUPERVISOR_LOG_FILE 指向正确。');
  process.exit(1);
}
if (!Array.isArray(rows)) rows = [];

const args = process.argv.slice(2);
if (args.includes('--json')) {
  console.log(JSON.stringify(rows.slice(-100), null, 2));
  process.exit(0);
}
const n = Number(args.find(a => /^\d+$/.test(a)) || 30);
const list = rows.slice(-n);
const reviews = rows.filter(x => x.type !== 'SUSPICION_LOWERED');
const lowers = rows.filter(x => x.type === 'SUSPICION_LOWERED');

console.log('日志：' + file);
console.log('总计：审核 %d 次（ALLOW %d / REJECT %d），降嫌疑 %d 次',
  reviews.length, reviews.filter(x => x.allow).length, reviews.filter(x => !x.allow).length, lowers.length);
console.log('');
const pad = (s, w) => String(s == null ? '' : s).padEnd(w, ' ').slice(0, w);
console.log(pad('时间', 20), pad('房间', 8), pad('AI', 8), pad('类型', 18), pad('裁决', 7), '原因');
console.log('-'.repeat(120));
for (const x of list) {
  const type = x.type === 'SUSPICION_LOWERED'
    ? `降嫌疑 ${x.suspicionBefore}→${x.suspicionAfter}${x.stopAccusing ? ' 停止' : ''}`
    : `${x.intent || ''}${x.target ? '→玩家' + x.target : ''}`;
  const verdict = x.type === 'SUSPICION_LOWERED' ? (x.stopAccusing ? 'STOP' : 'LOWER') : (x.allow ? 'ALLOW' : 'REJECT');
  console.log(pad(x.atText || '', 20), pad(x.room || '', 8), pad(x.ai || ('玩家' + x.seat), 8), pad(type, 18), pad(verdict, 7), x.reason || '');
}
