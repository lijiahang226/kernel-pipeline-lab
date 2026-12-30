import { build } from "esbuild";
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { createHash } from "node:crypto";
import { isIPv4 } from "node:net";
import { resolve, relative, join, isAbsolute } from "node:path";
import { inspectPython } from "./collector/python.ts";
import { analyzeGrid } from "./collector/source.ts";
const read = (p) => readFileSync(p, "utf8");
const sampleFile = inspectPython(read("examples/blend.py"));
const sample = await analyzeGrid(sampleFile, sampleFile.kernels[0], "blend.py", {
  chip: "Ascend 950DT",
  block: 0,
  inputs: { rounds: 4, width: 128 },
});
sample.origin = "Synthetic example · Ascend 950DT";
const result = await build({
  define: { __DEMO__: JSON.stringify(sample) },
  metafile: true,
  entryPoints: ["viewer/app.ts"],
  bundle: true,
  minifyWhitespace: true,
  write: false,
  platform: "browser",
  target: "es2022",
  format: "iife",
  legalComments: "inline",
  charset: "utf8",
});
const hash = (data) => createHash("sha256").update(data).digest("hex");
const lock = JSON.parse(read("package-lock.json"));
const inputs = Object.keys(result.metafile.inputs);
const modules = [
  ...new Set(
    inputs
      .filter((p) => p.startsWith("node_modules/"))
      .map((p) => p.match(/^node_modules\/@lezer\/(common|highlight|lr|python)\//)?.[1]),
  ),
].sort();
if (modules.join(",") !== "common,highlight,lr,python")
  throw Error("Check the set of third-party bundle inputs.");
const components = modules.map((id) => {
  const dir = "node_modules/@lezer/" + id;
  const { name, version, license } = JSON.parse(read(dir + "/package.json"));
  if (name !== "@lezer/" + id || version !== lock.packages[dir].version || license !== "MIT")
    throw Error("Review component " + dir);
  const text = read(dir + "/LICENSE");
  return { name, version, license, text, noticeSha256: hash(text) };
});
const projectLicense = read("LICENSE");
const notices = components
  .map((c) => c.name + " " + c.version + " · " + c.license + "\n" + c.text)
  .join("\n\n");
if (notices !== read("THIRD_PARTY_NOTICES.txt"))
  throw Error("Update THIRD_PARTY_NOTICES.txt for bundled dependencies.");
const licenses =
  "/* KernelTempo · Apache-2.0\n" +
  projectLicense +
  "\n*/\n" +
  components.map((c) => "/* " + c.name + "\n" + c.text + "\n*/").join("\n");
const json = JSON.stringify({ trace: sample }).replaceAll("<", "\\u003c");
const html = read("viewer/shell.html")
  .replace("/*STYLE*/", () => read("viewer/style.css"))
  .replace("/*DATA*/", () => json)
  .replace(
    "/*APP*/",
    () => licenses + "\n" + result.outputFiles[0].text.replace(/<\/script/gi, "<\\/script"),
  );
const worker = process.env.KERNELTEMPO_WORKER_ORIGIN?.trim() ?? "";
if (worker && !/^https:\/\/kerneltempo-public\.[a-z0-9][a-z0-9-]{0,61}[a-z0-9]\.workers\.dev$/.test(worker))
  throw Error("Expected the HTTPS workers.dev origin of kerneltempo-public without a path.");
const [entry] = (
  await build({
    entryPoints: ["viewer/github-pane.ts"],
    define: { __WORKER_ORIGIN__: JSON.stringify(worker) },
    bundle: true,
    minifyWhitespace: true,
    write: false,
    platform: "browser",
    target: "es2022",
    format: "iife",
    charset: "utf8",
  })
).outputFiles;
// Capture the offline shell before parsing any network controls.
const online = html
  .replace("default-src 'none'; ", "default-src 'none'; connect-src " + (worker ? worker + " " : "") + "https://api.github.com; ")
  .replace(
    "</body>",
    () =>
      "<style>" +
      read("viewer/home.css") +
      "</style>\n" +
      read("viewer/home.html") +
      "\n<script>" +
      entry.text.replace(/<\/script/gi, "<\\/script") +
      "</script>\n</body>",
  );
function checkPublicFiles(files) {
  for (const [file, text] of Object.entries(files)) {
    const addresses = text.match(/(?<![\d.])(?:\d{1,3}\.){3}\d{1,3}(?![\d.])/g) ?? [];
    if (
      addresses.some((ip) => isIPv4(ip) && !ip.startsWith("127.")) ||
      /\b(?:npu-smi|hccn_tool|npu[_-]?(?:uuid|serial)|device_serial_number)\b|\b(?:profiler_info_\d+|PROF_\d{5,})|\/dev\/davinci\d*|\b[0-9a-f]{4}:[0-9a-f]{2}:[0-9a-f]{2}\.[0-7]\b/i.test(
        text,
      )
    )
      throw Error("Check for machine addresses, device identifiers or profiling data in " + file);
    if (
      /github\.com\/[\w.-]+\/[\w.-]+\/(?:pull\/\d+|(?:commit|blob)\/[a-f\d]{40})|#kpl=\d+\.[\w-]{15,}|file:\/\/\/|[a-z]:[\\/]+(?:users|projects)[\\/]|\/(?:home|root)\/|sourceMappingURL=|<script\b[^>]*\bsrc\s*=/i.test(
        text,
      )
    )
      throw Error("Unexpected content in " + file);
  }
}
checkPublicFiles({ "index.html": online, "offline.html": html });
writeFileSync("offline.html", html);
writeFileSync("index.html", online);
writeFileSync(
  "github.html",
  `<!doctype html><meta charset="utf-8"><title>KernelTempo</title>
<a href="index.html">Open KernelTempo</a>
<script>location.replace("index.html"+location.search+location.hash)</script>\n`,
);
if (["--package", "--site"].includes(process.argv[2])) {
  const target = process.argv[3];
  if (!target) throw Error("Specify a new output directory outside the project.");
  const output = resolve(target),
    rel = relative(process.cwd(), output);
  if (!isAbsolute(rel) && !/^\.\.(?:[\\/]|$)/.test(rel))
    throw Error("Use a new folder outside the source tree.");
  if (
    inputs.some(
      (p) =>
        !(
          /^(viewer|collector)\/[^/]+\.ts$/.test(p) ||
          /^spec\/[^/]+\.schema\.json$/.test(p) ||
          p === "<define:__DEMO__>" ||
          p === "examples/input-slots.json" ||
          p.startsWith("node_modules/@lezer/")
        ),
    )
  )
    throw Error("Unreviewed source in viewer bundle.");
  if (process.argv[2] === "--site") {
    mkdirSync(output);
    writeFileSync(join(output, "index.html"), online, { flag: "wx" });
    console.log("Created static site at " + output);
    process.exit(0);
  }
  const files = {
    "index.html": html,
    LICENSE: projectLicense,
    "README.md": read("docs/OFFLINE.md"),
    "THIRD_PARTY_NOTICES.txt": notices,
    "blend.py": read("examples/blend.py"),
    "blend_serial.py": read("examples/blend_serial.py"),
    "pack.py": read("examples/pack.py"),
    "vector.py": read("examples/vector.py"),
    "split_tone.py": read("examples/split_tone.py"),
    "split_tone.asc": read("examples/split_tone.asc"),
    "split-tone.json": read("examples/split-tone.json"),
  };
  checkPublicFiles(files);
  const manifest = {
    name: lock.name,
    version: lock.version,
    license: lock.packages[""].license,
    components: components.map(({ text, ...c }) => c),
    files: Object.entries(files).map(([name, data]) => ({
      name,
      bytes: Buffer.byteLength(data),
      sha256: hash(data),
    })),
  };
  mkdirSync(output);
  for (const [file, data] of Object.entries({
    ...files,
    "manifest.json": JSON.stringify(manifest, null, 2) + "\n",
  }))
    writeFileSync(join(output, file), data, { flag: "wx" });
  console.log("Created offline bundle at " + output);
}
