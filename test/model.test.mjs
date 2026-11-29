import test from 'node:test';
import assert from 'node:assert/strict';
import { readFeed } from '../src/data.mjs';
import { Drill } from '../src/engine.mjs';
import { Session } from '../src/session.mjs';
import {
  bindingAtAccess,
  containmentForDevice,
  reconcileContainment,
} from '../src/containment.mjs';

async function seed() {
  const feeds = {};
  for (const name of ['bindings', 'translations', 'observations', 'actions', 'health']) {
    feeds[name] = await readFeed(name);
  }
  return feeds;
}

async function drill(options) {
  return new Drill(await seed(), options);
}

function byObservation(list) {
  return Object.fromEntries(list.map(item => [item.observation, item]));
}

test('同一共享地址下的两台候选在证据不足时保留待核查', async () => {
  // 27 时刻只有观察本身的区间 [22,27)，NAT 端口与局域网地址会先后重用：
  // 这段时间里 192.0.2.10 先后归 desk-1 与 desk-2，不能指定其中一台。
  const d = await drill({ clock: 27 });
  const o1 = d.attribution('o1');
  assert.equal(o1.state, 'pending');
  assert.equal(o1.endpoint, null);
  assert.deepEqual(o1.hosts, ['desk-1', 'desk-2']);
  assert.deepEqual(o1.pending, [{ address: '192.0.2.10', endpoints: ['desk-1', 'desk-2'] }]);
});

test('只改变时间界限即可把观察收敛到单台设备', async () => {
  const d = await drill({ clock: 27 });
  const o1 = d.attribution('o1');
  assert.equal(o1.state, 'pending');
  assert.deepEqual(o1.range, [22, 27]);
  // u1 在 28 时刻把它缩窄到 [24, 26)，该窗口只绑定 desk-2。
  const narrowed = await drill({ clock: 28 });
  const after = narrowed.attribution('o1');
  assert.deepEqual(after.range, [24, 26]);
  assert.equal(after.state, 'attributed');
  assert.equal(after.endpoint, 'desk-2');
});

test('观察区间、协议和两侧端点共同参与匹配', async () => {
  const d = await drill();
  const all = byObservation(d.attributions());
  // o3 只有 udp 映射能对上，tcp 映射即使端口相同也不采用。
  assert.equal(all.o3.state, 'attributed');
  assert.equal(all.o3.endpoint, 'desk-3');
  // o2 的下游端点是 203.0.113.8，只能匹配 n3。
  assert.equal(all.o2.endpoint, 'desk-1');
});

test('更正带回新时间界限时改正当前归属并保留早先依据', async () => {
  const s = new Session(await seed());
  // 28 时刻 u1 缩窄后，o1 归 desk-2。
  const before = s.drill({ clock: 30 }).attribution('o1');
  assert.equal(before.endpoint, 'desk-2');
  // u4 把判定窗口改为 [22, 24)，此后归 desk-1，并撤销 u1 的缩窄。
  const after = s.drill({ clock: 31 }).attribution('o1');
  assert.equal(after.state, 'attributed');
  assert.equal(after.endpoint, 'desk-1');
  const history = after.history;
  assert.deepEqual(history.map(item => item.action), ['u1', 'u4']);
  assert.deepEqual(history.map(item => item.effective), [false, true]);
  // 早先判断的依据仍然可见：u1 声明过 [24, 26)。
  assert.deepEqual(history[0].claim, [24, 26]);
  assert.equal(after.basis.at(-1).reason, 'corrected');
  assert.deepEqual(after.basis.at(-1).before, [22, 27]);
});

test('接入证据必须与绑定资料一致才可采纳', async () => {
  const feeds = await seed();
  const session = new Session(feeds);
  session.correct('o1', {
    at: 34,
    binding: { endpoint: 'desk-2', address: '192.0.2.10', access: 'rack-a', since: 24, until: 47 },
    supersedes: 'u4',
  });
  const good = session.drill({ clock: 34 }).attribution('o1');
  assert.equal(good.state, 'attributed');
  assert.equal(good.endpoint, 'desk-2');
  assert.equal(good.evidence.verified, true);

  const forged = new Session(feeds);
  forged.correct('o1', {
    at: 34,
    binding: { endpoint: 'desk-2', address: '192.0.2.10', access: 'rack-a', since: 10, until: 47 },
    supersedes: 'u4',
  });
  const rejected = forged.drill({ clock: 34 }).attribution('o1');
  assert.notEqual(rejected.endpoint, 'desk-2');
});

test('确认可疑流量不改变归属，也不等于限制已执行', async () => {
  const s = new Session(await seed());
  const before = s.drill({ clock: 30 }).attribution('o1');
  assert.equal(before.state, 'attributed');
  assert.equal(before.endpoint, 'desk-2');
  s.confirm('o1', { at: 34 });
  const after = s.drill({ clock: 34 });
  // 引擎当前时刻回到 33，u4 已改正归属为 desk-1；确认动作自身不改归属窗口。
  assert.equal(after.attribution('o1').endpoint, 'desk-1');
  const o1Restrictions = after.restrictions(34).filter(item => item.observation === 'o1');
  assert.equal(o1Restrictions.length, 1);
  // 只有 32 时刻的 applied 回执算下发，确认本身不新增生效处置。
  assert.equal(o1Restrictions[0].status, 'applied');
  assert.equal(o1Restrictions[0].appliedBy, 'u5');
});

test('限制只落在仍能管住该设备的接入位置', async () => {
  const d = await drill({ clock: 33 });
  for (const item of d.restrictions()) {
    const binding = bindingAtAccess(d.feeds.bindings, item.endpoint, item.access, item.appliedAt);
    assert.ok(binding, item.key + ' 应落在该设备当时占用的接入位置');
    assert.equal(binding.access, 'rack-a' === item.access ? 'rack-a' : binding.access);
  }
  const desk1 = d.device('desk-1');
  assert.equal(desk1.access, 'rack-b');
  assert.deepEqual(desk1.restricted.map(item => item.key), ['o2|change-b']);
  assert.deepEqual(desk1.exemptions, ['h1']);
});

test('设备挪走后旧限制不再作用于它，也不继承给同址新设备', async () => {
  const feeds = await seed();
  // 63 时刻 desk-2 已离开 rack-a；rack-a 随后由 desk-9 占用。
  feeds.bindings.push({
    id: 'b9', endpoint: 'desk-9', address: '192.0.2.10', access: 'rack-a', since: 47, until: 80,
  });
  const d = new Drill(feeds, { clock: 63 });
  const desk2 = d.device('desk-2', 63);
  assert.equal(desk2.access, null);
  assert.deepEqual(desk2.restricted, []);
  assert.ok(desk2.lastKnownAccess);
  assert.equal(desk2.lastKnownAccess.access, 'rack-a');
  assert.deepEqual(desk2.orphaned.map(item => item.key), ['o1|change-a']);
  const desk9 = d.device('desk-9', 63);
  assert.deepEqual(desk9.restricted, []);
  assert.deepEqual(desk9.orphaned, []);
  assert.deepEqual(desk9.requested, []);
});

test('撤回按处置身份精确进行，不误删其他独立观察的措施', async () => {
  const s = new Session(await seed());
  // 用同一台 desk-1 另加一条独立观察的措施，确认撤回 o2 不波及它。
  s.observe({
    at: 28, low: 28, high: 30, proto: 'tcp',
    onAddress: '198.51.100.8', onPort: 4711, remote: '203.0.113.9:443', flag: 'rate',
  });
  // 新观察在 [28,30) 没有映射，故手工补一条映射与确认的处置。
  s.translate({
    proto: 'tcp', onAddress: '198.51.100.8', onPort: 4711,
    offAddress: '192.0.2.44', offPort: 3555, remote: '203.0.113.9:443', since: 27, until: 40,
  });
  const observed = s.drill({ clock: 30 });
  const id = observed.feeds.observations.at(-1).id;
  assert.equal(observed.attribution(id).endpoint, 'desk-1');
  s.request(id, { at: 30, endpoint: 'desk-1', access: 'rack-b', token: 'keep-me' });
  s.applied(id, { at: 31, endpoint: 'desk-1', access: 'rack-b', token: 'keep-me' });
  // 撤回 o2 的 change-b。
  s.withdraw('o2', { at: 34, token: 'change-b' });
  const d = s.drill({ clock: 34 });
  const statuses = Object.fromEntries(d.restrictions().map(item => [item.token, item.status]));
  assert.equal(statuses['change-b'], 'releasing');
  assert.equal(statuses['keep-me'], 'applied');
  const desk1 = d.device('desk-1');
  assert.deepEqual(desk1.releasing.map(item => item.token), ['change-b']);
  assert.deepEqual(desk1.restricted.map(item => item.token), ['keep-me']);
});

test('解除回执到达前，旧范围仍显示为解除途中', async () => {
  const s = new Session(await seed());
  s.withdraw('o2', { at: 34, token: 'change-b' });
  const pendingRelease = s.drill({ clock: 34 });
  const item = pendingRelease.restrictions().find(entry => entry.token === 'change-b');
  assert.equal(item.status, 'releasing');
  assert.equal(item.releasedAt, null);
  const view = pendingRelease.device('desk-1');
  assert.deepEqual(view.releasing.map(entry => entry.token), ['change-b']);
  assert.deepEqual(view.restricted, []);

  s.released('o2', { at: 40, token: 'change-b' });
  const done = s.drill({ clock: 40 });
  const settled = done.restrictions().find(entry => entry.token === 'change-b');
  assert.equal(settled.status, 'released');
  assert.equal(settled.releasedBy, done.feeds.actions.at(-1).id);
  assert.deepEqual(done.device('desk-1').releasing, []);
});

test('已发出但未确认下发的处置可对账', async () => {
  const s = new Session(await seed());
  s.observe({ at: 28, low: 28, high: 30, proto: 'tcp', onAddress: '198.51.100.8', onPort: 4711, remote: '203.0.113.9:443', flag: 'rate' });
  s.translate({ proto: 'tcp', onAddress: '198.51.100.8', onPort: 4711, offAddress: '192.0.2.44', offPort: 3555, remote: '203.0.113.9:443', since: 27, until: 40 });
  const id = s.drill({ clock: 30 }).feeds.observations.at(-1).id;
  s.request(id, { at: 30, endpoint: 'desk-1', access: 'rack-b', token: 'pending-1' });
  // 33 时刻 o1/o2 的 applied 回执已到，只有 pending-1 仍待确认。
  const d = s.drill({ clock: 33 });
  const overview = d.overview();
  assert.equal(overview.requested.some(item => item.token === 'pending-1'), true);
  assert.equal(overview.applied.some(item => item.token === 'pending-1'), false);
  const desk1 = d.device('desk-1');
  assert.deepEqual(desk1.requested.map(item => item.token), ['pending-1']);
  assert.deepEqual(desk1.restricted.map(item => item.token), ['change-b']);
});

test('governance: 归属更正与限域确认交错时按时刻回放', async () => {
  const s = new Session(await seed());
  // 31 时刻 u4 已把 o1 改正为 desk-1，但 desk-2 的 applied 回执要到 32 才来。
  const at31 = s.drill({ clock: 31 });
  assert.equal(at31.attribution('o1').endpoint, 'desk-1');
  const pending = at31.restrictions().find(item => item.token === 'change-a');
  assert.equal(pending.status, 'requested');
  assert.equal(pending.appliedAt, null);

  // 32 时刻回执到了，只是在错设备上；限制状态变了，归属依据仍是已改正的。
  const at32 = s.drill({ clock: 32 });
  const changeA = at32.restrictions().find(item => item.token === 'change-a');
  assert.equal(changeA.status, 'applied');
  assert.equal(at32.basisOf(changeA, 32), 'superseded');
  // desk-2 上这条限制单列为待撤回，不是真实受限范围。
  assert.deepEqual(at32.device('desk-2').restricted, []);
  assert.deepEqual(at32.device('desk-2').stale.map(item => item.token), ['change-a']);
  // 33 时刻 o2 的回执到达；更正没有连带删除 desk-1 因 o2 生效的措施。
  const at33 = s.drill({ clock: 33 });
  assert.deepEqual(at33.device('desk-1').restricted.map(item => item.token), ['change-b']);
});

test('重复演练：同一次提交结果稳定，可撤销回放', async () => {
  const feeds = await seed();
  const first = new Session(feeds);
  first.withdraw('o2', { at: 34, token: 'change-b' });
  const second = new Session(feeds);
  second.withdraw('o2', { at: 34, token: 'change-b' });
  assert.deepEqual(
    first.drill({ clock: 34 }).overview(),
    second.drill({ clock: 34 }).overview()
  );
  second.undo();
  assert.deepEqual(
    second.drill({ clock: 34 }).overview(),
    new Drill(feeds, { clock: 34 }).overview()
  );
});

test('资料自洽检查：重叠绑定会提示地址歧义', async () => {
  const feeds = await seed();
  feeds.bindings.push({ id: 'bX', endpoint: 'desk-4', address: '192.0.2.10', access: 'rack-a', since: 30, until: 40 });
  const d = new Drill(feeds);
  const overlap = d.findings.filter(item => item.kind === 'binding-overlap');
  assert.ok(overlap.length >= 1);
  assert.deepEqual(overlap[0].address, '192.0.2.10');
  assert.ok(overlap[0].endpoints.includes('desk-2'));

  // 在重叠时段内新提交一条观察：两台设备都可能，结论仍为待核查。
  const s = new Session(feeds);
  s.observe({ at: 28, low: 32, high: 36, proto: 'tcp', onAddress: '198.51.100.8', onPort: 4711, remote: '203.0.113.7:443', flag: 'rate' });
  const id = s.drill({ clock: 36 }).feeds.observations.at(-1).id;
  const o1 = s.drill({ clock: 36 }).attribution(id);
  assert.equal(o1.state, 'pending');
  assert.deepEqual(o1.hosts, ['desk-2', 'desk-4']);
});

test('设备视图能同时给出当前归属、真实受限范围和解除途中的旧范围', async () => {
  const s = new Session(await seed());
  s.withdraw('o2', { at: 34, token: 'change-b' });
  const d = s.drill({ clock: 34 });
  const view = d.device('desk-1');
  assert.equal(view.access, 'rack-b');
  assert.equal(view.confirmed, true);
  assert.deepEqual(view.restricted, []);
  assert.deepEqual(view.releasing.map(item => [item.token, item.scope]), [['change-b', [33, 50]]]);
  assert.deepEqual(view.exemptions, ['h1']);
  assert.ok(view.observations.some(item => item.observation === 'o2' && item.state === 'attributed'));
});
