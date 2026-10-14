// 合成脱敏夹具：OFD（多页、跨对象分字、表格线、图像页、缺页）、DOCX（段落+合并表格）、XLSX（合并单元格+公式）。
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

// ---- 最小 ZIP 写入（store 方式） ----
const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

function crc32(buf: Buffer): number {
  let c = 0xffffffff;
  for (const b of buf) c = CRC_TABLE[(c ^ b) & 0xff]! ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

export function zip(entries: Record<string, string | Buffer>): Buffer {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const [name, content] of Object.entries(entries)) {
    const data = typeof content === "string" ? Buffer.from(content, "utf8") : content;
    const nameBuf = Buffer.from(name, "utf8");
    const crc = crc32(data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6); // UTF-8 文件名
    local.writeUInt16LE(0, 8);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    locals.push(local, nameBuf, data);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x0800, 8);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(data.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt32LE(offset, 42);
    centrals.push(central, nameBuf);
    offset += 30 + nameBuf.length + data.length;
  }
  const cd = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(Object.keys(entries).length, 8);
  end.writeUInt16LE(Object.keys(entries).length, 10);
  end.writeUInt32LE(cd.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, cd, end]);
}

// ---- OFD ----
const NS = 'xmlns:ofd="http://www.ofdspec.org/2016"';

function textObj(id: number, x: number, y: number, text: string, size = 5, deltaAll?: number): string {
  const delta = deltaAll && text.length > 1 ? ` DeltaX="g ${text.length - 1} ${deltaAll}"` : "";
  return `<ofd:TextObject ID="${id}" Boundary="${x} ${y} ${size * text.length + 2} ${size + 1}" Font="1" Size="${size}"><ofd:TextCode X="0" Y="${size}"${delta}>${text}</ofd:TextCode></ofd:TextObject>`;
}

function line(id: number, x: number, y: number, w: number, h: number): string {
  const d = w > h ? `M 0 0 L ${w} 0` : `M 0 0 L 0 ${h}`;
  return `<ofd:PathObject ID="${id}" Boundary="${x} ${y} ${Math.max(w, 0.2)} ${Math.max(h, 0.2)}" LineWidth="0.2"><ofd:AbbreviatedData>${d}</ofd:AbbreviatedData></ofd:PathObject>`;
}

function page(objs: string[]): string {
  return `<?xml version="1.0" encoding="UTF-8"?><ofd:Page ${NS}><ofd:Content><ofd:Layer ID="9">${objs.join("")}</ofd:Layer></ofd:Content></ofd:Page>`;
}

export function buildOfd(opts: { pages: number; imagePage?: number; png?: Buffer; missingPage?: number; tablePage?: number; keywordPage?: number; keyword?: string }): Buffer {
  const files: Record<string, string | Buffer> = {};
  files["OFD.xml"] = `<?xml version="1.0" encoding="UTF-8"?><ofd:OFD ${NS} DocType="OFD" Version="1.1"><ofd:DocBody><ofd:DocInfo><ofd:DocID>test</ofd:DocID></ofd:DocInfo><ofd:DocRoot>Doc_0/Document.xml</ofd:DocRoot></ofd:DocBody></ofd:OFD>`;
  const pageRefs: string[] = [];
  let id = 100;
  // 故意让文件内页目录顺序与 Document.xml 定义的顺序不同（Page_1 在前），检验按文档页序组织
  for (let i = 0; i < opts.pages; i++) pageRefs.push(`<ofd:Page ID="${i + 1}" BaseLoc="Pages/Page_${i}/Content.xml"/>`);
  files["Doc_0/Document.xml"] = `<?xml version="1.0" encoding="UTF-8"?><ofd:Document ${NS}><ofd:CommonData><ofd:MaxUnitID>9999</ofd:MaxUnitID><ofd:PageArea><ofd:PhysicalBox>0 0 210 297</ofd:PhysicalBox></ofd:PageArea><ofd:PublicRes>PublicRes.xml</ofd:PublicRes></ofd:CommonData><ofd:Pages>${pageRefs.join("")}</ofd:Pages></ofd:Document>`;
  files["Doc_0/PublicRes.xml"] = `<?xml version="1.0" encoding="UTF-8"?><ofd:Res ${NS} BaseLoc="Res"><ofd:Fonts><ofd:Font ID="1" FontName="宋体"/></ofd:Fonts>${opts.png ? '<ofd:MultiMedias><ofd:MultiMedia ID="501" Type="Image"><ofd:MediaFile>scan.png</ofd:MediaFile></ofd:MultiMedia></ofd:MultiMedias>' : ""}</ofd:Res>`;
  if (opts.png) files["Doc_0/Res/scan.png"] = opts.png;
  const order = Array.from({ length: opts.pages }, (_, i) => i).sort((a, b) => (a === 1 ? -1 : b === 1 ? 1 : a - b));
  for (const i of order) {
    const pn = i + 1;
    if (opts.missingPage === pn) continue;
    const objs: string[] = [];
    if (opts.imagePage === pn) {
      objs.push(`<ofd:ImageObject ID="${id++}" ResourceID="501" Boundary="0 0 210 297" CTM="210 0 0 297 0 0"/>`);
    } else if (opts.tablePage === pn) {
      objs.push(textObj(id++, 20, 20, "附件：任务分工表"));
      // 3 列表格：x=20,60,140,190；行线 y=30,40,60,80（第 1 列 40-80 合并）
      for (const x of [20, 60, 140, 190]) objs.push(line(id++, x, 30, 0, 50));
      objs.push(line(id++, 20, 30, 170, 0), line(id++, 20, 40, 170, 0), line(id++, 60, 60, 130, 0), line(id++, 20, 80, 170, 0));
      objs.push(textObj(id++, 22, 32, "序号"), textObj(id++, 62, 32, "任务"), textObj(id++, 142, 32, "责任单位"));
      objs.push(textObj(id++, 22, 50, "一"), textObj(id++, 62, 42, "物业小区消防通道"), textObj(id++, 62, 48, "专项整治"), textObj(id++, 142, 42, "物业服务中心"));
      objs.push(textObj(id++, 62, 62, "农村危房改造"), textObj(id++, 142, 62, "村镇办"));
      objs.push(textObj(id++, 100, 285, "-" + pn + "-"));
    } else {
      // 跨对象分字：标题每个字一个 TextObject
      const title = `第${pn}页标题`;
      [...title].forEach((ch, k) => objs.push(textObj(id++, 40 + k * 6, 30, ch, 5)));
      objs.push(textObj(id++, 20, 50, `这是第${pn}页的正文内容，用于测试阅读顺序。`, 5, 5));
      if (opts.keywordPage === pn && opts.keyword) objs.push(textObj(id++, 20, 60, `请${opts.keyword}牵头落实。`, 5, 5));
      objs.push(textObj(id++, 100, 285, "-" + pn + "-"));
    }
    files[`Doc_0/Pages/Page_${i}/Content.xml`] = page(objs);
  }
  return zip(files);
}

// ---- DOCX ----
export function buildDocx(paragraphs: string[], table: string[][]): Buffer {
  const p = (t: string) => `<w:p><w:r><w:t xml:space="preserve">${t}</w:t></w:r></w:p>`;
  const rows = table
    .map(
      (r, ri) =>
        `<w:tr>${r
          .map((c, ci) => {
            const merge = ci === 0 && ri >= 1 ? (ri === 1 ? '<w:tcPr><w:vMerge w:val="restart"/></w:tcPr>' : "<w:tcPr><w:vMerge/></w:tcPr>") : "";
            return `<w:tc>${merge}${p(c)}</w:tc>`;
          })
          .join("")}</w:tr>`,
    )
    .join("");
  const doc = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>${paragraphs.map(p).join("")}<w:tbl>${rows}</w:tbl>${p("（完）")}</w:body></w:document>`;
  return zip({
    "[Content_Types].xml": `<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="xml" ContentType="application/xml"/></Types>`,
    "word/document.xml": doc,
  });
}

// ---- XLSX ----
export function buildXlsx(): Buffer {
  const shared = ["序号", "单位", "任务", "完成率", "物业服务中心", "小区巡查", "村镇办", "危房排查", "合计"];
  const sst = `<?xml version="1.0" encoding="UTF-8"?><sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">${shared.map((s) => `<si><t>${s}</t></si>`).join("")}</sst>`;
  const c = (ref: string, v: string, t?: string, f?: string) => `<c r="${ref}"${t ? ` t="${t}"` : ""}>${f ? `<f>${f}</f>` : ""}${v !== "" ? `<v>${v}</v>` : ""}</c>`;
  const sheet = `<?xml version="1.0" encoding="UTF-8"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>
<row r="1">${c("A1", "0", "s")}${c("B1", "1", "s")}${c("C1", "2", "s")}${c("D1", "3", "s")}</row>
<row r="2">${c("A2", "1")}${c("B2", "4", "s")}${c("C2", "5", "s")}${c("D2", "0.8")}</row>
<row r="3">${c("A3", "2")}${c("B3", "6", "s")}${c("C3", "7", "s")}${c("D3", "0.5")}</row>
<row r="4">${c("A4", "8", "s")}${c("D4", "", undefined, "AVERAGE(D2:D3)")}</row>
</sheetData><mergeCells count="1"><mergeCell ref="A4:C4"/></mergeCells></worksheet>`;
  return zip({
    "[Content_Types].xml": `<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"/>`,
    "xl/workbook.xml": `<?xml version="1.0" encoding="UTF-8"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="任务表" sheetId="1" r:id="rId1"/></sheets></workbook>`,
    "xl/_rels/workbook.xml.rels": `<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="worksheet" Target="worksheets/sheet1.xml"/></Relationships>`,
    "xl/sharedStrings.xml": sst,
    "xl/worksheets/sheet1.xml": sheet,
  });
}

export const FIXTURE_DIR = path.join(import.meta.dirname, "..", "..", "..", "test", "fixtures", "generated");

export function generatedFile(name: string): Buffer {
  return readFileSync(path.join(FIXTURE_DIR, name));
}

if (process.argv[1] && import.meta.filename === process.argv[1]) {
  const png = generatedFile("scan.png");
  writeFileSync(path.join(FIXTURE_DIR, "long.ofd"), buildOfd({ pages: 140, keywordPage: 137, keyword: "市住建局（物业服务中心）" }));
  writeFileSync(path.join(FIXTURE_DIR, "image.ofd"), buildOfd({ pages: 3, imagePage: 2, png }));
  writeFileSync(path.join(FIXTURE_DIR, "missing.ofd"), buildOfd({ pages: 4, missingPage: 3 }));
  writeFileSync(path.join(FIXTURE_DIR, "table.ofd"), buildOfd({ pages: 2, tablePage: 2 }));
  writeFileSync(path.join(FIXTURE_DIR, "plan.docx"), buildDocx(["测试通知", "请物业服务中心组织检查。"], [["序号", "任务", "单位"], ["一", "消防通道整治", "物业服务中心"], ["", "危房排查", "村镇办"]]));
  writeFileSync(path.join(FIXTURE_DIR, "tasks.xlsx"), buildXlsx());
  console.log("built");
}
