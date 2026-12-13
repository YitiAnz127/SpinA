import { spawn } from 'node:child_process';
import { readdir } from 'node:fs/promises';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { redactor } from './desktop-redact.mjs';
import { buildLaunchOptions } from '../../src/cli.mjs';
import { SOL_POLICY } from '../../src/model-policy.ts';
import { readWorkspaceResearch } from '../../src/research/workspace-store.ts';
import { inspectReplayRun } from '../../src/research/replay.ts';
import { assertDatabaseWritePath, assertLocalPath } from '../../src/local-path.ts';

const commands = ['spina', 'distill', 'research', 'replay'];
const guardStatus = 'spina-desktop-working-only';
const work = 'data/distillation/spina.sqlite';
const model = SOL_POLICY.provider + '/' + SOL_POLICY.model;
const allowedTools = new Set([
  'sync_verified_matching', 'repair_uncertain_paper', 'resume_distillation_run', 'distill_paper',
  'read_paper_pages', 'inspect_paper_sources', 'get_distillation_result', 'get_sample_preparation',
  'get_preparation_evidence', 'search_spinel_experiments', 'search_preparation_conditions',
  'search_route_constraints', 'discover_knowledge_evidence', 'trace_knowledge_evidence',
  'read_knowledge_page', 'check_knowledge_quote', 'search_literature', 'plan_research_task',
  'resolve_material_identity', 'relate_material_entities', 'build_specimen_lineage', 'analyze_sample_series',
  'explain_claim_disagreement', 'check_evidence_continuity', 'extract_paper_observations',
  'prepare_computation_spec', 'record_research_objects', 'identify_discriminating_observations',
  'start_research_investigation', 'resume_research_investigation', 'get_research_investigation',
  'plan_research_measurement', 'revise_research_hypotheses', 'get_research_replay', 'step_research_replay',
]);

// Loaded as a second explicit Pi extension only for desktop sessions. Never rebind
// a study that was frozen against another database, even if the model asks to.
export default function desktopGuard(pi) {
  pi.on('session_start', (_event, ctx) => {
    const tools = pi.getActiveTools();
    if (tools.includes('discover_knowledge_evidence') && tools.every(name => allowedTools.has(name)))
      ctx.ui.setStatus(guardStatus, 'ready');
  });
  pi.on('tool_call', async ({ toolName, input }, ctx) => {
    if (!allowedTools.has(toolName)) return { block: true, reason: '桌面研究会话只允许 SpinA 领域工具。' };
    const blocked = { block: true, reason: '此会话只使用项目工作库，无法操作其他库的课题。' };
    if (input.database !== undefined && input.database !== 'working') return blocked;
    if (toolName === 'prepare_computation_spec' && input.structures?.some(item =>
      !/(?:^|[/\\])(?:POSCAR|CONTCAR)$|\.(?:cif|poscar|vasp)$/i.test(item.path)))
      return { block: true, reason: '请提供项目内的 CIF 或 POSCAR 结构文件。' };
    if (input.id && ['resume_research_investigation', 'get_research_investigation',
      'plan_research_measurement', 'revise_research_hypotheses'].includes(toolName)) {
      const store = await readWorkspaceResearch(ctx.cwd);
      try {
        if (!store) return { block: true, reason: '研究库里没有该课题。' };
        const source = store.getInvestigation(input.id).database;
        if (source && resolve(ctx.cwd, source) !== resolve(ctx.cwd, work)) return blocked;
        if (toolName === 'resume_research_investigation') input.database = 'working';
      } finally { store?.close(); }
    }
  });
}

function promptText(value) {
  const message = typeof value === 'string' ? value.trim() : '';
  if (!message || message.length > 12000 || /[\0-\x08\x0b\x0c\x0e-\x1f]/.test(message))
    throw new Error('请输入 1 到 12,000 字符的研究问题。');
  if (/^(?:[!@]|--)/.test(message) || (message.startsWith('/') &&
      !/^\/(?:spina|replay(?: status)?|(?:distill|research)(?: (?!\s*[!@/-]).*)?)$/s.test(message))) {
    throw new Error('这里只支持研究问题、/spina、/distill、/research 和 /replay。');
  }
  return message;
}

// Bind only a project-owned manual run to its verified CSV. Never accept paths from the page.
async function replayChoice(root, id) {
  if (typeof id !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,79}$/.test(id)) throw new Error('回放名称无效。');
  const file = resolve(root, '.runtime/replay', id + '.sqlite');
  await assertDatabaseWritePath(root, file);
  const {view} = inspectReplayRun(file);
  if (view.policy !== 'manual') throw new Error('请选择逐轮手动回放。');
  for (const name of ['data/replay/K2CO3-all.csv','K2CO3-all.csv']) {
    const csv = resolve(root, name);
    await assertLocalPath(root, csv, '回放数据');
    try {
      inspectReplayRun(file, csv);
      return {file,csv,id};
    } catch { /* The other location may have the matching input. */ }
  }
  throw new Error('回放与本地历史数据校验不符。');
}

// A single temporary Pi session. Only the host supplies spawnImpl (for tests).
export function createDesktopPi({ projectRoot, nodePath = process.execPath, spawnImpl = spawn }) {
  let state = 'closed', output = '', error = '', active, deadline;
  const snapshot = () => ({ state, output, error, model });
  function append(text) { output = (output + text + '\n').slice(-65536); }
  function settle(reason = '') {
    clearTimeout(deadline);
    active.turn = null;
    error = reason;
    if (reason) append('提示 · ' + reason);
    state = 'idle';
  }
  function fail(reason) {
    if (state === 'closing' || state === 'error') return;
    clearTimeout(deadline);
    state = 'error';
    error = reason;
    active?.child.kill();
  }
  function limit(ms, reason) {
    clearTimeout(deadline);
    deadline = setTimeout(() => fail(reason), ms);
    deadline.unref();
  }
  function send(type, extra = {}) {
    const id = String(++active.serial);
    active.child.stdin.write(JSON.stringify({ id, type, ...extra }) + '\n');
    return id;
  }
  function handle(event, session) {
    if (session !== active || state === 'closing' || state === 'error') return;
    const { safe, turn } = session;
    if (event.type === 'extension_ui_request') {
      if (event.method === 'setStatus' && event.statusKey === guardStatus && event.statusText === 'ready') session.guard = true;
      if (event.method === 'notify') {
        append(safe(event.message));
        if (turn) turn.notified = true;
      }
      if (['input', 'confirm', 'select', 'editor'].includes(event.method)) {
        send('extension_ui_response', { id: event.id, cancelled: true });
        append('此操作需要交互确认，已取消。');
      }
    } else if (event.type === 'response') {
      if (state === 'starting') {
        if (event.id === session.readyId && event.command === 'get_commands') {
          if (!event.success || !session.guard || !commands.every(name =>
            event.data?.commands?.some(item => item.name === name && item.source === 'extension'))) {
            return fail('未能加载完整的 SpinA 扩展和工作库限制，请检查原项目依赖。');
          }
          session.modelId = send('get_state');
        } else if (event.id === session.modelId && event.command === 'get_state') {
          const selected = event.data?.model;
          if (!event.success || selected?.provider !== SOL_POLICY.provider || selected?.id !== SOL_POLICY.model)
            return fail('Pi 未能选择项目指定模型，请检查原版模型配置。');
          settle();
          append('SpinA 研究会话已就绪。输入 /spina 查看项目状态。');
        }
      } else if (turn && event.id === turn.id && event.command === 'prompt') {
        if (!event.success) return settle(safe(event.error) || 'Pi 未接受本次请求。');
        // /research and /distill call sendUserMessage asynchronously. Their
        // "handled" response can arrive before the nested model run starts.
        if (event.data?.disposition === 'handled' && !turn.started && (turn.local || turn.notified)) settle();
      }
    } else if (event.type === 'extension_error') {
      const message = safe(event.error) || 'SpinA 扩展执行失败。';
      if (state === 'starting') return fail(message);
      if (turn && !turn.started) settle(message);
      else append('提示 · ' + message);
    } else if (turn) {
      if (event.type === 'agent_start') {
        turn.started = true;
        if (state === 'stopping') send('abort');
      } else if (event.type === 'tool_execution_start' && allowedTools.has(event.toolName)) {
        append('调用 · ' + event.toolName);
      } else if (event.type === 'tool_execution_end' && event.isError && allowedTools.has(event.toolName)) {
        append('工具未完成 · ' + event.toolName);
      } else if (event.type === 'message_end' && event.message?.role === 'assistant') {
        const msg = event.message;
        const text = msg.content?.filter(part => part.type === 'text').map(part => part.text).join('\n');
        if (text) append('SpinA · ' + safe(text));
        turn.failure = msg.stopReason === 'error' ? safe(msg.errorMessage) || '模型请求未完成。' : '';
      } else if (event.type === 'agent_settled') {
        if (event.aborted || state === 'stopping') append('已停止本轮。');
        settle(event.aborted ? '' : turn.failure);
      }
    }
  }
  function start(replay) {
    state = 'starting';
    error = output = '';
    const args = ['--mode', 'rpc', '--offline', '--no-session', '--no-approve', '--no-themes',
      '--extension', fileURLToPath(import.meta.url)];
    const options = buildLaunchOptions(args);
    const env = options.env;
    for (const key of Object.keys(env)) {
      if (/^(NODE_OPTIONS|NODE_PATH|SPINA_DESKTOP_DATABASE|SPINA_KNOWLEDGE_PAGES)$/i.test(key)) delete env[key];
    }
    if (replay) {
      env.SPINA_REPLAY_RUN = replay.file;
      env.SPINA_REPLAY_CSV = replay.csv;
      append('已关联历史实验回放 · ' + replay.id);
    }
    const child = spawnImpl(nodePath, options.args, { cwd: projectRoot, env, windowsHide: true,
      shell: false, stdio: ['pipe', 'pipe', 'pipe'] });
    const session = active = { child, serial: 0, safe: redactor(env) };
    const disconnected = () => {
      if (active === session) fail('Pi 连接中断，请检查原项目依赖与模型配置后重新启动。');
    };
    child.on('error', disconnected);
    child.stdin.on('error', disconnected);
    child.stdout.on('error', disconnected);
    child.stderr.on('error', disconnected);
    // Diagnostics can contain provider credentials, request bodies or paths.
    child.stderr.resume();
    session.done = new Promise(done => child.once('close', () => {
      if (active === session) {
        active = undefined;
        if (state === 'closing') state = 'closed';
        else fail('Pi 已退出，请检查原项目依赖与模型配置后重新启动。');
      }
      done();
    }));
    let buffer = '';
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', chunk => {
      if (session !== active) return;
      // Split only at LF. Pi events may contain literal Unicode line separators.
      const records = chunk.split('\n');
      records[0] = buffer + records[0];
      buffer = records.pop();
      if (buffer.length > 32 * 1024 * 1024) return fail('Pi 响应过大，请缩小任务范围。');
      try {
        for (const line of records) if (line.trim()) handle(JSON.parse(line), session);
      } catch { fail('Pi 返回了无法读取的消息，请重新启动会话。'); }
    });
    limit(45000, 'Pi 启动超时，请检查原项目依赖。');
    session.readyId = send('get_commands');
  }
  async function close() {
    clearTimeout(deadline);
    const session = active;
    if (session) {
      if (state !== 'closing') {
        state = 'closing';
        if (session.turn && session.child.stdin.writable) send('abort');
        session.child.stdin.end();
      }
      const timer = setTimeout(() => session.child.kill(), 4000);
      try { await session.done; } finally { clearTimeout(timer); }
    }
    state = 'closed';
    error = output = '';
  }
  async function run(input) {
    const action = input?.action;
    const keys = { start: ['confirmed','replay'], prompt: ['message', 'confirmed'], stop: [], close: [], status: [], replays: [] };
    if (typeof action !== 'string' || !Object.hasOwn(keys, action) ||
        Object.keys(input).some(k => k !== 'action' && !keys[action].includes(k)))
      throw new Error('不支持的 Pi 操作或参数。');
    if (keys[action].includes('confirmed') && input.confirmed !== true)
      throw new Error('请先确认使用原版研究会话及其模型和工具。');
    if (action === 'replays') {
      const dir = resolve(projectRoot, '.runtime/replay');
      await assertLocalPath(projectRoot, dir, '回放目录');
      const entries = await readdir(dir, {withFileTypes:true}).catch(error => {
        if (error.code !== 'ENOENT') throw error;
        return [];
      });
      const runs = [];
      for (const entry of entries) {
        if (!entry.isFile() || !entry.name.endsWith('.sqlite')) continue;
        try { runs.push((await replayChoice(projectRoot, entry.name.slice(0,-7))).id); }
        catch { /* Ignore unrelated or incomplete runs. */ }
      }
      return {runs};
    }
    if (action === 'close') await close();
    if (action === 'start') {
      const replay = input.replay === undefined ? undefined : await replayChoice(projectRoot, input.replay);
      if (active) throw new Error('请先关闭当前研究会话。');
      try { start(replay); } catch { fail('无法启动 Pi，请检查原项目依赖与模型配置。'); }
    }
    if (action === 'prompt') {
      const message = promptText(input.message);
      if (state !== 'idle') throw new Error('请先启动会话并等待上一轮结束。');
      error = '';
      state = 'running';
      append('你 · ' + active.safe(message));
      const local = ['/spina', '/distill', '/research'].includes(message);
      active.turn = { local, id: send('prompt', { message }) };
      limit(60 * 60 * 1000, 'Pi 运行超时，会话已停止，请核对任务状态。');
    }
    if (action === 'stop') {
      if (state === 'starting') await close();
      else if (state === 'running') {
        state = 'stopping';
        send('abort');
        limit(15000, '停止超时，已关闭 Pi，请核对任务状态。');
      }
    }
    return snapshot();
  }
  return { run, close };
}
