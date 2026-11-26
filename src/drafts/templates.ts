export const TEMPLATES = {
  notice: {
    version: 1,
    title: "工作通知",
    sections: ["主送单位", "工作要求", "责任分工", "完成时限", "落款"],
  },
  request: {
    version: 1,
    title: "请示",
    sections: ["主送机关", "背景与依据", "请示事项", "落款"],
  },
  minutes: {
    version: 1,
    title: "会议纪要",
    sections: ["会议时间与地点", "参会情况", "讨论事项", "议定事项与责任分工"],
  },
} as const;
