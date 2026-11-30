#!/usr/bin/env node
// 入口：读取资料、按台次查询、提交最终告警、重演凭证、编译放置计划。
//
//   node monitor.mjs inspect [资料目录]   查看摘要
//   node monitor.mjs run     [资料目录]   按台次报告（含迟来/水位跃迁）
//   node monitor.mjs commit  [资料目录]   提交确知缺失并输出可重演凭证
//   node monitor.mjs replay  [凭证文件]   重演最终凭证
//   node monitor.mjs plan    [资料目录]   输出编译放置计划

import { readInput } from './input.mjs';
import { parseProgram } from './src/program.mjs';
import { openRun, replayCertificate } from './src/session.mjs';
import { compile, verifyPlan } from './src/compile.mjs';
import { readWire } from './src/wire.mjs';
import { readFile } from 'node:fs/promises';

function parseArgs(argv) {
  const [command = 'inspect', ...rest] = argv;
  const flags = {};
  const positional = [];
  for (const arg of rest) {
    if (arg.startsWith('--')) {
      const [k, v] = arg.slice(2).split('=');
      flags[k] = v === undefined ? true : v;
    } else positional.push(arg);
  }
  return { command, flags, positional };
}

async function loadRun(folder) {
  const input = await readInput(folder);
  const { rules } = parseProgram(Buffer.from(input.source).toString('utf8'));
  let wireRecords = [];
  try {
    const sessions = await readWire(folder);
    wireRecords = sessions.flat().filter(m => m.channel === 'events');
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  return { input, rules, wireRecords };
}

const toRecords = messages =>
  messages.map(m => {
    const r = m.record;
    return { device: r.device, kind: r.kind, ...(r.box !== undefined ? { box: r.box } : {}), ...(r.kind === 'watermark' ? { t: r.t } : { at: r.at }) };
  });

async function main() {
  const { command, flags, positional } = parseArgs(process.argv.slice(2));
  const folder = positional[0] ?? 'fixtures';

  if (command === 'inspect') {
    const { input, rules } = await loadRun(folder);
    console.log(JSON.stringify({ bytes: input.source.length, rules: rules.length, events: input.records.events.length }, null, 2));
    return;
  }

  if (command === 'run' || command === 'commit') {
    const { input, rules, wireRecords } = await loadRun(folder);
    const wire = toRecords(wireRecords);
    const run = openRun({ source: input.source, rules, records: input.records, wireRecords: wire }, { now: Number(flags.now ?? 0) });
    if (command === 'run') {
      const report = { scriptId: run.scriptId, now: run.now, stations: run.stations(), byBox: run.byBox() };
      console.log(JSON.stringify(report, null, 2));
      return;
    }
    const { certificates } = run.commit();
    console.log(JSON.stringify({ scriptId: run.scriptId, certificates }, null, 2));
    return;
  }

  if (command === 'replay') {
    const file = positional[0];
    if (!file) throw new Error('replay 需要凭证文件');
    const cert = JSON.parse(await readFile(file, 'utf8'));
    const result = replayCertificate(cert, { parseProgram });
    console.log(JSON.stringify({ ok: result.ok, state: result.state, expected: result.expected }, null, 2));
    return;
  }

  if (command === 'plan') {
    const { input, rules: allRules } = await loadRun(folder);
    const run = openRun({ source: input.source, rules: allRules, records: input.records });
    const policy = {
      now: run.now,
      retentionLimit: Number(flags.retentionLimit ?? input.records.targets?.desk?.pending ?? 0),
      transferLatency: Number(flags.transferLatency ?? 0),
      informBy: flags.informBy !== undefined ? Number(flags.informBy) : input.records.budget?.warnBy,
      remoteCapacity: Number(flags.remoteCapacity ?? input.records.targets?.edge?.pending ?? Infinity),
    };
    const plan = compile(allRules, run.edgeMonitor.ledger, policy);
    const check = verifyPlan(allRules, plan);
    console.log(JSON.stringify({ plan, verify: check }, null, 2));
    return;
  }

  throw new Error(`未知命令 ${command}`);
}

main().catch(error => {
  console.error(error.stack ?? error.message);
  process.exitCode = 1;
});
