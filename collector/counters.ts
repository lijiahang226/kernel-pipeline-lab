import { decode, limit } from "../viewer/trace.ts";
import { sha256 } from "./pipe.ts";

export const ratios = {
  aic_mac_ratio: "Cube · MAC",
  aic_mte1_ratio: "Cube · MTE1",
  aic_mte2_ratio: "Cube · MTE2",
  aic_mte3_ratio: "Cube · MTE3",
  aic_fixpipe_ratio: "Cube · FIXP",
  aic_scalar_ratio: "Cube · SCALAR",
  aiv_vec_ratio: "Vector · VECTOR",
  aiv_mte2_ratio: "Vector · MTE2",
  aiv_mte3_ratio: "Vector · MTE3",
  aiv_scalar_ratio: "Vector · SCALAR",
  "cube_utilization(%)": "cube_utilization(%)",
};
type Key = keyof typeof ratios;
const keys = Object.keys(ratios) as Key[];
interface Row {
  row: number;
  durationPs: number;
  ppm: Partial<Record<Key, number>>;
}
const format = "kernel-pipeline/counters-0.1";
export interface Counters {
  format: typeof format;
  origin: string;
  kernel: string;
  name: string;
  group: string;
  csvSha256: string;
  infoSha256: string;
  level: string;
  metrics: "ACL_AICORE_PIPE_UTILIZATION";
  traceSha256?: string;
  marker?: string;
  skipped?: number;
  calls: Row[];
}
export const isCounters = (x: unknown): x is Counters =>
  !!x && typeof x === "object" && "format" in x && x.format === format;
function requireData(ok: unknown, msg: string): asserts ok {
  if (!ok) throw Error("C01 · " + msg);
}
function exact(x: unknown, fields: string[]) {
  requireData(
    x && typeof x === "object" && !Array.isArray(x) && Object.keys(x).every((k) => fields.includes(k)),
    "Unexpected counter fields",
  );
}
export function validateCounters(x: unknown) {
  requireData(isCounters(x), "Choose a PipeUtilization report");
  exact(x, [
    "format",
    "origin",
    "kernel",
    "name",
    "group",
    "csvSha256",
    "infoSha256",
    "level",
    "metrics",
    "traceSha256",
    "marker",
    "skipped",
    "calls",
  ]);
  requireData(
    ["Level1", "Level2"].includes(x.level) && x.metrics === "ACL_AICORE_PIPE_UTILIZATION",
    "Expected Level1/2 with PipeUtilization",
  );
  requireData(
    [x.csvSha256, x.infoSha256].every((s) => typeof s === "string" && /^[a-f0-9]{64}$/.test(s)),
    "Invalid source digest",
  );
  requireData(
    [x.origin, x.kernel, x.name, x.group].every((s) => typeof s === "string" && s.trim() && s.length <= 512),
    "Missing name or origin",
  );
  requireData(Array.isArray(x.calls) && x.calls.length > 0 && x.calls.length <= 50000, "Select 1–50,000 calls");
  if (x.marker !== undefined || x.traceSha256 !== undefined || x.skipped !== undefined)
    requireData(
      typeof x.marker === "string" &&
        x.marker.length > 0 &&
        x.marker.length <= 512 &&
        typeof x.traceSha256 === "string" &&
        /^[a-f0-9]{64}$/.test(x.traceSha256) &&
        typeof x.skipped === "number" &&
        Number.isSafeInteger(x.skipped) &&
        x.skipped >= 0,
      "Invalid trace selection",
    );
  let prev = 0;
  for (const c of x.calls) {
    exact(c, ["row", "durationPs", "ppm"]);
    exact(c.ppm, keys);
    requireData(
      Number.isSafeInteger(c.row) && c.row > prev && Number.isSafeInteger(c.durationPs) && c.durationPs > 0,
      "Invalid row or duration",
    );
    prev = c.row;
    requireData(
      c.ppm.aic_mac_ratio !== undefined || c.ppm.aiv_vec_ratio !== undefined,
      "Missing MAC / Vector ratios at row " + c.row,
    );
    for (const v of Object.values(c.ppm))
      requireData(Number.isSafeInteger(v) && v >= 0 && v <= 1000000, "Ratio outside [0,1] at row " + c.row);
  }
  return x;
}

function* csv(text: string) {
  let row: string[] = [],
    value = "",
    quoted = false,
    closed = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quoted) {
      if (c !== '"') value += c;
      else if (text[i + 1] === '"') {
        value += '"';
        i++;
      } else {
        quoted = false;
        closed = true;
      }
    } else if (c === "," || c === "\n" || c === "\r") {
      row.push(value.trim());
      value = "";
      closed = false;
      if (c !== ",") {
        if (c === "\r" && text[i + 1] === "\n") i++;
        if (row.length > 1 || row[0]) yield row;
        row = [];
      }
    } else if (c === '"' && !value && !closed) quoted = true;
    else {
      requireData(!closed && c !== '"', "Invalid CSV quoting");
      value += c;
    }
    requireData(row.length <= 1024 && value.length <= 1048576, "CSV field limit exceeded");
  }
  requireData(!quoted, "Unclosed CSV string");
  if (value || row.length || closed) yield [...row, value.trim()];
}
function scaled(value: string, digits: number, label: string) {
  const parts = /^(\d+)(?:\.(\d+))?$/.exec(value);
  requireData(parts, "Expected unsigned decimal " + label);
  const tail = (parts[2] ?? "").replace(/0+$/, "");
  requireData(tail.length <= digits, "Excess precision for " + label);
  return Number(parts[1] + tail.padEnd(digits, "0"));
}
function config(input: unknown) {
  const exp = (input as { config?: { experimental_config?: Record<string, unknown> } })?.config
    ?.experimental_config;
  const level = exp?._profiler_level,
    metrics = exp?._aic_metrics;
  requireData(
    (level === "Level1" || level === "Level2") && metrics === "ACL_AICORE_PIPE_UTILIZATION",
    "Select matching profiler_info.json with Level1 or Level2 PipeUtilization",
  );
  return { level, metrics } as const;
}

function readTimeline(trace: Uint8Array) {
  requireData(trace.length <= limit, "Limit trace_view.json to 64 MiB");
  const events = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(trace));
  requireData(
    Array.isArray(events) && events.every((e) => e && typeof e === "object"),
    "Expected trace_view.json event array",
  );
  return events;
}
export function markerOptions(trace: Uint8Array) {
  const options = new Map<string, number>();
  for (const e of readTimeline(trace)) {
    if (
      e.ph === "X" &&
      e.cat === "cpu_op" &&
      typeof e.name === "string" &&
      e.name.length <= 512 &&
      (options.size < 2048 || options.has(e.name))
    )
      options.set(e.name, (options.get(e.name) ?? 0) + 1);
  }
  return options;
}
export async function collectCounters(bytes: Uint8Array<ArrayBuffer>, info: Uint8Array<ArrayBuffer>) {
  requireData(bytes.length + info.length <= limit, "Limit inputs to 64 MiB total");
  const evidence = config(decode(info));
  const rows = csv(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  const header = rows.next().value as string[] | undefined;
  requireData(
    header &&
      header.includes("Name") &&
      header.includes("Duration(us)") &&
      keys.some((k) => header.includes(k)),
    "Expected kernel_details.csv with pipeline ratios",
  );
  const fields = new Map(header.map((k, i) => [k, i]));
  requireData(header.length === fields.size, "Duplicate CSV headers");
  const raw = new Map<string, { name: string; group: string; rows: number[] }>();
  const all = new Map<number, string[]>();
  let index = 0;
  const read = (r: string[], k: string) => r[fields.get(k) ?? -1] ?? "";
  const absent = (s: string) => !s || /^(N\/A|NA|null|-)$/i.test(s);
  for (const r of rows) {
    index++;
    requireData(r.length === header.length, "CSV width differs at data row " + index);
    if (absent(read(r, "aic_mac_ratio")) && absent(read(r, "aiv_vec_ratio"))) continue;
    const name = read(r, "Name");
    requireData(name && name.length <= 512, "Invalid kernel name");
    const sig = JSON.stringify(
      [
        "Name",
        "Device_id",
        "Model ID",
        "Stream ID",
        "Type",
        "Accelerator Core",
        "Block Num",
        "Mix Block Num",
        "Input Shapes",
        "Input Data Types",
        "Input Formats",
        "Output Shapes",
        "Output Data Types",
        "Output Formats",
        "HF32 Eligible",
      ].map((k) => read(r, k)),
    );
    if (!raw.has(sig)) {
      const field = (k: string, label: string) =>
        absent(read(r, k)) ? undefined : label + " " + read(r, k).slice(0, 64);
      const group = [
        field("Device_id", "Device"),
        field("Stream ID", "Stream"),
        field("Block Num", "Blocks"),
        field("Mix Block Num", "Mix"),
        field("Input Shapes", "Input") ?? "Input shape unavailable",
      ]
        .filter(Boolean)
        .join(" · ");
      raw.set(sig, { name, group, rows: [] });
    }
    raw.get(sig)!.rows.push(index);
    all.set(index, r);
    requireData(raw.size <= 8192 && all.size <= 200000, "Narrow the selected capture");
  }
  requireData(raw.size, "No rows with Cube MAC or Vector ratios");
  const groups = [...raw.values()];
  const csvSha256 = await sha256(bytes),
    infoSha256 = await sha256(info);
  return {
    groups,
    async marked(name: string, trace: Uint8Array<ArrayBuffer>, marker: string, skip: number, origin?: string) {
      const events = readTimeline(trace);
      requireData(
        marker.trim() && Number.isSafeInteger(skip) && skip >= 0,
        "Expected a trace_view.json array, marker and non-negative skip",
      );
      const windows = events.filter((e) => e.ph === "X" && e.name === marker && (!e.cat || e.cat === "cpu_op"));
      requireData(
        windows.length > skip && windows.length <= 50000,
        "Marker missing or skip consumes every call",
      );
      const stamp = (s: string) => {
        requireData(
          typeof s === "string" && /^\d{1,20}(\.\d{1,6})?$/.test(s.trim()),
          "Expected precise timestamp strings",
        );
        const [us, frac = ""] = s.trim().split(".");
        return BigInt(us) * 1000000n + BigInt(frac.padEnd(6, "0"));
      };
      const durations = (e: { dur: number }) => scaled(String(e.dur), 6, "trace duration");
      const intervals = windows
        .map((e) => ({ pid: e.pid, tid: e.tid, start: stamp(e.ts), end: stamp(e.ts) + BigInt(durations(e)) }))
        .sort((a, b) => (a.start < b.start ? -1 : 1));
      requireData(
        intervals.every(
          (t, i) =>
            t.tid !== undefined &&
            t.tid === intervals[0].tid &&
            t.pid === intervals[0].pid &&
            (!i || t.start >= intervals[i - 1].end),
        ),
        "Expected non-overlapping markers on a single thread",
      );
      // CANN launch events can occupy a separate trace lane from Python on the same host thread.
      const cann = new Set(
        events
          .filter((e) => e.ph === "M" && e.name === "process_name" && e.args?.name === "CANN")
          .map((e) => e.pid),
      );
      const ids = new Map<number, number>();
      for (const e of events) {
        if (
          e.ph !== "X" ||
          typeof e.name !== "string" ||
          !e.name.includes("LaunchKernel") ||
          e.tid !== intervals[0].tid ||
          (e.pid !== intervals[0].pid && !cann.has(e.pid))
        )
          continue;
        const t = stamp(e.ts);
        let lo = 0,
          hi = intervals.length;
        while (lo < hi) {
          const mid = (lo + hi) >> 1;
          if (intervals[mid].end <= t) lo = mid + 1;
          else hi = mid;
        }
        if (lo === intervals.length || intervals[lo].start > t) continue;
        const id = e.args?.connection_id;
        requireData(Number.isSafeInteger(id) && id >= 0 && !ids.has(id), "Ambiguous launch connection");
        ids.set(id, lo);
      }
      const key = (time: string, stream: string, task: string) => [stamp(time), stream, task].join("/");
      const byKey = new Map<string, number>();
      for (const [row, r] of all) {
        if (read(r, "Name") !== name) continue;
        const k = key(read(r, "Start Time(us)"), read(r, "Stream ID"), read(r, "Task ID"));
        requireData(!byKey.has(k), "Ambiguous CSV task");
        byKey.set(k, row);
      }
      const found = new Map<number, number>();
      for (const e of events) {
        if (e.name !== name || e.ph !== "X" || !ids.has(e.args?.connection_id)) continue;
        const pos = ids.get(e.args.connection_id)!;
        const row = byKey.get(key(e.ts, String(e.args["Physic Stream Id"]), String(e.args["Task Id"])));
        // The CSV has ns resolution while trace durations can include fractional ns.
        requireData(
          row !== undefined &&
            !found.has(pos) &&
            Math.abs(durations(e) - scaled(read(all.get(row)!, "Duration(us)"), 6, "CSV duration")) < 1000,
          "Trace and CSV disagree or marker has multiple matching calls",
        );
        found.set(pos, row);
      }
      requireData(found.size === intervals.length, "Expected exactly one matching device task per marker");
      const selection = intervals
        .slice(skip)
        .map((_, i) => found.get(i + skip)!)
        .sort((a, b) => a - b);
      const f = this.select(name, selection, origin);
      return validateCounters({ ...f, marker, skipped: skip, traceSha256: await sha256(trace) });
    },
    select(name: string, selection?: number[], origin = "PipeUtilization") {
      if (selection)
        requireData(
          selection.length &&
            selection.every((v, i) => Number.isSafeInteger(v) && v > 0 && (!i || selection[i - 1] < v)),
          "Use increasing data row numbers from 1",
        );
      const matching = groups.filter((g) => g.name === name && (!selection || g.rows.includes(selection[0])));
      requireData(matching.length === 1, "Select one kernel and launch group using --kernel and --rows");
      const valid = new Set(matching[0].rows);
      const calls = (selection ?? matching[0].rows).map((row) => {
        requireData(
          valid.has(row),
          "Different kernel, device, stream, shape or missing metrics at data row " + row,
        );
        const r = all.get(row)!,
          ppm: Row["ppm"] = {};
        for (const k of keys) {
          const value = read(r, k);
          if (absent(value)) continue;
          ppm[k] = scaled(value, k === "cube_utilization(%)" ? 4 : 6, k + " at row " + row);
        }
        return { row, durationPs: scaled(read(r, "Duration(us)"), 6, "duration"), ppm };
      });
      return validateCounters({
        format,
        origin,
        kernel: name,
        name,
        group: matching[0].group,
        csvSha256,
        infoSha256,
        ...evidence,
        calls,
      });
    },
  };
}
function quantile(sorted: number[], percentile: number) {
  const position = (sorted.length - 1) * percentile;
  const lo = Math.floor(position);
  return sorted[lo] + (sorted[Math.ceil(position)] - sorted[lo]) * (position - lo);
}
const median = (values: number[]) => quantile(values.sort((a, b) => a - b), 0.5);

export const durationRule = {
  minCalls: 8,
  iqrMultiplier: 1.5,
  minExcessPercent: 5,
};

export function summarizeCounters(raw: unknown) {
  const f = validateCounters(raw),
    durations = f.calls.map((c) => c.durationPs).sort((a, b) => a - b);
  const durationPs = quantile(durations, 0.5),
    q1Ps = quantile(durations, 0.25),
    q3Ps = quantile(durations, 0.75);
  const thresholdPs = durations.length < durationRule.minCalls
    ? undefined
    : Math.max(
        q3Ps + durationRule.iqrMultiplier * (q3Ps - q1Ps),
        durationPs + (durationPs * durationRule.minExcessPercent) / 100,
      );
  const slow = f.calls.filter((c) => thresholdPs !== undefined && c.durationPs > thresholdPs);
  const other = !slow.length || thresholdPs === undefined ? [] : f.calls.filter((c) => c.durationPs <= thresholdPs);
  const measures = keys.flatMap((key) => {
    const values = f.calls.flatMap((c) => (c.ppm[key] === undefined ? [] : [c.ppm[key]!]));
    if (!values.length) return [];
    const split = slow.length && values.length === f.calls.length
      ? {
          slow: median(slow.map((c) => c.ppm[key]!)) / 1e6,
          other: median(other.map((c) => c.ppm[key]!)) / 1e6,
        }
      : undefined;
    return [
      {
        key,
        label: ratios[key],
        split,
        median: median(values) / 1e6,
        min: Math.min(...values) / 1e6,
        max: Math.max(...values) / 1e6,
        count: values.length,
      },
    ];
  });
  const engines = measures.filter((s) => s.key !== "cube_utilization(%)");
  const leaders = ["aic", "aiv"].flatMap((prefix) => {
    const complete = engines.filter((s) => s.key.startsWith(prefix) && s.count === f.calls.length);
    const peak = Math.max(0, ...complete.map((s) => s.median));
    return complete.filter((s) => peak > 0 && s.median === peak);
  });
  return {
    durationPs,
    minPs: durations[0],
    maxPs: durations.at(-1)!,
    p95Ps: quantile(durations, 0.95),
    maxRow: f.calls.find((c) => c.durationPs === durations.at(-1))!.row,
    tail: { q1Ps, q3Ps, thresholdPs, slowRows: slow.map((c) => c.row) },
    measures,
    leaders,
  };
}
