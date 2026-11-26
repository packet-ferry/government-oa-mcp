import { GoogleAuth } from "./google-auth.js";
import { OaError } from "../core/errors.js";
export interface DriveDriver {
  createVolume(title: string, creationId: string): Promise<string>;
  findVolume(creationId: string): Promise<string | null>;
}
export class GoogleDrive implements DriveDriver {
  constructor(
    private auth: GoogleAuth,
    private folderId: string,
  ) {}
  async createVolume(title: string, creationId: string) {
    const r = await this.auth.request(
      "https://www.googleapis.com/drive/v3/files?fields=id",
      {
        method: "POST",
        body: JSON.stringify({
          name: title,
          mimeType: "application/vnd.google-apps.document",
          appProperties: { oaCreationId: creationId },
          ...(this.folderId ? { parents: [this.folderId] } : {}),
        }),
      },
    );
    if (typeof r.id !== "string")
      throw new OaError("SYNC_UNCERTAIN", "创建分卷结果不明");
    return r.id;
  }
  async findVolume(id: string) {
    if (!/^[a-f0-9-]+$/.test(id))
      throw new OaError("INVALID_ARGUMENT", "创建 ID 无效");
    const q = `trashed = false and appProperties has { key='oaCreationId' and value='${id}' }`;
    const r = await this.auth.request(
      `https://www.googleapis.com/drive/v3/files?q=${encodeURIComponent(q)}&fields=files(id),nextPageToken&pageSize=100`,
    );
    const files = r.files as { id: string }[];
    if (r.nextPageToken || files.length > 1)
      throw new OaError("SYNC_UNCERTAIN", "发现重复分卷，请人工核对");
    return files[0]?.id ?? null;
  }
}
