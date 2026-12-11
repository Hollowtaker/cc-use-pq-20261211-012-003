import { test } from "node:test";
import assert from "node:assert/strict";
import { index, wrap } from "../src/capsule/layout.js";
import { encode, type Payload } from "../src/capsule/payload.js";
import { checkTakeover, openTakeover, packTakeover, takeover, verifyTakeover } from "../src/dispatch/takeover.js";
import { batch } from "./case.js";
import type { Capsule } from "../src/capsule/intake.js";

const phases = [4, 6, 8];

function head(): Payload[] {
  return [
    { slot: "recipe", revision: 9, family: 5, phases, limit: 99 },
    { slot: "step", phase: 4, sequence: 1, start: 100, finish: 102, area: 500, amount: 10 },
    { slot: "step", phase: 6, sequence: 2, start: 102, finish: 108, area: 640, amount: 12 },
  ];
}

function oldController(): Capsule {
  return { label: "OldLine", bytes: wrap(501n, head().map((row, i) => encode(batch, i % 2 ? 1 : 2, row))) };
}

function successor(trial = true): Capsule {
  const rows: Payload[] = [];
  if (trial) {
    // trial run repeating the inherited segment before the real continuation
    rows.push({ slot: "step", phase: 4, sequence: 1, start: 200, finish: 202, area: 500, amount: 10 });
    rows.push({ slot: "step", phase: 6, sequence: 2, start: 202, finish: 208, area: 640, amount: 12 });
    rows.push({ slot: "check", first: 1, last: 2, measured: 40, result: "accept" });
    rows.push({ slot: "close", last: 2, count: 2, amount: 22 });
  }
  rows.push({ slot: "step", phase: 8, sequence: 3, start: 300, finish: 303, area: 480, amount: 8 });
  // a genuine inspection and declaration covering the resumed batch
  rows.push({ slot: "check", first: 1, last: 3, measured: 88, result: "accept" });
  rows.push({ slot: "close", last: 3, count: 3, amount: 30 });
  return { label: "NewLine", bytes: wrap(777n, rows.map((row, i) => encode(batch, i % 2 ? 2 : 1, row))) };
}

function unrelated(serial: bigint, count: number): Payload[] {
  return Array.from({ length: count }, (_, i): Payload => ({
    slot: "step", phase: i % 2 ? 6 : 4, sequence: i + 1, start: i * 10, finish: i * 10 + 5,
    area: 100 + i, amount: 3,
  }));
}

test("successor inherits the old prefix, resumes validly, and trial runs stay separate", () => {
  const record = takeover(oldController(), successor(), batch);
  assert.equal(record.decision, "accepted");
  assert.deepEqual(record.inherited.map(row => row.sequence), [1, 2]);
  assert.deepEqual(record.resume, { sequence: 2, finish: 108 });
  assert.deepEqual(record.continued.map(row => row.sequence), [3]);
  // both trial steps for the inherited segment are reported, but never counted
  assert.deepEqual(record.trial.map(row => row.sequence), [1, 2]);
  assert.equal(record.stages, 3);
  assert.equal(record.amount, 30);
  assert.equal(record.highest, 88);
  assert.equal(verifyTakeover(record), true);
  // trial-only check and close declaration are not part of the release evidence
  assert.ok(record.trialOther.length >= 2);
  assert.ok(record.evidence.every(loc => loc.label === "OldLine" || loc.label === "NewLine"));
  assert.deepEqual(checkTakeover(record, [oldController(), successor()]).signature, record.signature);
});

test("a successor that resumes at the wrong position is held even with matching totals", () => {
  const capsule = successor(false);
  // sequence 3 starts before the inherited segment finished
  const earlyRows: Payload[] = [
    { slot: "step", phase: 8, sequence: 3, start: 90, finish: 93, area: 480, amount: 8 },
    { slot: "check", first: 3, last: 3, measured: 88, result: "accept" },
    { slot: "close", last: 3, count: 3, amount: 30 },
  ];
  const early = { label: "NewLine", bytes: wrap(778n, earlyRows.map((row, i) => encode(batch, i % 2 ? 2 : 1, row))) };
  const record = takeover(oldController(), early, batch);
  assert.equal(record.decision, "held");
  assert.deepEqual(record.continued, []);
  assert.match(record.reasons.join("; "), /resume/);
  // a capsule that starts the branch with a gap is equally rejected
  const gapRows: Payload[] = [
    { slot: "step", phase: 6, sequence: 2, start: 102, finish: 108, area: 640, amount: 12 },
    { slot: "step", phase: 8, sequence: 3, start: 300, finish: 303, area: 480, amount: 8 },
    { slot: "check", first: 2, last: 3, measured: 70, result: "accept" },
    { slot: "close", last: 3, count: 3, amount: 30 },
  ];
  const gap = takeover(oldController(), {
    label: "NewLine", bytes: wrap(779n, gapRows.map((row, i) => encode(batch, i % 2 ? 2 : 1, row))),
  }, batch);
  assert.equal(gap.decision, "held");
  assert.throws(() => packTakeover(record, [oldController(), capsule]), /verif|cannot|replay/);
});

test("damaged old records cannot be inherited, and successor trial runs cannot fill the gap", () => {
  const cut = oldController();
  const state = index(cut.bytes);
  const stageTwo = state.entries[2];
  const damaged = Buffer.from(cut.bytes);
  damaged[stageTwo.offset + 5] ^= 0x40;
  const record = takeover({ label: "OldLine", bytes: damaged }, successor(), batch);
  assert.deepEqual(record.inherited.map(row => row.sequence), [1]);
  // the old controller never recorded stage 2, so the successor had to perform it
  assert.deepEqual(record.trial.map(row => row.sequence), [1]);
  assert.deepEqual(record.continued.map(row => row.sequence), [2, 3]);
  assert.equal(record.stages, 3);
  assert.equal(record.decision, "held");
  // the successor's trial close declaration for stages 1–2 competes with the real one
  assert.match(record.reasons.join("; "), /declared|conflict/);
});

test("an unsealed but intact old prefix remains inheritable", () => {
  const cut = oldController();
  const partial = { ...cut, bytes: cut.bytes.subarray(0, cut.bytes.length - 14) };
  const record = takeover(partial, successor(), batch);
  // both written stages survive their own fingerprints even without the footer
  assert.deepEqual(record.inherited.map(row => row.sequence), [1, 2]);
  assert.equal(record.old.closed, false);
});

test("takeover bundle keeps originals for both devices and stays under 64 KiB with unrelated padding", () => {
  const noise = Array.from({ length: 200 }, (_, i) => ({
    label: "Pad" + i, bytes: wrap(BigInt(9000 + i), unrelated(BigInt(i + 1), 40).map((row, j) =>
      encode(400 + i, j % 2 ? 2 : 1, row))),
  }));
  const oldFile = oldController();
  const newFile = successor();
  const record = takeover(oldFile, newFile, batch);
  assert.equal(record.decision, "accepted");
  const sources = [oldFile, newFile, ...noise];
  const bundle = packTakeover(record, sources);
  const size = Buffer.byteLength(JSON.stringify(bundle));
  assert.ok(size <= 64 * 1024, `bundle was ${size} bytes`);
  assert.deepEqual(bundle.excerpts.map(excerpt => excerpt.device.label).sort(), ["NewLine", "OldLine"]);
  // only cited originals travel: far fewer than the whole capsules
  const cited = bundle.excerpts.reduce((total, excerpt) => total + excerpt.entries.length, 0);
  assert.ok(cited < 12);
  const opened = openTakeover(JSON.parse(JSON.stringify(bundle)));
  assert.equal(opened.ok, true);
  assert.equal(opened.verified, true);
  assert.equal(opened.batch, batch);
  assert.deepEqual(opened.inherited, [1, 2]);
  assert.deepEqual(opened.trial, [1, 2]);
  assert.deepEqual(opened.continued, [3]);
  assert.deepEqual(opened.issuing, [1, 2, 3]);
  assert.deepEqual(opened.devices.map(row => [row.label, row.serial]), [["OldLine", "501"], ["NewLine", "777"]]);
  // both devices expose exact original coordinates the remote station can recompute
  for (const device of opened.devices) {
    assert.ok(device.originals.length > 0);
    for (const entry of device.originals) {
      assert.equal(entry.position.label, device.label);
      assert.equal(Buffer.from(JSON.stringify(entry.value)).length > 0, true);
    }
  }
});

test("an over-tight cap is refused rather than silently dropping originals", () => {
  const record = takeover(oldController(), successor(), batch);
  assert.throws(() => packTakeover(record, [oldController(), successor()], 512), /cap/);
  const bundle = packTakeover(record, [oldController(), successor()]);
  assert.match(openTakeover(bundle, 512).reason ?? "", /cap/);
});

test("offline verification detects altered certificate, damaged excerpts, and extra attachments", () => {
  const record = takeover(oldController(), successor(), batch);
  const bundle = packTakeover(record, [oldController(), successor()]);
  const altered = JSON.parse(JSON.stringify(bundle));
  altered.certificate.resume.sequence = 1;
  assert.match(openTakeover(altered).reason ?? "", /certificate digest/);
  const trimmed = JSON.parse(JSON.stringify(bundle));
  trimmed.excerpts[0].entries.pop();
  assert.match(openTakeover(trimmed).reason ?? "", /index digest|incomplete/);
  const padded = JSON.parse(JSON.stringify(bundle));
  padded.excerpts[1].entries.push({ ...padded.excerpts[1].entries[0] });
  assert.match(openTakeover(padded).reason ?? "", /index digest|directory/);
  const swapped = JSON.parse(JSON.stringify(bundle));
  swapped.excerpts.reverse();
  assert.equal(openTakeover(swapped).verified, true);
});

test("a held takeover still transfers evidence but never reports ok", () => {
  const earlyRows: Payload[] = [
    { slot: "step", phase: 8, sequence: 3, start: 90, finish: 93, area: 480, amount: 8 },
    { slot: "check", first: 3, last: 3, measured: 88, result: "accept" },
    { slot: "close", last: 3, count: 3, amount: 30 },
  ];
  const capsule = { label: "NewLine", bytes: wrap(780n, earlyRows.map((row, i) => encode(batch, i % 2 ? 2 : 1, row))) };
  const record = takeover(oldController(), capsule, batch);
  assert.equal(record.decision, "held");
  const bundle = packTakeover(record, [oldController(), capsule]);
  const opened = openTakeover(bundle);
  assert.equal(opened.verified, true);
  assert.equal(opened.ok, false);
  assert.equal(opened.decision, "held");
  assert.match(opened.reason ?? "", /resume/);
  assert.deepEqual(opened.inherited, [1, 2]);
  assert.deepEqual(opened.continued, []);
});

test("a written but undecodable record is cited as unfinished and re-derived off-site", () => {
  const rows = head();
  // encode a stage payload whose size is valid for the container but too short to decode
  const pieces = rows.map((row, i) => encode(batch, i % 2 ? 1 : 2, row));
  pieces.push({ ...encode(batch, 2, { slot: "check", first: 1, last: 1, measured: 50, result: "accept" }), payload: Buffer.alloc(4) });
  const oldFile = { label: "OldLine", bytes: wrap(601n, pieces) };
  const newFile = successor();
  const record = takeover(oldFile, newFile, batch);
  assert.equal(record.unfinished.length, 1);
  assert.equal(record.unfinished[0].code, "entry-decode");
  assert.equal(record.unfinished[0].batch, batch);
  assert.equal(record.decision, "accepted");
  // the unfinished record is carried only for audit, never as governing evidence
  assert.ok(!record.evidence.some(loc => loc.offset === record.unfinished[0].position.offset));
  const bundle = packTakeover(record, [oldFile, newFile]);
  assert.ok(bundle.excerpts[0].entries.some(entry => entry.position.offset === record.unfinished[0].position.offset));
  const opened = openTakeover(bundle);
  assert.equal(opened.ok, true);
  assert.equal(opened.verified, true);
  assert.deepEqual(opened.inherited, [1, 2]);
});

test("an unsealed old capsule still transfers and re-derives when its whole prefix is valid", () => {
  const cut = oldController();
  const partial = { ...cut, bytes: cut.bytes.subarray(0, cut.bytes.length - 14) };
  const record = takeover(partial, successor(), batch);
  assert.equal(record.old.closed, false);
  assert.equal(record.decision, "accepted");
  const bundle = packTakeover(record, [partial, successor()]);
  const opened = openTakeover(bundle);
  assert.equal(opened.ok, true);
  assert.equal(opened.verified, true);
  assert.deepEqual(opened.devices.map(row => [row.label, row.serial]), [["OldLine", "501"], ["NewLine", "777"]]);
});
