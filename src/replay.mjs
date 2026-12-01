import { fail, parseFlags, printJson } from './cli-format.mjs';
import {
  startResearchReplay, getResearchReplayStatus, inspectReplayRun, commitReplayChoice,
  revealReplayChoice, runRandomReplay, runAdaptiveReplay,
} from './research/replay.ts';
import { runReplayBenchmark } from './research/replay-benchmark.ts';

const help = `SpinA 尖晶石历史实验回放

  node src/replay.mjs start    --run RUN.sqlite --csv K2CO3-all.csv --seed 7 --budget 5
  node src/replay.mjs status   --run RUN.sqlite
  node src/replay.mjs verify   --run RUN.sqlite --csv K2CO3-all.csv
  node src/replay.mjs choose   --run RUN.sqlite --round 1 --candidate ID --probability 0.6 --reason "选择依据"
  node src/replay.mjs reveal   --run RUN.sqlite --csv K2CO3-all.csv --round 1
  node src/replay.mjs auto     --run adaptive.sqlite --csv K2CO3-all.csv --seed 7 --budget 5
  node src/replay.mjs baseline --run random.sqlite   --csv K2CO3-all.csv --seed 7 --budget 5
  node src/replay.mjs benchmark --csv K2CO3-all.csv --dir runs --seeds 1,2,3 --budget 5 [--manual Pi-run.sqlite]...

start 与 status 输出可选条件和已揭示历史。choose 冻结选择及单相概率。reveal 只解锁该轮的实测标签。
verify 只读核对原始 CSV 的摘要、全部候选条件、回合顺序及已揭示测量，输出核对数量和运行状态。
auto 使用已揭示的近邻结果，baseline 使用固定种子的随机顺序。比较时使用相同数据、种子和预算，以及各自独立的运行文件。
benchmark 按种子成对运行两种策略，把逐轮累计命中和差值写入输出目录的 JSON，也可比较同源、同种子、同预算的已完成 manual 运行。
原始数据由实验执行方提供；向规划模型提供候选与已揭示历史。所有命令均输出 JSON。
作者数据：https://github.com/AccelerationConsortium/gremlin/blob/4e4a30b4d12b0e3f55f0990bb2edaaff0c34bfe6/data/K2CO3-all.csv`;

const common = { strings: ['run', 'csv'], numbers: ['seed', 'budget'] };
const flags = {
  start: common, auto: common, baseline: common,
  benchmark: { strings: ['csv', 'dir', 'seeds'], numbers: ['budget'], repeated: ['manual'] },
  status: { strings: ['run'], numbers: [] },
  verify: { strings: ['run', 'csv'], numbers: [] },
  choose: { strings: ['run', 'candidate', 'reason'], numbers: ['round', 'probability'] },
  reveal: { strings: ['run', 'csv'], numbers: ['round'] },
};

function main([command, ...args]) {
  if (!command || command === '--help' || command === 'help' || args.includes('--help')) return console.log(help);
  if (!Object.hasOwn(flags, command)) throw new Error('未知回放命令 ' + command);
  const spec = flags[command];
  const { values, positional } = parseFlags(args, { ...spec, booleans: ['json'] });
  if (positional.length) throw new Error('多余参数 ' + positional[0]);
  for (const key of [...spec.strings, ...spec.numbers]) {
    if (values[key] === undefined || (typeof values[key] === 'string' && !values[key].trim())) throw new Error('缺少 --' + key);
  }
  if (command === 'benchmark') {
    const tokens = values.seeds.split(',').map(token => token.trim());
    if (tokens.some(token => !/^-?\d+$/.test(token))) throw new Error('--seeds 请使用以逗号分隔的整数');
    if (values.manual?.some(path => !path.trim())) throw new Error('--manual 需要运行文件路径');
    return printJson(runReplayBenchmark({
      csvPath: values.csv, directory: values.dir, seeds: tokens.map(Number),
      budget: values.budget, manualRunPaths: values.manual,
    }));
  }
  const options = { runPath: values.run, csvPath: values.csv, seed: values.seed, budget: values.budget };
  switch (command) {
    case 'start': return printJson(startResearchReplay(options));
    case 'auto': return printJson(runAdaptiveReplay(options));
    case 'baseline': return printJson(runRandomReplay(options));
    case 'status': return printJson(getResearchReplayStatus(values.run));
    case 'verify': {
      const { source_sha256, view } = inspectReplayRun(values.run, values.csv);
      return printJson({ source_sha256, status: view.status, policy: view.policy, seed: view.seed, budget: view.budget,
        verified_conditions: view.candidates.length + view.history.length, verified_observations: view.metrics.observations });
    }
    case 'choose': return printJson(commitReplayChoice(values.run, { round: values.round,
      candidateId: values.candidate, probability: values.probability, reason: values.reason }));
    case 'reveal': return printJson(revealReplayChoice(values.run, { round: values.round, csvPath: values.csv }));
  }
}

try { main(process.argv.slice(2)); }
catch (error) { fail(error instanceof Error ? error.message : String(error)); }
