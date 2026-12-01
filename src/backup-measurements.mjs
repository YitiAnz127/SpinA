import { createHash } from 'node:crypto';
import { constants, createReadStream } from 'node:fs';
import { copyFile, lstat, mkdir, realpath, stat } from 'node:fs/promises';
import { basename, extname, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { ResearchStore } from './research/store.ts';

const digestPattern = /^[a-f0-9]{64}$/;
const archiveName = (digest, suffix) => 'measurements/' + digest + suffix;
const suffixOf = source => /^\.[a-z0-9]{1,12}$/i.test(extname(source)) ? extname(source).toLowerCase() : '.bin';
export const restoredMeasurementPath = (project, file) => join(project, 'data/research', file.path);

export async function digestOf(path) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest('hex');
}

export async function measurementReferences(database) {
  const store = await ResearchStore.openFile(database, true);
  try {
    const refs = [];
    for (const { id } of store.listInvestigations()) {
      const state = store.getInvestigation(id);
      for (const [index, measurement] of (state.measurements ?? []).entries()) {
        if (!measurement.result) continue;
        const { provenance, input, sha256 } = measurement.result;
        if (provenance !== 'operator_reported' || !digestPattern.test(sha256) || !input?.raw_file?.trim())
          throw new Error('课题实测记录缺少有效原件绑定：' + id + '/' + measurement.id);
        refs.push({ id, index, measurement_id: measurement.id, sha256, raw_file: input.raw_file });
      }
    }
    return refs;
  } finally { store.close(); }
}

function isPrivateConfiguration(path) {
  const segments = path.toLowerCase().split(/[\\/]/);
  return segments.some(s => /^(?:\.env(?:\..*)?|\.git|\.aws|\.ssh|\.codex|node_modules)$/.test(s)) ||
    /(?:^|\/)\.runtime\/(?:sessions\/|model-store\.json$)/.test(segments.join('/'));
}

export async function captureMeasurements(database, project, output) {
  const refs = await measurementReferences(database);
  const byHash = new Map();
  for (const ref of refs) {
    const sources = byHash.get(ref.sha256) ?? new Set();
    sources.add(resolve(project, ref.raw_file));
    byHash.set(ref.sha256, sources);
  }
  const files = [];
  if (refs.length) await mkdir(join(output, 'measurements'));
  for (const [sha256, sources] of byHash) {
    let source;
    // Different measurements can cite identical bytes. One verified original restores all such references.
    for (const candidate of sources) {
      try {
        if (isPrivateConfiguration(candidate) || !(await lstat(candidate)).isFile()) continue;
        const canonical = await realpath(candidate);
        if (!isPrivateConfiguration(canonical) && await digestOf(canonical) === sha256) { source = canonical; break; }
      } catch (error) {
        if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR') throw error;
      }
    }
    if (!source) {
      const ref = refs.find(r => r.sha256 === sha256);
      throw new Error(`课题 ${ref.id}/${ref.measurement_id} 缺少与登记摘要一致、可打包的实测原件（SHA-256 ${sha256}）`);
    }
    const path = archiveName(sha256, suffixOf(source)), dest = join(output, path);
    await copyFile(source, dest, constants.COPYFILE_EXCL);
    if (await digestOf(dest) !== sha256) throw new Error('复制过程中实测原件已改变：' + sha256);
    files.push({ path, sha256, bytes: (await stat(dest)).size });
  }
  return { reference_count: refs.length, files: files.sort((a, b) => a.path.localeCompare(b.path)) };
}

export async function checkMeasurements(archive, inventory, refs, assertPath) {
  if (!inventory || !Array.isArray(inventory.files)) return ['缺少实测原件清单'];
  const expected = new Set(refs.map(r => r.sha256)), seen = new Set(), problems = [];
  if (inventory.reference_count !== refs.length) problems.push('实测原件引用数与研究库不符');
  for (const file of inventory.files) {
    if (!file || !digestPattern.test(file.sha256) || typeof file.path !== 'string' ||
        file.path !== archiveName(file.sha256, suffixOf(file.path)) || !Number.isSafeInteger(file.bytes) || file.bytes < 1)
      throw new Error('实测原件清单路径或元数据无效');
    if (seen.has(file.sha256) || !expected.has(file.sha256)) problems.push('实测原件未被研究库唯一引用：' + file.sha256);
    seen.add(file.sha256);
    const path = join(archive, file.path);
    await assertPath(path, '实测原件');
    try {
      const info = await lstat(path);
      if (!info.isFile() || info.size !== file.bytes || await digestOf(path) !== file.sha256)
        problems.push('实测原件大小或摘要不符：' + file.path);
    } catch (error) { if (error.code === 'ENOENT') problems.push('实测原件缺失：' + file.path); else throw error; }
  }
  for (const digest of expected) if (!seen.has(digest)) problems.push('清单遗漏已登记的实测原件：' + digest);
  return problems;
}

/** Change only storage locations in the restored copy. The source snapshot, scientific values and revision stay intact. */
export async function relocateMeasurements(database, finalProject, files) {
  if (!files.length) return;
  const refs = await measurementReferences(database);
  const byHash = new Map(files.map(file => [file.sha256, restoredMeasurementPath(finalProject, file)]));
  const db = new DatabaseSync(database);
  try {
    db.exec('BEGIN IMMEDIATE');
    const update = db.prepare("UPDATE investigations SET state_json=json_set(state_json, ?, ?) WHERE id=? AND json_extract(state_json, ?) = ?");
    for (const ref of refs) {
      const parent = '$.measurements[' + ref.index + '].result';
      const target = byHash.get(ref.sha256);
      if (!target || update.run(parent + '.input.raw_file', target, ref.id, parent + '.sha256', ref.sha256).changes !== 1)
        throw new Error('恢复研究课题时无法重绑定实测原件：' + ref.id + '/' + ref.measurement_id);
    }
    db.exec('COMMIT');
  } finally { db.close(); }
}

export async function checkRestoredMeasurements(database, stage, finalProject, files) {
  const refs = await measurementReferences(database);
  const byHash = new Map(files.map(file => [file.sha256, file]));
  const problems = [];
  for (const ref of refs) {
    const file = byHash.get(ref.sha256);
    if (!file || ref.raw_file !== restoredMeasurementPath(finalProject, file))
      problems.push('恢复后的实测原件引用未指向目标目录：' + ref.id + '/' + ref.measurement_id);
  }
  for (const file of files) {
    const actual = restoredMeasurementPath(stage, file);
    if (await digestOf(actual) !== file.sha256) problems.push('恢复后的实测原件摘要不符：' + basename(file.path));
  }
  return problems;
}
