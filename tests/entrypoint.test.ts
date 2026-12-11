import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { records, run, volume } from "./sample.js";

const exec = promisify(execFile);
async function workspace(t: TestContext) {
  const folder = await mkdtemp(join(tmpdir(), "span-test-"));
  t.after(() => rm(folder, { recursive: true, force: true }));
  const file = (name: string) => join(folder, name);
  const raw = volume("Tape", records());
  await writeFile(file("source.bin"), raw.bytes);
  await writeFile(file("manifest.json"), JSON.stringify([{ label: raw.label, file: "source.bin" }]));
  const cli = (...args: string[]) => exec(process.execPath, ["dist/src/cli.js", ...args]);
  return { file, raw, cli };
}

test("normal CLI issues then independently verifies a receipt", async t => {
  const { file, cli } = await workspace(t);
  const ready = await cli("preview", file("manifest.json"), String(run));
  const readback = JSON.parse(ready.stdout);
  assert.equal(readback.report.run, run);
  assert.equal(readback.report.canIssue, true);
  assert.equal(readback.diagnostics[0].faults.length, 0);
  const committed = await cli("issue", file("manifest.json"), String(run), file("receipt.json"));
  const saved = JSON.parse(await readFile(file("receipt.json"), "utf8"));
  assert.equal(JSON.parse(committed.stdout).fingerprint, saved.fingerprint);
  const verified = await cli("verify", file("manifest.json"), file("receipt.json"));
  assert.deepEqual(JSON.parse(verified.stdout), { verified: true });
  await assert.rejects(cli("issue", file("manifest.json"), String(run), file("receipt.json")), /EEXIST/);
  assert.equal(JSON.parse(await readFile(file("receipt.json"), "utf8")).fingerprint, saved.fingerprint);
});

test("trace CLI returns classified failure at the exclusive upper boundary", async t => {
  const { file, cli } = await workspace(t);
  await cli("issue", file("manifest.json"), String(run), file("receipt.json"));
  const found = await cli("trace", file("manifest.json"), file("receipt.json"), "5", "10");
  const detail = JSON.parse(found.stdout);
  assert.equal(detail.covered, true);
  assert.ok(detail.citations.some((row: { record: { kind: string } }) => row.record.kind === "sample"));
  await assert.rejects(cli("trace", file("manifest.json"), file("receipt.json"), "5", "22"), err => {
    const error = err as { code: number; stdout: string };
    assert.equal(error.code, 1);
    assert.equal(JSON.parse(error.stdout).covered, false);
    return true;
  });
});

test("file intake forbids absolute references and symlinks leaving the manifest folder", async t => {
  const { file, raw, cli } = await workspace(t);
  await writeFile(file("bad.json"), JSON.stringify([{ label: "Tape", file: file("source.bin") }]));
  await assert.rejects(cli("preview", file("bad.json"), String(run)), /relative volume path/);
  const outside = await mkdtemp(join(tmpdir(), "span-outside-"));
  t.after(() => rm(outside, { recursive: true, force: true }));
  await writeFile(join(outside, "hidden.bin"), raw.bytes);
  await symlink(join(outside, "hidden.bin"), file("link.bin"));
  await writeFile(file("bad.json"), JSON.stringify([{ label: "Tape", file: "link.bin" }]));
  await assert.rejects(cli("preview", file("bad.json"), String(run)), /outside manifest folder/);
});

test("CLI exports CSV and emits only row counts and omissions on diagnostics", async t => {
  const { file, cli } = await workspace(t);
  const data = await cli("export", file("manifest.json"), String(run), "10", "18", "5", "confirmed", "200");
  const rows = data.stdout.trim().split("\n");
  assert.equal(rows[0], "run,zone,probe,at,state,reading");
  assert.equal(rows.length, 5);
  assert.ok(rows.slice(1).every(row => row.startsWith("19,5,")));
  assert.deepEqual(JSON.parse(data.stderr), { rows: 4, omitted: [] });
  await assert.rejects(cli("export", file("manifest.json"), String(run), "10", "10", "5", "confirmed", "200"), /range/);
  await assert.rejects(cli("export", file("manifest.json"), String(run), "10", "18", "5", "confirmed", "40"), /byte limit/);
});

test("CLI runs custody triage before transfer and independently reopens it", async t => {
  const { file, cli } = await workspace(t);
  const registered = await cli("register", file("manifest.json"), "Cabin", "2", "29");
  await writeFile(file("register.json"), registered.stdout);
  const before = await cli("triage", file("manifest.json"), file("register.json"), "28");
  assert.deepEqual(JSON.parse(before.stdout), { eligible: [], problem: [], future: ["Tape"] });
  const after = await cli("triage", file("manifest.json"), file("register.json"), "29");
  assert.deepEqual(JSON.parse(after.stdout), { eligible: ["Tape"], problem: [], future: [] });
  await cli("pack", file("manifest.json"), String(run), "33000", file("transfer.json"));
  const opened = await cli("unpack", file("transfer.json"));
  assert.deepEqual(JSON.parse(opened.stdout), { present: ["Tape"], unavailable: [], damaged: [], verified: true });
});

test("CLI reviews valid ranges and reopens the seal original from each handover", async t => {
  const { file, cli } = await workspace(t);
  const reviewed = await cli("review", file("manifest.json"), String(run));
  const ranges = JSON.parse(reviewed.stdout);
  assert.equal(ranges.canIssue, true);
  assert.deepEqual(ranges.zones.find((z: { zone: number }) => z.zone === 5).valid, [[10, 22]]);
  const first = await cli("handover", file("manifest.json"), "Cabin", "1", "28", String(run));
  await writeFile(file("handover-1.json"), first.stdout);
  const second = await cli("handover", file("manifest.json"), "Cabin", "2", "31", String(run));
  await writeFile(file("handover-2.json"), second.stdout);
  const sealOne = JSON.parse((await cli("seal", file("manifest.json"), file("handover-1.json"))).stdout);
  const sealTwo = JSON.parse((await cli("seal", file("manifest.json"), file("handover-2.json"))).stdout);
  assert.ok(sealOne.frame && sealOne.volume === "Tape");
  assert.deepEqual(sealOne, sealTwo);
  assert.ok(Buffer.byteLength(JSON.stringify(sealOne)) <= 24 * 1024);
  await cli("pack", file("manifest.json"), String(run), "33000", file("transfer.json"));
  const received = await cli("receive", file("transfer.json"));
  const batch = JSON.parse(received.stdout);
  assert.equal(batch.accepted, true);
  assert.deepEqual(batch.formal.zones.map((z: { zone: number }) => z.zone), [5, 6]);
});

test("CLI completion review reports the interval filled by a late member volume", async t => {
  const folder = await mkdtemp(join(tmpdir(), "span-review-"));
  t.after(() => rm(folder, { recursive: true, force: true }));
  const path = (name: string) => join(folder, name);
  const rows = records();
  const early = volume("Early", rows.filter(row => !(row.kind === "sample" && row.probe === 1 && row.at === 14)));
  const late = volume("Late", [{ kind: "sample", run, probe: 1, at: 14, reading: 35 }]);
  await writeFile(path("early.bin"), early.bytes);
  await writeFile(path("late.bin"), late.bytes);
  await writeFile(path("early.json"), JSON.stringify([{ label: "Early", file: "early.bin" }]));
  await writeFile(path("both.json"), JSON.stringify([
    { label: "Early", file: "early.bin" }, { label: "Late", file: "late.bin" },
  ]));
  const cli = (...args: string[]) => exec(process.execPath, ["dist/src/cli.js", ...args]);
  const result = JSON.parse((await cli("complete", path("early.json"), String(run), path("both.json"))).stdout);
  assert.deepEqual(result.filled, [{ zone: 5, from: 14, to: 18 }]);
  assert.deepEqual(result.stillBlocked, []);
});
