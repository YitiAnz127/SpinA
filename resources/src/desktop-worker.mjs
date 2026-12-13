import { createInterface } from 'node:readline';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createDesktopTools } from './desktop-tools.mjs';
import { createDesktopConnections } from './desktop-connections.mjs';

// Private stdio channel from the native window. This process has no network listener.
// SpinA.dll launches from resources/. Resolve relative to this script, not a shortcut's cwd.
const projectRoot = fileURLToPath(new URL('../../', import.meta.url));
const stateDir = resolve(process.argv[2]);
process.chdir(projectRoot);
try { process.loadEnvFile(resolve(projectRoot, '.env')); }
catch (error) { if (error.code !== 'ENOENT') throw error; }
const { createDesktopResearch } = await import('./desktop-research.mjs');
const { createDesktopJobs } = await import('./desktop-jobs.mjs');
const jobs = await createDesktopJobs({ projectRoot, stateDir, nodePath: process.execPath });
const tools = createDesktopTools({ projectRoot });
const connections = createDesktopConnections({stateDir});
const research = await createDesktopResearch({
  projectRoot, executeKnowledge: tools.execute, resolveConnection:connections.resolveConnection,
  readAttachment: (options, signal) => jobs.readAttachment(options, signal),
});
const options = { projectRoot, stateDir, nodePath: process.execPath, getAttachments: jobs.list };
let workflows, pi;
async function query({path, params}) {
  // The host forwards query(path, params) as structured JSON on its private pipe.
  if (path === '/api/models') return connections.run(params);
  if (path === '/api/model-chat') {
    if (!params?.message?.requestId || !params.id || !params.version || !params.model) throw Error('请重新选择对话模型。');
    return research.chat(params.message, {connectionRef:{id:params.id,version:params.version,model:params.model}});
  }
  if (path === '/api/model-cancel') return research.cancelChat(params.requestId);
  if (path === '/api/workflows') {
    workflows ??= import('./desktop-workflows.mjs').then(m => m.createDesktopWorkflows(options));
    return (await workflows).run(params);
  }
  if (path === '/api/tools') return tools.run(params);
  if (path === '/api/pi') {
    pi ??= import('./desktop-pi.mjs').then(m => m.createDesktopPi(options));
    return (await pi).run(params);
  }
  return research.query(path, new URLSearchParams(params));
}

async function dispatch(method, args) {
  switch (method) {
    case 'query': return query(args);
    case 'chat': return research.chat(args.message, args.credentials);
    case 'cancelChat': return research.cancelChat(args.requestId);
    case 'cancelChatGptRequests': return research.cancelChatGptRequests();
    case 'jobs': return jobs.list();
    case 'importFiles': return jobs.importFiles(args.paths);
    case 'removeJob': return jobs.remove(args);
    case 'runJob': return jobs.run(args);
    case 'research': return jobs.research(args);
    default: throw new Error('不支持的桌面操作。');
  }
}

async function respond(line) {
  let id;
  try {
    const request = JSON.parse(line);
    id = request.id;
    const value = await dispatch(request.method, request.args);
    process.stdout.write(JSON.stringify({ id, ok: true, value: value ?? null }) + '\n');
  } catch (error) {
    process.stdout.write(JSON.stringify({ id, ok: false, status: error.status ?? 500, error: error.message }) + '\n');
  }
}

const input = createInterface({ input: process.stdin, crlfDelay: Infinity });
input.on('line', line => { void respond(line); });
input.once('close', async () => {
  research.close();
  await Promise.allSettled([jobs.close(), workflows?.then(w => w.close()), tools.close(), connections.close(), pi?.then(p => p.close())]);
});
