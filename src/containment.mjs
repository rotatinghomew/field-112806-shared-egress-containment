// 限域处置：把确认后的限制落到「发出时仍能管住该设备」的接入位置，
// 逐条对账 requested / applied / corrected，并支持定向撤回。
//
// 约束：
// - 限制作用于具体设备与具体接入位置，不落在整个共享出口地址上。
// - 限制只落在发出回执时该设备真实占用、且绑定租期覆盖该时刻的接入位置。
//   找不到这样的位置时，回执不算已生效（unplaced），不能当作限域成功。
// - 同址后来设备不继承旧限制；设备挪走后旧位置上的限制不再算作对它的限制。
// - 已获准的健康上报作为豁免保留。
// - 撤回按（观察，令牌）精确进行，不删除其他观察施加的措施。
// - applied 只表示回执；证据补齐不会自动让限制生效。

function better(candidate, current) {
  if (!current) return true;
  if (candidate.since !== current.since) return candidate.since > current.since;
  return candidate.id > current.id;
}

// 时刻 t 正在生效的接入绑定（半开区间；t 恰在结束点视为已结束）。
export function bindingAt(bindings, endpoint, t) {
  let best = null;
  for (const binding of bindings) {
    if (binding.endpoint !== endpoint) continue;
    if (!(binding.since <= t && t < binding.until)) continue;
    if (better(binding, best)) best = binding;
  }
  return best;
}

// 设备在给定位置、时刻 t 的绑定。用于核对限制是否落在能管住设备的位置。
export function bindingAtAccess(bindings, endpoint, access, t) {
  let best = null;
  for (const binding of bindings) {
    if (binding.endpoint !== endpoint || binding.access !== access) continue;
    if (!(binding.since <= t && t < binding.until)) continue;
    if (better(binding, best)) best = binding;
  }
  return best;
}

// 处置发出时仍能管住该设备的接入位置（当前有效绑定）。
export function controllingBinding(bindings, endpoint, t) {
  return bindingAt(bindings, endpoint, t);
}

export function accessAt(bindings, endpoint, t) {
  const binding = bindingAt(bindings, endpoint, t);
  return binding ? binding.access : null;
}

export function lastKnownAccess(bindings, endpoint, t) {
  let best = null;
  for (const binding of bindings) {
    if (binding.endpoint !== endpoint) continue;
    if (binding.since > t) continue;
    if (better(binding, best)) best = binding;
  }
  return best ? { access: best.access, at: [best.since, best.until] } : null;
}

// 设备在同一接入位置上连续占用的结束时刻。
// 设备续租（下一段绑定紧接或重叠）时限制继续有效；一旦离开该位置，
// 旧限制到此为止，不会跨越离开的间隙再回来，也不会落到别的设备上。
export function contiguousAccessUntil(bindings, endpoint, access, t) {
  const segments = bindings
    .filter(binding => binding.endpoint === endpoint && binding.access === access && binding.until > t)
    .sort((a, b) => a.since - b.since || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  let end = null;
  for (const segment of segments) {
    if (end === null) {
      if (segment.since <= t && t < segment.until) end = segment.until;
      else if (segment.since > t) break;
      continue;
    }
    if (segment.since <= end) {
      end = Math.max(end, segment.until);
    } else {
      break;
    }
  }
  return end;
}

// 处置身份：观察 + 令牌。缺少令牌的限制按动作 id 区分。
function identityOf(action) {
  return [action.observation, action.token ?? '#' + action.id].join('|');
}

// 某条更正是否撤回某条限制：显式 supersedes 限制的任一动作 id，
// 或 details.withdraws 点名该令牌。
function retracts(correction, restriction) {
  if (restriction.actions.some(action => correction.supersedes.includes(action.id))) return true;
  return restriction.token !== null && correction.withdraws.includes(restriction.token);
}

function sameTarget(request, receipt) {
  if (request.endpoint !== receipt.endpoint) return false;
  if (request.access !== null && receipt.access !== null && request.access !== receipt.access) return false;
  return true;
}

// 输入 actions 应是 at 之前的全部动作（同一 id 已取最后到达的记录）。
export function reconcileContainment(bindings, actions, clock, health) {
  const current = actions.filter(action => action.at <= clock);
  const requests = current.filter(action => action.kind === 'requested');
  const applyReceipts = current.filter(action => action.kind === 'applied' && !action.release);
  const releaseReceipts = current.filter(action => action.kind === 'applied' && action.release);
  const corrections = current.filter(action => action.kind === 'corrected');

  const keys = new Set();
  for (const action of [...requests, ...applyReceipts]) keys.add(identityOf(action));
  for (const action of releaseReceipts) {
    keys.add(action.token === null ? identityOf(action) : [action.observation, action.token].join('|'));
  }

  const restrictions = [];
  for (const key of [...keys].sort()) {
    const [observation, tokenPart] = key.split('|');
    const token = tokenPart.startsWith('#') ? null : tokenPart;
    const groupRequests = requests.filter(action => identityOf(action) === key);
    const groupApplies = applyReceipts.filter(receipt =>
      identityOf(receipt) === key
      || (token === null && receipt.observation === observation
        && groupRequests.some(request => sameTarget(request, receipt)))
    );
    const groupReleases = releaseReceipts.filter(receipt =>
      receipt.observation === observation
      && (token === null ? receipt.token === null : receipt.token === token)
    );

    const byTime = (a, b) => a.at - b.at || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
    const request = [...groupRequests].sort(byTime)[0] ?? null;
    const apply = [...groupApplies].sort(byTime)[0] ?? null;
    const endpoint = request?.endpoint ?? apply?.endpoint ?? null;
    if (endpoint === null) continue;

    const actionsInGroup = [...groupRequests, ...groupApplies];
    const retractions = corrections
      .filter(correction => retracts(correction, { actions: actionsInGroup, token }))
      .sort(byTime);
    const retractedAt = retractions.length > 0 ? retractions[0].at : null;
    const release = [...groupReleases]
      .filter(receipt => retractedAt === null || receipt.at >= retractedAt)
      .sort(byTime)[0] ?? null;

    const at = apply?.at ?? request?.at ?? clock;
    const intended = controllingBinding(bindings, endpoint, at);
    // 回执声明了位置就以它为准（须经绑定核验）；未声明则落在发出回执时
    // 设备实际受控的位置；再退回到请求里声明的意图位置。
    const claimed = apply?.access ?? null;
    const placement = claimed ?? (intended ? intended.access : null) ?? request?.access ?? null;
    const scopeBinding = placement !== null
      ? bindingAtAccess(bindings, endpoint, placement, at)
      : null;
    // 限制的时限跟随设备在同一位置上的连续占用（含续租），而不是单条租期。
    const scopeUntil = scopeBinding
      ? contiguousAccessUntil(bindings, endpoint, scopeBinding.access, apply?.at ?? at) ?? scopeBinding.until
      : null;
    const accessMismatch = Boolean(
      intended !== null
      && (apply?.access ?? null) !== null
      && apply.access !== intended.access
    );
    // 请求里声明的位置与当时受控位置不一致，同样要提示，避免把限制发错位置。
    const requestMismatch = Boolean(
      intended !== null
      && request?.access !== null
      && request !== null
      && request.access !== intended.access
    );
    // 回执声称的位置在发出时刻并不受该设备占用：不能算已生效的限域。
    const unplaced = Boolean(apply && scopeBinding === null && placement !== null);

    let status;
    if (apply && release) status = 'released';
    else if (apply && retractedAt !== null) status = 'releasing';
    else if (apply) status = 'applied';
    else if (retractedAt !== null) status = 'withdrawn';
    else if (request) status = 'requested';
    else status = 'unmatched';

    const exemptions = health
      .filter(item => item.endpoint === endpoint)
      .map(item => ({ id: item.id, service: item.service, remote: item.remote }))
      .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));

    restrictions.push({
      key,
      observation,
      endpoint,
      token,
      access: placement,
      intendedAccess: intended ? intended.access : null,
      accessMismatch,
      requestMismatch,
      unplaced,
      requestedBy: request?.id ?? null,
      appliedBy: apply?.id ?? null,
      releasedBy: release?.id ?? null,
      withdrawnBy: retractions.map(action => action.id),
      requestedAt: request?.at ?? null,
      appliedAt: apply?.at ?? null,
      withdrawnAt: retractedAt,
      releasedAt: release?.at ?? null,
      scope: apply && scopeBinding ? [apply.at, scopeUntil] : null,
      status,
      exemptions,
    });
  }
  return restrictions;
}

export function statusText(status) {
  switch (status) {
    case 'requested':
      return '已发出，等待 applied 回执';
    case 'applied':
      return '已确认下发';
    case 'releasing':
      return '更正已撤回，等待解除回执';
    case 'released':
      return '解除已确认';
    case 'withdrawn':
      return '撤回发生在下发之前，无需解除';
    default:
      return '只有 applied 回执，缺少对应请求';
  }
}

// 单条限制在设备视图中的去向。
// basis 由 engine 计算：current / superseded / pending / absent。
export function routeRestriction(item, context) {
  const { t, access, basis } = context;
  const active = item.scope !== null && item.scope[0] <= t && t < item.scope[1];
  const entry = {
    key: item.key,
    observation: item.observation,
    token: item.token,
    access: item.access,
    intendedAccess: item.intendedAccess,
    accessMismatch: item.accessMismatch,
    requestMismatch: item.requestMismatch,
    unplaced: item.unplaced,
    scope: item.scope,
    status: item.status,
    statusText: statusText(item.status),
    basis,
    exemptions: item.exemptions,
    requestedBy: item.requestedBy,
    appliedBy: item.appliedBy,
    releasedBy: item.releasedBy,
    withdrawnBy: item.withdrawnBy,
  };

  if (item.status === 'requested') {
    // 尚未确认下发：只要该设备当前就在请求的位置上，或请求未指定位置，
    // 就列入待下发，供值班员与回执对账。位置已不符也照常列出并标出。
    return { bucket: 'requested', entry: { ...entry, placementValid: item.access === null || item.access === access } };
  }
  if (item.unplaced) return { bucket: 'orphaned', entry };
  if (item.scope === null) return { bucket: 'orphaned', entry };
  const sameAccess = item.access !== null && item.access === access;

  if (item.status === 'applied') {
    // 设备已挪走或租期已过：旧限制不再作用于它，也不能被同址新设备继承。
    if (!active || !sameAccess) return { bucket: 'orphaned', entry };
    // 位置仍有效但依据已不成立（被更正推翻或退回待核查）：单列为待撤回。
    if (basis === 'superseded' || basis === 'pending') return { bucket: 'stale', entry };
    return { bucket: 'restricted', entry };
  }
  if (item.status === 'releasing') {
    if (!active || !sameAccess) return { bucket: 'orphaned', entry };
    return { bucket: 'releasing', entry };
  }
  return null;
}

// 某设备在时刻 t 的限域视图。
export function containmentForDevice(restrictions, bindings, endpoint, t, basisOf) {
  const binding = bindingAt(bindings, endpoint, t);
  const access = binding ? binding.access : null;
  const view = {
    endpoint,
    at: t,
    access,
    lastKnownAccess: access === null ? lastKnownAccess(bindings, endpoint, t) : null,
    restricted: [],
    releasing: [],
    requested: [],
    stale: [],
    orphaned: [],
    exemptions: [],
  };
  for (const item of restrictions) {
    if (item.endpoint !== endpoint) continue;
    const routed = routeRestriction(item, { t, access, basis: basisOf(item) });
    if (!routed) continue;
    view[routed.bucket].push(routed.entry);
    if (routed.bucket === 'restricted' || routed.bucket === 'releasing') {
      for (const exemption of item.exemptions) {
        if (!view.exemptions.includes(exemption.id)) view.exemptions.push(exemption.id);
      }
    }
  }
  const byScope = (a, b) => {
    const a0 = a.scope ? a.scope[0] : Number.NEGATIVE_INFINITY;
    const b0 = b.scope ? b.scope[0] : Number.NEGATIVE_INFINITY;
    return a0 - b0 || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0);
  };
  for (const bucket of ['restricted', 'releasing', 'requested', 'orphaned']) view[bucket].sort(byScope);
  view.exemptions.sort();
  return view;
}

// 位置维度：t 时刻某接入位置上的设备及其限域视图。
export function containmentAtAccess(restrictions, bindings, access, t, basisOf) {
  const endpoints = [...new Set(
    bindings
      .filter(binding => binding.access === access && binding.since <= t && t < binding.until)
      .map(binding => binding.endpoint)
  )].sort();
  return {
    access,
    at: t,
    devices: endpoints.map(endpoint => containmentForDevice(restrictions, bindings, endpoint, t, basisOf)),
  };
}

export function restrictionAllowsHealth(restriction, healthId) {
  return restriction.exemptions.some(exemption => exemption.id === healthId);
}
