// 记忆存储：入库幂等、替代关系、有效期、中文全文检索（含两字短词）、到期计算。
import { mkdtempSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { App } from "../../src/app.js";
import { defaultConfig } from "../../src/core/config.js";
import { EMPTY_ARCHIVE, type Archive } from "../../src/agent/reviewer.js";
import { Memory, chunkText, today } from "../../src/memory/store.js";

const config = defaultConfig();
config.data_dir = mkdtempSync(path.join(os.tmpdir(), "oa-mem-"));
const app = new App({ config });
afterAll(() => app.close());

const policy = (over: Partial<NonNullable<Archive["policy"]>> = {}): Archive => ({
  ...EMPTY_ARCHIVE,
  handling: ["policy"],
  domains: ["物业管理"],
  policy: { doc_no: "测发〔2025〕1号", issuer: "测试市", issued_date: "2025-01-01", effective_date: null, expiry_date: null, validity_quote: null, supersedes: [], points: [{ text: "物业费实行指导价", source: "正文", location: "p1" }], ...over },
});

function addChunks(docId: string, text: string) {
  const ins = app.store.db.prepare("INSERT INTO kb_chunks(doc_id, source, location, text) VALUES (?, '正文', 'p1', ?)");
  for (const c of chunkText(text)) ins.run(docId, c);
}

describe("记忆存储", () => {
  it("入库幂等；事项只插一次且保留进展；替代关系；有效期；检索", () => {
    const m = app.memory;
    const a1 = { ...policy(), tasks: [{ item: "报送台账", units: ["房管所"], direction: "down" as const, deadline: "2000-01-01", deadline_text: null, quote: "q", source: "s", uncertain: false }] };
    const r1 = m.commit({ card_id: "c1", request_id: "1001", title: "测试市物业服务管理办法" }, a1, "u");
    const r1b = m.commit({ card_id: "c1", request_id: "1001", title: "测试市物业服务管理办法" }, a1, "u");
    expect(r1b.doc_id).toBe(r1.doc_id);
    expect(m.listDocs({ status: "all" })).toHaveLength(1);
    const t = m.listTasks({ status: "all" });
    expect(t).toHaveLength(1);
    expect(t[0]!.due).toBe("overdue");
    m.updateTask(t[0]!.task_id, { progress: "已督促" }, "u");
    m.commit({ card_id: "c1", request_id: "1001", title: "测试市物业服务管理办法" }, a1, "u");
    expect(m.listTasks({ status: "all" })[0]!.progress).toHaveLength(1);
    addChunks(r1.doc_id!, "第三条 物业服务收费标准由市发展改革部门会同住建部门制定。\n第五条 业主大会依法选聘物业服务企业。");
    expect(m.search("收费标准")[0]!.doc_id).toBe(r1.doc_id);
    expect(m.search("业主")[0]!.doc_id).toBe(r1.doc_id); // 两字短词走 LIKE
    expect(m.search("量子计算")).toHaveLength(0);
    // 第二份替代第一份
    m.commit({ card_id: "c2", request_id: "1002", title: "测试市物业服务管理办法（修订）" }, policy({ doc_no: "测发〔2026〕9号", supersedes: ["测发〔2025〕1号"] }), "u");
    expect(m.doc(r1.doc_id!).status).toBe("superseded");
    expect(m.search("收费标准")).toHaveLength(0); // 默认只查有效
    expect(m.search("收费标准", { include_inactive: true })[0]!.status).toBe("superseded");
    // 过有效期
    const r3 = m.commit({ card_id: "c3", request_id: "1003", title: "临时办法" }, policy({ doc_no: "测发〔2020〕3号", expiry_date: "2021-12-31" }), "u");
    expect(m.doc(r3.doc_id!).status).toBe("expired");
    expect(m.doc(r3.doc_id!).expiry_date! < today()).toBe(true);
  });

  it("需核对、缺责任单位的事项挡住入库；切块不超长", () => {
    expect(Memory.problems({ ...EMPTY_ARCHIVE, tasks: [{ item: "x", units: [], direction: "up", deadline: null, deadline_text: null, quote: "", source: "", uncertain: true }] })).toHaveLength(2);
    expect(chunkText("甲".repeat(1500)).every((c) => c.length <= 600)).toBe(true);
  });

  it("searchTasks 无关键词返回近期台账；merge 合并更新标题、单位与期限", () => {
    const m = app.memory;
    const base = m.commit(
      { card_id: "c_m1", request_id: "2001", title: "老旧小区整治通知" },
      { ...EMPTY_ARCHIVE, handling: ["task"], tasks: [{ item: "摸排老旧小区消防隐患", units: ["物业科"], direction: "down", deadline: "2026-05-01", deadline_text: null, quote: "q", source: "s", uncertain: false }] },
      "u",
    );
    expect(base.tasks).toBe(1);
    const listAll = m.searchTasks("", "2002");
    expect(listAll.some((t) => t.item === "摸排老旧小区消防隐患")).toBe(true);
    const target = listAll.find((t) => t.item === "摸排老旧小区消防隐患")!;
    // 换词检索仍能通过近期台账召回（matched=false）
    const fuzzy = m.searchTasks("住宅区更新", "2002");
    expect(fuzzy.some((t) => t.task_id === target.task_id && !t.matched)).toBe(true);

    // 合并并更新标题、补充单位、延长期限
    m.commit(
      { card_id: "c_m2", request_id: "2002", title: "老旧小区消防及电梯改造补充通知" },
      {
        ...EMPTY_ARCHIVE,
        handling: ["task"],
        task_links: [
          {
            task_id: target.task_id,
            item: target.item,
            action: "merge",
            note: "纳入电梯改造排查",
            new_deadline: "2026-06-15",
            merged_item: "摸排老旧小区消防隐患并同步排查加装电梯需求",
            add_units: ["房管所", "物业科"],
          },
        ],
      },
      "u",
    );
    const updated = m.task(target.task_id);
    expect(updated.item).toBe("摸排老旧小区消防隐患并同步排查加装电梯需求");
    expect(updated.units).toEqual(["物业科", "房管所"]);
    expect(updated.deadline).toBe("2026-06-15");
    expect(updated.progress.at(-1)?.text).toContain("合并/补充《老旧小区消防及电梯改造补充通知》");
  });
});
