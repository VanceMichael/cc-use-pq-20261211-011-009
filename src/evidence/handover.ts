import { hash, scan } from "../wire/frames.js";
import { inspect } from "./package.js";
import type { Volume } from "../trials/collect.js";

// Each delivered seal citation or gap proof must stay within 24 KiB so a
// handover can be re-checked without moving the whole original volume.
export const proofByteLimit = 24 * 1024;
// A custody proof must enumerate every gap, so the recovery scan is allowed
// more candidate work than an ordinary preview instead of stopping early.
export const handoverScanBudget = 4096;

export interface SealCitation {
  run: number;
  volume: string;
  offset: number;
  length: number;
  fingerprint: string;
  frame: string;
  fileFingerprint: string;
}
export interface GapProof {
  start: number;
  end: number;
  code: "prefix" | "header" | "checksum" | "partial" | "budget";
}
export interface VolumeProof {
  label: string;
  fingerprint: string;
  bytes: number;
  decoded: number;
  gaps: GapProof[];
}
export interface HandoverCertificate {
  format: "span-handover/1";
  station: string;
  revision: number;
  recordedAt: number;
  run: number;
  seal: SealCitation | null;
  volumes: VolumeProof[];
}

function withinCap(value: unknown, label: string): void {
  if (Buffer.byteLength(JSON.stringify(value)) > proofByteLimit) {
    throw new Error(label + " exceeds the 24 KiB proof limit");
  }
}

function locateSealFrame(volumes: readonly Volume[], run: number): SealCitation | null {
  const { trial } = inspect(volumes, run, handoverScanBudget);
  if (!trial.seal) return null;
  const ref = trial.seal.ref;
  const owner = volumes.find(volume => volume.label === ref.volume);
  if (!owner) return null;
  const frame = scan(owner.bytes, handoverScanBudget).frames.find(candidate =>
    candidate.offset === ref.offset && candidate.fingerprint === ref.fingerprint);
  if (!frame) return null;
  const citation: SealCitation = {
    run,
    volume: ref.volume,
    offset: ref.offset,
    length: ref.length,
    fingerprint: ref.fingerprint,
    frame: owner.bytes.subarray(ref.offset, ref.offset + ref.length).toString("base64"),
    fileFingerprint: hash(owner.bytes),
  };
  withinCap(citation, "seal citation");
  return citation;
}

/**
 * Produce a handover snapshot for one custody event. Repeating the call at a
 * later revision gives a second snapshot whose seal citation still points at
 * the original sealed frame, so either handover can be traced back later.
 */
export function handover(
  volumes: readonly Volume[],
  run: number,
  station: string,
  revision: number,
  recordedAt: number,
): HandoverCertificate {
  if (!/^[A-Za-z][A-Za-z0-9_.-]{0,39}$/.test(station) ||
      !Number.isSafeInteger(revision) || revision < 1 || revision > 0xffffffff ||
      !Number.isSafeInteger(recordedAt) || recordedAt < 0) {
    throw new Error("invalid handover header");
  }
  const intake = inspect(volumes, run, handoverScanBudget);
  const known = new Map(intake.diagnostics.map(row => [row.label, row]));
  const proofs: VolumeProof[] = [];
  for (const volume of volumes) {
    const diagnostic = known.get(volume.label);
    const gaps: GapProof[] = (diagnostic?.faults ?? []).map(fault => ({ ...fault }));
    const proof: VolumeProof = {
      label: volume.label,
      fingerprint: hash(volume.bytes),
      bytes: volume.bytes.length,
      decoded: diagnostic?.decoded ?? 0,
      gaps,
    };
    withinCap(proof, "gap proof for " + volume.label);
    proofs.push(proof);
  }
  proofs.sort((a, b) => a.label.localeCompare(b.label));
  return {
    format: "span-handover/1",
    station,
    revision,
    recordedAt,
    run,
    seal: locateSealFrame(volumes, run),
    volumes: proofs,
  };
}

/** Re-open a stored snapshot and return the seal original recorded at the time. */
export function locateSeal(certificate: HandoverCertificate): SealCitation | null {
  if (certificate.format !== "span-handover/1") throw new Error("invalid handover certificate");
  return certificate.seal;
}
