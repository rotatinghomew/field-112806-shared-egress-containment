// 兼容用入口：把 data/ 下的资料读入并构造演练引擎。

import { listFeeds, readFeed } from './data.mjs';
import { Drill } from './engine.mjs';

export async function loadFeeds() {
  const feeds = {};
  for (const name of await listFeeds()) feeds[name] = await readFeed(name);
  return feeds;
}

export async function loadDrill(options = {}) {
  return new Drill(await loadFeeds(), options);
}

export { Drill };
