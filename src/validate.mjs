// 演练资料的校验与规范化。只接受本地合成的普通记录。

export class FeedError extends Error {
  constructor(message) {
    super(message);
    this.name = 'FeedError';
  }
}

function fail(message) {
  throw new FeedError(message);
}

export function isInteger(value) {
  return Number.isInteger(value);
}

function integer(value, where) {
  if (!isInteger(value)) fail(where + ' 必须是整数');
  return value;
}

function string(value, where) {
  if (typeof value !== 'string' || value.length === 0) fail(where + ' 必须是非空字符串');
  return value;
}

function object(value, where) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) fail(where + ' 必须是对象');
  return value;
}

// 统一用左闭右开区间；high === low 视为单点，避免把只知一个时刻的观察当成空区间。
export function interval(low, high, where) {
  integer(low, where + '.low');
  integer(high, where + '.high');
  if (low > high) fail(where + ' 的开始晚于结束');
  return [low, high];
}

export function intersect(first, second) {
  const lo = Math.max(first[0], second[0]);
  const hi = Math.min(first[1], second[1]);
  if (lo < hi) return [lo, hi];
  const firstPoint = first[0] === first[1];
  const secondPoint = second[0] === second[1];
  if (firstPoint && secondPoint) return lo === hi && first[0] === second[0] ? [lo, lo] : null;
  if (firstPoint) return second[0] <= first[0] && first[0] <= second[1] ? [first[0], first[0]] : null;
  if (secondPoint) return first[0] <= second[0] && second[0] <= first[1] ? [second[0], second[0]] : null;
  return null;
}

// 半开区间 [since, until) 是否覆盖 [lo, hi)；单点按 since <= t < until。
export function covers(start, end, lo, hi) {
  if (lo === hi) return start <= lo && lo < end;
  return start <= lo && hi <= end;
}

export function normalizeBindings(records) {
  const seen = new Set();
  const bindings = records.map((row, index) => {
    const where = 'bindings[' + index + ']';
    object(row, where);
    const id = string(row.id, where + '.id');
    if (seen.has(id)) fail('bindings 内 id 重复：' + id);
    seen.add(id);
    return {
      id,
      endpoint: string(row.endpoint, where + '.endpoint'),
      address: string(row.address, where + '.address'),
      access: string(row.access, where + '.access'),
      since: integer(row.since, where + '.since'),
      until: integer(row.until, where + '.until'),
      raw: row,
    };
  });
  for (const binding of bindings) {
    if (binding.since > binding.until) fail('bindings/' + binding.id + ' 的开始晚于结束');
  }
  return bindings.sort((a, b) => a.since - b.since || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

export function normalizeTranslations(records) {
  const seen = new Set();
  const translations = records.map((row, index) => {
    const where = 'translations[' + index + ']';
    object(row, where);
    const id = string(row.id, where + '.id');
    if (seen.has(id)) fail('translations 内 id 重复：' + id);
    seen.add(id);
    return {
      id,
      proto: string(row.proto, where + '.proto'),
      onAddress: string(row.onAddress, where + '.onAddress'),
      onPort: integer(row.onPort, where + '.onPort'),
      offAddress: string(row.offAddress, where + '.offAddress'),
      offPort: integer(row.offPort, where + '.offPort'),
      remote: string(row.remote, where + '.remote'),
      since: integer(row.since, where + '.since'),
      until: integer(row.until, where + '.until'),
      raw: row,
    };
  });
  for (const translation of translations) {
    if (translation.since > translation.until) {
      fail('translations/' + translation.id + ' 的开始晚于结束');
    }
  }
  return translations.sort((a, b) => a.since - b.since || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

export function normalizeObservations(records) {
  const seen = new Set();
  const observations = records.map((row, index) => {
    const where = 'observations[' + index + ']';
    object(row, where);
    const id = string(row.id, where + '.id');
    if (seen.has(id)) fail('observations 内 id 重复：' + id);
    seen.add(id);
    const [low, high] = interval(row.low, row.high, where);
    return {
      id,
      low,
      high,
      proto: string(row.proto, where + '.proto'),
      onAddress: string(row.onAddress, where + '.onAddress'),
      onPort: integer(row.onPort, where + '.onPort'),
      remote: string(row.remote, where + '.remote'),
      flag: string(row.flag, where + '.flag'),
      raw: row,
    };
  });
  return observations;
}

export function normalizeHealth(records) {
  const seen = new Set();
  return records.map((row, index) => {
    const where = 'health[' + index + ']';
    object(row, where);
    const id = string(row.id, where + '.id');
    if (seen.has(id)) fail('health 内 id 重复：' + id);
    seen.add(id);
    return {
      id,
      endpoint: string(row.endpoint, where + '.endpoint'),
      service: string(row.service, where + '.service'),
      remote: string(row.remote, where + '.remote'),
      raw: row,
    };
  });
}

const KINDS = new Set(['narrow', 'requested', 'applied', 'corrected']);

function normalizeSupersedes(value, where) {
  if (value === undefined || value === null) return [];
  const values = Array.isArray(value) ? value : [value];
  return values.map(item => string(item, where)).sort();
}

function normalizeBindingEvidence(value, where) {
  if (value === undefined || value === null) return null;
  const row = object(value, where);
  const low = integer(row.since, where + '.since');
  const high = integer(row.until, where + '.until');
  if (low > high) fail(where + ' 的开始晚于结束');
  return {
    endpoint: string(row.endpoint, where + '.endpoint'),
    address: string(row.address, where + '.address'),
    access: string(row.access, where + '.access'),
    since: low,
    until: high,
  };
}

function normalizeWithdraws(value, where) {
  if (value === undefined || value === null) return [];
  const values = Array.isArray(value) ? value : [value];
  return values.map(item => string(item, where)).sort();
}

function isRelease(details) {
  return details.release === true || details.action === 'release';
}

export function normalizeActions(records, observationIds) {
  const seen = new Set();
  const actions = records.map((row, index) => {
    const where = 'actions[' + index + ']';
    object(row, where);
    const id = string(row.id, where + '.id');
    if (seen.has(id)) fail('actions 内 id 重复：' + id);
    seen.add(id);
    const kind = string(row.kind, where + '.kind');
    if (!KINDS.has(kind)) fail(where + '.kind 必须是 narrow/requested/applied/corrected 之一');
    const observation = string(row.observation, where + '.observation');
    if (observationIds && !observationIds.has(observation)) {
      fail('actions/' + id + ' 引用了未知观察 ' + observation);
    }
    const details = row.details === null || row.details === undefined
      ? {}
      : object(row.details, where + '.details');
    const release = kind === 'applied' && isRelease(details);
    let window = null;
    if (kind === 'narrow' || (details.low !== undefined || details.high !== undefined)) {
      window = interval(details.low, details.high, where + '.details');
    }
    if (kind === 'narrow' && window === null) {
      fail('actions/' + id + ' 的 narrow 必须给出 details.low/high');
    }
    const endpoint = typeof details.endpoint === 'string' && details.endpoint.length > 0
      ? details.endpoint
      : null;
    if ((kind === 'requested' || (kind === 'applied' && !release)) && endpoint === null) {
      fail('actions/' + id + ' 的 ' + kind + ' 必须给出 details.endpoint');
    }
    if ((kind === 'requested' || kind === 'applied') && (typeof details.token !== 'string' || details.token.length === 0)) {
      fail('actions/' + id + ' 的 ' + kind + ' 必须给出 details.token');
    }
    return {
      id,
      at: integer(row.at, where + '.at'),
      observation,
      kind,
      access: row.access === null || row.access === undefined ? null : string(row.access, where + '.access'),
      details,
      window,
      endpoint,
      release,
      token: typeof details.token === 'string' && details.token.length > 0 ? details.token : null,
      supersedes: normalizeSupersedes(details.supersedes, where + '.details.supersedes'),
      withdraws: normalizeWithdraws(details.withdraws, where + '.details.withdraws'),
      bindingEvidence: normalizeBindingEvidence(details.binding, where + '.details.binding'),
      raw: row,
    };
  });
  for (const action of actions) {
    for (const target of action.supersedes) {
      if (!seen.has(target)) fail('actions/' + action.id + ' 的 supersedes 引用了未知处置 ' + target);
    }
  }
  return actions.sort((a, b) => a.at - b.at || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

export function normalizeFeeds(input) {
  const bindings = normalizeBindings(input.bindings ?? []);
  const translations = normalizeTranslations(input.translations ?? []);
  const observations = normalizeObservations(input.observations ?? []);
  const health = normalizeHealth(input.health ?? []);
  const observationIds = new Set(observations.map(observation => observation.id));
  const actions = normalizeActions(input.actions ?? [], observationIds);
  return { bindings, translations, observations, health, actions };
}
