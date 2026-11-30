import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { parseProgram, addStationType, describeRule } from './src/program.mjs';
import { Monitor, RuleMonitor, Ledger, State, explain } from './src/engine.mjs';
import { TargetSurface, targetConfig } from './src/targets.mjs';
import { compile, verifyPlan, evaluateAll, evidenceSnapshot, ledgerFromSnapshot } from './src/compile.mjs';
import { readWire, decodeSessions, recordsOf } from './src/wire.mjs';
import { openRun, replayCertificate } from './src/session.mjs';

const source = (await readFile('fixtures/program.txt', 'utf8'));
const records = JSON.parse(await readFile('fixtures/records.json', 'utf8'));
const { rules } = parseProgram(source);

const runFixture = () => {
  const run = openRun({ source, rules, records });
  return run;
};

// ---------- 语言 ----------

test('规程可解析为带绑定标识的规则', () => {
  const parsed = parseProgram(source);
  assert.equal(parsed.rules.length, 2);
  assert.equal(parsed.rules[0].trigger.kind, 'depart');
  assert.equal(parsed.rules[0].trigger.bind, 'box');
  assert.equal(parsed.rules[0].requires[0].window.type, 'within');
  assert.deepEqual(parsed.rules[0].requires[0].window, { type: 'within', lo: 2, hi: 5, rightInclusive: true });
  assert.equal(parsed.rules[1].requires[0].window.type, 'before');
  assert.equal(parsed.rules[1].requires[0].window.rightInclusive, false);
});

test('未在 for 中绑定的标识被拒绝', () => {
  assert.throws(
    () => parseProgram('for depart(a) from table:\n  require empty(b) from clamp within 1..2;\n'),
    /未在 for 中绑定/,
  );
});

test('for 可绑定多个标识并在 require 中引用', () => {
  const p = parseProgram('for depart(a, b) from table:\n  require empty(b) from clamp within 1..2;\n');
  assert.deepEqual(p.rules[0].trigger.bindings, ['a', 'b']);
  assert.equal(p.rules[0].requires[0].bind, 'b');
});

test('within 需区间、before 不含右端点、until 为绝对截止', () => {
  const p = parseProgram('for go(x) from dev:\n  require seen(x) from dev within 1..3;\n');
  assert.equal(p.rules[0].requires[0].window.rightInclusive, true);
  const q = parseProgram('for go(x) from dev:\n  require seen(x) from dev until 7;\n');
  assert.equal(q.rules[0].requires[0].window.absolute, 7);
});

test('设备模板定型后新站加入同窗观察', () => {
  const { rules: extended, added } = addStationType(rules, { station: 'clamp2', type: 'clamp' });
  assert.equal(added, 1);
  const rule0 = extended[0];
  assert.equal(rule0.requires.length, 2);
  assert.deepEqual(rule0.requires[1].window, rule0.requires[0].window);
  assert.equal(rule0.requires[1].device, 'clamp2');
  // 原规则不被修改
  assert.equal(rules[0].requires.length, 1);
});

// ---------- 水位与存在窗 ----------

test('离位后须看到夹具已空；晚到消息在窗内仍计入', () => {
  const m = new Monitor(rules, { now: 9 });
  for (const e of records.events) m.ingest(e);
  const report = m.evaluate();
  const a = report.find(o => o.role === 'require' && o.bind === 'a');
  assert.equal(a.state, State.SATISFIED);
  assert.equal(a.evidence.length, 1);
  assert.equal(a.evidence[0].at, 6);
});

test('水位未覆盖窗时不能宣告缺失，只能等待', () => {
  // box b 的窗是 [5,8)；clamp 水位只到 4，覆盖不到 8。
  const m = new Monitor(rules, { now: 9 });
  m.ingest({ device: 'table', kind: 'depart', box: 'b', at: 3 });
  m.ingest({ device: 'clamp', kind: 'watermark', t: 4 });
  const b = m.evaluate().find(o => o.role === 'require' && o.bind === 'b');
  assert.equal(b.state, State.OPEN_EMPTY);
  assert.equal(b.dataIncomplete, true); // 已过截止 8，但覆盖不足
  assert.match(b.reason, /证据可能缺失/);
});

test('水位覆盖窗后，带截止的“没看见”才成立', () => {
  const m = new Monitor(rules, { now: 9 });
  m.ingest({ device: 'table', kind: 'depart', box: 'b', at: 3 });
  m.ingest({ device: 'clamp', kind: 'watermark', t: 4 });
  const waiting = m.evaluate().find(o => o.role === 'require' && o.bind === 'b');
  assert.equal(waiting.state, State.OPEN_EMPTY);
  m.ingest({ device: 'clamp', kind: 'watermark', t: 9 });
  const missing = m.evaluate().find(o => o.role === 'require' && o.bind === 'b');
  assert.equal(missing.state, State.MISSING);
});

test('超过截止仍可能缺证据时报告数据不完整而不是缺失', () => {
  const m = new Monitor(rules, { now: 20 });
  m.ingest({ device: 'table', kind: 'depart', box: 'b', at: 3 });
  m.ingest({ device: 'clamp', kind: 'watermark', t: 5 });
  const b = m.evaluate().find(o => o.role === 'require' && o.bind === 'b');
  assert.equal(b.state, State.OPEN_EMPTY);
  assert.equal(b.dataIncomplete, true);
  assert.match(b.reason, /证据可能缺失/);
});

test('观察端承诺覆盖时段后，低水位也能判缺失', () => {
  const m = new Monitor(rules, { now: 9 });
  m.ingest({ device: 'table', kind: 'depart', box: 'b', at: 3 });
  m.ingest({ device: 'clamp', kind: 'watermark', t: 4 });
  m.commitCoverage('clamp', 8);
  const b = m.evaluate().find(o => o.role === 'require' && o.bind === 'b');
  assert.equal(b.state, State.MISSING);
  assert.equal(b.coverage.deadlineCovered, true);
});

// ---------- 快端不能代慢端宣告完整 ----------

test('一个快端不能以自身水位代慢端宣告完整', () => {
  // 规则要求 clamp 的事件；table 水位冲到很高，clamp 仍低。
  const m = new Monitor(rules, { now: 9 });
  m.ingest({ device: 'table', kind: 'depart', box: 'b', at: 3 });
  m.ingest({ device: 'table', kind: 'watermark', t: 100 });
  m.ingest({ device: 'clamp', kind: 'watermark', t: 4 });
  const b = m.evaluate().find(o => o.role === 'require' && o.bind === 'b');
  assert.equal(b.state, State.OPEN_EMPTY);
  assert.equal(b.coverage.windowClosed, false);
});

// ---------- 重复事件 ----------

test('同绑定值重复触发按 absorb 被吸收', () => {
  const p = parseProgram('for depart(box) from table:\n  require empty(box) from clamp within 2..5;\n  duplicates absorb;\n');
  const m = new Monitor(p.rules, { now: 10 });
  m.ingest({ device: 'table', kind: 'depart', box: 'a', at: 2 });
  m.ingest({ device: 'table', kind: 'depart', box: 'a', at: 4 }); // 重复
  m.ingest({ device: 'clamp', kind: 'empty', box: 'a', at: 6 });
  m.ingest({ device: 'clamp', kind: 'watermark', t: 9 });
  const report = m.evaluate();
  const dup = report.find(o => o.role === 'duplicate-trigger');
  assert.ok(dup);
  assert.equal(dup.state, State.DUPLICATE);
  assert.match(dup.disposition, /吸收/);
  assert.equal(report.filter(o => o.role === 'require').length, 1);
});

test('不同绑定值不算重复', () => {
  const m = new Monitor(rules, { now: 10 });
  m.ingest({ device: 'table', kind: 'depart', box: 'a', at: 2 });
  m.ingest({ device: 'table', kind: 'depart', box: 'b', at: 3 });
  assert.equal(m.evaluate().filter(o => o.role === 'duplicate-trigger').length, 0);
  // 只有 rule0（触发设备 table）有触发；rule1 触发设备 audit 无事件。
  assert.equal(m.evaluate().filter(o => o.role === 'require').length, 2);
});

test('duplicates from 端口归责、alert 上报', () => {
  const p = parseProgram('for depart(box) from table:\n  require empty(box) from clamp within 2..5;\n  duplicates from edge;\n');
  const m = new Monitor(p.rules, { now: 10 });
  m.ingest({ device: 'table', kind: 'depart', box: 'a', at: 2 });
  m.ingest({ device: 'table', kind: 'depart', box: 'a', at: 4 });
  const dup = m.evaluate().find(o => o.role === 'duplicate-trigger');
  assert.equal(dup.policy, 'from');
  assert.equal(dup.port, 'edge');
  assert.match(dup.disposition, /edge/);
});

// ---------- 目标能力 ----------

test('edge 只提交最终告警、不可预览；desk 可撤销预览', () => {
  const config = targetConfig(records);
  const run = runFixture();
  const missing = run.edgeMonitor.evaluate().find(o => o.state === State.MISSING);
  assert.throws(() => run.edge.preview(missing), /不能保存可撤销预览/);
  const cert = run.edge.finalize(missing);
  assert.equal(cert.committed, true);
  const replay = run.edge.finalize(missing);
  assert.equal(replay.replay, true);
  assert.deepEqual(replay.certificate, cert.certificate);
});

test('desk 不能提交最终告警', () => {
  const run = runFixture();
  const missing = run.edgeMonitor.evaluate().find(o => o.state === State.MISSING);
  assert.throws(() => run.desk.finalize(missing), /不能提交最终告警/);
});

test('最终告警提交后不可撤销', () => {
  const run = runFixture();
  const missing = run.edgeMonitor.evaluate().find(o => o.state === State.MISSING);
  const cert = run.edge.finalize(missing);
  assert.throws(() => run.edge.revoke(cert.certificate.key), /不能撤销预览/);
});

test('只能提交确知缺失的义务', () => {
  const run = runFixture();
  const satisfied = run.edgeMonitor.evaluate().find(o => o.state === State.SATISFIED);
  assert.throws(() => run.edge.finalize(satisfied), /确知缺失/);
});

// ---------- 共享观察与保留 ----------

test('两监视器共享账本但各自计算保留', () => {
  const [a, b] = Monitor.shared(rules, rules);
  for (const e of records.events.slice(0, 3)) a.ingest(e); // a 已离位且水位到 9；b 已离位
  // 尚无 clamp 水位，两箱的窗 [4,7)/[5,8) 都未封闭 -> 两条未闭合义务。
  assert.equal(a.retention().count, 2);
  assert.equal(b.retention().count, 2);
  assert.equal(a.ledger, b.ledger);
  // 推进 clamp 水位后两端同时闭合。
  a.ingest({ device: 'clamp', kind: 'watermark', t: 9 });
  assert.equal(a.retention().count, 0);
  assert.equal(b.retention().count, 0);
});

test('已满足与确知缺失的义务不贡献保留', () => {
  const run = runFixture();
  const retention = run.edge.retention();
  assert.equal(retention.count, 0);
});

// ---------- 编译放置 ----------

test('编译可在本地保存候选，或把未确定部分移到保留证据的远端', () => {
  const m = new Monitor(rules, { now: 4 });
  m.ingest({ device: 'table', kind: 'depart', box: 'a', at: 2 });
  m.ingest({ device: 'table', kind: 'depart', box: 'b', at: 3 });
  m.ingest({ device: 'clamp', kind: 'watermark', t: 4 });
  // a 的窗 [4,7) 已见证据；b 的窗 [5,8) 未闭合。
  const plan = compile(rules, m.ledger, {
    now: 4,
    retentionLimit: 0,
    transferLatency: 0,
    informBy: 9,
    remoteCapacity: 10,
  });
  assert.equal(plan.local.retention, 0);
  const moved = plan.remote.moved.map(x => x.bind);
  assert.ok(moved.includes('b'));
  assert.equal(plan.violations.length, 0);
  assert.equal(verifyPlan(rules, plan).ok, true);
});

test('迁往远端不改变判定含义', () => {
  const m = new Monitor(rules, { now: 4 });
  m.ingest({ device: 'table', kind: 'depart', box: 'b', at: 3 });
  m.ingest({ device: 'clamp', kind: 'watermark', t: 5 });
  const plan = compile(rules, m.ledger, { now: 4, retentionLimit: 5, transferLatency: 0, informBy: 9 });
  const check = verifyPlan(rules, plan);
  assert.equal(check.ok, true);
  assert.deepEqual(check.mismatches, []);
});

test('来不及迁移的义务留在本地；超过留存上限报告违规', () => {
  const m = new Monitor(rules, { now: 8 });
  m.ingest({ device: 'table', kind: 'depart', box: 'b', at: 3 });
  m.ingest({ device: 'clamp', kind: 'watermark', t: 4 });
  // b 的窗到 8；transferLatency=2，现在 8：latestTransfer=6 <= now 必须留本地。
  const plan = compile(rules, m.ledger, { now: 8, retentionLimit: 0, transferLatency: 2, informBy: 20 });
  assert.ok(plan.local.candidates.some(c => c.bind === 'b'));
  assert.equal(plan.violations.some(v => v.code === 'retention-exceeded'), true);
});

test('最迟告知时限不可满足时报告违规', () => {
  const m = new Monitor(rules, { now: 3 });
  m.ingest({ device: 'table', kind: 'depart', box: 'b', at: 3 });
  const plan = compile(rules, m.ledger, { now: 3, retentionLimit: 5, transferLatency: 0, informBy: 6 });
  // b 的截止是 8 > 6。
  assert.equal(plan.violations.some(v => v.code === 'deadline-unreachable'), true);
});

test('远端容量不足报告违规', () => {
  const m = new Monitor(rules, { now: 3 });
  m.ingest({ device: 'table', kind: 'depart', box: 'a', at: 2 });
  m.ingest({ device: 'table', kind: 'depart', box: 'b', at: 3 });
  const plan = compile(rules, m.ledger, { now: 3, retentionLimit: 0, transferLatency: 0, informBy: 20, remoteCapacity: 0 });
  assert.equal(plan.violations.some(v => v.code === 'remote-capacity-exceeded'), true);
});

test('证据快照可重建同一账本判定', () => {
  const run = runFixture();
  const snap = evidenceSnapshot(run.edgeMonitor.ledger);
  const rebuilt = ledgerFromSnapshot(snap);
  const a = evaluateAll(rules, rebuilt, run.now).filter(o => o.role === 'require');
  const b = run.edgeMonitor.evaluate().filter(o => o.role === 'require');
  assert.deepEqual(a.map(o => [o.bind, o.state]), b.map(o => [o.bind, o.state]));
});

// ---------- 运行：迟来 / 水位跃迁 / 回读 ----------

test('水位跃迁后，先前未判定的义务立即得出结论', () => {
  const run = openRun({ source, rules, records: { events: [] } });
  run.ingest({ device: 'table', kind: 'depart', box: 'b', at: 3 });
  run.ingest({ device: 'clamp', kind: 'watermark', t: 5 });
  run.ingest({ device: 'clamp', kind: 'watermark', t: 9 }); // 跃迁
  const b = run.edgeMonitor.evaluate().find(o => o.role === 'require' && o.bind === 'b');
  assert.equal(b.state, State.MISSING);
});

test('迟来事件在水位前到达仍然计入；已显示告警回读稳定', () => {
  const run = runFixture();
  const { certificates } = run.commit();
  assert.equal(certificates.length, 1);
  const key = certificates[0].key;
  const before = run.readBack(key);
  assert.equal(before.certificate.state, 'missing');
  // 迟来事件（水位之后又补空载）不改变已提交凭证。
  run.ingest({ device: 'clamp', kind: 'empty', box: 'b', at: 6, received: 12 });
  const after = run.readBack(key);
  assert.deepEqual(after.certificate, before.certificate);
});

test('按台次区分已满足、确知缺失、等待未完证据', () => {
  const run = openRun({ source, rules, records: { events: [] } });
  run.ingest({ device: 'table', kind: 'depart', box: 'a', at: 2 });
  run.ingest({ device: 'clamp', kind: 'empty', box: 'a', at: 6 });
  run.ingest({ device: 'clamp', kind: 'watermark', t: 9 });
  run.ingest({ device: 'table', kind: 'depart', box: 'b', at: 3 });
  run.ingest({ device: 'table', kind: 'depart', box: 'c', at: 3 });
  const report = run.byBox();
  assert.equal(report.a.satisfied.length, 1);
  assert.equal(report.b.missing.length, 1);
  // c 的窗封闭但 clamp 水位未覆盖其窗依赖；由于 clamp=9 已覆盖，应缺失。
  assert.equal(report.c.missing.length, 1);
});

test('存在未完证据时进入等待而非缺失', () => {
  const run = openRun({ source, rules, records: { events: [] } }, { now: 4 });
  run.ingest({ device: 'table', kind: 'depart', box: 'b', at: 3 });
  run.ingest({ device: 'clamp', kind: 'watermark', t: 4 });
  const report = run.byBox();
  assert.equal(report.b.waiting.length, 1);
  assert.equal(report.b.missing.length, 0);
});

// ---------- 可重演凭证 ----------

test('最终凭证可按所用脚本和时序重演', () => {
  const run = runFixture();
  const { certificates } = run.commit();
  const result = replayCertificate(certificates[0], { parseProgram });
  assert.equal(result.ok, true);
  assert.equal(result.state, 'missing');
});

test('改动脚本后重演会拒绝指纹不符', () => {
  const run = runFixture();
  const { certificates } = run.commit();
  const tampered = { ...certificates[0], script: certificates[0].script + '\n# changed' };
  assert.throws(() => replayCertificate(tampered, { parseProgram }), /指纹/);
});

test('until 为绝对截止，须覆盖到该时刻才宣告缺失', () => {
  const p = parseProgram('for alarm(a) from sensor:\n  require acked(a) from desk until 6;\n');
  const m = new Monitor(p.rules, { now: 8 });
  m.ingest({ device: 'sensor', kind: 'alarm', box: 'a', at: 1 });
  // 水位只到 5：尚未覆盖到 6 之前，不能断言“没看见”。
  m.ingest({ device: 'desk', kind: 'watermark', t: 5 });
  const waiting = m.evaluate().find(o => o.role === 'require');
  assert.equal(waiting.state, State.OPEN_EMPTY);
  assert.equal(waiting.dataIncomplete, true);
  // 水位到 6：严格小于 6 已完整，覆盖到 5，仍差 6 本身；到 7 才完整覆盖。
  m.ingest({ device: 'desk', kind: 'watermark', t: 7 });
  const missing = m.evaluate().find(o => o.role === 'require');
  assert.equal(missing.state, State.MISSING);
});

test('观察到的事件落在 until 的右开边界外不算满足', () => {
  const p = parseProgram('for alarm(a) from sensor:\n  require acked(a) from desk until 6;\n');
  const m = new Monitor(p.rules, { now: 8 });
  m.ingest({ device: 'sensor', kind: 'alarm', box: 'a', at: 1 });
  m.ingest({ device: 'desk', kind: 'acked', box: 'a', at: 6 }); // 恰在 6：until 不含
  m.ingest({ device: 'desk', kind: 'watermark', t: 9 });
  const ob = m.evaluate().find(o => o.role === 'require');
  assert.equal(ob.state, State.MISSING);
  assert.equal(ob.evidence.length, 0);
});

// ---------- 交换报文 ----------

test('分片报文按换行重组，跨分片消息也正确', async () => {
  const sessions = await readWire();
  assert.equal(sessions.length, 2);
  assert.equal(sessions[0].length, 3);
  assert.equal(sessions[1].length, 3);
  const all = sessions.flat();
  const recs = recordsOf(all);
  assert.equal(recs.length, 6);
  assert.equal(recs.filter(r => r.kind === 'watermark').length, 3);
});

test('CRM 目录以外的资料位置也可读取并核对', async () => {
  // 由 input.test.mjs 覆盖；此处验证 wire 与 records 一致。
  const messages = (await readWire()).flat();
  const fromWire = recordsOf(messages);
  const fromRecords = records.events;
  const norm = r => [r.device, r.kind, r.box ?? '', r.kind === 'watermark' ? r.t : r.at].join('|');
  assert.deepEqual(fromWire.map(norm).sort(), fromRecords.map(norm).sort());
});
