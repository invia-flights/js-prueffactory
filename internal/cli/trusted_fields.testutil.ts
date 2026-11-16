// The trusted fields of a Report, for the tests that look for project text in
// them (spec 21, ticket 15): a Finding's title and message, the reason of an
// execution and of a Service, and the message of a Limitation.

/** TrustedField is one trusted field with where it is in the Report. */
export interface TrustedField {
  where: string;
  text: string;
}

interface RawReport {
  checks?: { check_id: string; reason: string | null }[];
  findings?: { check_id: string; title: string; message: string }[];
  services?: { family: string; reason: string | null }[];
  limitations?: {
    check_id: string | null;
    reason_code: string;
    message: string;
  }[];
}

/** trustedFields lists every trusted field of a parsed report.json. */
export function trustedFields(report: unknown): TrustedField[] {
  const raw = report as RawReport;
  const out: TrustedField[] = [];
  for (const c of raw.checks ?? []) {
    if (c.reason !== null) {
      out.push({ where: `${c.check_id} reason`, text: c.reason });
    }
  }
  for (const f of raw.findings ?? []) {
    out.push({ where: `${f.check_id} finding title`, text: f.title });
    out.push({ where: `${f.check_id} finding message`, text: f.message });
  }
  for (const s of raw.services ?? []) {
    if (s.reason !== null) {
      out.push({ where: `Service ${s.family} reason`, text: s.reason });
    }
  }
  for (const l of raw.limitations ?? []) {
    out.push({
      where: `${l.check_id ?? "run"} limitation ${l.reason_code} message`,
      text: l.message,
    });
  }
  return out;
}
