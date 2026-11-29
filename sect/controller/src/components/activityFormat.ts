// Display-only formatting for audit entries. The stored log and the fetches are untouched;
// this keeps trust-engine internals (scores, reasons, users, resources) out of the console.

type Entry = { level?: string; actor?: string; action?: string; message?: string };

export type ActivityDisplay = {
  text: string;
  actor: string;
  /** A status word shown with the row, or null for ordinary info rows. */
  status: { word: string; tone: 'danger' | 'warn' } | null;
};

const DECISION = /^(REVOKE|STEP_UP) device=(\S+)/;

/** Returns null for rows that must not be shown (cte.enforced duplicates its decision). */
export function formatActivity(entry: Entry): ActivityDisplay | null {
  const actor = entry.actor === 'cte' ? 'Trust engine' : entry.actor ?? '';
  if (entry.action === 'cte.enforced') return null;

  if (entry.action === 'cte.decision') {
    const m = DECISION.exec(entry.message ?? '');
    if (!m) return { text: 'Trust engine decision', actor, status: null };
    const device = m[2].slice(0, 8);
    return m[1] === 'REVOKE'
      ? { text: `Trust engine revoked device ${device}`, actor, status: { word: 'Revoked', tone: 'danger' } }
      : { text: `Trust engine challenged device ${device}`, actor, status: { word: 'Challenged', tone: 'warn' } };
  }

  const text = entry.message || entry.action || 'activity';
  if (entry.level === 'error') return { text, actor, status: { word: 'Error', tone: 'danger' } };
  if (entry.level === 'warn') return { text, actor, status: { word: 'Warning', tone: 'warn' } };
  return { text, actor, status: null };
}

/** Formats, drops hidden rows and collapses consecutive identical rows into one with a count. */
export function collapseActivity<T extends Entry>(entries: T[]): { entry: T; display: ActivityDisplay; count: number }[] {
  const out: { entry: T; display: ActivityDisplay; count: number }[] = [];
  for (const entry of entries) {
    const display = formatActivity(entry);
    if (!display) continue;
    const last = out[out.length - 1];
    if (last && last.display.text === display.text && last.display.status?.word === display.status?.word) {
      last.count += 1;
    } else {
      out.push({ entry, display, count: 1 });
    }
  }
  return out;
}
