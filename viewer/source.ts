import schema from "../spec/source.schema.json" with { type: "json" };
import { check, decode, type Run, type Task } from "./trace.ts";
import { sha256 } from "../collector/pipe.ts";

export const maxSource = 8 * 1024 * 1024;
export async function sourceLines(
  run: Run,
  task: Task,
  descriptor: Uint8Array<ArrayBuffer>,
  bytes: Uint8Array<ArrayBuffer>,
) {
  const loc = task.location;
  if (!loc || loc.basis !== "direct" || !run.artifactSha256 || !run.sourceSha256)
    throw Error("Q02 · Direct location and build evidence required.");
  if (bytes.length > maxSource || descriptor.length > 65536)
    throw Error("Q02 · Source or descriptor exceeds its size limit.");
  const raw = decode(descriptor);
  check(schema, raw, "$");
  const info = raw as Record<string, string>;
  const expected = {
    build: run.build,
    artifactSha256: run.artifactSha256,
    sourceSha256: run.sourceSha256,
    module: loc.module,
    level: loc.level,
  };
  for (const [key, value] of Object.entries(expected)) {
    if (info[key] !== value) throw Error("Q02 · Mismatched " + key + ". Check the build and trace.");
  }
  return generatedLines(info.fileSha256, loc.line, bytes);
}
export async function generatedLines(hash: string, line: number, bytes: Uint8Array<ArrayBuffer>) {
  if (bytes.length > maxSource || !Number.isSafeInteger(line) || line < 1)
    throw Error("Q02 · Invalid source or line number.");
  if (hash !== (await sha256(bytes))) throw Error("Q02 · Source SHA-256 mismatch.");
  const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  if (text.includes("\0")) throw Error("Q02 · Expected UTF-8 source.");
  const lines = text.split(/\r\n?|\n/);
  if (!lines.at(-1)) lines.pop();
  if (line > lines.length) throw Error("Q02 · Referenced line is outside the file.");
  const start = Math.max(line - 6, 0);
  return lines
    .slice(start, line + 5)
    .map((s, i) => ({ line: start + i + 1, text: s, active: start + i + 1 === line }));
}
