// 本地处置系统的命令行入口。
//
// 用法：
//   node src/cli.mjs                     查看总览
//   node src/cli.mjs overview
//   node src/cli.mjs review              仍待核查的观察
//   node src/cli.mjs attribution <id>
//   node src/cli.mjs device <endpoint>
//   node src/cli.mjs access <access>
//   node src/cli.mjs at <时刻> [子命令]   回看某时刻
//
// 只读取 data/ 下的本地合成资料，不访问网络。

import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { Drill } from './engine.mjs';
import { loadFeeds } from './index.mjs';

function render(value) {
  return JSON.stringify(value, null, 2);
}

function usage() {
  return [
    '用法：node src/cli.mjs [at <时刻>] [overview|review|attribution <id>|device <endpoint>|access <位置>]',
    '不带子命令时输出总览。',
  ].join('\n');
}

export async function main(argv) {
  const args = [...argv];
  let at;
  if (args[0] === 'at') {
    at = Number(args[1]);
    if (!Number.isInteger(at)) throw new Error('at 需要整数时刻');
    args.splice(0, 2);
  }
  const command = args[0] ?? 'overview';
  const feeds = await loadFeeds();
  const drill = new Drill(feeds, at === undefined ? {} : { clock: at });

  switch (command) {
    case 'overview':
      return drill.overview();
    case 'review':
      return drill.review();
    case 'attribution':
      if (!args[1]) throw new Error('attribution 需要观察 id');
      return drill.attribution(args[1]);
    case 'device':
      if (!args[1]) throw new Error('device 需要设备 id');
      return drill.device(args[1]);
    case 'access':
      if (!args[1]) throw new Error('access 需要接入位置');
      return drill.access(args[1]);
    case 'help':
    case '--help':
    case '-h':
      return { usage: usage() };
    default:
      throw new Error('未知子命令：' + command);
  }
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  try {
    console.log(render(await main(process.argv.slice(2))));
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
