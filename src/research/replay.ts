import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, realpathSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { isDeepStrictEqual } from 'node:util';

export const REPLAY_FEATURES = ['metal_initial_conc', 'metal_mmol', 'K2CO3_initial_conc', 'rate', 'precipitation_order'] as const;
type Conditions = Record<typeof REPLAY_FEATURES[number], number>;
type Policy = 'manual' | 'random' | 'adaptive';
type Outcome = { single_phase: boolean; xrd: string | null; fecl3_flag: number | null };
type Candidate = { candidate_id: string; conditions: Conditions };
type MeasurementGroup = Candidate & { measurements: Outcome[] };
export type ReplayOptions = { runPath: string; csvPath: string; seed: number; budget: number };
export type ReplayChoice = { round: number; candidateId: string; probability: number; reason: string };
type Round = {
  round: number; candidate_id: string; probability: number; reason: string;
  conditions: Conditions; committed_at: string; revealed_at: string | null; outcome: Outcome | null;
};
type Config = { policy: Policy; seed: number; budget: number; source_hash: string };
const appId = 0x53505250;
const hash = (input: string | Buffer) => createHash('sha256').update(input).digest('hex');

// The author table uses quoted, comma-separated XRD descriptions.
function parseCsv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [], cell = '', quoted = false, closedQuote = false;
  const source = text.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');
  for (let i = 0; i < source.length; i++) {
    const ch = source[i];
    if (quoted) {
      if (ch !== '"') cell += ch;
      else if (source[i + 1] === '"') { cell += '"'; i++; }
      else { quoted = false; closedQuote = true; }
    } else if (ch === ',' || ch === '\n') {
      row.push(cell);
      cell = ''; closedQuote = false;
      if (ch === '\n') {
        if (row.length > 1 || row[0].trim()) rows.push(row);
        row = [];
      }
    } else if (ch === '"' && !cell.length && !closedQuote) {
      quoted = true;
    } else {
      if (closedQuote || ch === '"') throw new Error('回放 CSV 含无效引号');
      cell += ch;
    }
  }
  if (quoted) throw new Error('回放 CSV 的引号未闭合');
  if (row.length || cell || closedQuote) rows.push([...row, cell]);
  return rows;
}

function loadMeasurements(csvPath: string) {
  const bytes = readFileSync(csvPath);
  const [header, ...rows] = parseCsv(bytes.toString('utf8'));
  const columns = new Map(header?.map((key, i) => [key.trim(), i]));
  if (!header || columns.size !== header.length) throw new Error('回放 CSV 缺少表头或含重复列');
  for (const key of [...REPLAY_FEATURES, 'XRD', 'singlephase', 'FeCl3'])
    if (!columns.has(key)) throw new Error('回放 CSV 缺少字段 ' + key);
  const groups = new Map<string, MeasurementGroup>();
  for (const [index, row] of rows.entries()) {
    if (row.length !== header.length) throw new Error('回放 CSV 行宽错误，记录 ' + (index + 1));
    const get = (key: string) => row[columns.get(key)!].trim();
    const conditions = {} as Conditions;
    for (const key of REPLAY_FEATURES) {
      const raw = get(key);
      const value = Number(raw);
      if (!raw || !Number.isFinite(value) || (key === 'precipitation_order' && value !== 0 && value !== 1))
        throw new Error('回放条件无效：' + key + '，记录 ' + (index + 1));
      conditions[key] = value === 0 ? 0 : value; // SQLite stores the JSON representation, which normalizes -0.
    }
    const label = get('singlephase').toLowerCase(), xrd = get('XRD'), fe = get('FeCl3');
    if (!['true', 'false', '0', '1'].includes(label) || !['', '0', '1'].includes(fe))
      throw new Error('回放实测字段缺失或无效，记录 ' + (index + 1));
    const id = 'c_' + hash(JSON.stringify(conditions)).slice(0, 20);
    const group = groups.get(id) ?? { candidate_id: id, conditions, measurements: [] };
    group.measurements.push({ single_phase: label === 'true' || label === '1', xrd: xrd || null, fecl3_flag: fe ? Number(fe) : null });
    groups.set(id, group);
  }
  if (!groups.size) throw new Error('回放 CSV 没有实测记录');
  return { groups, digest: hash(bytes) };
}

function isReplayDatabase(db: DatabaseSync) {
  return db.prepare('PRAGMA application_id').get()?.application_id === appId &&
    db.prepare('PRAGMA user_version').get()?.user_version === 1;
}

function isUninitialized(db: DatabaseSync) {
  return db.prepare('PRAGMA application_id').get()?.application_id === 0 &&
    db.prepare('PRAGMA user_version').get()?.user_version === 0 &&
    !db.prepare('SELECT 1 FROM sqlite_schema LIMIT 1').get();
}

// Opening an existing run never creates a database or migrates another SpinA store.
function withRun<T>(path: string, write: boolean, work: (db: DatabaseSync) => T): T {
  const db = new DatabaseSync(realpathSync(path), { readOnly: !write });
  try {
    db.exec('PRAGMA busy_timeout=5000');
    if (!isReplayDatabase(db)) throw new Error('文件不是支持的 SpinA 回放运行库');
    db.exec(write ? 'BEGIN IMMEDIATE' : 'BEGIN');
    const result = work(db);
    db.exec('COMMIT');
    return result;
  } finally { db.close(); }  // Closing rolls back any incomplete transaction.
}

function config(db: DatabaseSync): Config {
  return db.prepare('SELECT policy,seed,budget,source_hash FROM replay_config').get() as unknown as Config;
}

const roundQuery = 'SELECT r.*,c.conditions FROM replay_rounds r JOIN replay_candidates c USING(candidate_id)';
function readRound(record: Record<string, unknown>): Round {
  return { round: Number(record.round), candidate_id: String(record.candidate_id),
    conditions: JSON.parse(String(record.conditions)) as Conditions,
    probability: Number(record.probability), reason: String(record.reason), committed_at: String(record.committed_at),
    revealed_at: record.revealed_at === null ? null : String(record.revealed_at),
    outcome: record.result_json === null ? null : JSON.parse(String(record.result_json)) as Outcome };
}

function status(db: DatabaseSync) {
  const { policy, seed, budget } = config(db);
  const history = db.prepare(roundQuery + ' ORDER BY round').all().map(readRound);
  const last = history.at(-1);
  const state = last && !last.outcome ? 'awaiting_reveal' : history.length >= budget ? 'complete' : 'ready';
  const candidates: Candidate[] = db.prepare(`SELECT candidate_id,conditions FROM replay_candidates
    WHERE candidate_id NOT IN (SELECT candidate_id FROM replay_rounds) ORDER BY candidate_id`).all().map(row =>
    ({ candidate_id: String(row.candidate_id), conditions: JSON.parse(String(row.conditions)) as Conditions }));
  const observed = history.filter(round => round.outcome !== null);
  const hits = observed.filter(round => round.outcome!.single_phase).length;
  const error = observed.reduce((sum, round) => sum + (round.probability - Number(round.outcome!.single_phase)) ** 2, 0);
  return { policy, seed, budget, remaining_budget: budget - history.length, status: state, next_round: state === 'complete' ? null :
    state === 'awaiting_reveal' ? last!.round : history.length + 1, candidates, history,
    metrics: { committed: history.length, observations: observed.length, single_phase_hits: hits,
      first_hit_round: observed.find(r => r.outcome!.single_phase)?.round ?? null,
      brier_score: observed.length ? error / observed.length : null },
    objective: '在给定观测预算内，选择尽可能多的 XRD 单相记录。每次选择前预测该记录的单相概率。',
    condition_definitions: { metal_initial_conc: '混合前金属前驱体总浓度（mol/L）', metal_mmol: '金属前驱体总量（mmol）',
      K2CO3_initial_conc: '混合前碳酸钾浓度（mol/L）', rate: '加料速率（mL/min）',
      precipitation_order: '0 为向金属前驱体中加入沉淀剂，1 为反向加料' },
    interpretation: '每组五项条件最多选一次。同组可能有不同的 FeCl3 前驱体标志或实测结果。每次按固定种子抽取一条历史测量，计一次预算。相标签依赖原研究的 XRD 检测限，空相描述按原表保留。' };
}

export function getResearchReplayStatus(runPath: string) { return withRun(runPath, false, status); }

/** Evaluator metadata stays outside the planner-facing view. */
export function inspectReplaySource(csvPath: string) {
  const { groups, digest } = loadMeasurements(csvPath);
  const observations = Array.from(groups.values()).reduce((count, group) => count + group.measurements.length, 0);
  return { sha256: digest, observation_rows: observations, condition_groups: groups.size };
}

function lookupMeasurement(group: MeasurementGroup, seed: number): Outcome {
  // The draw is independent of the choosing policy and all previous outcomes.
  const draw = parseInt(hash(JSON.stringify([seed, 'replicate', group.candidate_id])).slice(0, 12), 16) % group.measurements.length;
  return group.measurements[draw];
}

export function inspectReplayRun(runPath: string, verifyCsv?: string) {
  const run = withRun(runPath, false, db => {
    if (verifyCsv && db.prepare('PRAGMA foreign_key_check(replay_rounds)').get())
      throw new Error('有回合引用了缺失的候选条件');
    return { source_sha256: config(db).source_hash, view: status(db) };
  });
  if (verifyCsv) {
    const data = loadMeasurements(verifyCsv);
    if (run.source_sha256 !== data.digest) throw new Error('运行与原始数据 SHA-256 不匹配');
    const { candidates, history, seed, budget, policy } = run.view;
    if (!Number.isSafeInteger(seed) || !Number.isSafeInteger(budget) || budget < 1 || budget > data.groups.size ||
        history.length > budget || !['manual', 'random', 'adaptive'].includes(policy))
      throw new Error('回放策略、种子或预算无效');
    const pool = [...candidates, ...history];
    if (pool.length !== data.groups.size || pool.some(candidate =>
      !isDeepStrictEqual(data.groups.get(candidate.candidate_id)?.conditions, candidate.conditions)))
      throw new Error('候选条件与原始数据不符');
    for (const [index, round] of history.entries()) {
      if (round.round !== index + 1 || !Number.isFinite(round.probability) || round.probability < 0 || round.probability > 1 ||
          !round.reason.trim() || (round.revealed_at === null) !== (round.outcome === null) ||
          (round.outcome === null && index + 1 !== history.length))
        throw new Error('回合顺序、预测或揭示状态无效');
      if (round.outcome === null) continue;
      const expected = lookupMeasurement(data.groups.get(round.candidate_id)!, seed);
      if (!isDeepStrictEqual(round.outcome, expected))
        throw new Error('已揭示测量与原文件及冻结种子的查表结果不符');
    }
  }
  return run;
}

function initialize(options: ReplayOptions, policy: Policy) {
  const { budget, seed } = options;
  if (!Number.isSafeInteger(seed) || !Number.isSafeInteger(budget) || budget < 1) throw new Error('预算须为正整数，种子须为安全整数');
  const dataset = loadMeasurements(options.csvPath);
  if (budget > dataset.groups.size) throw new Error('预算超过可独立选择的条件组数');
  const runPath = resolve(options.runPath);
  let initializeSchema = true;
  if (existsSync(runPath)) {
    const existing = new DatabaseSync(runPath, { readOnly: true });
    try {
      existing.exec('PRAGMA busy_timeout=5000; BEGIN');
      initializeSchema = !isReplayDatabase(existing);
      if (initializeSchema && !isUninitialized(existing)) throw new Error('已有文件不是空数据库或支持的 SpinA 回放库');
    } finally { existing.close(); }
  }
  if (initializeSchema) {
    mkdirSync(dirname(runPath), { recursive: true });
    const db = new DatabaseSync(runPath);
    try {
      // SQLite initializes the signature, configuration and complete candidate pool atomically.
      // Its write lock serializes concurrent starters and works on filesystems without hard links.
      db.exec('PRAGMA busy_timeout=5000; BEGIN IMMEDIATE');
      if (!isReplayDatabase(db)) {
        if (!isUninitialized(db)) throw new Error('已有文件不是空数据库或支持的 SpinA 回放库');
        db.exec(`PRAGMA application_id=${appId};
          PRAGMA user_version=1;
          CREATE TABLE replay_config(policy TEXT,seed INTEGER,budget INTEGER,source_hash TEXT);
          CREATE TABLE replay_candidates(candidate_id TEXT PRIMARY KEY,conditions TEXT NOT NULL);
          CREATE TABLE replay_rounds(round INTEGER PRIMARY KEY,candidate_id TEXT UNIQUE NOT NULL REFERENCES replay_candidates,
            probability REAL NOT NULL,reason TEXT NOT NULL,committed_at TEXT NOT NULL,revealed_at TEXT,result_json TEXT);`);
        db.prepare('INSERT INTO replay_config VALUES(?,?,?,?)').run(policy, seed, budget, dataset.digest);
        const insert = db.prepare('INSERT INTO replay_candidates VALUES (?,?)');
        for (const group of dataset.groups.values()) insert.run(group.candidate_id, JSON.stringify(group.conditions));
      }
      db.exec('COMMIT');
    } finally { db.close(); }
  }
  return withRun(runPath, false, db => {
    const current = config(db);
    if (current.policy !== policy || current.seed !== seed || current.budget !== budget || current.source_hash !== dataset.digest)
      throw new Error('该运行已冻结策略、种子、预算和原始数据，请使用相同配置或新路径');
    return status(db);
  });
}

export function startResearchReplay(options: ReplayOptions) { return initialize(options, 'manual'); }

function commit(runPath: string, choice: ReplayChoice, policy: Policy) {
  if (!Number.isSafeInteger(choice.round) || choice.round < 1 || !Number.isFinite(choice.probability) ||
      choice.probability < 0 || choice.probability > 1 || !choice.reason.trim())
    throw new Error('每轮须提交轮次、0 至 1 之间的单相预测概率和选择依据');
  return withRun(runPath, true, db => {
    const { budget, policy: configured } = config(db);
    if (policy !== configured) throw new Error('选择策略与运行配置不符');
    const existing = db.prepare(roundQuery + ' WHERE round=?').get(choice.round);
    if (existing) {
      const previous = readRound(existing);
      if (previous.candidate_id !== choice.candidateId || previous.probability !== choice.probability || previous.reason !== choice.reason)
        throw new Error('本轮选择和预测已冻结');
      return { ...previous, revealed_at: null, outcome: null };
    }
    const previous = db.prepare('SELECT round,result_json FROM replay_rounds ORDER BY round DESC LIMIT 1').get();
    if (choice.round > budget || choice.round !== Number(previous?.round ?? 0) + 1 || previous?.result_json === null)
      throw new Error('轮次超过预算、顺序不符或上轮仍待揭示');
    const selected = db.prepare(`SELECT conditions FROM replay_candidates WHERE candidate_id=?
        AND candidate_id NOT IN (SELECT candidate_id FROM replay_rounds)`).get(choice.candidateId);
    if (!selected) throw new Error('所选条件不存在或已被选用');
    const time = new Date().toISOString();
    db.prepare('INSERT INTO replay_rounds VALUES(?,?,?,?,?,NULL,NULL)').run(choice.round, choice.candidateId, choice.probability, choice.reason, time);
    return { round: choice.round, candidate_id: choice.candidateId, conditions: JSON.parse(String(selected.conditions)) as Conditions,
      probability: choice.probability, reason: choice.reason,
      committed_at: time, revealed_at: null, outcome: null };
  });
}

export function commitReplayChoice(runPath: string, choice: ReplayChoice) { return commit(runPath, choice, 'manual'); }

export function revealReplayChoice(runPath: string, options: { round: number; csvPath: string }): Round {
  if (!Number.isSafeInteger(options.round) || options.round < 1) throw new Error('轮次须为正整数');
  const dataset = loadMeasurements(options.csvPath);
  return withRun(runPath, true, db => {
    const { source_hash, seed } = config(db);
    if (dataset.digest !== source_hash) throw new Error('原始 CSV 与冻结的数据版本不符');
    const row = db.prepare(roundQuery + ' WHERE round=?').get(options.round);
    if (!row) throw new Error('请先提交并冻结本轮选择与预测');
    const selected = readRound(row);
    if (selected.outcome) return selected;
    const group = dataset.groups.get(selected.candidate_id)!;
    const outcome = lookupMeasurement(group, seed), time = new Date().toISOString();
    db.prepare('UPDATE replay_rounds SET revealed_at=?,result_json=? WHERE round=?').run(time, JSON.stringify(outcome), selected.round);
    return { ...selected, revealed_at: time, outcome };
  });
}

// Use only the public view; the selected policy never receives the CSV or unrevealed outcomes.
function chooseFromHistory(state: ReturnType<typeof status>, policy: 'random' | 'adaptive'): ReplayChoice {
  const { candidates, history, seed } = state;
  const ranked = candidates.map(candidate => ({ candidate, rank: hash(JSON.stringify([seed, 'selection', candidate.candidate_id])) }))
    .sort((a, b) => a.rank.localeCompare(b.rank));
  const round = state.next_round!;
  const successes = state.metrics.single_phase_hits;
  if (!history.length || policy === 'random') return { round, candidateId: ranked[0].candidate.candidate_id,
    probability: (successes + 1) / (history.length + 2), reason: '按固定种子均匀排列候选；概率取已揭示结果的平滑频率。' };

  const points = [...candidates, ...history].map(entry => entry.conditions);
  const ranges = REPLAY_FEATURES.map(key => {
    const values = points.map(point => point[key]);
    return Math.max(...values) - Math.min(...values) || 1;
  });
  function estimate(candidate: Candidate) {
    const neighbors = history.map(entry => {
      const distance = REPLAY_FEATURES.reduce((sum, key, index) =>
        sum + Math.abs(entry.conditions[key] - candidate.conditions[key]) / ranges[index], 0) / REPLAY_FEATURES.length;
      return { distance, positive: Number(entry.outcome!.single_phase) };
    }).sort((a, b) => a.distance - b.distance).slice(0, 3);
    let weight = 2, positive = 1;
    for (const neighbor of neighbors) {
      const proximity = 1 / (0.1 + neighbor.distance);
      positive += proximity * neighbor.positive;
      weight += proximity;
    }
    return positive / weight;
  }
  // Stable sort retains the same seed-based tie-break as the random baseline.
  const best = ranked.map(({ candidate }) => ({ candidate, probability: estimate(candidate) }))
    .sort((a, b) => b.probability - a.probability)[0];
  return { round, candidateId: best.candidate.candidate_id, probability: best.probability,
    reason: '按归一化五变量距离，用至多三个已揭示条件的单相结果估计概率，选择估计最高的条件。' };
}

function runPolicy(options: ReplayOptions, policy: 'random' | 'adaptive') {
  let view = initialize(options, policy);
  while (view.status !== 'complete') {
    if (view.status === 'ready') commit(options.runPath, chooseFromHistory(view, policy), policy);
    revealReplayChoice(options.runPath, { round: view.next_round!, csvPath: options.csvPath });
    view = getResearchReplayStatus(options.runPath);
  }
  return view;
}

export function runRandomReplay(options: ReplayOptions) { return runPolicy(options, 'random'); }
export function runAdaptiveReplay(options: ReplayOptions) { return runPolicy(options, 'adaptive'); }
