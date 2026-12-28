import { boundarySheet, maxShapes, parseSheet, type ShapeSheet } from "../collector/shapes.ts";
import type { Field } from "../collector/python.ts";
import { node, box, btn } from "./widgets.ts";

export function shapeEditor(
  action: HTMLButtonElement,
  resolve: (sheet: ShapeSheet, i: number) => Record<string, unknown>,
) {
  const root = box("shape-editor");
  const toggle = btn(
    "Multiple shapes",
    () => {
      enabled = !enabled;
      if (enabled) fresh = false;
      draw();
    },
    "border",
    false,
  );
  const panel = box("shape-sheet");
  const paste = node("textarea");
  paste.setAttribute("aria-label", "Paste shape rows");
  paste.placeholder = "rounds,width\n2,128\n4,128\n8,128";
  paste.spellcheck = false;
  const error = node("p", "source-error");
  error.setAttribute("role", "alert");
  const editor = node("details", "shape-paste");
  const apply = btn(
    "Use pasted rows",
    () => {
      try {
        sheet = parseSheet(paste.value, fields);
        editor.open = false;
        paste.value = "";
        error.textContent = "";
        draw();
      } catch (e) {
        error.textContent = (e as Error).message;
      }
    },
    "border",
  );
  editor.append(
    node("summary", "", "Paste rows"),
    node(
      "p",
      "hint",
      "Put field names on the first line. Separate columns with tabs or commas. Use brackets for arrays. Applying replaces the table.",
    ),
    paste,
    box("actions", apply),
    error,
  );
  let fresh = true,
    enabled = false,
    fields: Field[] = [],
    sheet: ShapeSheet;
  const sweep = node("details", "sweep");
  const axis = node("select"),
    seed = node("select"),
    tile = node("input"),
    count = node("input");
  const labeled = (name: string, input: HTMLElement) => {
    input.setAttribute("aria-label", name);
    const el = node("label", "", name);
    el.append(input);
    return el;
  };
  tile.inputMode = count.inputMode = "numeric";
  const problem = node("p", "source-error");
  problem.setAttribute("role", "alert");
  let edited: (name: string) => string | undefined;
  const generate = btn(
    "Replace rows",
    () => {
      try {
        const cu = fields.find((f) => /^cutokens$/i.test(f.name))?.name;
        sheet = boundarySheet(
          sheet,
          axis.value,
          Number(tile.value),
          Number(count.value),
          seed.selectedIndex,
          cu ? edited(cu) : undefined,
          cu,
        );
        problem.textContent = "";
        sweep.open = false;
        draw();
        panel.querySelector<HTMLInputElement>("tbody input")?.focus();
      } catch (e) {
        problem.textContent = (e as Error).message;
      }
    },
    "border",
  );
  sweep.append(
    node("summary", "", "Boundary sweep"),
    node(
      "p",
      "hint",
      "Generate k × tile − 1, k × tile and k × tile + 1 for k from 1 to Multiples. Keep the template inputs. Explicit CuTokens keeps its prefix when sweeping tokens.",
    ),
    box(
      "sweep-fields",
      labeled("Dimension", axis),
      labeled("Tile size", tile),
      labeled("Multiples", count),
      labeled("Template row", seed),
    ),
    box("sweep-action", generate, problem),
  );
  const heading = node("h3", "", "Shape & constants");
  root.append(box("sheet-title", heading, toggle), panel);
  const duplicates = node("p", "duplicate-hint");
  duplicates.setAttribute("role", "status");
  function refresh() {
    if (!enabled) return;
    const seen = new Map<string, number>(),
      matches: string[] = [];
    panel.querySelectorAll("tbody tr").forEach((row, i) => {
      let values: Record<string, unknown> | undefined;
      try {
        values = resolve(sheet, i);
        const key = JSON.stringify(values);
        const prior = seen.get(key);
        if (prior !== undefined) matches.push("#" + (i + 1) + " = #" + (prior + 1));
        else seen.set(key, i);
      } catch {
        // Keep incomplete rows editable until submission.
      }
      row.querySelectorAll("input").forEach((input, j) => {
        const value = values?.[sheet.columns[j]];
        input.placeholder =
          value === undefined ? "Default" : Array.isArray(value) ? JSON.stringify(value) : String(value);
        input.title = input.value ? "" : "Inherited · " + input.placeholder;
      });
    });
    duplicates.hidden = !matches.length;
    duplicates.textContent = matches.length
      ? "Duplicate inputs · " + matches.join(", ") + ". Edit a row to compare different shapes."
      : "";
  }
  function draw() {
    root.classList.toggle("batch-used", !fresh);
    toggle.setAttribute("aria-pressed", String(enabled));
    toggle.textContent = enabled ? "Single shape" : "Multiple shapes";
    heading.textContent = enabled ? "Shape batch" : "Shape & constants";
    action.textContent = enabled
      ? "Compare " + sheet.rows.length + (sheet.rows.length === 1 ? " shape" : " shapes")
      : "Compare pipelines";
    panel.hidden = !enabled;
    if (!enabled) return;
    const add = node("select");
    add.setAttribute("aria-label", "Add field");
    add.add(new Option("Add field…", ""));
    for (const f of fields) if (!sheet.columns.includes(f.name)) add.add(new Option(f.name, f.name));
    add.disabled = add.options.length === 1;
    add.onchange = () => {
      if (!add.value) return;
      sheet.columns.push(add.value);
      for (const row of sheet.rows) row.push("");
      draw();
      const scroll = panel.querySelector(".flow-scroll")!;
      scroll.scrollLeft = scroll.scrollWidth;
    };
    const table = node("table", "sheet-grid");
    const h = table.createTHead().insertRow();
    h.append(node("th", "", "#"));
    sheet.columns.forEach((name, j) => {
      const th = node("th", "", name);
      if (sheet.columns.length > 1) {
        const remove = btn("×", () => {
          sheet.columns.splice(j, 1);
          for (const row of sheet.rows) row.splice(j, 1);
          draw();
        });
        remove.setAttribute("aria-label", "Remove column " + name);
        th.append(remove);
      }
      h.append(th);
    });
    h.append(node("th"));
    const body = table.createTBody();
    sheet.rows.forEach((row, i) => {
      const tr = body.insertRow();
      tr.insertCell().textContent = String(i + 1);
      sheet.columns.forEach((name, j) => {
        const input = node("input");
        input.setAttribute("aria-label", "Row " + (i + 1) + " " + name);
        input.value = row[j];
        input.spellcheck = false;
        input.autocomplete = "off";
        input.oninput = () => {
          row[j] = input.value;
          refresh();
        };
        tr.insertCell().append(input);
      });
      const remove = btn("×", () => {
        sheet.rows.splice(i, 1);
        draw();
      });
      remove.setAttribute("aria-label", "Remove row " + (i + 1));
      remove.disabled = sheet.rows.length === 1;
      tr.insertCell().append(remove);
    });
    const more = btn(
      "Add shape",
      () => {
        sheet.rows.push(sheet.columns.map(() => ""));
        draw();
        panel.querySelector<HTMLInputElement>("tbody tr:last-child input")?.focus();
      },
      "border",
    );
    more.disabled = sheet.rows.length === maxShapes;
    const prev = seed.selectedIndex;
    seed.replaceChildren(...sheet.rows.map((_, i) => new Option(String(i + 1), String(i + 1))));
    seed.selectedIndex = Math.max(0, Math.min(prev, sheet.rows.length - 1));
    panel.replaceChildren(
      node(
        "p",
        "hint",
        "Faded values come from Shared defaults below or control arrays generated for the row. Type to override.",
      ),
      box("flow-scroll sheet-scroll", table),
      duplicates,
      box("sheet-actions", more, add),
      editor,
      sweep,
      node("h3", "", "Shared defaults"),
    );
    refresh();
  }
  function reset(list: Field[], saved: ShapeSheet | undefined, custom: (name: string) => string | undefined) {
    fields = list;
    toggle.hidden = !fields.length;
    enabled = !!saved;
    fresh = !enabled;
    editor.open = false;
    paste.value = "";
    error.textContent = "";
    const first = (
      fields.find((f) => /^tokens$/i.test(f.name)) ??
      fields.find((f) => f.kind === "number") ??
      fields[0]
    )?.name;
    edited = custom;
    sweep.open = false;
    problem.textContent = "";
    const numbers = fields.filter((f) => f.kind === "number");
    sweep.hidden = !numbers.length;
    axis.replaceChildren(...numbers.map((f) => new Option(f.name, f.name)));
    const chosen = saved?.columns[0] ?? first;
    if (numbers.some((f) => f.name === chosen)) axis.value = chosen;
    const chunk = fields.find((f) => /chunk_size$/i.test(f.name));
    tile.value = String((chunk && (custom(chunk.name) ?? chunk.initial)) || 64);
    count.value = "1";
    sheet = saved ? structuredClone(saved) : { columns: [first], rows: [[""], [""]] };
    draw();
  }
  return {
    root,
    reset,
    refresh,
    get fresh() {
      return fresh;
    },
    firstCell(key: string) {
      if (!enabled) return;
      const column = sheet.columns.indexOf(key);
      if (column >= 0) return panel.querySelectorAll<HTMLInputElement>("tbody tr:first-child input")[column];
    },
    start(rows: Record<string, string>[]) {
      if (!fresh || !rows.length) return;
      const columns = fields.map((f) => f.name).filter((k) => rows.some((r) => Object.hasOwn(r, k)));
      sheet = { columns, rows: rows.map((r) => columns.map((k) => (Object.hasOwn(r, k) ? r[k] : ""))) };
      enabled = true;
      fresh = false;
      if (fields.some((f) => f.kind === "number" && f.name === columns[0])) axis.value = columns[0];
      draw();
      panel.querySelector<HTMLInputElement>("tbody input")?.focus();
    },
    get sheet() {
      if (!enabled) return undefined;
      if (paste.value.trim()) throw Error("Apply the pasted rows or clear the paste field before comparing.");
      return sheet;
    },
  };
}
