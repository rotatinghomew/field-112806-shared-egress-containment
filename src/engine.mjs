// 演练引擎：汇总归属、更正历史与限域对账，生成值班员与监督员视图。
//
// 所有状态都由合成记录决定，可重复、无网络副作用。
// 时间参数 at 用于回看：只看 at 及之前的动作与回执。

import { attributeObservation } from './attribute.mjs';
import { correctionHistory, effectiveActionsAt, evidenceSupports, resolveWindow } from './corrections.mjs';
import {
  containmentAtAccess,
  containmentForDevice,
  reconcileContainment,
  statusText,
} from './containment.mjs';
import { normalizeFeeds } from './validate.mjs';

// 重复演练时检查记录之间是否自洽。
// 这些只是资料层面的提示，不改变归属或限制结论。
export function auditFeeds(feeds) {
  const findings = [];

  // 已知时间区间的观察应至少有一条匹配的映射租期，否则来源无法确认。
  for (const observation of feeds.observations) {
    const matched = feeds.translations.some(t => t.proto === observation.proto
      && t.onAddress === observation.onAddress
      && t.onPort === observation.onPort
      && t.remote === observation.remote);
    if (!matched) {
      findings.push({
        kind: 'unmapped-observation',
        observation: observation.id,
        message: '观察没有协议与端点都匹配的端口映射',
      });
    }
  }

  // 同一地址的接入绑定租期重叠给两台设备时，地址归属本身有歧义。
  for (let i = 0; i < feeds.bindings.length; i += 1) {
    for (let j = i + 1; j < feeds.bindings.length; j += 1) {
      const a = feeds.bindings[i];
      const b = feeds.bindings[j];
      if (a.address !== b.address || a.endpoint === b.endpoint) continue;
      if (a.since < b.until && b.since < a.until) {
        findings.push({
          kind: 'binding-overlap',
          bindings: [a.id, b.id],
          endpoints: [a.endpoint, b.endpoint].sort(),
          address: a.address,
          message: '同一地址在重叠时段绑定给两台设备，观察可能落到任一台上',
        });
      }
    }
  }

  // 处置引用的观察必须存在（校验阶段已保证，这里补充 endpoint 是否在资料中出现）。
  const knownEndpoints = new Set([
    ...feeds.bindings.map(b => b.endpoint),
    ...feeds.health.map(h => h.endpoint),
  ]);
  for (const action of feeds.actions) {
    if ((action.kind === 'requested' || action.kind === 'applied') && !knownEndpoints.has(action.endpoint)) {
      findings.push({
        kind: 'unknown-endpoint',
        action: action.id,
        endpoint: action.endpoint,
        message: '处置指向的设备没有接入绑定或健康上报记录',
      });
    }
  }
  return findings;
}

export class Drill {
  constructor(feeds, options = {}) {
    this.feeds = normalizeFeeds(feeds);
    this.clock = options.clock ?? resolveClock(this.feeds.actions);
    this.findings = options.audit === false ? [] : auditFeeds(this.feeds);
  }

  get at() {
    return this.clock;
  }

  actionsUpTo(at = this.clock) {
    return effectiveActionsAt(this.feeds.actions, at);
  }

  observationsById() {
    return new Map(this.feeds.observations.map(observation => [observation.id, observation]));
  }

  // 某条更正声明的接入证据是否与本资料中的绑定租期一致。
  evidenceVerified(action) {
    const stated = action.bindingEvidence;
    if (!stated) return false;
    return this.feeds.bindings.some(
      binding => binding.endpoint === stated.endpoint
        && binding.address === stated.address
        && binding.access === stated.access
        && binding.since === stated.since
        && binding.until === stated.until
    );
  }

  // 某观察在 at 时刻的归属：判定窗口、候选、待核查范围、依据链。
  attribution(observationId, at = this.clock) {
    const observation = this.observationsById().get(observationId);
    if (!observation) throw new Error('未知观察 ' + observationId);
    const actions = this.feeds.actions;
    const acceptEvidence = action => this.evidenceVerified(action);
    const { window, basis } = resolveWindow(observation, actions, at, { acceptEvidence });

    // 最近一条被采纳的接入证据，用于把候选限制到证据点名的设备。
    const evidence = actions
      .filter(action => action.at <= at && action.kind === 'corrected'
        && action.observation === observation.id
        && action.bindingEvidence
        && this.evidenceVerified(action)
        && evidenceSupports(observation, action.bindingEvidence))
      .sort((a, b) => b.at - a.at || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))[0] ?? null;

    let result = attributeObservation(observation, this.feeds.bindings, this.feeds.translations, window);
    if (evidence) {
      const stated = evidence.bindingEvidence;
      const inside = window[0] >= stated.since && window[1] <= stated.until;
      const supported = result.hosts.length === 1 && result.hosts[0] === stated.endpoint;
      result = {
        ...result,
        evidence: {
          action: evidence.id,
          endpoint: stated.endpoint,
          address: stated.address,
          access: stated.access,
          window: [stated.since, stated.until],
          verified: true,
          supported,
        },
      };
      if (supported && inside) {
        result.state = 'attributed';
        result.endpoint = stated.endpoint;
      }
    }

    return {
      ...result,
      basis,
      history: correctionHistory(observation, actions, at),
    };
  }

  attributions(at = this.clock) {
    return this.feeds.observations
      .map(observation => this.attribution(observation.id, at))
      .sort((a, b) => (a.observation < b.observation ? -1 : a.observation > b.observation ? 1 : 0));
  }

  confirmations(at = this.clock) {
    return this.attributions(at).filter(item => item.state === 'attributed');
  }

  // 处置对账：只纳入 at 之前的动作。
  restrictions(at = this.clock) {
    return reconcileContainment(this.feeds.bindings, this.actionsUpTo(at), at, this.feeds.health);
  }

  // 某条处置在归属层面的依据。
  //   current    当前归属正是这台设备
  //   superseded 归属已改正为另一台设备（旧限制应撤回）
  //   pending    观察仍待核查，尚不能确认或排除这台设备
  //   absent     观察不存在
  basisOf(restriction, at, attributions) {
    const list = attributions ?? this.attributions(at);
    const attribution = list.find(item => item.observation === restriction.observation);
    if (!attribution) return 'absent';
    if (attribution.state === 'attributed' && attribution.endpoint === restriction.endpoint) return 'current';
    if (attribution.state === 'attributed' && attribution.endpoint !== restriction.endpoint) return 'superseded';
    return 'pending';
  }

  device(endpoint, at = this.clock) {
    const restrictions = this.restrictions(at);
    const attributions = this.attributions(at);
    const view = containmentForDevice(
      restrictions,
      this.feeds.bindings,
      endpoint,
      at,
      restriction => this.basisOf(restriction, at, attributions)
    );
    view.observations = attributions
      .filter(item => item.endpoint === endpoint
        || item.hosts.includes(endpoint)
        || item.pending.some(group => group.endpoints.includes(endpoint)))
      .map(item => ({
        observation: item.observation,
        state: item.state,
        endpoint: item.endpoint,
        range: item.range,
        pending: item.pending,
        basis: item.basis,
        history: item.history,
      }));
    view.health = this.feeds.health
      .filter(item => item.endpoint === endpoint)
      .map(item => ({ ...item.raw }))
      .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    view.confirmed = attributions.some(item => item.endpoint === endpoint);
    return view;
  }

  devices(at = this.clock) {
    const endpoints = [...new Set([
      ...this.feeds.bindings.map(binding => binding.endpoint),
      ...this.feeds.health.map(item => item.endpoint),
    ])].sort();
    return endpoints.map(endpoint => this.device(endpoint, at));
  }

  access(access, at = this.clock) {
    const restrictions = this.restrictions(at);
    const attributions = this.attributions(at);
    return containmentAtAccess(
      restrictions,
      this.feeds.bindings,
      access,
      at,
      restriction => this.basisOf(restriction, at, attributions)
    );
  }

  restrictionView(item, at, attributions) {
    return {
      key: item.key,
      observation: item.observation,
      endpoint: item.endpoint,
      access: item.access,
      intendedAccess: item.intendedAccess,
      accessMismatch: item.accessMismatch,
      requestMismatch: item.requestMismatch,
      token: item.token,
      scope: item.scope,
      status: item.status,
      statusText: statusText(item.status),
      requestedBy: item.requestedBy,
      appliedBy: item.appliedBy,
      releasedBy: item.releasedBy,
      withdrawnBy: item.withdrawnBy,
      exemptions: item.exemptions,
      basis: this.basisOf(item, at, attributions),
    };
  }

  overview(at = this.clock) {
    const restrictions = this.restrictions(at);
    const attributions = this.attributions(at);
    const devices = this.devices(at);
    const bucket = (status) => restrictions
      .filter(item => item.status === status)
      .map(item => this.restrictionView(item, at, attributions));
    return {
      at,
      observations: attributions.map(item => ({
        observation: item.observation,
        state: item.state,
        endpoint: item.endpoint,
        hosts: item.hosts,
        range: item.range,
        pending: item.pending,
        corrected: item.history.some(entry => entry.effective && entry.kind === 'corrected'),
      })),
      requested: bucket('requested'),
      applied: bucket('applied'),
      releasing: bucket('releasing'),
      released: bucket('released'),
      withdrawn: bucket('withdrawn'),
      unmatched: bucket('unmatched'),
      devices: devices.map(view => ({
        endpoint: view.endpoint,
        access: view.access,
        confirmed: view.confirmed,
        restricted: view.restricted,
        releasing: view.releasing,
        requested: view.requested,
        stale: view.stale,
        orphaned: view.orphaned,
        exemptions: view.exemptions,
      })),
    };
  }

  // 面向值班员的复核清单：哪些观察仍待核查、原因是什么。
  review(at = this.clock) {
    return this.attributions(at)
      .filter(item => item.state !== 'attributed')
      .map(item => ({
        observation: item.observation,
        observedRange: item.observedRange,
        range: item.range,
        hosts: item.hosts,
        pending: item.pending,
        reason: item.hosts.length > 1
          ? '判定窗口内多台设备都可能对应同一条映射'
          : item.groups === 0
            ? '没有可覆盖判定窗口的映射租期'
            : '映射租期内的本地地址没有绑定到设备',
      }));
  }
}

export function resolveClock(actions) {
  if (actions.length === 0) return 0;
  return Math.max(...actions.map(action => action.at));
}
