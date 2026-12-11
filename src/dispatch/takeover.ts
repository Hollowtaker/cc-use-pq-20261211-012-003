import type { Capsule, Item, Locator } from "../capsule/intake.js";
import { hash, index, slots } from "../capsule/layout.js";
import { decode, type Payload, type Step } from "../capsule/payload.js";

export interface DeviceRef {
  label: string;
  serial: string;
  digest: string;
  closed: boolean;
}
export interface StageRef {
  sequence: number;
  phase: number;
  position: Locator;
}
export interface Unfinished {
  position: Locator;
  batch: number;
  code: "entry-decode";
}
export interface Takeover {
  version: "coating-takeover/1";
  batch: number;
  old: DeviceRef;
  successor: DeviceRef;
  resume: { sequence: number; finish: number };
  stages: number;
  amount: number;
  highest: number | null;
  inherited: StageRef[];
  trial: StageRef[];
  continued: StageRef[];
  trialOther: Locator[];
  unfinished: Unfinished[];
  related: Locator[];
  evidence: Locator[];
  decision: "accepted" | "held";
  reasons: string[];
  signature: string;
}
export interface Reading {
  device: DeviceRef;
  items: Item[];
  unfinished: Unfinished[];
}

const labelPattern = /^[A-Za-z][A-Za-z0-9_.-]{0,47}$/;
const itemLimit = 16_384;
const bundleLimit = 64 * 1024;

function stable(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stable);
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).sort(([a], [b]) => a.localeCompare(b)).map(([key, item]) => [key, stable(item)]));
  }
  return value;
}

function canonical(value: unknown): string {
  return JSON.stringify(stable(value));
}

function certificateDigest(body: Omit<Takeover, "signature">): string {
  return hash(Buffer.from(canonical(body))).toString("hex");
}

function locator(value: unknown): value is Locator {
  if (!value || typeof value !== "object") return false;
  const row = value as Partial<Locator>;
  return typeof row.label === "string" && labelPattern.test(row.label) &&
    typeof row.serial === "string" && /^[1-9][0-9]{0,19}$/.test(row.serial) &&
    typeof row.slot === "string" && (slots as readonly string[]).includes(row.slot) &&
    (row.edition === 1 || row.edition === 2) &&
    Number.isSafeInteger(row.offset) && row.offset! >= 0 &&
    Number.isSafeInteger(row.size) && row.size! > 0 && row.size! <= itemLimit &&
    typeof row.digest === "string" && /^[0-9a-f]{32}$/.test(row.digest);
}

function device(value: unknown): value is DeviceRef {
  if (!value || typeof value !== "object") return false;
  const row = value as Partial<DeviceRef>;
  return typeof row.label === "string" && labelPattern.test(row.label) &&
    typeof row.serial === "string" && /^[1-9][0-9]{0,19}$/.test(row.serial) &&
    typeof row.digest === "string" && /^[0-9a-f]{64}$/.test(row.digest) && typeof row.closed === "boolean";
}

function stage(value: unknown): value is StageRef {
  if (!value || typeof value !== "object") return false;
  const row = value as Partial<StageRef>;
  return Number.isInteger(row.sequence) && row.sequence! > 0 &&
    Number.isInteger(row.phase) && row.phase! > 0 && locator(row.position);
}

function shaped(input: unknown): input is Takeover {
  if (!input || typeof input !== "object") return false;
  const row = input as Partial<Takeover>;
  return row.version === "coating-takeover/1" && Number.isInteger(row.batch) && row.batch! >= 1 && row.batch! <= 0xffffffff &&
    device(row.old) && device(row.successor) && row.old.label !== row.successor.label &&
    !!row.resume && Number.isInteger(row.resume.sequence) && row.resume.sequence! >= 0 &&
    Number.isSafeInteger(row.resume.finish) && row.resume.finish! >= 0 &&
    Number.isSafeInteger(row.stages) && row.stages! >= 0 && Number.isSafeInteger(row.amount) && row.amount! >= 0 &&
    (row.highest === null || (Number.isSafeInteger(row.highest) && row.highest! >= 0)) &&
    Array.isArray(row.inherited) && row.inherited.every(stage) &&
    Array.isArray(row.trial) && row.trial.every(stage) &&
    Array.isArray(row.continued) && row.continued.every(stage) &&
    Array.isArray(row.trialOther) && row.trialOther.every(locator) &&
    Array.isArray(row.unfinished) && row.unfinished.every(item => item && typeof item === "object" &&
      item.code === "entry-decode" && locator(item.position) &&
      Number.isInteger(item.batch) && item.batch >= 1 && item.batch <= 0xffffffff) &&
    Array.isArray(row.related) && row.related.every(locator) &&
    Array.isArray(row.evidence) && row.evidence.every(locator) &&
    (row.decision === "accepted" || row.decision === "held") &&
    Array.isArray(row.reasons) && row.reasons.every(reason => typeof reason === "string");
}

export function verifyTakeover(input: unknown): input is Takeover {
  if (!shaped(input) || typeof input.signature !== "string" || !/^[0-9a-f]{64}$/.test(input.signature)) return false;
  const { signature, ...body } = input;
  return certificateDigest(body) === signature;
}

function reading(capsule: Capsule): Reading {
  const state = index(capsule.bytes);
  const items: Item[] = [];
  const unfinished: Unfinished[] = [];
  for (const entry of state.entries) {
    const position: Locator = {
      label: capsule.label, serial: state.serial.toString(), slot: entry.slot, edition: entry.edition,
      offset: entry.offset, size: entry.size, digest: entry.fingerprint,
    };
    let value: Payload;
    try {
      value = decode(entry, capsule.bytes.subarray(entry.offset, entry.offset + entry.size));
    } catch {
      unfinished.push({ position, batch: entry.batch, code: "entry-decode" });
      continue;
    }
    items.push({ batch: entry.batch, value, closedCapsule: state.closed, from: position });
  }
  return {
    device: { label: capsule.label, serial: state.serial.toString(), digest: state.material, closed: state.closed },
    items, unfinished,
  };
}

function compareLocator(a: Locator, b: Locator): number {
  return a.label.localeCompare(b.label) || a.offset - b.offset || a.size - b.size;
}

function dedupe(rows: Locator[]): Locator[] {
  const seen = new Set<string>();
  return rows.filter(row => {
    const key = [row.label, row.offset, row.size, row.slot, row.edition, row.digest].join(":");
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  }).sort(compareLocator);
}

function pick<S extends Payload["slot"]>(rows: Item[], slot: S, closedOnly: boolean): Item<Extract<Payload, { slot: S }>>[] {
  return rows.filter((row): row is Item<Extract<Payload, { slot: S }>> =>
    row.value.slot === slot && (!closedOnly || row.closedCapsule));
}

function uniform<T extends Payload>(rows: Item<T>[]): Item<T> | undefined {
  if (!rows.length) return undefined;
  const first = JSON.stringify(rows[0].value);
  return rows.every(row => JSON.stringify(row.value) === first) ? rows[0] : undefined;
}

function grouped(rows: Item<Step>[]): Map<number, Item<Step>[]> {
  const map = new Map<number, Item<Step>[]>();
  for (const row of rows) {
    const group = map.get(row.value.sequence);
    if (group) group.push(row);
    else map.set(row.value.sequence, [row]);
  }
  return map;
}

function ref(item: Item<Step>): StageRef {
  return { sequence: item.value.sequence, phase: item.value.phase, position: item.from };
}

function seal(body: Omit<Takeover, "signature">): Takeover {
  return { ...body, signature: certificateDigest(body) };
}

/** Stage numbers backed by the evidence segment the certificate would issue on. */
export function issuingStages(record: Takeover): number[] {
  const stages = new Map<string, number>();
  for (const row of [...record.inherited, ...record.continued]) stages.set(citationKey(row.position), row.sequence);
  return record.evidence.map(loc => stages.get(citationKey(loc)))
    .filter((n): n is number => n !== undefined).sort((a, b) => a - b);
}

/**
 * Replays the old controller's completed prefix and the successor's records.
 * Successor records that repeat the inherited segment are trial runs: they are
 * reported separately and never counted toward coverage, totals, or release.
 */
export function analyze(batch: number, old: Reading, successor: Reading): Takeover {
  const reasons: string[] = [];
  const oldRows = old.items.filter(row => row.batch === batch);
  const newRows = successor.items.filter(row => row.batch === batch);
  const related = [...oldRows.map(row => row.from), ...newRows.map(row => row.from)];
  // entries whose boundaries and fingerprints survive but whose payloads do not
  // decode are still cited so an offline station can confirm the same stop point
  const unfinished = [...old.unfinished, ...successor.unfinished].filter(item => item.batch === batch)
    .map(item => ({ ...item })).sort((a, b) => compareLocator(a.position, b.position));
  const citations = [...related, ...unfinished.map(item => item.position)];
  const base = {
    version: "coating-takeover/1" as const, batch, old: old.device, successor: successor.device,
    related: dedupe(citations), unfinished,
  };
  const idle = { resume: { sequence: 0, finish: 0 }, stages: 0, amount: 0, highest: null };
  if (!successor.device.closed) reasons.push("successor capsule is not closed");

  const recipes = [...pick(oldRows, "recipe", false), ...pick(newRows, "recipe", false)];
  const variants = new Set(recipes.map(row => JSON.stringify(row.value)));
  if (!recipes.length) reasons.push("missing recipe");
  else if (variants.size > 1) reasons.push("conflicting recipe revision");
  if (!recipes.length || variants.size > 1) {
    return seal({
      ...base, ...idle, inherited: [], trial: [], continued: [], trialOther: [], evidence: [],
      decision: "held", reasons,
    });
  }
  const recipe = recipes[0];

  const oldGroups = grouped(pick(oldRows, "step", false));
  const inherited: StageRef[] = [];
  let finish = 0;
  let amount = 0;
  let expected = 1;
  for (;;) {
    const group = oldGroups.get(expected);
    if (!group) break;
    const choice = uniform(group);
    if (!choice) {
      reasons.push("old stage records conflict at " + expected);
      break;
    }
    const step = choice.value;
    if (step.phase !== recipe.value.phases[(expected - 1) % recipe.value.phases.length] || step.start < finish) {
      reasons.push("old stage record is out of sequence at " + expected);
      break;
    }
    inherited.push(ref(choice));
    finish = step.finish;
    amount += step.amount;
    expected++;
  }
  if ([...oldGroups.keys()].some(sequence => sequence >= expected)) {
    reasons.push("old stage records are not contiguous");
  }
  const resume = { sequence: inherited.length, finish };
  if (!resume.sequence) reasons.push("no inherited stages");

  const newSteps = pick(newRows, "step", false);
  const trial = newSteps.filter(row => row.value.sequence <= resume.sequence)
    .sort((a, b) => a.value.sequence - b.value.sequence || compareLocator(a.from, b.from)).map(ref);
  const candidates = grouped(newSteps.filter(row => row.value.sequence > resume.sequence));
  const continued: StageRef[] = [];
  let next = resume.sequence + 1;
  let at = resume.finish;
  for (const sequence of [...candidates.keys()].sort((a, b) => a - b)) {
    if (sequence !== next) {
      reasons.push("successor does not resume from a valid position");
      break;
    }
    const choice = uniform(candidates.get(sequence)!);
    if (!choice) {
      reasons.push("successor stage records conflict at " + sequence);
      break;
    }
    const step = choice.value;
    if (step.phase !== recipe.value.phases[(sequence - 1) % recipe.value.phases.length] || step.start < at) {
      reasons.push("successor does not resume from a valid position");
      break;
    }
    continued.push(ref(choice));
    at = step.finish;
    amount += step.amount;
    next++;
  }

  const stages = inherited.length + continued.length;
  const covered = new Set<number>();
  const selected: Locator[] = [];
  const trialOther: Locator[] = [];
  let highest: number | null = null;
  if (!stages) reasons.push("no completed stages");

  const checks = pick(oldRows, "check", true).slice();
  for (const row of pick(newRows, "check", true)) {
    if (row.value.last <= resume.sequence) trialOther.push(row.from);
    else checks.push(row);
  }
  checks.sort((a, b) => compareLocator(a.from, b.from));
  for (const check of checks) {
    const { first, last: end, measured, result } = check.value;
    if (end > stages) {
      reasons.push("inspection extends beyond completed stages");
      continue;
    }
    if (result === "hold" || measured > recipe.value.limit) {
      reasons.push("inspection did not clear " + first + "–" + end);
      continue;
    }
    for (let n = first; n <= end; n++) covered.add(n);
    highest = Math.max(highest ?? 0, measured);
    selected.push(check.from);
  }
  if (covered.size !== stages) reasons.push("inspection does not cover all stages");

  const closes = pick(oldRows, "close", true).slice();
  for (const row of pick(newRows, "close", true)) {
    if (row.value.last <= resume.sequence) trialOther.push(row.from);
    else closes.push(row);
  }
  const close = uniform(closes);
  if (!closes.length) reasons.push("missing close declaration");
  else if (!close) reasons.push("conflicting close declaration");
  else if (close.value.last !== stages || close.value.count !== stages || close.value.amount !== amount) {
    reasons.push("declared total differs from replay");
  }

  const accepted = !reasons.length;
  const evidence: Locator[] = accepted ? dedupe([
    recipe.from,
    ...inherited.map(row => row.position),
    ...continued.map(row => row.position),
    ...selected,
    (close as Item<Payload>).from,
  ]) : [];
  return seal({
    ...base, resume, stages, amount, highest, inherited, trial, continued,
    trialOther: dedupe(trialOther), evidence, decision: accepted ? "accepted" : "held", reasons,
  });
}

export function takeover(oldCapsule: Capsule, successorCapsule: Capsule, batch: number): Takeover {
  if (!Number.isInteger(batch) || batch < 1 || batch > 0xffffffff) throw new Error("invalid batch number");
  if (oldCapsule.label === successorCapsule.label) throw new Error("device labels collide");
  return analyze(batch, reading(oldCapsule), reading(successorCapsule));
}

function replayFrom(certificate: Takeover, readings: Map<string, Reading>): Takeover {
  return analyze(certificate.batch, readings.get(certificate.old.label)!, readings.get(certificate.successor.label)!);
}

export function checkTakeover(input: Takeover, sources: Capsule[]): Takeover {
  if (!verifyTakeover(input)) throw new Error("certificate digest differs");
  const oldMatches = sources.filter(row => row.label === input.old.label);
  const newMatches = sources.filter(row => row.label === input.successor.label);
  if (oldMatches.length !== 1 || newMatches.length !== 1) throw new Error("device capsule missing or repeated");
  const actual = analyze(input.batch, reading(oldMatches[0]), reading(newMatches[0]));
  if (canonical(actual) !== canonical(input)) throw new Error("certificate replay differs");
  return actual;
}

export interface ExcerptEntry {
  position: Locator;
  content: string;
}
export interface Excerpt {
  device: DeviceRef;
  entries: ExcerptEntry[];
}
export interface TakeoverBundle {
  format: "coating-takeover/1";
  certificate: Takeover;
  excerpts: Excerpt[];
  digest: string;
}
export interface TakeoverReceipt {
  ok: boolean;
  verified: boolean;
  reason: string | null;
  batch: number | null;
  basis: string | null;
  bundle: string | null;
  decision: "accepted" | "held" | null;
  inherited: number[];
  trial: number[];
  continued: number[];
  issuing: number[];
  evidence: Locator[];
  devices: { label: string; serial: string; digest: string; originals: { position: Locator; value: Payload }[] }[];
}

function emptyReceipt(): TakeoverReceipt {
  return {
    ok: false, verified: false, reason: null, batch: null, basis: null, bundle: null,
    decision: null, inherited: [], trial: [], continued: [], issuing: [], evidence: [], devices: [],
  };
}

function citationKey(loc: Locator): string {
  return [loc.label, loc.offset, loc.size, loc.slot, loc.edition, loc.digest].join(":");
}

function directoryDigest(signature: string, excerpts: Excerpt[]): string {
  return hash(Buffer.from(JSON.stringify([
    signature,
    excerpts.slice().sort((a, b) => a.device.label.localeCompare(b.device.label)).map(excerpt => [
      excerpt.device.label, excerpt.device.serial, excerpt.device.digest, excerpt.device.closed,
      excerpt.entries.slice().sort((a, b) => a.position.offset - b.position.offset)
        .map(entry => [entry.position.offset, entry.position.size, entry.position.digest]),
    ]),
  ]))).toString("hex");
}

function excerptFor(certificate: Takeover, sources: Capsule[], deviceRef: DeviceRef): Excerpt {
  const matches = sources.filter(row => row.label === deviceRef.label);
  if (matches.length !== 1) throw new Error("device capsule missing: " + deviceRef.label);
  const capsule = matches[0];
  const state = index(capsule.bytes);
  if (state.serial.toString() !== deviceRef.serial || state.material !== deviceRef.digest ||
      state.closed !== deviceRef.closed) {
    throw new Error("device identity differs: " + deviceRef.label);
  }
  const positions = new Map(state.entries.map(entry => [entry.offset, entry]));
  const cited = certificate.related.filter(row => row.label === deviceRef.label);
  const entries = cited.map(loc => {
    const entry = positions.get(loc.offset);
    if (!entry || entry.size !== loc.size || entry.slot !== loc.slot || entry.edition !== loc.edition ||
        entry.fingerprint !== loc.digest) {
      throw new Error("cited original differs: " + loc.label + "@" + loc.offset);
    }
    return { position: loc, content: capsule.bytes.subarray(entry.offset, entry.offset + entry.size).toString("base64") };
  });
  return { device: deviceRef, entries };
}

/**
 * Packs only the records the takeover certificate cites. Unrelated material in
 * either capsule never enters the bundle, so the credential and the related
 * originals stay inside the 64 KiB transfer budget.
 */
export function packTakeover(input: Takeover, sources: Capsule[], limit = bundleLimit): TakeoverBundle {
  if (!Number.isSafeInteger(limit) || limit < 512 || limit > bundleLimit) throw new Error("invalid bundle cap");
  checkTakeover(input, sources);
  const known = new Set([input.old.label, input.successor.label]);
  for (const loc of [...input.related, ...input.evidence]) {
    if (!known.has(loc.label)) throw new Error("certificate references unknown device");
  }
  const excerpts = [input.old, input.successor].map(deviceRef => excerptFor(input, sources, deviceRef));
  const bundle: TakeoverBundle = {
    format: "coating-takeover/1", certificate: input, excerpts,
    digest: directoryDigest(input.signature, excerpts),
  };
  if (Buffer.byteLength(JSON.stringify(bundle)) + 1 > limit) throw new Error("bundle exceeds cap");
  return bundle;
}

function content(value: unknown, size: number): Buffer | undefined {
  if (typeof value !== "string" || value.length !== 4 * Math.ceil(size / 3) || /[^A-Za-z0-9+/=]/.test(value)) {
    return undefined;
  }
  const raw = Buffer.from(value, "base64");
  return raw.length === size && raw.toString("base64") === value ? raw : undefined;
}

/**
 * Verifies an offline takeover bundle and independently replays the cited
 * originals. The receipt exposes both devices' original coordinates plus the
 * inherited/trial/continued split recomputed by the receiving station itself.
 */
export function openTakeover(bundle: TakeoverBundle, cap = bundleLimit): TakeoverReceipt {
  const result = emptyReceipt();
  if (!Number.isSafeInteger(cap) || cap < 512 || cap > bundleLimit) {
    return { ...result, reason: "invalid bundle cap" };
  }
  if (!bundle || typeof bundle !== "object" || bundle.format !== "coating-takeover/1" ||
      !Array.isArray(bundle.excerpts) || bundle.excerpts.length !== 2) {
    return { ...result, reason: "bundle format or device count differs" };
  }
  let length: number;
  try {
    length = Buffer.byteLength(JSON.stringify(bundle));
  } catch {
    return { ...result, reason: "bundle is not serializable" };
  }
  if (length > cap) return { ...result, reason: "bundle exceeds cap" };
  if (!verifyTakeover(bundle.certificate)) return { ...result, reason: "certificate digest differs" };
  const certificate = bundle.certificate;
  if (!bundle.excerpts.every(excerpt => excerpt && device(excerpt.device) && Array.isArray(excerpt.entries))) {
    return { ...result, reason: "excerpt device differs from certificate" };
  }
  if (directoryDigest(certificate.signature, bundle.excerpts) !== bundle.digest) {
    return { ...result, reason: "bundle index digest differs" };
  }

  const expected = new Map(certificate.related.map(loc => [citationKey(loc), loc]));
  const refused = new Map(certificate.unfinished.map(item => [citationKey(item.position), item]));
  const items = new Map<string, Item[]>();
  const unfinished = new Map<string, Unfinished[]>();
  const originals = new Map<string, { position: Locator; value: Payload }[]>();
  for (const excerpt of bundle.excerpts) {
    if (!excerpt || !device(excerpt.device) || !Array.isArray(excerpt.entries) ||
        (excerpt.device.label !== certificate.old.label && excerpt.device.label !== certificate.successor.label) ||
        canonical(excerpt.device) !== canonical(excerpt.device.label === certificate.old.label
          ? certificate.old : certificate.successor) ||
        items.has(excerpt.device.label)) {
      return { ...result, reason: "excerpt device differs from certificate" };
    }
    const wanted = new Map(certificate.related.filter(loc => loc.label === excerpt.device.label)
      .map(loc => [citationKey(loc), loc]));
    const seen = new Set<string>();
    const rows: Item[] = [];
    const broken: Unfinished[] = [];
    const found: { position: Locator; value: Payload }[] = [];
    for (const entry of excerpt.entries as ExcerptEntry[]) {
      if (!entry || !locator(entry.position)) return { ...result, reason: "malformed excerpt entry" };
      const key = citationKey(entry.position);
      if (seen.has(key) || !wanted.has(key) || canonical(wanted.get(key)) !== canonical(entry.position) ||
          entry.position.label !== excerpt.device.label || entry.position.serial !== excerpt.device.serial) {
        return { ...result, reason: "attachment directory differs from certificate" };
      }
      seen.add(key);
      const raw = content(entry.content, entry.position.size);
      if (!raw || hash(raw).subarray(0, 16).toString("hex") !== entry.position.digest) {
        return { ...result, reason: "attachment damaged: " + entry.position.label + "@" + entry.position.offset };
      }
      let value: Payload;
      try {
        value = decode({
          slot: entry.position.slot, edition: entry.position.edition, batch: certificate.batch,
          offset: entry.position.offset, size: entry.position.size, fingerprint: entry.position.digest,
        }, raw);
      } catch {
        const mark = refused.get(key);
        if (!mark) {
          return { ...result, reason: "attachment damaged: " + entry.position.label + "@" + entry.position.offset };
        }
        broken.push({ ...mark });
        continue;
      }
      if (refused.has(key)) return { ...result, reason: "attachment decode differs from certificate" };
      rows.push({ batch: certificate.batch, value, from: entry.position, closedCapsule: excerpt.device.closed });
      found.push({ position: entry.position, value });
    }
    if (seen.size !== wanted.size) return { ...result, reason: "attachment incomplete" };
    items.set(excerpt.device.label, rows);
    unfinished.set(excerpt.device.label, broken.sort((a, b) => compareLocator(a.position, b.position)));
    originals.set(excerpt.device.label, found);
  }
  const decoded = [...items.values()].reduce((total, rows) => total + rows.length, 0);
  const rejected = [...unfinished.values()].reduce((total, rows) => total + rows.length, 0);
  if (expected.size !== decoded + rejected || refused.size !== rejected) {
    return { ...result, reason: "attachment incomplete" };
  }

  const replay = analyze(certificate.batch, {
    device: certificate.old, items: items.get(certificate.old.label) ?? [],
    unfinished: unfinished.get(certificate.old.label) ?? [],
  }, {
    device: certificate.successor, items: items.get(certificate.successor.label) ?? [],
    unfinished: unfinished.get(certificate.successor.label) ?? [],
  });
  if (canonical(replay) !== canonical(certificate)) {
    return { ...result, reason: "takeover replay differs" };
  }
  const issuing = issuingStages(replay);
  const devices = [certificate.old, certificate.successor].map(deviceRef => ({
    label: deviceRef.label, serial: deviceRef.serial, digest: deviceRef.digest,
    originals: (originals.get(deviceRef.label) ?? []).slice().sort((a, b) => a.position.offset - b.position.offset),
  }));
  return {
    ok: replay.decision === "accepted",
    verified: true,
    reason: replay.decision === "accepted" ? null : replay.reasons.join("; "),
    batch: certificate.batch,
    basis: certificate.signature,
    bundle: bundle.digest,
    decision: replay.decision,
    inherited: replay.inherited.map(row => row.sequence),
    trial: replay.trial.map(row => row.sequence),
    continued: replay.continued.map(row => row.sequence),
    issuing,
    evidence: replay.evidence,
    devices,
  };
}
