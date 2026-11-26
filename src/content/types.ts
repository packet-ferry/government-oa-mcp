export type DataClass = "unknown" | "restricted" | "internal" | "public";
export interface EvidenceRef {
  sourceId: string;
  versionId: string;
  unitId: string;
  page?: number;
  startMs?: number;
  endMs?: number;
  quote?: string;
}
export interface ContentSource {
  source_id: string;
  kind: string;
  namespace: string;
  external_id: string;
  title: string;
  data_class: DataClass;
}
export interface ContentVersion {
  data_class: DataClass;
  version_id: string;
  source_id: string;
  content_hash: string;
  metadata_json: string;
  completeness: string;
  created_at: number;
}
