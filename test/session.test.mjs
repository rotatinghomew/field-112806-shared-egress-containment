import test from 'node:test';
import assert from 'node:assert/strict';
import { readFeed } from '../src/data.mjs';
import { Session } from '../src/session.mjs';

async function seed() {
  const feeds = {};
  for (const name of ['bindings', 'translations', 'observations', 'actions', 'health']) {
    feeds[name] = await readFeed(name);
  }
  return feeds;
}

test('续租不中断限制，设备离开后旧位置上的限制才失效', async () => {
  const s = new Session(await seed());
  s.bind({ endpoint: 'desk-1', address: '192.0.2.44', access: 'rack-b', since: 50, until: 60 });
  const renewed = s.drill({ clock: 55 }).device('desk-1');
  assert.equal(renewed.access, 'rack-b');
  assert.deepEqual(renewed.restricted.map(item => [item.token, item.scope]), [['change-b', [33, 60]]]);

  // 设备随后搬到 rack-c，旧位置在 61 之后可能由别的设备占用。
  s.bind({ endpoint: 'desk-1', address: '192.0.2.77', access: 'rack-c', since: 61, until: 80 });
  s.bind({ endpoint: 'desk-5', address: '192.0.2.44', access: 'rack-b', since: 61, until: 90 });
  const later = s.drill({ clock: 65 });
  const moved = later.device('desk-1');
  assert.equal(moved.access, 'rack-c');
  assert.deepEqual(moved.restricted, []);
  assert.deepEqual(moved.orphaned.map(item => item.token), ['change-b']);
  // 新到同一位置的设备不继承旧限制。
  const successor = later.device('desk-5');
  assert.deepEqual(successor.restricted, []);
  assert.deepEqual(successor.orphaned, []);
  assert.deepEqual(successor.releasing, []);
});

test('健康上报在限制生效时仍被列为豁免', async () => {
  const s = new Session(await seed());
  const desk1 = s.drill({ clock: 33 }).device('desk-1');
  assert.deepEqual(desk1.restricted.map(item => item.exemptions.map(e => e.id)), [['h1']]);
  assert.deepEqual(desk1.health.map(item => item.id), ['h1']);
});

test('回看只使用该时刻以前的回执', async () => {
  const s = new Session(await seed());
  const before = s.drill({ clock: 31 }).restrictions();
  assert.equal(before.some(item => item.token === 'change-a'), true);
  assert.equal(before.find(item => item.token === 'change-a').status, 'requested');
  const after = s.drill({ clock: 32 }).restrictions();
  assert.equal(after.find(item => item.token === 'change-a').status, 'applied');
});

test('确认后仍可撤回，限制与归属分别按各自证据变化', async () => {
  const s = new Session(await seed());
  // 改正 o2 的归属为 desk-3（desk-3 未在 o2 的映射内，故仍待核查）。
  s.correct('o2', {
    at: 34,
    low: 20,
    high: 27,
    binding: { endpoint: 'desk-1', address: '192.0.2.44', access: 'rack-b', since: 24, until: 50 },
  });
  const d = s.drill({ clock: 34 });
  const o2 = d.attribution('o2');
  assert.equal(o2.state, 'attributed');
  assert.equal(o2.endpoint, 'desk-1');
  assert.equal(d.device('desk-1').restricted.some(item => item.token === 'change-b'), true);
  // 撤回后进入解除途中，归属仍是 desk-1。
  s.withdraw('o2', { at: 35, token: 'change-b' });
  const afterWithdraw = s.drill({ clock: 35 });
  assert.equal(afterWithdraw.attribution('o2').endpoint, 'desk-1');
  assert.deepEqual(afterWithdraw.device('desk-1').releasing.map(item => item.token), ['change-b']);
});

test('未知观察与非法处置会被拒绝，不污染状态', async () => {
  const s = new Session(await seed());
  assert.throws(() => s.respond({
    id: 'bad-1', at: 34, observation: 'nope', kind: 'requested',
    access: 'rack-a', details: { endpoint: 'desk-1', token: 'x' },
  }), /未知观察/);
  assert.equal(s.events.length, 0);
  assert.throws(() => s.respond({
    id: 'bad-2', at: 34, observation: 'o1', kind: 'requested',
    access: 'rack-a', details: { endpoint: 'desk-1' },
  }), /token/);
  assert.equal(s.events.length, 0);
});

test('回执声称的位置与设备实际位置不符时不算限域生效', async () => {
  const s = new Session(await seed());
  s.observe({ at: 28, low: 28, high: 30, proto: 'tcp', onAddress: '198.51.100.8', onPort: 4711, remote: '203.0.113.9:443', flag: 'rate' });
  s.translate({ proto: 'tcp', onAddress: '198.51.100.8', onPort: 4711, offAddress: '192.0.2.44', offPort: 3555, remote: '203.0.113.9:443', since: 27, until: 40 });
  const id = s.drill({ clock: 30 }).feeds.observations.at(-1).id;
  s.request(id, { at: 30, endpoint: 'desk-1', access: 'rack-b', token: 'misplaced' });
  // 回执写了 rack-a，但 desk-1 在 31 时刻仍在 rack-b。
  s.applied(id, { at: 31, endpoint: 'desk-1', access: 'rack-a', token: 'misplaced' });
  const d = s.drill({ clock: 31 });
  const item = d.restrictions().find(entry => entry.token === 'misplaced');
  assert.equal(item.status, 'applied');
  assert.equal(item.unplaced, true);
  assert.equal(item.accessMismatch, true);
  assert.equal(item.intendedAccess, 'rack-b');
  assert.equal(item.scope, null);
  const view = d.device('desk-1');
  // 31 时刻 change-b 仍待下发，misplaced 这条回执不能算生效而只列作孤立。
  assert.deepEqual(view.restricted, []);
  assert.deepEqual(view.requested.map(entry => entry.token), ['change-b']);
  assert.deepEqual(view.orphaned.map(entry => entry.token), ['misplaced']);
});
