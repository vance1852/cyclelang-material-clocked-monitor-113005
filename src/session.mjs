// 一次运行：吸收迟来事件与水位跃迁、按台次报告、最终凭证可重演。

import { createHash } from 'node:crypto';
import { Monitor, State, explain } from './engine.mjs';
import { TargetSurface, targetConfig, obligationKey } from './targets.mjs';

const fingerprint = text =>
  createHash('sha256').update(text, 'utf8').digest('hex');

/**
 * 打开一次带时序的运行。
 * @param {{source: string|Buffer, rules: object[], records?: object, wireRecords?: object[]}} input
 */
export function openRun(input, options = {}) {
  const sourceText =
    typeof input.source === 'string' ? input.source : Buffer.from(input.source).toString('utf8');
  const rules = input.rules ?? [];
  const config = targetConfig(input.records);
  const now = options.now ?? 0;

  const edgeMonitor = new Monitor(rules, { now, target: 'edge' });
  const deskMonitor = new Monitor(rules, { now, target: 'desk', ledger: edgeMonitor.ledger });
  const edge = new TargetSurface(edgeMonitor, config);
  const desk = new TargetSurface(deskMonitor, config);

  const scriptId = fingerprint(sourceText);
  const applied = [];

  /** 吸收一条事件；重复投递（同设备/种类/at/绑定）被忽略。 */
  function ingest(record) {
    const key = eventKey(record);
    if (key && seen.has(key)) return { kind: 'ignored', duplicate: true };
    if (key) seen.add(key);
    const result = edgeMonitor.ingest(record);
    deskMonitor.now = edgeMonitor.now;
    applied.push({ record, result });
    return result;
  }
  const seen = new Set();

  for (const record of input.wireRecords ?? []) ingest(stripMeta(record));
  for (const record of input.records?.events ?? []) ingest(record);

  function advanceTo(t) {
    edgeMonitor.setNow(t);
    deskMonitor.setNow(t);
    return t;
  }

  advanceTo(options.now ?? edgeMonitor.now);

  /** 按台次（绑定值）分组：已满足 / 确知缺失 / 仍等未完证据 / 重复触发。 */
  function byBox() {
    const obligations = edgeMonitor.evaluate();
    const buckets = new Map();
    const ensure = bind => {
      if (!buckets.has(bind)) {
        buckets.set(bind, { bind, satisfied: [], missing: [], waiting: [], incomplete: [], duplicates: [] });
      }
      return buckets.get(bind);
    };
    for (const o of obligations) {
      const b = ensure(o.bind ?? o.box);
      if (o.role === 'duplicate-trigger') { b.duplicates.push(o); continue; }
      if (o.state === State.SATISFIED) b.satisfied.push(o);
      else if (o.state === State.MISSING) b.missing.push(o);
      else if (o.dataIncomplete) b.incomplete.push(o);
      else b.waiting.push(o);
    }
    const out = {};
    for (const [bind, b] of [...buckets].sort(([a], [c]) => (a < c ? -1 : a > c ? 1 : 0))) {
      out[bind] = {
        satisfied: b.satisfied.map(describeObligation),
        missing: b.missing.map(describeObligation),
        waiting: b.waiting.map(describeObligation),
        incomplete: b.incomplete.map(describeObligation),
        duplicates: b.duplicates.map(explain),
      };
    }
    return out;
  }

  function describeObligation(o) {
    return {
      key: obligationKey(o),
      rule: `for ${o.rule.trigger.kind}(${o.bind}) from ${o.rule.trigger.device}`,
      requirement: `${o.kind}(${o.bind}) from ${o.device} ${o.window.label}`,
      state: o.state,
      window: o.window,
      evidence: o.evidence.map(e => ({ at: e.at, device: e.device, kind: e.kind })),
      coverage: o.coverage,
      reason: o.reason,
      line: explain(o),
    };
  }

  /** 提交确知缺失为最终告警（edge），并产出可重演的凭证。 */
  function commit() {
    const certificates = [];
    for (const o of edgeMonitor.evaluate()) {
      if (o.role !== 'require' || o.state !== State.MISSING) continue;
      const result = edge.finalize(o);
      certificates.push(withReplay(result.certificate));
    }
    return { scriptId, certificates };
  }

  /** 给凭证附加“所用脚本与时序”，用于日后重演。 */
  function withReplay(certificate) {
    return {
      ...certificate,
      scriptId,
      script: sourceText,
      timing: {
        now: edgeMonitor.now,
        watermarks: Object.fromEntries(edgeMonitor.ledger.watermarks),
        cover: Object.fromEntries(edgeMonitor.ledger.cover),
        events: Object.fromEntries(
          [...edgeMonitor.ledger.events].map(([device, list]) => [device, list.map(e => ({ ...e }))]),
        ),
      },
    };
  }

  /** 已显示告警回读（含迟来事件后仍返回同一凭证）。 */
  function readBack(key) {
    return edge.readBack(key);
  }

  function readBackAll(bind) {
    return edge.readBackAll(bind);
  }

  return {
    sourceText,
    rules,
    scriptId,
    edge,
    desk,
    edgeMonitor,
    deskMonitor,
    config,
    ingest,
    advanceTo,
    byBox,
    commit,
    readBack,
    readBackAll,
    get now() {
      return edgeMonitor.now;
    },
    stations() {
      const devices = new Set([...edgeMonitor.ledger.events.keys(), ...edgeMonitor.ledger.watermarks.keys()]);
      return [...devices].sort().map(device => edgeMonitor.station(device));
    },
  };
}

/** 用最终凭证记录的脚本与时序重建监视器并判定，检验凭证仍成立。 */
export function replayCertificate(certificate, { parseProgram } = {}) {
  if (!certificate.scriptId || !certificate.script || !certificate.timing) {
    throw new TypeError('凭证缺少脚本或时序，无法重演');
  }
  if (fingerprint(certificate.script) !== certificate.scriptId) {
    throw new Error('凭证的脚本指纹与脚本内容不符');
  }
  const { rules } = parseProgram(certificate.script);
  const monitor = new Monitor(rules, { now: certificate.timing.now, target: 'desk' });
  for (const list of Object.values(certificate.timing.events)) {
    for (const e of list) monitor.ingest(e);
  }
  for (const [device, t] of Object.entries(certificate.timing.watermarks)) {
    monitor.ingest({ device, kind: 'watermark', t });
  }
  for (const [device, t] of Object.entries(certificate.timing.cover)) {
    monitor.commitCoverage(device, t);
  }
  monitor.setNow(certificate.timing.now);
  const obligations = monitor.evaluate();
  const target = obligations.find(
    o => o.role === 'require' && obligationKey(o) === certificate.key,
  );
  return {
    ok: !!target && target.state === certificate.state,
    state: target?.state ?? null,
    expected: certificate.state,
    obligation: target,
  };
}

function stripMeta(record) {
  const { session, ignored, ...rest } = record;
  void session;
  void ignored;
  return rest;
}

/** 事件去重键：同设备、种类、绑定值与时刻即视为同一投递。 */
function eventKey(record) {
  if (!record || !record.device || !record.kind) return null;
  const time = record.kind === 'watermark' ? record.t : record.at;
  return `${record.device}|${record.kind}|${record.box ?? ''}|${time}`;
}
