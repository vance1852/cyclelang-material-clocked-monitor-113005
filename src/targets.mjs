// 两台接收端的目标能力（由 fixtures/records.json 的 targets 定型）。
//
// - edge：只提交最终告警（finalize），不可保存/撤销预览（canRevise=false）。
//   最终告警一经提交不可撤销；已显示告警可按 key 回读。
// - desk：可保存可撤销预览（preview/revoke，canRevise=true），并保留证据。
//   预览不构成最终告警；只有确知缺失的义务才会成为最终告警。
//
// 能力可从记录中的 targets 覆盖（canRevise、pending），但两端的“预览/提交”
// 分工不变：预览只在可修订的一端，最终告警只在能提交的一端。

import { State } from './engine.mjs';

// 能力默认值；记录中的 targets 可覆盖 canRevise/pending。
// finals 表示最终告警的提交方向：edge 提交、desk 不提交。
export const DEFAULT_TARGETS = {
  edge: { preview: false, finalize: true, canRevise: false, evidenceRetaining: false, pending: 0 },
  desk: { preview: true, finalize: false, canRevise: true, evidenceRetaining: true, pending: 0 },
};

/** 合并记录里给定的 targets 覆盖。 */
export function targetConfig(records) {
  const merged = {};
  for (const [name, base] of Object.entries(DEFAULT_TARGETS)) {
    const extra = records?.targets?.[name] ?? {};
    merged[name] = {
      ...base,
      ...(extra.pending !== undefined ? { pending: extra.pending } : {}),
      ...(extra.canRevise !== undefined ? { canRevise: extra.canRevise, preview: extra.canRevise } : {}),
    };
  }
  return merged;
}

export function capabilitiesOf(target, config = DEFAULT_TARGETS) {
  const caps = config[target];
  if (!caps) throw new TypeError(`未知目标 ${target}`);
  return { ...caps };
}

export class TargetSurface {
  constructor(monitor, config = DEFAULT_TARGETS) {
    this.monitor = monitor;
    this.target = monitor.target;
    this.caps = capabilitiesOf(monitor.target, config);
    this.previews = new Map();
    this.revoked = new Set();
    this.published = new Map();
    this.sequence = 0;
  }

  get canRevise() {
    return this.caps.canRevise && this.caps.preview;
  }

  /**
   * 保存候选预览：要求 preview 能力且可修订。同一 key 的新预览覆盖旧预览。
   */
  preview(obligation) {
    if (!this.caps.preview) throw new Error(`${this.target} 不能保存可撤销预览`);
    if (!this.canRevise) throw new Error(`${this.target} 不能修订预览`);
    if (obligation.state === State.MISSING) {
      // 确知缺失不是候选，应走最终告警端。
      throw new Error('确知缺失的义务不是候选预览，请提交最终告警');
    }
    const key = obligationKey(obligation);
    const replaced = this.previews.has(key);
    this.previews.set(key, {
      key,
      state: obligation.state,
      bind: obligation.bind,
      reason: obligation.reason,
      at: this.monitor.now,
      committed: false,
    });
    this.revoked.delete(key);
    return { key, replaced };
  }

  /** 撤销尚未提交的预览。已提交的最终告警不可撤销。 */
  revoke(key) {
    if (!this.canRevise) throw new Error(`${this.target} 不能撤销预览`);
    const had = this.previews.delete(key);
    if (had) this.revoked.add(key);
    return had;
  }

  /**
   * 提交最终告警：仅具有 finalize 能力的一端。只接受确知缺失的义务。
   * 幂等：同一 key 再次提交返回原凭证（回读）。
   */
  finalize(obligation) {
    if (!this.caps.finalize) throw new Error(`${this.target} 不能提交最终告警`);
    if (obligation.state !== State.MISSING) {
      throw new Error('只能提交确知缺失的义务为最终告警');
    }
    const key = obligationKey(obligation);
    const existing = this.published.get(key);
    if (existing) return { ...existing, replay: true };
    const certificate = {
      key,
      state: State.MISSING,
      bind: obligation.bind,
      device: obligation.device,
      kind: obligation.kind,
      window: obligation.window.label,
      coverage: obligation.coverage,
      reason: obligation.reason,
      at: this.monitor.now,
    };
    const record = { certificate, sequence: ++this.sequence, committed: true, target: this.target };
    this.published.set(key, record);
    return { ...record, replay: false };
  }

  readBack(key) {
    return this.published.get(key) ?? null;
  }

  readBackAll(bind) {
    const out = [];
    for (const record of this.published.values()) {
      if (bind === undefined || record.certificate.bind === bind) out.push(record);
    }
    return out;
  }

  /** 保留：仅未闭合且未来仍可能需要的义务。 */
  retention() {
    return this.monitor.retention();
  }
}

export function obligationKey(obligation) {
  if (obligation.role === 'duplicate-trigger') {
    return `${obligation.rule.index}:${obligation.box}:dup:${obligation.occurrence}`;
  }
  return `${obligation.rule.index}:${obligation.bind}:${obligation.rule.requires.indexOf(obligation.require)}`;
}
