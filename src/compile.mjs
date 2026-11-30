// 编译期放置：本地候选态 vs. 迁往能保留证据的接收端。
//
// 三条约束必须同时成立：
//  1. 含义：迁移不改变任何义务的判定语义——接收端拿到同一规程与足以复算的
//     证据快照；迁移后复算得到同一状态。
//  2. 最迟告知时限：一个义务若来不及（deadline - transferLatency <= now）迁往
//     远端，就必须留在本地；义务的截止若晚于 informBy，则无论本地远端都无法
//     在期限内作出最终告警，报告违规。
//  3. 留存限制：本地只保留 retentionLimit 条“尚未闭合且未来仍可能需要”的
//     候选；超出的义务迁往远端。本地计数不含已满足/确知缺失义务。
//
// 未确定（open）义务的分配：先放必须留在本地的，余下按截止时刻升序填满本地
// 留存上限，剩余的全部迁往远端（受远端容量约束）。

import { Ledger, RuleMonitor, State } from './engine.mjs';

const isOpen = o => o.role === 'require' && o.state === State.OPEN_EMPTY;

export const Violation = Object.freeze({
  RETENTION_EXCEEDED: 'retention-exceeded',
  DEADLINE_UNREACHABLE: 'deadline-unreachable',
  REMOTE_CAPACITY_EXCEEDED: 'remote-capacity-exceeded',
});

export function placementKey(rule, bind, req) {
  return `${rule.index}:${bind}:${rule.requires.indexOf(req)}`;
}

/** 在给定账本上复算全部义务（返回与 Monitor.evaluate 同结构）。 */
export function evaluateAll(rules, ledger, now) {
  const out = [];
  for (const rule of rules) {
    const rm = new RuleMonitor(rule, ledger, { now });
    rm.run();
    out.push(...rm.duplicates, ...rm.obligations);
  }
  return out;
}

/** 证据快照：设备水位、覆盖承诺与已见事件（足以在远端复算）。 */
export function evidenceSnapshot(ledger) {
  const watermarks = {};
  const cover = {};
  const events = {};
  for (const [device, t] of ledger.watermarks) watermarks[device] = t;
  for (const [device, t] of ledger.cover) cover[device] = t;
  for (const [device, list] of ledger.events) events[device] = list.map(e => ({ ...e }));
  return { watermarks, cover, events };
}

/** 用快照重建账本（真实 Ledger 实例，可直接喂给 RuleMonitor）。 */
export function ledgerFromSnapshot(snapshot) {
  const ledger = new Ledger();
  for (const [device, t] of Object.entries(snapshot.watermarks ?? {})) ledger.watermarks.set(device, t);
  for (const [device, t] of Object.entries(snapshot.cover ?? {})) ledger.cover.set(device, t);
  for (const [device, list] of Object.entries(snapshot.events ?? {})) {
    ledger.events.set(device, list.map(e => ({ ...e })));
  }
  return ledger;
}

/**
 * 生成放置计划。
 * @param {Array<object>} rules
 * @param {object} ledger  具备 watermarks/cover/events 的账本（真实或快照重建）
 * @param {{now?: number, retentionLimit: number, transferLatency: number,
 *          informBy?: number, remoteCapacity?: number}} policy
 */
export function compile(rules, ledger, policy) {
  const now = policy.now ?? 0;
  const { retentionLimit, transferLatency } = policy;
  const informBy = policy.informBy ?? Infinity;
  const remoteCapacity = policy.remoteCapacity ?? Infinity;
  if (!Number.isInteger(retentionLimit) || retentionLimit < 0) {
    throw new TypeError('retentionLimit 必须是非负整数');
  }
  if (!Number.isFinite(transferLatency) || transferLatency < 0) {
    throw new TypeError('transferLatency 必须是非负有限数值');
  }

  const obligations = evaluateAll(rules, ledger, now);
  const open = obligations.filter(isOpen);
  const closed = obligations.filter(o => o.role === 'require' && o.state !== State.OPEN_EMPTY);

  const violations = [];
  const items = open.map(o => {
    const deadline = o.window.hi;
    const latestTransfer = deadline - transferLatency;
    const mustStay = latestTransfer <= now;
    if (deadline > informBy) {
      violations.push({
        code: Violation.DEADLINE_UNREACHABLE,
        key: placementKey(o.rule, o.bind, o.require),
        deadline,
        informBy,
        message: `义务 ${o.bind} 的截止 ${deadline} 晚于最迟告知时限 ${informBy}，无法按时判定`,
      });
    }
    return { obligation: o, deadline, latestTransfer, mustStay, key: placementKey(o.rule, o.bind, o.require) };
  });

  items.sort((a, b) => a.deadline - b.deadline || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));

  const local = [];
  const remote = [];
  for (const item of items) {
    if (item.mustStay || local.length < retentionLimit) local.push(item);
    else remote.push(item);
  }

  if (local.length > retentionLimit) {
    violations.push({
      code: Violation.RETENTION_EXCEEDED,
      retained: local.length,
      limit: retentionLimit,
      message: `有 ${local.length} 条义务必须留在本地，超过留存上限 ${retentionLimit}`,
    });
  }
  if (remote.length > remoteCapacity) {
    violations.push({
      code: Violation.REMOTE_CAPACITY_EXCEEDED,
      moved: remote.length,
      capacity: remoteCapacity,
      message: `需迁往远端的 ${remote.length} 条义务超过接收端容量 ${remoteCapacity}`,
    });
  }

  const describe = item => {
    const obligation = item.obligation ?? item;
    return {
      key: item.key ?? placementKey(obligation.rule, obligation.bind, obligation.require),
      bind: obligation.bind,
      kind: obligation.kind,
      device: obligation.device,
      deadline: obligation.window.hi,
      window: obligation.window.label,
      state: obligation.state,
      reason: obligation.reason,
    };
  };

  return {
    now,
    local: {
      target: 'edge',
      retention: local.length,
      retentionLimit,
      candidates: local.map(describe),
    },
    remote: {
      target: 'desk',
      moved: remote.map(describe),
      capacity: remoteCapacity,
      snapshot: evidenceSnapshot(ledger),
    },
    closed: closed.map(describe),
    violations,
  };
}

/** 在相同规程与证据快照上复算，确认迁移不改变含义。 */
export function verifyPlan(rules, plan) {
  const ledger = ledgerFromSnapshot(plan.remote.snapshot);
  const replayed = evaluateAll(rules, ledger, plan.now);
  const byKey = new Map(
    replayed
      .filter(o => o.role === 'require')
      .map(o => [placementKey(o.rule, o.bind, o.require), o]),
  );
  const mismatches = [];
  for (const moved of plan.remote.moved) {
    const other = byKey.get(moved.key);
    if (!other || other.state !== moved.state) {
      mismatches.push({ key: moved.key, expected: moved.state, actual: other?.state ?? null });
    }
  }
  return { ok: mismatches.length === 0, mismatches };
}
