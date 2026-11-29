// 归属判定：只把「观察区间 × 映射租期 × 接入绑定租期」共同支持的主机
// 当作候选。候选唯一才给确定来源；两台都可能有、或只能确定其中一台、
// 或整个共享地址尚未落到某个本地地址时，保留待核查范围。

import { covers, intersect } from './validate.mjs';

export function mappingMatches(observation, translation) {
  return (
    observation.proto === translation.proto &&
    observation.onAddress === translation.onAddress &&
    observation.onPort === translation.onPort &&
    observation.remote === translation.remote
  );
}

// 观察区间与映射租期的交集；返回 null 表示这条映射与观察不相交。
// 传入 window 时以 window（经更正/缩窄后的判定窗口）为准。
export function mappingWindow(observation, translation, window) {
  const base = window ?? [observation.low, observation.high];
  return intersect(base, [translation.since, translation.until]);
}

// 某观察的全部映射候选：每条都附带该窗口内可能对应到的设备。
//   covering: 绑定租期完整覆盖本组窗口，可据此判断「该窗口内一定是它」
//   possible: 绑定租期与窗口有交叠，说明该设备仍可能撞上这次观察
// 只认 covering 会导致窗口跨两个租期时漏掉另一台设备，因此判定用 possible。
export function mappingCandidates(observation, bindings, translations, window) {
  const groups = [];
  for (const translation of translations) {
    if (!mappingMatches(observation, translation)) continue;
    const span = mappingWindow(observation, translation, window);
    if (!span) continue;
    const covering = bindings.filter(
      binding => binding.address === translation.offAddress && covers(binding.since, binding.until, span[0], span[1])
    );
    const possible = bindings.filter(
      binding => binding.address === translation.offAddress && intersect([binding.since, binding.until], span)
    );
    groups.push({ translation, window: span, covering, possible });
  }
  return groups;
}

function dedupePending(items) {
  const byAddress = new Map();
  for (const item of items) {
    const existing = byAddress.get(item.address);
    if (existing) {
      for (const endpoint of item.endpoints) if (!existing.endpoints.includes(endpoint)) existing.endpoints.push(endpoint);
    } else {
      byAddress.set(item.address, { address: item.address, endpoints: [...item.endpoints] });
    }
  }
  return [...byAddress.values()]
    .map(item => ({ address: item.address, endpoints: [...new Set(item.endpoints)].sort() }))
    .sort((a, b) => (a.address < b.address ? -1 : a.address > b.address ? 1 : 0));
}

// 待核查范围：由映射候选本身给出——同一共享出口下，观察窗口内可能落到
// 哪些本地地址、每个地址上可能对应哪些设备。若某条映射存在但地址上
// 没有绑定，仍列出该地址（endpoints 为空），表示尚未落到某台设备。
// 这正是「不能把整个共享地址或其中一台当成确定来源」时保留的范围。
export function pendingScope(groups) {
  return dedupePending(
    groups.map(group => ({
      address: group.translation.offAddress,
      endpoints: group.possible.map(binding => binding.endpoint),
    }))
  );
}

// 判定单条观察。
// 规则：
//   - 窗口内可能对应的设备去重后只有一台，且它所在的每条映射都有绑定可查，
//     才确定来源；
//   - 两台都可能、某条映射的地址尚无绑定、或窗口内没有可用映射时，保留待核查。
// 不能把整个共享地址、也不能把「能确定的其中一台」当成确定来源。
export function attributeObservation(observation, bindings, translations, window) {
  const groups = mappingCandidates(observation, bindings, translations, window);
  const candidates = new Map();
  for (const group of groups) {
    for (const binding of group.possible) {
      const record = candidates.get(binding.endpoint) ?? { endpoint: binding.endpoint, addresses: new Set() };
      record.addresses.add(binding.address);
      candidates.set(binding.endpoint, record);
    }
  }
  const hosts = [...candidates.keys()].sort();
  const allBound = groups.length > 0 && groups.every(group => group.possible.length > 0);
  const attributed = allBound && hosts.length === 1;
  return {
    observation: observation.id,
    state: attributed ? 'attributed' : 'pending',
    endpoint: attributed ? hosts[0] : null,
    hosts,
    candidates: [...candidates.values()]
      .map(record => ({ endpoint: record.endpoint, addresses: [...record.addresses].sort() }))
      .sort((a, b) => (a.endpoint < b.endpoint ? -1 : a.endpoint > b.endpoint ? 1 : 0)),
    mapped: groups.length > 0,
    unbound: groups.filter(group => group.possible.length === 0).map(group => group.translation.offAddress),
    groups: groups.length,
    range: window,
    observedRange: [observation.low, observation.high],
    pending: pendingScope(groups),
  };
}
