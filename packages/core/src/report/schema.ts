export type ReportLevel = "daily" | "weekly" | "monthly";

export interface ReportEntry {
  id: string;
  level: ReportLevel | string;
  periodStartMs: number;
  periodEndMs: number;
  title: string | null;
  content: string;
  createdAtMs: number;
}
