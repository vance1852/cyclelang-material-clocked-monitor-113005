// 时序监视语言：解析源规程，产生规则与义务描述。
//
// 语法（每行一条，# 起始为注释）：
//
//   for <trigger>(<bind>) from <device>:
//     require <kind>(<bind>) from <device> within <lo>..<hi>;   // 闭合存在窗
//     require <kind>(<bind>) from <device> before <d>;          // 相对右开窗
//     require <kind>(<bind>) from <device> until <t>;           // 绝对右开截止
//     duplicates absorb;                                        // 重复事件：吞掉
//     duplicates alert;                                         // 重复事件：报告
//     duplicates from <port>;                                   // 重复事件：归责端口
//
// 绑定标识：require 中的每个变量都必须在 for 中绑定（通常与触发标识同名，
// 但也可引用触发绑定的其他变量，用于跨台次关联）。

const FOR_RE =
  /^for\s+([A-Za-z_]\w*)\s*\(\s*([A-Za-z_]\w*(?:\s*,\s*[A-Za-z_]\w*)*)\s*\)\s+from\s+([A-Za-z_]\w*)\s*:\s*$/;
const REQUIRE_RE =
  /^require\s+([A-Za-z_]\w*)\s*\(\s*([A-Za-z_]\w*)\s*\)\s+from\s+([A-Za-z_]\w*)\s+(within|before|until)\s+([^;]+?)\s*;\s*$/;
const WITHIN_RE = /^(\d+)\s*\.\.\s*(\d+)$/;
const POINT_RE = /^(\d+)$/;
const DUP_RE = /^duplicates\s+(absorb|alert|from\s+([A-Za-z_]\w*))\s*;\s*$/;

function fail(lineNo, message, text) {
  throw new SyntaxError(`第 ${lineNo} 行：${message}${text ? `（${text}）` : ''}`);
}

function parseWindow(kind, raw, lineNo, text) {
  if (kind === 'within') {
    const m = raw.match(WITHIN_RE);
    if (!m) fail(lineNo, 'within 需要 lo..hi', text);
    const lo = Number(m[1]);
    const hi = Number(m[2]);
    if (hi < lo) fail(lineNo, 'within 的右端小于左端', text);
    return { type: 'within', lo, hi, rightInclusive: true };
  }
  const m = raw.match(POINT_RE);
  if (!m) fail(lineNo, `${kind} 需要一个整数时间`, text);
  const point = Number(m[1]);
  if (kind === 'before') return { type: 'before', lo: 0, hi: point, rightInclusive: false };
  return { type: 'until', lo: 0, absolute: point, rightInclusive: false };
}

/**
 * 把源规程文本解析成规则列表。
 * @param {string} text
 * @returns {{ rules: Array<object> }}
 */
export function parseProgram(text) {
  const rules = [];
  let current = null;
  const lines = String(text).split(/\r?\n/);

  lines.forEach((line, index) => {
    const lineNo = index + 1;
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) return;

    const forMatch = trimmed.match(FOR_RE);
    if (forMatch) {
      const bindings = forMatch[2].split(',').map(s => s.trim());
      current = {
        index: rules.length,
        trigger: { device: forMatch[3], kind: forMatch[1], bind: bindings[0], bindings },
        requires: [],
        duplicates: { policy: 'absorb', port: null },
        line: lineNo,
      };
      rules.push(current);
      return;
    }

    const reqMatch = trimmed.match(REQUIRE_RE);
    if (reqMatch) {
      if (!current) fail(lineNo, 'require 必须位于 for 规则内', trimmed);
      const [, kind, bind, device, windowKind, rawWindow] = reqMatch;
      if (!current.trigger.bindings.includes(bind)) {
        fail(lineNo, `require 引用的标识 ${bind} 未在 for 中绑定`, trimmed);
      }
      current.requires.push({
        device,
        kind,
        bind,
        window: parseWindow(windowKind, rawWindow.trim(), lineNo, trimmed),
        line: lineNo,
      });
      return;
    }

    const dupMatch = trimmed.match(DUP_RE);
    if (dupMatch) {
      if (!current) fail(lineNo, 'duplicates 必须位于 for 规则内', trimmed);
      const [, policy, port] = dupMatch;
      if (policy === 'absorb' || policy === 'alert') {
        current.duplicates = { policy, port: null };
      } else {
        current.duplicates = { policy: 'from', port };
      }
      return;
    }

    fail(lineNo, '无法识别的语句', trimmed);
  });

  if (rules.length === 0) throw new SyntaxError('规程中没有 for 规则');
  for (const rule of rules) {
    if (rule.requires.length === 0) {
      throw new SyntaxError(`第 ${rule.line} 行：for 规则至少需要一条 require`);
    }
  }
  return { rules };
}

/**
 * 设备模板：某类型的设备定型后加入同类型新站，每条指向该类型设备的
 * require 都在同一存在窗内增加一条对新站的观察。
 *
 * @param {Array<object>} rules 既有规则（不修改）
 * @param {{ station: string, type: string }} spec
 * @returns {Array<object>} 扩展后的新规则列表
 */
export function addStationType(rules, { station, type }) {
  if (!station || !type) throw new TypeError('addStationType 需要 station 与 type');
  if (station === type) throw new TypeError('新站名称不能与类型相同');
  const clone = structuredClone(rules);
  let added = 0;
  for (const rule of clone) {
    const extras = [];
    for (const req of rule.requires) {
      if (req.device !== type) continue;
      extras.push({ ...structuredClone(req), device: station, fromStationType: type });
    }
    if (extras.length) {
      rule.requires.push(...extras);
      added += extras.length;
    }
  }
  return { rules: clone, added };
}

/**
 * 规则的绝对截止（相对窗以触发时刻为基准）。触发时刻未知时返回 null。
 */
export function deadlineOf(require, triggerAt) {
  const w = require.window;
  if (w.type === 'until') return w.absolute;
  if (triggerAt == null) return null;
  return triggerAt + w.hi;
}

/**
 * 把相对窗解析为绝对区间。右端点排他性由 rightInclusive 决定。
 */
export function windowOf(require, triggerAt) {
  const w = require.window;
  if (w.type === 'until') return { lo: triggerAt ?? 0, hi: w.absolute, rightInclusive: false };
  return { lo: (triggerAt ?? 0) + w.lo, hi: (triggerAt ?? 0) + w.hi, rightInclusive: w.rightInclusive };
}

export function describeRule(rule) {
  const requires = rule.requires
    .map(r => {
      const w = r.window;
      const span =
        w.type === 'within' ? `within ${w.lo}..${w.hi}`
        : w.type === 'before' ? `before ${w.hi}`
        : `until ${w.absolute}`;
      return `${r.kind}(${r.bind}) from ${r.device} ${span}`;
    })
    .join('；');
  return `for ${rule.trigger.kind}(${rule.trigger.bind}) from ${rule.trigger.device}: ${requires}`;
}
