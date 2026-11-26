import { z } from "zod";
const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;
const optDate = z.string().regex(ISO_DATE).nullable().optional().catch(null);
const optText = (n: number) =>
  z.string().max(n).nullable().optional().catch(null);

/** 归档草稿：分类、政策要素、督办事项、会议。只是草稿，用户确认并提交成功后才入库。 */
export const ArchiveSchema = z.object({
  handling: z
    .array(z.enum(["policy", "task", "meeting", "info"]))
    .max(4)
    .catch([]),
  domains: z.array(z.string().max(20)).max(5).catch([]),
  policy: z
    .object({
      doc_no: optText(80),
      issuer: optText(80),
      issued_date: optDate,
      effective_date: optDate,
      expiry_date: optDate,
      validity_quote: optText(300),
      supersedes: z.array(z.string().max(150)).max(10).catch([]),
      points: z
        .array(
          z.object({
            text: z.string().max(300),
            source: z.string().max(200),
            location: z.string().max(100),
          }),
        )
        .max(8)
        .catch([]),
    })
    .nullable()
    .optional()
    .catch(null),
  tasks: z
    .array(
      z.object({
        item: z.string().min(1).max(300),
        units: z.array(z.string().max(40)).max(8).catch([]),
        direction: z.enum(["down", "up"]).catch("down"),
        deadline: optDate,
        deadline_text: optText(100),
        quote: z.string().max(300).catch(""),
        source: z.string().max(200).catch(""),
        uncertain: z.boolean().catch(false),
      }),
    )
    .max(10)
    .catch([]),
  meeting: z
    .object({
      date: optDate,
      time_text: optText(100),
      place: optText(150),
      requirements: optText(500),
    })
    .nullable()
    .optional()
    .catch(null),
  meetings: z
    .array(
      z.object({
        date: optDate,
        time_text: optText(100),
        place: optText(150),
        requirements: optText(500),
        quote: optText(300),
        source: optText(200),
      }),
    )
    .max(30)
    .optional(),
  task_links: z
    .array(
      z.object({
        task_id: z.string().max(40),
        item: z.string().max(300).catch(""),
        action: z.enum(["progress", "done", "merge"]).catch("progress"),
        note: z.string().max(300).catch(""),
        new_deadline: optDate,
      }),
    )
    .max(5)
    .catch([]),
  entities: z
    .array(
      z.object({
        name: z.string().min(2).max(60),
        type: z
          .enum(["project", "community", "company", "other"])
          .catch("other"),
      }),
    )
    .max(8)
    .catch([]),
  related: z
    .array(
      z.object({
        doc_id: z.string().max(80),
        title: z.string().max(200),
        relation: z
          .enum(["related", "supplements", "conflicts", "supersedes"])
          .catch("related"),
        note: z.string().max(300).catch(""),
      }),
    )
    .max(8)
    .catch([]),
});
export type Archive = z.infer<typeof ArchiveSchema>;
export const EMPTY_ARCHIVE: Archive = {
  handling: [],
  domains: [],
  policy: null,
  tasks: [],
  meeting: null,
  task_links: [],
  entities: [],
  related: [],
};

export const ARCHIVE_JSON = {
  type: "object",
  description:
    "归档草稿（分类与抽取）。日期一律 YYYY-MM-DD；原文没有或拿不准就留 null 并写入 needs_human_check，不得臆造。",
  properties: {
    handling: {
      type: "array",
      items: { type: "string", enum: ["policy", "task", "meeting", "info"] },
      description:
        "处理方式，可多选：policy 政策/制度性文件（办法、规定、意见、标准等，需长期参照）；task 有需落实或报送的事项；meeting 会议/活动通知；info 信息通报类，阅知即可",
    },
    domains: {
      type: "array",
      items: { type: "string" },
      description: "业务领域，从给定清单中选 1~3 个",
    },
    policy: {
      type: ["object", "null"],
      description: "仅 policy 类填写",
      properties: {
        doc_no: {
          type: ["string", "null"],
          description: "发文字号，如 灵政办发〔2026〕12号",
        },
        issuer: { type: ["string", "null"] },
        issued_date: { type: ["string", "null"] },
        effective_date: { type: ["string", "null"], description: "施行日期" },
        expiry_date: {
          type: ["string", "null"],
          description: "有效期截止日期",
        },
        validity_quote: {
          type: ["string", "null"],
          description: "关于施行/有效期/废止的原文",
        },
        supersedes: {
          type: "array",
          items: { type: "string" },
          description: "本文件声明废止或替代的文件（文号或标题）",
        },
        points: {
          type: "array",
          items: {
            type: "object",
            properties: {
              text: { type: "string" },
              source: { type: "string" },
              location: { type: "string" },
            },
            required: ["text", "source", "location"],
          },
          description: "3~5 条要点，每条带出处",
        },
      },
    },
    tasks: {
      type: "array",
      description: "需要落实或报送的事项（仅与本局或分管单位相关的）",
      items: {
        type: "object",
        properties: {
          item: { type: "string", description: "事项，一句话" },
          units: {
            type: "array",
            items: { type: "string" },
            description: "责任单位（分管单位或本局）",
          },
          direction: {
            type: "string",
            enum: ["down", "up"],
            description: "down 交办分管单位落实；up 本局需向上级报送",
          },
          deadline: {
            type: ["string", "null"],
            description: "截止日期 YYYY-MM-DD；原文无明确日期为 null",
          },
          deadline_text: {
            type: ["string", "null"],
            description: "原文对期限的表述",
          },
          quote: { type: "string", description: "原文依据" },
          source: { type: "string", description: "出处，如 附件1 p2" },
          uncertain: {
            type: "boolean",
            description: "责任单位或期限拿不准时为 true",
          },
        },
        required: [
          "item",
          "units",
          "direction",
          "deadline",
          "quote",
          "source",
          "uncertain",
        ],
      },
    },
    meeting: {
      type: ["object", "null"],
      properties: {
        date: { type: ["string", "null"] },
        time_text: { type: ["string", "null"] },
        place: { type: ["string", "null"] },
        requirements: { type: ["string", "null"] },
      },
    },
    meetings: {
      type: "array",
      description: "同一材料中的多场会议，每场均须有原文依据",
      items: {
        type: "object",
        properties: {
          date: { type: ["string", "null"] },
          time_text: { type: ["string", "null"] },
          place: { type: ["string", "null"] },
          requirements: { type: ["string", "null"] },
          quote: { type: ["string", "null"] },
          source: { type: ["string", "null"] },
        },
      },
    },
    task_links: {
      type: "array",
      description:
        "用 search_tasks 查到的已有督办事项与本件的关系：本件是该事项的办理回复/报送材料（progress 记进展，或 done 可办结）；本件是对该事项的催办、补充或延期通知（merge 合并，不新建事项，可给 new_deadline）。没有就空数组。被合并的事项不要再写进 tasks。",
      items: {
        type: "object",
        properties: {
          task_id: { type: "string" },
          item: { type: "string", description: "该事项内容（照抄）" },
          action: { type: "string", enum: ["progress", "done", "merge"] },
          note: {
            type: "string",
            description: "进展说明，如 “房管所已报送巡查台账”",
          },
          new_deadline: {
            type: ["string", "null"],
            description: "延期后的截止日期 YYYY-MM-DD，没有为 null",
          },
        },
        required: ["task_id", "item", "action", "note", "new_deadline"],
      },
    },
    entities: {
      type: "array",
      description:
        "本件涉及的具体项目、小区、企业（专有名称，不要泛称），用于串联线索",
      items: {
        type: "object",
        properties: {
          name: { type: "string" },
          type: {
            type: "string",
            enum: ["project", "community", "company", "other"],
          },
        },
        required: ["name", "type"],
      },
    },
    related: {
      type: "array",
      description: "用 search_knowledge 查到的相关旧文件（没有就空数组）",
      items: {
        type: "object",
        properties: {
          doc_id: { type: "string" },
          title: { type: "string" },
          relation: {
            type: "string",
            enum: ["related", "supplements", "conflicts", "supersedes"],
          },
          note: { type: "string" },
        },
        required: ["doc_id", "title", "relation", "note"],
      },
    },
  },
  required: ["handling", "domains", "tasks"],
};
