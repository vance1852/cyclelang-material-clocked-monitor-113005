// 单条时间线上的监视器：事件、观测水位与义务状态机。
//
// 语义要点：
// - 每台设备自有水位。watermark=t 承诺严格小于 t 的事件已完整。
//   因此“覆盖到时间 m（含）”成立当且仅当 m < 水位。
// - 观察端另有较弱承诺：commitCoverage(device, c) 表示该端承诺覆盖到 c（含）。
//   带截止的“没看见”要求 覆盖到 m 成立；仅凭水位可能够、也可能不够。
// - 存在窗 [lo, hi) 或 [lo, hi] 必须两端都封住才能判“确知缺失”。
// - 同标识重复触发按规则策略处理：absorb 吞掉、alert 上报、from 归责端口。

export const State = Object.freeze({
  OPEN_EMPTY: 'open-empty',               // 未闭合：还没证据
  SATISFIED: 'satisfied',                 // 已满足
  MISSING: 'missing',                     // 确知缺失（窗已封住且覆盖成立）
  DUPLICATE: 'duplicate',                 // 重复触发（已被策略处置）
});

export const CERT_FINAL_STATES = new Set([State.SATISFIED, State.MISSING]);

const isWatermark = e => e && e.kind === 'watermark';

/**
 * 事件账本：按设备保存事件、水位与覆盖承诺。
 */
export class Ledger {
  constructor() {
    this.events = new Map();       // device -> event[]
    this.watermarks = new Map();   // device -> W：at < W 已完整
    this.cover = new Map();        // device -> C：承诺覆盖到 at <= C
  }

  watermark(device) {
    return this.watermarks.get(device) ?? -Infinity;
  }

  coverUntil(device) {
    return this.cover.get(device) ?? -Infinity;
  }

  /**
   * 覆盖：所有 at <= maxAt 的事件是否都已知完整。
   * 水位（严格小于）或观察端承诺（含上界）任一成立即可。
   */
  covered(device, maxAt) {
    return maxAt < this.watermark(device) || maxAt <= this.coverUntil(device);
  }

  eventsFor(device) {
    return this.events.get(device) ?? [];
  }

  add(event) {
    if (isWatermark(event)) {
      if (!event.device) throw new TypeError('watermark 需要 device');
      if (!Number.isFinite(event.t)) throw new TypeError('watermark 需要有限数值 t');
      const prev = this.watermark(event.device);
      if (event.t > prev) this.watermarks.set(event.device, event.t);
      return { kind: 'watermark', device: event.device, t: event.t, advanced: event.t > prev };
    }
    if (!event.device || !event.kind || !Number.isFinite(event.at)) {
      throw new TypeError('事件需要 device、kind 与有限数值 at');
    }
    let list = this.events.get(event.device);
    if (!list) {
      list = [];
      this.events.set(event.device, list);
    }
    list.push({ ...event, box: event.box ?? null });
    return { kind: 'event', event: list[list.length - 1] };
  }
}

/** 一条规则在“首次触发”下的全部义务。 */
export class RuleMonitor {
  constructor(rule, ledger, { now = 0 } = {}) {
    this.rule = rule;
    this.ledger = ledger;
    this.now = now;
    this.obligations = [];
    this.duplicates = [];
  }

  run() {
    const t = this.rule.trigger;
    const policy = this.rule.duplicates?.policy ?? 'absorb';

    // 触发按绑定值分组：每个值是一条独立的义务链；同值重复触发才是“重复”。
    const byBind = new Map();
    for (const e of this.ledger.eventsFor(t.device)) {
      if (e.kind !== t.kind || e.box == null) continue;
      const key = String(e.box);
      if (!byBind.has(key)) byBind.set(key, []);
      byBind.get(key).push(e);
    }

    for (const [bind, triggers] of [...byBind].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) {
      triggers.sort((a, b) => a.at - b.at);
      const first = triggers[0];
      const occurrence = triggers.length;
      for (const extra of triggers.slice(1)) {
        this.duplicates.push({
          rule: this.rule,
          role: 'duplicate-trigger',
          box: bind,
          occurrence: triggers.indexOf(extra) + 1,
          at: extra.at,
          policy,
          port: this.rule.duplicates?.port ?? null,
          disposition:
            policy === 'absorb'
              ? '吸收：重复触发不产生新义务'
              : policy === 'alert'
                ? '上报：重复触发单独报告'
                : `归责：重复触发由端口 ${this.rule.duplicates?.port} 负责`,
          state: State.DUPLICATE,
          reason: '重复触发按规则策略处置',
        });
      }
      for (const req of this.rule.requires) {
        this.obligations.push(this._evaluate(req, first, bind, occurrence));
      }
    }
  }

  _evaluate(req, triggerEvent, bind, occurrences) {
    const anchor = triggerEvent.at;
    const w = req.window;
    const wLo = w.type === 'until' ? null : w.lo;
    const lo = w.type === 'until' ? anchor : anchor + w.lo;
    const hi = w.type === 'until' ? w.absolute : anchor + w.hi;
    const rightInclusive = w.rightInclusive;
    // require 引用的标识解析为该触发事件上的取值；主标识即当前绑定值。
    const value = this.rule.trigger.bindings.includes(req.bind)
      ? req.bind === this.rule.trigger.bind
        ? bind
        : String(triggerEvent[req.bind] ?? '')
      : req.bind;

    const inWindow = at =>
      rightInclusive ? at >= lo && at <= hi : at >= lo && at < hi;

    const events = this.ledger
      .eventsFor(req.device)
      .filter(e => e.kind === req.kind && e.box != null && String(e.box) === value && inWindow(e.at))
      .sort((a, b) => a.at - b.at);

    // 封窗所需的“覆盖到”时间：闭区间到 hi，开区间到 hi-1。
    const windowCoverTarget = rightInclusive ? hi : hi - 1;
    const windowClosed = this.ledger.covered(req.device, windowCoverTarget);

    // 截止的覆盖要求：绝对截止 until 用到 absolute-1；相对截止即窗上界。
    const deadlineCoverTarget =
      w.type === 'until' ? w.absolute - 1 : windowCoverTarget;
    const deadlineCovered = this.ledger.covered(req.device, deadlineCoverTarget);
    const deadlinePassed = this.now >= hi;

    const obligation = {
      rule: this.rule,
      require: req,
      role: 'require',
      bind,
      value,
      triggerAt: anchor,
      occurrence: occurrences,
      window: {
        lo,
        hi,
        rightInclusive,
        label:
          w.type === 'within' ? `within ${w.lo}..${w.hi}`
          : w.type === 'before' ? `before ${w.hi}（相对触发）`
          : `until ${w.absolute}`,
        loRelative: wLo,
      },
      device: req.device,
      kind: req.kind,
      evidence: events,
      coverage: {
        device: req.device,
        watermark: this.ledger.watermark(req.device),
        coverUntil: this.ledger.coverUntil(req.device),
        windowCoverTarget,
        windowClosed,
        deadlineCoverTarget,
        deadlineCovered,
        deadlinePassed,
      },
      dataIncomplete: false,
      state: null,
      reason: null,
    };

    if (events.length) {
      obligation.state = State.SATISFIED;
      obligation.reason = `在 ${obligation.window.label} 内观察到 ${req.kind}(${value})@${events[0].at}`;
      return obligation;
    }

    if (windowClosed && deadlineCovered) {
      obligation.state = State.MISSING;
      obligation.reason = `窗 ${obligation.window.label} 已封住（${req.device} 覆盖至 ${windowCoverTarget}），未见 ${req.kind}(${value})`;
      return obligation;
    }

    obligation.state = State.OPEN_EMPTY;
    if (deadlinePassed && !deadlineCovered) {
      obligation.dataIncomplete = true;
      obligation.reason = `已过截止 ${hi}，但 ${req.device} 只承诺覆盖至 ${this.ledger.coverUntil(req.device)}、水位 ${this.ledger.watermark(req.device)}：证据可能缺失，不能宣告“没看见”`;
    } else if (!windowClosed) {
      obligation.reason = `尚未封窗：${req.device} 覆盖不足（需覆盖至 ${windowCoverTarget}）`;
    } else {
      obligation.reason = '等待推进到截止时刻';
    }
    return obligation;
  }
}

/**
 * 时间线监视器。两目标能力不同（详见 targets.mjs）：
 *  - edge 只提交最终告警（finalize），不可预览/撤销；
 *  - desk 可保存可撤销预览（preview/revoke）并保留证据。
 */
export class Monitor {
  constructor(rules, { now = 0, target = 'desk', ledger } = {}) {
    if (target !== 'edge' && target !== 'desk') throw new TypeError('target 只能是 edge 或 desk');
    this.rules = rules;
    this.ledger = ledger ?? new Ledger();
    this.now = now;
    this.target = target;
  }

  /** 共享底层观察：两个监视器可指向同一 Ledger。 */
  static shared(rulesA, rulesB, options = {}) {
    const ledger = new Ledger();
    const a = new Monitor(rulesA, { ...options, ledger });
    const b = new Monitor(rulesB, { ...options, ledger });
    return [a, b];
  }

  ingest(event) {
    return this.ledger.add(event);
  }

  commitCoverage(device, t) {
    const prev = this.ledger.coverUntil(device);
    if (t > prev) this.ledger.cover.set(device, t);
    return t > prev;
  }

  setNow(t) {
    if (t > this.now) this.now = t;
    return this.now;
  }

  evaluate() {
    const out = [];
    for (const rule of this.rules) {
      const rm = new RuleMonitor(rule, this.ledger, { now: this.now });
      rm.run();
      out.push(...rm.duplicates, ...rm.obligations);
    }
    return out;
  }

  station(device) {
    return {
      device,
      watermark: this.ledger.watermark(device),
      coverUntil: this.ledger.coverUntil(device),
      events: this.ledger.eventsFor(device).length,
    };
  }

  /**
   * 保留权重：只有尚未闭合（open-empty）且未来仍可能需要的义务才贡献保留。
   * 已满足/确知缺失的义务已封闭，不产生保留。
   */
  retention() {
    const live = this.evaluate().filter(
      o => o.role === 'require' && o.state === State.OPEN_EMPTY,
    );
    return { count: live.length, obligations: live };
  }
}

/** 把义务整理为用户可读的一行（按台次）。 */
export function explain(obligation) {
  if (obligation.role === 'duplicate-trigger') {
    return `[重复] ${obligation.box} 第 ${obligation.occurrence} 次触发：${obligation.disposition}`;
  }
  const tag =
    obligation.state === State.SATISFIED ? '已满足'
    : obligation.state === State.MISSING ? '确知缺失'
    : '未完待证';
  const window = obligation.window.label;
  const head = `${obligation.bind}: ${obligation.rule.trigger.kind}(${obligation.bind}) → ${obligation.kind}(${obligation.value}) ${window}`;
  const tail = obligation.dataIncomplete ? '（数据不完整，不能排除缺失）' : '';
  return `[${tag}] ${head} — ${obligation.reason}${tail}`;
}
