import { inspect, issue, type Envelope } from "./package.js";
import { compare } from "../trials/compare.js";
import type { Volume } from "../trials/collect.js";
import type { Report, Window, Zone } from "../trials/windows.js";

export interface RangeCoverage {
  zone: number;
  valid: [number, number][];
  blocked: [number, number][];
  complete: boolean;
}
export interface ProvisionalReview {
  run: number;
  canIssue: boolean;
  zones: RangeCoverage[];
  pendingProblems: string[];
}
export interface CompletionReview {
  run: number;
  provisional: ProvisionalReview;
  formal: ProvisionalReview;
  filled: { zone: number; from: number; to: number }[];
  stillBlocked: { zone: number; from: number; to: number }[];
}

function merge(intervals: [number, number][]): [number, number][] {
  const ordered = intervals.filter(([from, to]) => to > from)
    .sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const out: [number, number][] = [];
  for (const interval of ordered) {
    const last = out.at(-1);
    if (last && interval[0] <= last[1]) last[1] = Math.max(last[1], interval[1]);
    else out.push([...interval] as [number, number]);
  }
  return out;
}

function subtract(span: [number, number], covered: [number, number][]): [number, number][] {
  const blocked: [number, number][] = [];
  let cursor = span[0];
  for (const [from, to] of covered) {
    if (to <= cursor) continue;
    if (from >= span[1]) break;
    if (from > cursor) blocked.push([cursor, from]);
    cursor = Math.max(cursor, to);
  }
  if (cursor < span[1]) blocked.push([cursor, span[1]]);
  return blocked;
}

function windows(zone: Zone | undefined): Window[] {
  return zone ? zone.windows : [];
}

/**
 * Review one intake without requiring every member volume. Confirmed windows
 * are the range that can be re-checked now; the remaining plan ticks are the
 * periods the formal receiver must refuse until the missing material arrives.
 */
export function review(volumes: readonly Volume[], run: number): ProvisionalReview {
  const { trial, report } = inspect(volumes, run);
  const zones: RangeCoverage[] = [];
  if (trial.plan) {
    const byZone = new Map(report.zones.map(zone => [zone.zone, zone]));
    for (const probe of [...new Map(trial.probes.map(sensor => [sensor.zone, sensor])).keys()].sort((a, b) => a - b)) {
      const span: [number, number] = [trial.plan.start, trial.plan.finish];
      const valid = merge(windows(byZone.get(probe)).map(window => [window.from, window.to]));
      const blocked = subtract(span, valid);
      zones.push({ zone: probe, valid, blocked, complete: blocked.length === 0 && valid.length > 0 });
    }
  }
  return { run, canIssue: report.canIssue, zones, pendingProblems: [...report.problems] };
}

/**
 * Compare a provisional intake against the completed set. A provisional
 * envelope is replayed for whatever can be signed now; the formal envelope is
 * only available once every member volume is present. The `filled` ranges are
 * exactly the conclusions supplied by the late member volumes.
 */
export function reviewCompletion(
  provisionalVolumes: readonly Volume[],
  completeVolumes: readonly Volume[],
  run: number,
): CompletionReview {
  const provisional = review(provisionalVolumes, run);
  const formal = review(completeVolumes, run);
  if (!formal.canIssue) throw new Error("completed intake still cannot be formally received");
  let provisionalEnvelope: Envelope | null = null;
  if (provisional.canIssue) provisionalEnvelope = issue(provisionalVolumes, run);
  const formalEnvelope = issue(completeVolumes, run);
  const filled: CompletionReview["filled"] = [];
  const stillBlocked: CompletionReview["stillBlocked"] = [];
  if (provisionalEnvelope) {
    for (const change of compare(provisionalEnvelope, formalEnvelope)) {
      if (change.action === "new") filled.push({ zone: change.zone, from: change.from, to: change.to });
    }
  } else {
    for (const coverage of formal.zones) {
      for (const [from, to] of coverage.valid) filled.push({ zone: coverage.zone, from, to });
    }
  }
  for (const coverage of formal.zones) {
    for (const [from, to] of coverage.blocked) stillBlocked.push({ zone: coverage.zone, from, to });
  }
  return { run, provisional, formal, filled, stillBlocked };
}
