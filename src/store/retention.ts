// 缓存容量与保留策略：只清理数据目录内服务自己的 blobs/jobs/evidence/downloads，不碰其他文件。
// 进行中或结果未知的提交所关联的数据不在此处（提交记录在 SQLite 中，不随缓存清理）。
import { existsSync, readdirSync, rmSync, statSync } from "node:fs";
import path from "node:path";
import type { Store } from "./db.js";

export interface PruneResult {
  removed_blobs: number;
  removed_jobs: number;
  removed_files: number;
  freed_bytes: number;
}

function dirSize(p: string): number {
  if (!existsSync(p)) return 0;
  const st = statSync(p);
  if (st.isFile()) return st.size;
  return readdirSync(p).reduce((n, f) => n + dirSize(path.join(p, f)), 0);
}

export function prune(store: Store, opts: { retentionDays: number; maxBytes: number; all?: boolean }): PruneResult {
  const res: PruneResult = { removed_blobs: 0, removed_jobs: 0, removed_files: 0, freed_bytes: 0 };
  const cutoff = Date.now() - opts.retentionDays * 86_400_000;
  const db = store.db;
  const removeJob = (jobId: string) => {
    const p = path.join(store.dataDir, "jobs", jobId);
    res.freed_bytes += dirSize(p);
    rmSync(p, { recursive: true, force: true });
    db.prepare("DELETE FROM jobs WHERE job_id = ?").run(jobId);
    db.prepare("DELETE FROM extractions WHERE job_id = ?").run(jobId);
    res.removed_jobs++;
  };
  const removeBlob = (sha: string, p: string) => {
    if (existsSync(p)) {
      res.freed_bytes += statSync(p).size;
      rmSync(p, { force: true });
    }
    db.prepare("DELETE FROM blobs WHERE sha256 = ?").run(sha);
    db.prepare("UPDATE attachment_sources SET sha256 = NULL WHERE sha256 = ?").run(sha);
    res.removed_blobs++;
  };

  // 1) 超过保留期（或 all）
  const oldJobs = db.prepare(opts.all ? "SELECT job_id FROM jobs" : "SELECT j.job_id FROM jobs j LEFT JOIN extractions e ON e.job_id = j.job_id WHERE COALESCE(e.last_used_at, j.created_at) < ?").all(...(opts.all ? [] : [cutoff])) as { job_id: string }[];
  for (const j of oldJobs) removeJob(j.job_id);
  const oldBlobs = db.prepare(opts.all ? "SELECT sha256, path FROM blobs" : "SELECT sha256, path FROM blobs WHERE last_used_at < ?").all(...(opts.all ? [] : [cutoff])) as { sha256: string; path: string }[];
  for (const b of oldBlobs) removeBlob(b.sha256, b.path);

  // 2) 超出容量：按最近使用时间从旧到新清理原文件及其提取
  let total = dirSize(path.join(store.dataDir, "blobs")) + dirSize(path.join(store.dataDir, "jobs"));
  if (total > opts.maxBytes) {
    const lru = db.prepare("SELECT sha256, path, size FROM blobs ORDER BY last_used_at ASC").all() as { sha256: string; path: string; size: number }[];
    for (const b of lru) {
      if (total <= opts.maxBytes) break;
      for (const j of db.prepare("SELECT job_id FROM jobs WHERE sha256 = ?").all(b.sha256) as { job_id: string }[]) {
        const before = res.freed_bytes;
        removeJob(j.job_id);
        total -= res.freed_bytes - before;
      }
      removeBlob(b.sha256, b.path);
      total -= b.size;
    }
  }

  // 3) 证据图与未完成下载：按文件时间清理
  for (const sub of ["evidence", "downloads"]) {
    const d = path.join(store.dataDir, sub);
    if (!existsSync(d)) continue;
    for (const f of readdirSync(d)) {
      const p = path.join(d, f);
      const st = statSync(p);
      if (opts.all || st.mtimeMs < cutoff || (sub === "downloads" && st.mtimeMs < Date.now() - 3_600_000)) {
        res.freed_bytes += st.size;
        rmSync(p, { force: true });
        res.removed_files++;
      }
    }
  }
  return res;
}
