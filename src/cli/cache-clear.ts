// 清理技术缓存：npm run cache:clear [-- --all]
// 只删除数据目录内的原文件缓存、提取结果、页图和证据图；提交记录与审计日志保留。
import { loadConfig } from "../core/config.js";
import { Store } from "../store/db.js";
import { prune } from "../store/retention.js";

const config = loadConfig();
const store = new Store(config.data_dir);
const all = process.argv.includes("--all");
const r = prune(store, { retentionDays: config.cache.retention_days, maxBytes: config.cache.max_bytes, all });
store.close();
process.stderr.write(`数据目录：${config.data_dir}\n${all ? "已清空全部技术缓存" : `已按保留期 ${config.cache.retention_days} 天 / 容量上限清理`}：原文件 ${r.removed_blobs} 个，提取任务 ${r.removed_jobs} 个，其他文件 ${r.removed_files} 个，释放 ${(r.freed_bytes / 1048576).toFixed(1)} MB\n`);
