// 演练会话：在项目内重复提交观察、确认、更正与处置，状态可序列化、可回放。
//
// 会话只接受合成记录；所有变更保存在事件日志中，按 at 排序后交给引擎重算，
// 因此「限域生效确认」与「归属更正」即使交错提交，结果也只取决于时刻与依据。
// 不打开套接字、不扫描网络、不发送任何分析流量。

import { Drill } from './engine.mjs';
import { normalizeFeeds } from './validate.mjs';

const ID_FIELDS = {
  bindings: ['s-b', 'id'],
  translations: ['s-n', 'id'],
  observations: ['s-o', 'id'],
  actions: ['s-a', 'id'],
};

function clone(value) {
  return JSON.parse(JSON.stringify(value));
}

function nextId(feeds, feed) {
  const [prefix] = ID_FIELDS[feed];
  const ids = new Set(feeds[feed].map(row => row.id));
  let index = feeds[feed].length + 1;
  let candidate = prefix + index;
  while (ids.has(candidate)) {
    index += 1;
    candidate = prefix + index;
  }
  return candidate;
}

function requireTime(value, what) {
  if (!Number.isInteger(value)) throw new TypeError(what + ' 必须是整数时刻');
  return value;
}

export class Session {
  constructor(seed) {
    this.events = [];
    this.base = clone(seed);
    this.seed = clone(seed);
  }

  // 当前资料快照（基础资料 + 已提交事件），每次调用都会重新校验。
  snapshot() {
    const feeds = clone(this.base);
    for (const event of this.events) applyEvent(feeds, event);
    normalizeFeeds(feeds); // 提前暴露格式错误
    return feeds;
  }

  drill(options = {}) {
    return new Drill(this.snapshot(), options);
  }

  at() {
    return Math.max(0, ...this.events.map(event => event.at));
  }

  // 提交一条边缘连接观察（分析设备给出的合成原因类别可随记录给出）。
  observe(fields) {
    const event = { type: 'observe', at: requireTime(fields.at, 'observe.at'), fields: clone(fields) };
    this.events.push(event);
    return this.#commit(event);
  }

  // 运营分配 / 端口映射。
  translate(fields) {
    const event = { type: 'translate', at: requireTime(fields.since, 'translate.since'), fields: clone(fields) };
    this.events.push(event);
    return this.#commit(event);
  }

  // 接入点资产绑定。
  bind(fields) {
    const event = { type: 'bind', at: requireTime(fields.since, 'bind.since'), fields: clone(fields) };
    this.events.push(event);
    return this.#commit(event);
  }

  // 处置反馈：requested / applied / narrow / corrected / released 的原样声明。
  respond(fields) {
    const event = { type: 'respond', at: requireTime(fields.at, 'respond.at'), fields: clone(fields) };
    this.events.push(event);
    return this.#commit(event);
  }

  // 缩窄待核查区间。
  narrow(observation, low, high, at) {
    return this.respond({ id: nextId(this.snapshot(), 'actions'), at, observation, kind: 'narrow', access: null, details: { low, high } });
  }

  // 核查员依据新时间界限改正归属判断。
  correct(observation, { at, low, high, supersedes, binding, note } = {}) {
    const details = {};
    if (low !== undefined || high !== undefined) {
      details.low = low;
      details.high = high;
    }
    if (binding) details.binding = clone(binding);
    if (supersedes !== undefined) details.supersedes = clone(supersedes);
    if (note !== undefined) details.note = note;
    return this.respond({ id: nextId(this.snapshot(), 'actions'), at, observation, kind: 'corrected', access: null, details });
  }

  // 值班员确认可疑流量判断。确认不改变归属，只记录分析结论。
  confirm(observation, { at, note } = {}) {
    const drill = this.drill();
    return this.respond({
      id: nextId(this.snapshot(), 'actions'),
      at,
      observation,
      kind: 'corrected',
      access: null,
      details: { confirm: true, note: note ?? null, endpoint: drill.attribution(observation, at).endpoint },
    });
  }

  // 发出限制请求。
  request(observation, { at, endpoint, access, token } = {}) {
    return this.respond({
      id: nextId(this.snapshot(), 'actions'),
      at,
      observation,
      kind: 'requested',
      access: access ?? null,
      details: { endpoint, token },
    });
  }

  // 记录限制已下发；placement 是回执声称生效的接入位置。
  applied(observation, { at, endpoint, access, token } = {}) {
    return this.respond({
      id: nextId(this.snapshot(), 'actions'),
      at,
      observation,
      kind: 'applied',
      access: access ?? null,
      details: { endpoint, token },
    });
  }

  // 记录解除回执（限制已撤销）。
  released(observation, { at, token } = {}) {
    return this.respond({
      id: nextId(this.snapshot(), 'actions'),
      at,
      observation,
      kind: 'applied',
      access: null,
      details: { token, release: true },
    });
  }

  // 撤回错误限制：按令牌或 supersedes 精确撤回，不动其他观察的措施。
  withdraw(observation, { at, token, supersedes } = {}) {
    return this.respond({
      id: nextId(this.snapshot(), 'actions'),
      at,
      observation,
      kind: 'corrected',
      access: null,
      details: { token, withdraws: token, supersedes },
    });
  }

  #commit(event) {
    try {
      const feeds = this.snapshot();
      return { event, feeds };
    } catch (error) {
      this.events.pop();
      throw error;
    }
  }

  // 撤销最近一次提交，用于重复演练。
  undo() {
    return this.events.pop() ?? null;
  }

  reset() {
    this.events = [];
    this.base = clone(this.seed);
  }
}

function applyEvent(feeds, event) {
  const { fields } = event;
  if (event.type === 'observe') {
    feeds.observations.push({
      id: fields.id ?? nextId(feeds, 'observations'),
      low: fields.low,
      high: fields.high,
      proto: fields.proto,
      onAddress: fields.onAddress,
      onPort: fields.onPort,
      remote: fields.remote,
      flag: fields.flag,
    });
    return;
  }
  if (event.type === 'translate') {
    feeds.translations.push({
      id: fields.id ?? nextId(feeds, 'translations'),
      proto: fields.proto,
      onAddress: fields.onAddress,
      onPort: fields.onPort,
      offAddress: fields.offAddress,
      offPort: fields.offPort,
      remote: fields.remote,
      since: fields.since,
      until: fields.until,
    });
    return;
  }
  if (event.type === 'bind') {
    feeds.bindings.push({
      id: fields.id ?? nextId(feeds, 'bindings'),
      endpoint: fields.endpoint,
      address: fields.address,
      access: fields.access,
      since: fields.since,
      until: fields.until,
    });
    return;
  }
  if (event.type === 'respond') {
    feeds.actions.push(clone(fields));
    return;
  }
  throw new Error('未知事件类型：' + event.type);
}
