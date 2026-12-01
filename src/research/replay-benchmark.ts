import { createHash, randomUUID } from 'node:crypto';
import { existsSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { inspectReplayRun, inspectReplaySource, runAdaptiveReplay, runRandomReplay } from './replay.ts';

interface BenchmarkOptions {
  csvPath: string;
  directory: string;
  seeds: number[];
  budget: number;
  manualRunPaths?: string[];
}
type View = ReturnType<typeof inspectReplayRun>['view'];
type Trajectory = ReturnType<typeof trajectory>;
type Pair = { seed: number; left: Trajectory; right: Trajectory };

function trajectory(view: View, runPath: string) {
  if (view.status !== 'complete' || view.history.length !== view.budget ||
      view.history.some((r, i) => r.round !== i + 1 || r.outcome === null))
    throw new Error('只可比较用完整预算逐轮揭示的已完成运行：' + runPath);
  let hits = 0;
  const cumulative = view.history.map(r => (hits += Number(r.outcome!.single_phase)));
  return {
    policy: view.policy, run_path: resolve(runPath), cumulative_hits: cumulative,
    hits, first_hit_round: view.metrics.first_hit_round, brier_score: view.metrics.brier_score,
  };
}

function compare(pairs: Pair[], budget: number) {
  const per_seed = pairs.map(({ seed, left, right }) => ({
    seed, hits_difference: left.hits - right.hits,
    cumulative_hits_difference: left.cumulative_hits.map((hits, i) => hits - right.cumulative_hits[i]),
  }));
  const mean = (numbers: number[]) => numbers.reduce((sum, n) => sum + n, 0) / numbers.length;
  return {
    paired_seeds: pairs.map(pair => pair.seed), per_seed,
    wins: per_seed.filter(p => p.hits_difference > 0).length, ties: per_seed.filter(p => p.hits_difference === 0).length,
    losses: per_seed.filter(p => p.hits_difference < 0).length,
    mean_hits_difference: mean(per_seed.map(p => p.hits_difference)),
    mean_curve: Array.from({ length: budget }, (_, i) => ({
      round: i + 1, left_mean_hits: mean(pairs.map(p => p.left.cumulative_hits[i])),
      right_mean_hits: mean(pairs.map(p => p.right.cumulative_hits[i])),
    })),
  };
}

export function runReplayBenchmark(options: BenchmarkOptions) {
  const started = performance.now();
  const { budget, csvPath } = options;
  if (!options.seeds.length || options.seeds.some(seed => !Number.isSafeInteger(seed)) ||
      new Set(options.seeds).size !== options.seeds.length) throw new Error('种子清单须包含互不重复的安全整数');
  const seeds = [...options.seeds].sort((a, b) => a - b);
  const directory = resolve(options.directory);
  const source = inspectReplaySource(csvPath);
  if (!Number.isSafeInteger(budget) || budget < 1 || budget > source.condition_groups)
    throw new Error('预算须为正整数，并且不能超过可选条件组数');

  const manual = new Map<number, Trajectory>();
  for (const path of options.manualRunPaths ?? []) {
    const checked = inspectReplayRun(path, csvPath), { view } = checked;
    if (checked.source_sha256 !== source.sha256 || view.policy !== 'manual' || view.budget !== budget || !seeds.includes(view.seed))
      throw new Error('外部运行必须是同一数据、指定种子、同预算的 manual 运行：' + path);
    if (manual.has(view.seed)) throw new Error('同一种子提供了多份 manual 运行：' + view.seed);
    manual.set(view.seed, trajectory(view, path));
  }

  let existingObservations = 0;
  function builtin(seed: number, policy: 'random' | 'adaptive') {
    const runPath = join(directory, 'seed-' + seed, policy + '.sqlite');
    if (existsSync(runPath)) {
      const previous = inspectReplayRun(runPath, csvPath);
      if (previous.source_sha256 !== source.sha256 || previous.view.policy !== policy ||
          previous.view.seed !== seed || previous.view.budget !== budget)
        throw new Error('已有基线的策略、种子、预算或原始数据与评测不符：' + runPath);
      existingObservations += previous.view.metrics.observations;
      if (previous.view.status === 'complete') return trajectory(previous.view, runPath);
    }
    const run = policy === 'random' ? runRandomReplay : runAdaptiveReplay;
    run({ csvPath, runPath, seed, budget });
    const checked = inspectReplayRun(runPath, csvPath);
    if (checked.source_sha256 !== source.sha256) throw new Error('评测过程中原始数据发生变化');
    return trajectory(checked.view, runPath);
  }
  const trajectories = seeds.map(seed => ({ seed,
    random: builtin(seed, 'random'), adaptive: builtin(seed, 'adaptive'), manual: manual.get(seed) ?? null,
  }));
  const withManual = trajectories.filter(row => row.manual !== null);
  const baselineObservations = 2 * seeds.length * budget;
  const identity = createHash('sha256').update(JSON.stringify([1, source.sha256, budget, seeds,
    withManual.map(row => row.manual!.run_path)])).digest('hex').slice(0, 16);
  const reportPath = join(directory, 'benchmark-' + identity + '.json');
  const report = {
    schema_version: 1, report_path: reportPath, source, protocol: {
      seeds, budget_per_policy_per_seed: budget, batch_size: 1, observation_cost_per_choice: 1,
      primary_metric: '累计命中单相实测记录数；配对差值按比较名中前者减后者计算。',
      random: '固定种子的均匀随机排列，事前概率取已揭示结果的平滑频率。',
      adaptive: '五变量归一化距离与至多三个已揭示近邻，固定种子打破并列。这是数值启发式策略。',
      manual: '已完成的外部选择记录，可来自 Pi 模型或人工。运行库只记录选择、概率和结果，无法鉴别执行者。',
      replicate_rule: '同一数据版本、种子和五变量条件组固定抽取同一条历史观测。每条轨迹每组至多选择一次。',
      scope: '多个种子复用同一个材料条件表，检验这一张表上的选点表现。首次未命中记为 null。',
      brier_scope: 'Brier 分数只评价该策略实际选中的条件。策略选择的样本可能不同，跨策略分数差值不能据以判断全材料空间的概率校准。',
    },
    trajectories,
    comparisons: {
      adaptive_minus_random: compare(trajectories.map(r => ({ seed: r.seed, left: r.adaptive, right: r.random })), budget),
      manual_minus_random: withManual.length ? compare(withManual.map(r => ({ seed: r.seed, left: r.manual!, right: r.random })), budget) : null,
      manual_minus_adaptive: withManual.length ? compare(withManual.map(r => ({ seed: r.seed, left: r.manual!, right: r.adaptive })), budget) : null,
    },
    seeds_without_manual: seeds.filter(seed => !manual.has(seed)),
    resources: {
      builtin_trajectories: 2 * seeds.length, builtin_observations: baselineObservations,
      previously_saved_builtin_observations: existingObservations, imported_manual_observations: manual.size * budget,
      benchmark_model_calls: 0, benchmark_training_runs: 0, new_lab_experiments: 0,
      // Prior manual trajectories do not contain reliable provider accounting.
      imported_manual_model_calls: null, node_version: process.version, elapsed_ms: Math.round(performance.now() - started),
    },
  };
  const temp = reportPath + '.' + randomUUID() + '.tmp';
  try {
    writeFileSync(temp, JSON.stringify(report, null, 2) + '\n', { flag: 'wx' });
    renameSync(temp, reportPath);
  } finally { rmSync(temp, { force: true }); }
  return report;
}
