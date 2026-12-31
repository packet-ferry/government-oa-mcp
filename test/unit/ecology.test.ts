// 泛微接口解析：结构来自现场只读探查。
import { describe, expect, it } from "vitest";
import { attachments, docBasicInfoLinks, formRequestId, htmlToText, listRows, menuNames, opinions, parseBadge, textFields } from "../../src/oa/ecology.js";

describe("ecology 解析", () => {
  it("门户“99+”只是下限，不当作准确总数", () => {
    expect(parseBadge("99+")).toEqual({ exact: null, text: "99+" });
    expect(parseBadge("35")).toEqual({ exact: 35, text: "35" });
    expect(parseBadge(null)).toEqual({ exact: null, text: null });
  });

  it("中文引号等命名/数字实体完整解码（现场：“回头看”存为 &ldquo;回头看&rdquo;）", () => {
    expect(htmlToText("<p>开展&ldquo;回头看&rdquo;核查&mdash;&mdash;于&#8220;10月&#x201D;前&hellip;</p>")).toBe("开展\u201C回头看\u201D核查\u2014\u2014于\u201C10月\u201D前\u2026");
    expect(htmlToText("&unknown; &amp;lt;")).toBe("&unknown; &lt;");
  });

  it("意见 HTML 转文字，保留换行与实体", () => {
    expect(htmlToText("<p>同意。<br>请物业服务中心&nbsp;办理&amp;反馈</p>")).toBe("同意。\n请物业服务中心 办理&反馈");
  });

  it("表单：requestid、文本字段、附件（含签名链接）、菜单、意见", () => {
    const lf = {
      params: { requestid: 26456977, requestname: "标题A" },
      maindata: { field1: { value: "测政发〔2026〕1号" }, field2: { value: "3" }, field3: { value: "1,2", specialobj: { filedatas: [{ imagefileid: "119278805", fileid: "1", filename: "a.pdf", loadlink: "/weaver/weaver.file.FileDownload?fileid=119278805&authStr=x" }] } } },
      tableInfo: { main: { fieldinfomap: { "1": { fieldlabel: "来文字号", htmltype: 1 }, "2": { fieldlabel: "来文单位", htmltype: 3 }, "3": { fieldlabel: "来文文件", htmltype: 6 } } } },
    };
    expect(formRequestId(lf)).toBe("26456977");
    expect(formRequestId({})).toBeNull();
    expect(Object.keys(textFields(lf))).toEqual(["来文字号"]); // 浏览框值是 ID，不当文字
    const a = attachments(lf);
    expect(a[0]).toMatchObject({ source_id: "file:119278805", name: "a.pdf", field_label: "来文文件" });
    expect(a[0]!.download_link).toContain("authStr");
    expect(menuNames({ rightMenus: [{ menuName: "批 准" }, { menuName: "退回" }] })).toEqual(["批准", "退回"]);
    expect(opinions([{ logid: "9", displayid: "1001", displayname: "张三", log_operatedate: "2026-10-14", log_operatetime: "08:59:22", log_remarkHtml: "<p>已阅。</p>" }])[0]).toMatchObject({ user_id: "1001", at: "2026-10-14 08:59:22", text: "已阅。" });
  });

  it("待办列表行：标题去 HTML，非法 request ID 丢弃", () => {
    const rows = listRows([{ requestid: "26456977", requestnamespan: "<a>关于<b>X</b>的通知</a>", receivedate: "2026-10-13", createrspan: "<a>李四</a>", currentnodeidspan: "批示" }, { requestid: "abc" }]);
    expect(rows).toEqual([{ request_id: "26456977", title: "关于X的通知", received_at: "2026-10-13", sender: "李四", current_node: "批示" }]);
  });

  it("正文文档浏览框（htmltype=3, detailtype=9/37）解析为 doc:<id> 并补全后缀", () => {
    const lf = {
      params: { requestid: 27502484 },
      maindata: {
        field77311: {
          value: "100925461",
          specialobj: [{ id: "100925461", name: "关于做好述责述廉工作的通知", suff: ".ofd" }],
        },
        field77321: { value: "100925462" },
        field77312: { value: "", specialobj: { filedatas: [] } },
      },
      tableInfo: {
        main: {
          fieldinfomap: {
            "77311": { fieldlabel: "正文", htmltype: 3, detailtype: 37 },
            "77321": { fieldlabel: "正文字段", htmltype: 3, detailtype: 9 },
            "77312": { fieldlabel: "附件", htmltype: 6, detailtype: 1 },
          },
        },
      },
    };
    const list = attachments(lf);
    expect(list).toHaveLength(2);
    expect(list[0]).toMatchObject({
      source_id: "doc:100925461",
      name: "关于做好述责述廉工作的通知.ofd",
      field_label: "正文",
      download_link: null,
      view_link: "/spa/document/index.jsp?id=100925461&isrequest=1&requestid=27502484",
    });
    expect(list[1]).toMatchObject({
      source_id: "doc:100925462",
      name: "正文字段-100925462",
      field_label: "正文字段",
    });
  });

  it("docBasicInfoLinks 从 rightMenus.BTN_DOWNLOAD 与 mainimagefile 解析下载与查看链接", () => {
    const fromMenu = docBasicInfoLinks(
      { rightMenus: [{ type: "BTN_DOWNLOAD", menuName: "下载正文", params: "download=1&fileid=123670524" }] },
      "27502484",
    );
    expect(fromMenu).toEqual({
      fileId: "123670524",
      downloadLink: "/weaver/weaver.file.FileDownload?download=1&fileid=123670524&requestid=27502484",
      viewLink: "/spa/document/index2file.jsp?imagefileId=123670524&requestid=27502484",
    });
    const fromMain = docBasicInfoLinks({ mainimagefile: "998877" }, "27502484");
    expect(fromMain.fileId).toBe("998877");
    expect(fromMain.downloadLink).toContain("fileid=998877");
    expect(docBasicInfoLinks({}, "27502484")).toEqual({ downloadLink: null, viewLink: null, fileId: null });
  });
});
