import instrSchema from "../spec/instr.schema.json" with { type: "json" };
import schema from "../spec/pipe.schema.json" with { type: "json" };
import { check, decode, DecimalTick, maxTick, type Run, type Task } from "../viewer/trace.ts";

interface DeviceRecord {
  core: string;
  pipe: string;
  begin: number;
  end: number;
  marker?: string;
  ordinal?: number;
  site?: number;
  opcode?: string;
  line?: number;
}
const instructionFormat = "kernel-pipeline/instr-0.1";
export interface PipeCapture {
  format: "kernel-pipeline/pipe-0.1" | typeof instructionFormat;
  extras?: number;
  generatedSha256?: string;
  logSha256?: string;
  loss?: "reported";
  unit: "ps";
  kernel?: string;
  durationPs?: number;
  sourceSha256: string;
  infoSha256?: string;
  artifactSha256?: string;
  records: DeviceRecord[];
}
export const isCapture = (v: unknown): v is PipeCapture =>
  !!v &&
  typeof v === "object" &&
  "format" in v &&
  (v.format === "kernel-pipeline/pipe-0.1" || v.format === instructionFormat);
export const isInstruction = (file?: PipeCapture) => file?.format === instructionFormat;
export const kindOf = (file: PipeCapture) => (isInstruction(file) ? "InstrTimeline" : "PipeTimeline");
const isRawPipe = (v: unknown): v is Record<string, unknown> =>
  !!v && typeof v === "object" && "traceEvents" in v;

export async function sha256(bytes: Uint8Array<ArrayBuffer>) {
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(digest), (n) => n.toString(16).padStart(2, "0")).join("");
}
function invalid(field: string): never {
  throw Error("P01 · " + field + " · Expected msprof op PipeTimeline or InstrTimeline schemaVersion 1.");
}

// Chrome trace ts and dur are microseconds. Sum decimal values before rounding either endpoint.
function decimal(v: unknown, path: string) {
  if (!(v instanceof DecimalTick) || v.text.length > 54) invalid(path);
  const m = /^(\d+)(?:\.(\d+))?(?:[eE]([+-]?\d+))?$/.exec(v.text);
  if (!m || Math.abs(Number(m[3] ?? 0)) > 36) invalid(path);
  const frac = m[2] ?? "";
  return { digits: BigInt(m[1] + frac), power: 6 + Number(m[3] ?? 0) - frac.length };
}
function range(ts: unknown, dur: unknown, path: string) {
  const t = decimal(ts, path + ".ts"),
    d = decimal(dur, path + ".dur");
  const exponent = Math.min(t.power, d.power, 0);
  const div = 10n ** BigInt(-exponent);
  const a = t.digits * 10n ** BigInt(t.power - exponent);
  const b = a + d.digits * 10n ** BigInt(d.power - exponent);
  const round = (v: bigint) => Number((v + div / 2n) / div);
  const begin = round(a),
    end = round(b);
  if (end > maxTick || begin >= end) invalid(path + " (invalid or sub-picosecond interval)");
  return { begin, end };
}

function readInfo(bytes: Uint8Array<ArrayBuffer>) {
  if (bytes.length > 65536) invalid("OpBasicInfo.csv size");
  const lines = new TextDecoder("utf-8", { fatal: true }).decode(bytes).trim().split(/\r?\n/);
  if (lines.length !== 2 || lines.some((s) => s.includes('"')))
    invalid("OpBasicInfo.csv (one unquoted row required)");
  const header = lines[0].split(",").map((s) => s.trim()),
    values = lines[1].split(",").map((s) => s.trim());
  const fields = header.filter(Boolean);
  if (header.length !== values.length || new Set(fields).size !== fields.length)
    invalid("OpBasicInfo.csv columns");
  const kernel = values[header.indexOf("Op Name")];
  const duration = values[header.indexOf("Task Duration(us)")];
  if (!kernel || !duration) invalid("Op Name / Task Duration(us)");
  return { kernel, durationPs: range(new DecimalTick("0"), new DecimalTick(duration), "OpBasicInfo.csv").end };
}

function instructionRole(name: string, pipe: string) {
  if (pipe === "CUBE" && name === "MMAD") return "compute";
  if (pipe === "VECTOR" && ["VF_SIMT", "VF"].includes(name)) return "compute";
  if (pipe === "MTE2" && name.startsWith("MOV_OUT_TO_")) return "load";
  if (pipe === "MTE3" && name.startsWith("MOV_UB_TO_OUT")) return "store";
  return "other";
}
function debugLine(code: string) {
  const frames = code.split(/\r?\n/).filter((s) => /(?:^|[\\/])tl_kernel\.asc:/.test(s));
  if (frames.length !== 1) return {};
  const loc = /(?:^|[\\/])tl_kernel\.asc:([1-9][0-9]{0,6})$/.exec(frames[0]);
  return loc ? { line: Number(loc[1]) } : {};
}

function verifyLog(log: Uint8Array<ArrayBuffer>, info?: Uint8Array<ArrayBuffer>) {
  if (!info || log.length > 4 * 1024 * 1024)
    invalid("Use the matching OpBasicInfo.csv and a profiler log up to 4 MiB");
  const s = new TextDecoder("utf-8", { fatal: true }).decode(log);
  const lines = new TextDecoder("utf-8", { fatal: true }).decode(info).trim().split(/\r?\n/);
  const header = lines[0].split(",").map((x) => x.trim()),
    values = lines[1].split(",").map((x) => x.trim());
  const rows = s.split(/\r?\n/).map((x) => x.trim());
  for (const key of ["Op Name", "Task Duration(us)", "Device Id", "Pid"]) {
    const prefix = key + ":";
    const fields = rows.filter((x) => x.startsWith(prefix));
    const value = fields[0]?.slice(prefix.length).trim();
    const expected = values[header.indexOf(key)];
    // Application replay emits an empty PID in the log and NA in the CSV.
    if (fields.length === 1 && key === "Pid" && value === "" && expected === "NA") continue;
    if (fields.length !== 1 || !value || value !== expected)
      invalid("Profiler log and basic info disagree on " + key);
  }
  return /data\s+loss|data\s+lost|dropped\s+(?:records|events)/i.test(s);
}

function warpEntry(v: Record<string, unknown>, path: string) {
  if (typeof v.pid !== "string" || !/^warp\.core[0-9]{1,5}\.veccore[01]$/.test(v.pid)) return false;
  if (typeof v.tid !== "string" || !/^Warp \d{1,3}$/.test(v.tid) || !v.args || typeof v.args !== "object")
    invalid(path);
  const id = Number(v.tid.split(" ")[1]),
    a = v.args as Record<string, unknown>;
  if (
    v.ph === "M" &&
    v.name === "thread_sort_index" &&
    Object.keys(a).length === 1 &&
    a.sort_index === id &&
    !("ts" in v) &&
    !("dur" in v)
  )
    return true;
  if (
    v.ph !== "X" ||
    v.name !== "Warp_" + id ||
    a.warp_id !== id ||
    Object.keys(a).length !== 4 ||
    !["block_id", "core_id", "core_type"].every((k) => Number.isSafeInteger(a[k]))
  )
    invalid(path);
  range(v.ts, v.dur, path);
  return true;
}

function convert(events: Record<string, unknown>[]) {
  const records: DeviceRecord[] = [];
  const sites = new Map<string, number>();
  let instructions = false,
    activity = false,
    extras = 0;
  for (const [i, event] of events.entries()) {
    const path = "traceEvents[" + i + "]";
    if (
      !event ||
      typeof event !== "object" ||
      typeof event.name !== "string" ||
      typeof event.tid !== "string" ||
      typeof event.pid !== "string" ||
      ("cname" in event && typeof event.cname !== "string") ||
      Object.keys(event).some((k) => !["ts", "dur", "ph", "pid", "tid", "name", "cname", "args"].includes(k))
    )
      invalid(path);
    if (warpEntry(event, path)) {
      extras++;
      continue;
    }
    if (event.ph !== "X") invalid(path);
    const record = { core: event.pid, pipe: event.tid, ...range(event.ts, event.dur, path) };
    if ("args" in event) {
      instructions = true;
      const a = event.args as Record<string, unknown>;
      if (
        !a ||
        typeof a !== "object" ||
        Object.keys(a).length !== 2 ||
        typeof a.code !== "string" ||
        typeof a.pc_addr !== "string" ||
        !/^0x[0-9a-fA-F]{1,16}$/.test(a.pc_addr)
      )
        invalid(path + ".args");
      // Keep equality within this capture without persisting addresses or source paths.
      const key = JSON.stringify([event.pid, event.name, BigInt(a.pc_addr).toString(16)]);
      if (!sites.has(key)) sites.set(key, sites.size + 1);
      records.push({ ...record, ordinal: i, opcode: event.name, site: sites.get(key)!, ...debugLine(a.code) });
    } else {
      activity = true;
      records.push({ ...record, ordinal: i, ...(event.name === event.tid ? {} : { marker: event.name }) });
    }
  }
  if (activity === instructions) invalid("Expected one kind of device timeline");
  if (!instructions && !extras) for (const r of records) delete r.ordinal;
  return instructions
    ? { format: "kernel-pipeline/instr-0.1", records, extras }
    : { format: "kernel-pipeline/pipe-0.1", records, ...(extras ? { extras } : {}) };
}

export function parsePipe(value: unknown): PipeCapture {
  const instr = isCapture(value) && isInstruction(value);
  check(instr ? instrSchema : schema, value, "$");
  const file = value as PipeCapture;
  if ([file.kernel, file.durationPs, file.infoSha256].filter((v) => v !== undefined).length % 3 !== 0)
    invalid("Incomplete basic information");
  if ((file.loss && !file.logSha256) || (file.logSha256 && !file.infoSha256))
    invalid("Incomplete log metadata");
  const size = file.records.length + (file.extras ?? 0);
  if (size > 500000) invalid("traceEvents");
  if (file.generatedSha256 && (!file.artifactSha256 || !file.records.some((r) => r.line)))
    invalid("Generated source needs artifact and unique line information");
  const sites = new Map<number, DeviceRecord>();
  const cores = new Set<string>();
  for (const [i, r] of file.records.entries()) {
    cores.add(r.core);
    if (
      (r.ordinal !== undefined) !== (file.extras !== undefined) ||
      (r.ordinal !== undefined && (r.ordinal >= size || r.ordinal <= (file.records[i - 1]?.ordinal ?? -1)))
    )
      invalid("records[" + i + "].ordinal");
    if (instr) {
      const prev = sites.get(r.site!);
      if (prev && (prev.core !== r.core || prev.opcode !== r.opcode || prev.line !== r.line))
        invalid("Inconsistent instruction site");
      if (!prev && r.site !== sites.size + 1) invalid("Unexpected instruction site");
      sites.set(r.site!, r);
    }
    if (r.end <= r.begin || (r.marker && r.pipe !== "SCALAR")) invalid("records[" + i + "]");
    if (
      (r.pipe === "CUBE" && !r.core.endsWith(".cubecore")) ||
      (r.pipe === "VECTOR" && r.core.endsWith(".cubecore"))
    )
      invalid("records[" + i + "].core");
    if (file.durationPs && r.end > file.durationPs)
      throw Error(
        "P02 · Pipe activity exceeds the supplied task duration. Check that both files belong to the same launch.",
      );
  }
  if (cores.size > 1024) invalid("core count");
  return file;
}

export async function readInput(
  bytes: Uint8Array<ArrayBuffer>,
  options: {
    info?: Uint8Array<ArrayBuffer>;
    log?: Uint8Array<ArrayBuffer>;
    generated?: Uint8Array<ArrayBuffer>;
    artifactSha256?: string;
    requireRaw?: boolean;
  } = {},
): Promise<unknown> {
  const { info, log, generated, artifactSha256, requireRaw } = options;
  const raw = decode(bytes);
  if (!isRawPipe(raw)) {
    if (requireRaw || info || log || generated || artifactSha256)
      invalid("Select an original device trace.json");
    return raw;
  }
  if (
    !raw ||
    raw.schemaVersion !== 1 ||
    raw.profilingType !== "op" ||
    raw.displayTimeUnit !== "ns" ||
    Object.keys(raw).some(
      (k) => !["schemaVersion", "profilingType", "displayTimeUnit", "traceEvents"].includes(k),
    )
  )
    invalid("trace.json header");
  if (!Array.isArray(raw.traceEvents) || !raw.traceEvents.length || raw.traceEvents.length > 500000)
    invalid("traceEvents");
  const basic = info ? { ...readInfo(info), infoSha256: await sha256(info) } : {};
  const loss = log && verifyLog(log, info);
  const timeline = convert(raw.traceEvents);
  if (generated) {
    if (generated.byteLength > 8 * 1024 * 1024 || timeline.format !== instructionFormat)
      invalid("Expected InstrTimeline and generated source up to 8 MiB");
    const code = new TextDecoder("utf-8", { fatal: true }).decode(generated);
    const lines = code.split(/\r\n?|\n/);
    if (!lines.at(-1)) lines.pop();
    if (code.includes("\0") || timeline.records.some((r) => r.line && r.line > lines.length))
      invalid("Invalid generated source or out-of-range line");
  }
  return parsePipe({
    ...timeline,
    ...(generated ? { generatedSha256: await sha256(generated) } : {}),
    ...basic,
    ...(log ? { logSha256: await sha256(log) } : {}),
    ...(loss ? { loss: "reported" } : {}),
    unit: "ps",
    sourceSha256: await sha256(bytes),

    ...(artifactSha256 ? { artifactSha256 } : {}),
  });
}
const roles: Record<string, string> = { MTE2: "load", MTE3: "store", CUBE: "compute", VECTOR: "compute" };
export function recordRole({ opcode, pipe, marker }: Pick<DeviceRecord, "opcode" | "pipe" | "marker">) {
  return opcode ? instructionRole(opcode, pipe) : (marker ?? roles[pipe] ?? pipe);
}
export function projectPipe(file: PipeCapture) {
  const instr = isInstruction(file);
  const events: Task[] = file.records.map(
    ({ core, pipe, begin, end, marker, ordinal, opcode, site, line }, i) => ({
      id: "p" + i,
      record: "traceEvents[" + (ordinal ?? i) + "]",
      ...(opcode ? { opcode, site } : {}),
      ...(line
        ? { location: { module: "tl_kernel.asc", line, basis: "direct" as const, level: "generated" as const } }
        : {}),
      core,
      pipe: marker ? "MARK" : pipe,
      begin,
      end,
      step: recordRole({ opcode, pipe, marker }),
    }),
  );
  const stop = file.durationPs ?? events.reduce((n, e) => Math.max(n, e.end), 0);
  const run: Run = {
    id: "A",
    variant: instr ? "Instructions" : "Pipe activity",
    evidence: "device",
    grain: instr ? "instruction" : "pipe",
    producer: "msprof op · " + kindOf(file) + " v1",
    build: file.artifactSha256 ? "supplied-artifact" : "Unverified",
    sourceSha256: file.sourceSha256,
    artifactSha256: file.artifactSha256,
    conditions: {
      target: "Ascend",
      runtime: "Unknown",
      coreGroup: "Sampled",
      context: "Unknown",
      launch: "Single capture",
      setting: "Unknown",
    },
    clock: { unit: "ps", domain: "capture", window: [0, stop] },
    coverage: {
      state: file.loss ? "partial" : "unknown",
      warnings: [file.loss ? "Data loss reported by profiler." : "No proof of complete coverage."],
    },
    events,
    edges: [],
  };
  return { workload: { kernel: file.kernel ?? kindOf(file) }, runs: [run] };
}
export function ns(ps: number) {
  const prefix = Math.floor(ps / 1000);
  return ps % 1000
    ? prefix +
        "." +
        String(ps % 1000)
          .padStart(3, "0")
          .replace(/0+$/, "")
    : String(prefix);
}
export function toPs(input: string) {
  if (!/^\d+(\.\d{1,3})?$/.test(input)) return NaN;
  const [whole, fraction = ""] = input.split(".");
  const n = Number(whole) * 1000 + Number(fraction.padEnd(3, "0"));
  return Number.isSafeInteger(n) ? n : NaN;
}
