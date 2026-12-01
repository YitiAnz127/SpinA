import { access } from 'node:fs/promises';
import { resolve } from 'node:path';
import { ResearchStore } from './store.ts';

/** Both the CLI and Pi follow the operator's selected research workspace. */
export async function openWorkspaceResearch(root: string): Promise<ResearchStore> {
  const override = process.env.SPINA_RESEARCH_DB?.trim();
  return override ? ResearchStore.openFile(resolve(root, override)) : ResearchStore.open(root);
}

export async function readWorkspaceResearch(root: string): Promise<ResearchStore | null> {
  const override = process.env.SPINA_RESEARCH_DB?.trim();
  if (!override) return ResearchStore.openExisting(root);
  const path = resolve(root, override);
  try { await access(path); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null; throw error; }
  return ResearchStore.openFile(path, true);
}
