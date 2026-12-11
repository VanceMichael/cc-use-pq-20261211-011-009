import { test } from "node:test";
import assert from "node:assert/strict";
import { inspect } from "../src/evidence/package.js";
import { handover, locateSeal, proofByteLimit } from "../src/evidence/handover.js";
import { review, reviewCompletion } from "../src/evidence/receiving.js";
import { pack, receive, transferProofLimit } from "../src/evidence/transfer.js";
import { scan } from "../src/wire/frames.js";
import { readRecord, writeRecord } from "../src/wire/records.js";
import { records, run, volume } from "./sample.js";

function earlySet() {
  const rows = records();
  const earlyRows = rows.filter(row => !(row.kind === "sample" && row.probe === 1 && row.at === 14));
  const early = volume("Early", earlyRows);
  const late = volume("Late", [{ kind: "sample", run, probe: 1, at: 14, reading: 35 }]);
  return { rows, early, late };
}

test("provisional review names the blocked ticks and keeps the complete zone re-checkable", () => {
  const { early } = earlySet();
  const result = review([early], run);
  assert.equal(result.canIssue, true);
  assert.deepEqual(result.zones, [
    { zone: 5, valid: [[10, 14], [18, 22]], blocked: [[14, 18]], complete: false },
    { zone: 6, valid: [[10, 22]], blocked: [], complete: true },
  ]);
});

test("completion review reports which conclusion the member volume fills in", () => {
  const { early, late } = earlySet();
  const result = reviewCompletion([early], [early, late], run);
  assert.deepEqual(result.filled, [{ zone: 5, from: 14, to: 18 }]);
  assert.deepEqual(result.stillBlocked, []);
  assert.equal(result.provisional.canIssue, true);
  assert.equal(result.formal.canIssue, true);
  assert.deepEqual(result.formal.zones.find(z => z.zone === 5)?.valid, [[10, 22]]);
  assert.throws(() => reviewCompletion([early, late],
    [volume("Unsealed", records().filter(row => row.kind !== "seal"))], run), /formally received/);
});

test("both handovers reopen the same sealed original and each stays under the proof cap", () => {
  const { early, late } = earlySet();
  const first = handover([early], run, "Cabin", 1, 28);
  const second = handover([early, late], run, "Cabin", 2, 31);
  assert.equal(first.revision, 1);
  assert.equal(second.revision, 2);
  const sealOne = locateSeal(first);
  const sealTwo = locateSeal(second);
  assert.ok(sealOne && sealTwo);
  assert.deepEqual(sealOne, sealTwo);
  assert.ok(Buffer.byteLength(JSON.stringify(sealOne)) <= proofByteLimit);
  assert.ok(Buffer.byteLength(JSON.stringify(first)) <= proofByteLimit);
  assert.ok(Buffer.byteLength(JSON.stringify(second)) <= proofByteLimit);
  const frame = scan(Buffer.from(sealOne.frame, "base64")).frames[0];
  assert.equal(readRecord(frame).kind, "seal");
  assert.equal(sealOne.fileFingerprint, first.volumes.find(v => v.label === sealOne.volume)!.fingerprint);
  assert.throws(() => locateSeal({ ...first, format: "other" as "span-handover/1" }), /invalid handover/);
});

test("gap proofs enumerate several internal gaps and a damaged tail within valid ranges", () => {
  const rows = records();
  const encoded = rows.map((row, index) => writeRecord(row, index + 1));
  // Corrupt the two probe-1 samples (ticks 14 and 18); leave zone 6 intact.
  encoded[10][20] ^= 0x40;
  encoded[13][20] ^= 0x40;
  const damaged = { label: "Roll", bytes: Buffer.concat([...encoded, Buffer.alloc(9, 0x31)]) };
  const certificate = handover([damaged], run, "Cabin", 1, 7);
  const proof = certificate.volumes[0];
  const interior = proof.gaps.filter(gap => gap.code === "checksum");
  assert.equal(interior.length, 2);
  assert.equal(proof.gaps.at(-1)?.code, "prefix");
  assert.equal(proof.gaps.at(-1)?.end, damaged.bytes.length);
  const inspected = inspect([damaged], run);
  const zoneFive = inspected.report.zones.find(z => z.zone === 5)!;
  assert.deepEqual(zoneFive.windows.map(w => [w.from, w.to]), [[10, 14]]);
  assert.equal(inspected.report.canIssue, true);
  const transfer = pack([damaged], run, 64 * 1024);
  const batch = receive(transfer);
  assert.equal(batch.accepted, true);
  assert.deepEqual(batch.gaps.map(gap => gap.code), proof.gaps.map(gap => gap.code));
  assert.deepEqual(batch.provisional?.zones.find(z => z.zone === 5)?.valid, [[10, 14]]);
  assert.deepEqual(batch.formal?.zones.find(z => z.zone === 6)?.valid, [[10, 22]]);
  assert.ok(Buffer.byteLength(JSON.stringify(proof)) <= transferProofLimit);
});

test("partial batch reports provisional valid range and refuses a formal result", () => {
  const { early, late } = earlySet();
  const transfer = pack([early, late], run, 64 * 1024);
  const partial = receive({ ...transfer, files: transfer.files.filter(file => file.label === "Early") });
  assert.equal(partial.accepted, false);
  assert.equal(partial.reason, "incomplete material");
  assert.deepEqual(partial.unavailable, ["Late"]);
  assert.equal(partial.formal, null);
  assert.deepEqual(partial.provisional?.zones.find(z => z.zone === 5)?.blocked, [[14, 18]]);
  assert.deepEqual(partial.provisional?.zones.find(z => z.zone === 6)?.complete, true);
  const valid = pack([early], run, 64 * 1024);
  valid.files[0].data = Buffer.from([1, 2, 3]).toString("base64");
  assert.deepEqual(receive(valid).damaged, ["Early"]);
});

test("a gap proof above 24 KiB is refused instead of truncating the evidence", () => {
  const bad = writeRecord(records()[0], 1);
  bad[5] = 255;
  const chunks: Buffer[] = [];
  for (let index = 1; index <= 600; index++) {
    chunks.push(bad, writeRecord(records()[0], index + 1));
  }
  const noisy = { label: "Noisy", bytes: Buffer.concat(chunks) };
  assert.throws(() => handover([noisy], run, "Cabin", 1, 1), /24 KiB proof limit/);
  assert.ok(Buffer.byteLength(JSON.stringify({
    label: "Noisy", gaps: inspect([noisy], run, 4096).diagnostics[0].faults,
  })) > proofByteLimit);
});
