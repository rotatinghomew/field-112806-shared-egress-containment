// 更正与待核查区间的收敛。
//
// 时间界限有几类来源，按发生顺序叠加：
//   - 观察本身的 low/high 是初始界限；
//   - narrow 缩小当前待核查区间（多次 narrow 逐级收敛）；
//   - corrected 用新界限或接入证据推翻被它 supersedes 的判断，替换为新依据；
//     没有 supersedes 的 corrected 也按新界限叠加。
// 某条更正 supersedes 了先前的判断时，先前判断不再参与收敛，
// 但依据仍留在 history 中，供监督员复核「早先是按哪些事实判断的」。
// 交集为空的更正无法成立，不会清空窗口，只记为 conflict 等待核查。
// 接入证据必须能在绑定资料中找到对应租期，否则不参与收窄（记 unverified）。

import { covers, intersect } from './validate.mjs';

function sameWindow(a, b) {
  return a[0] === b[0] && a[1] === b[1];
}

function clampWindow(base, limit) {
  return intersect(base, limit) ?? base;
}

// 同一 id 取最后到达的记录（用于回看与对账）。
export function latestActionsAt(actions, t) {
  const latest = new Map();
  for (const action of actions) {
    if (action.at > t) continue;
    const previous = latest.get(action.id);
    if (!previous || action.at >= previous.at) latest.set(action.id, action);
  }
  return [...latest.values()].sort((a, b) => a.at - b.at || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

// 在时刻 t 实际生效的判断：排除已被生效记录 supersedes 的旧判断。
export function effectiveActionsAt(actions, t) {
  const present = latestActionsAt(actions, t);
  const superseded = new Set(present.flatMap(action => action.supersedes));
  return present.filter(action => !superseded.has(action.id));
}

function usableEvidence(observation, action, acceptEvidence) {
  if (!action.bindingEvidence) return { usable: false, reason: 'ignored' };
  if (acceptEvidence && !acceptEvidence(action)) return { usable: false, reason: 'unverified' };
  const span = [action.bindingEvidence.since, action.bindingEvidence.until];
  if (!intersect([observation.low, observation.high], span)) return { usable: false, reason: 'ignored' };
  return { usable: true, span };
}

// 计算观察在时刻 t 的判定窗口，并留下逐条依据。
export function resolveWindow(observation, actions, t = Number.POSITIVE_INFINITY, options = {}) {
  const { acceptEvidence } = options;
  const active = effectiveActionsAt(actions, t);
  let window = [observation.low, observation.high];
  const basis = [
    {
      action: null,
      kind: 'observation',
      at: null,
      window: [...window],
      reason: 'initial',
      facts: {
        low: observation.low,
        high: observation.high,
        proto: observation.proto,
        onAddress: observation.onAddress,
        onPort: observation.onPort,
        remote: observation.remote,
      },
    },
  ];
  for (const action of active) {
    if (action.observation !== observation.id) continue;
    if (action.kind !== 'narrow' && action.kind !== 'corrected') continue;
    const before = window;
    let after = before;
    let reason;
    if (action.kind === 'narrow') {
      after = clampWindow(before, action.window);
      reason = sameWindow(after, before)
        ? (intersect(before, action.window) ? 'unchanged' : 'conflict')
        : 'narrowed';
    } else if (action.bindingEvidence) {
      const evidence = usableEvidence(observation, action, acceptEvidence);
      if (!evidence.usable) {
        reason = evidence.reason;
      } else {
        const candidate = intersect(before, [
          Math.max(observation.low, evidence.span[0]),
          Math.min(observation.high, evidence.span[1]),
        ]);
        if (!candidate) {
          reason = 'conflict';
        } else {
          after = candidate;
          reason = sameWindow(after, before) ? 'unchanged' : 'corrected';
        }
      }
    } else if (action.window) {
      after = clampWindow(before, action.window);
      reason = sameWindow(after, before)
        ? (intersect(before, action.window) ? 'unchanged' : 'conflict')
        : 'corrected';
    } else {
      reason = 'unchanged';
    }
    window = after;
    basis.push({
      action: action.id,
      kind: action.kind,
      at: action.at,
      claim: action.window ? [...action.window] : null,
      evidence: action.bindingEvidence ? { ...action.bindingEvidence } : null,
      supersedes: [...action.supersedes],
      before: [...before],
      window: [...after],
      reason,
    });
  }
  return { window, basis };
}

// 观察的更正历史：所有 narrow/corrected 及当前是否仍生效。
export function correctionHistory(observation, actions, t = Number.POSITIVE_INFINITY) {
  const activeIds = new Set(effectiveActionsAt(actions, t).map(action => action.id));
  return actions
    .filter(action => action.observation === observation.id
      && (action.kind === 'narrow' || action.kind === 'corrected'))
    .sort((a, b) => a.at - b.at || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
    .map(action => ({
      action: action.id,
      at: action.at,
      kind: action.kind,
      claim: action.window ? [...action.window] : null,
      evidence: action.bindingEvidence ? { ...action.bindingEvidence } : null,
      supersedes: [...action.supersedes],
      effective: activeIds.has(action.id),
    }));
}

export function evidenceSupports(observation, evidence) {
  return Boolean(
    intersect([observation.low, observation.high], [evidence.since, evidence.until])
  ) || covers(evidence.since, evidence.until, observation.low, observation.high);
}
