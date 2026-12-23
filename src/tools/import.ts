// MCP tools. Import: import_wiring_list.
// Registered by registerTools in ../tools.ts. Moved out of tools.ts unchanged.

import { z } from "zod";
import { devicesFromBom, planImport, reportText, wiresFromCsv, type ImportLevel, type ImportRows } from "@/lib/import";
import { check, UserError } from "../ohmstead.js";
import { savePart, type ToolKit } from "./helpers.js";

export function registerImportTools({ tool, run, rw }: ToolKit) {
  // -------------------------------------------------------------------------
  // Import (roadmap 1.6, docs/design/import.md)
  // -------------------------------------------------------------------------
  const importDevice = z.object({
    tag: z.string().min(1).describe("Device tag as drawn; IEC designations allowed (=PUMP+CP1-K1)"),
    part_number: z.string().optional(),
    manufacturer: z.string().optional(),
    description: z.string().optional(),
    subsystem: z.string().optional().describe("Subsystem hint: IEC function, BOM section, page group"),
  });
  const importWire = z.object({
    from: z.string().describe('"TAG:TERMINAL"'),
    to: z.string().describe('"TAG:TERMINAL"'),
    signal: z.string().optional().describe("Potential / signal name as drawn (24VDC, 0V, PE, L1…)"),
    color: z.string().optional(),
    gauge: z.string().optional(),
    wire_no: z.string().optional(),
    page: z.string().optional(),
  });
  tool(
    "import_wiring_list",
    {
      title: "Import a design (wire list, BOM, or a drawing you read)",
      description:
        "Import an existing design into a NEW Ohmstead project. Sources: rows you extracted yourself (read an EPLAN / SKYCAD / AutoCAD Electrical / SolidWorks Electrical PDF page by page: devices with tags + part numbers from the parts list, wires as TAG:TERMINAL pairs from the cross-references / wire numbers, strips with their terminal order from the terminal diagrams), and/or CSV text: wire_csv (connection / wire list export) and bom_csv (BOM / parts list). Devices are matched to the Codex by part number; unknown part numbers are PROPOSED, never created unless listed in accept_parts. BOM lines no wire touches and no Codex part matches (enclosure, hardware) are listed, not placed. Strip numbers are imported locked. level: as-drawn (strips exactly as imported), light (pack, numbers kept), split-pack (split by subsystem + function, pack, numbers kept), full (split, pack, renumber). Device connections are checked to stay identical. Devices with no subsystem hint get PROPOSED subsystems from strip function and how they connect (Power, Control, field groups, areas from numbered tags), never applied unless listed in accept_subsystems; to change one, set subsystem on those device rows and run the dry run again. apply=false (default) returns the report only; show it to the user and ask before applying.",
      inputSchema: {
        title: z.string().min(1),
        team: z.string().optional().describe("Team or class name or id to create the project in. Omit for your personal workspace."),
        devices: z.array(importDevice).optional(),
        wires: z.array(importWire).optional(),
        strips: z.array(z.object({ tag: z.string(), terminals: z.array(z.string()) })).optional().describe("Terminal order per strip from terminal diagrams"),
        wire_csv: z.string().optional().describe("Wire / connection list CSV text (EPLAN, AutoCAD Electrical, SolidWorks Electrical exports; columns found by name)"),
        bom_csv: z.string().optional().describe("BOM / parts list CSV text (tag, part number, manufacturer, description, section)"),
        column_map: z.record(z.string(), z.string()).optional().describe("Override column names, e.g. {\"fromTag\": \"Start device\", \"partNumber\": \"Order no\"}"),
        source: z.enum(["eplan-pdf", "skycad", "bom", "wire-list", "acad", "swe", "other"]).default("other"),
        level: z.enum(["as-drawn", "light", "split-pack", "full"]).default("as-drawn"),
        accept_parts: z.array(z.string()).optional().describe('Proposed part numbers to create in the user\'s Codex before importing (["all"] for every proposal whose manufacturer exists)'),
        accept_subsystems: z.array(z.string()).optional().describe('Proposed subsystem names to apply (["all"] for every one). Devices left out stay at project level.'),
        apply: z.boolean().default(false),
      },
      annotations: rw,
    },
    run(
      async (
        wc,
        a: {
          title: string;
          team?: string;
          devices?: z.infer<typeof importDevice>[];
          wires?: z.infer<typeof importWire>[];
          strips?: { tag: string; terminals: string[] }[];
          wire_csv?: string;
          bom_csv?: string;
          column_map?: Record<string, string>;
          source: ImportRows["source"]["kind"];
          level: ImportLevel;
          accept_parts?: string[];
          accept_subsystems?: string[];
          apply: boolean;
        },
      ) => {
        const notes: string[] = [];
        const rows: ImportRows = {
          source: { kind: a.source },
          devices: (a.devices ?? []).map((d) => ({
            tag: d.tag,
            ...(d.part_number ? { partNumber: d.part_number } : {}),
            ...(d.manufacturer ? { manufacturer: d.manufacturer } : {}),
            ...(d.description ? { description: d.description } : {}),
            ...(d.subsystem ? { subsystem: d.subsystem } : {}),
          })),
          wires: (a.wires ?? []).map((w) => ({
            from: w.from,
            to: w.to,
            ...(w.signal ? { signal: w.signal } : {}),
            ...(w.color ? { color: w.color } : {}),
            ...(w.gauge ? { gauge: w.gauge } : {}),
            ...(w.wire_no ? { wireNo: w.wire_no } : {}),
            ...(w.page ? { page: w.page } : {}),
          })),
          ...(a.strips ? { strips: a.strips } : {}),
        };
        if (a.wire_csv) {
          const r = wiresFromCsv(a.wire_csv, a.column_map);
          rows.wires.push(...r.wires);
          if (r.issues.length) notes.push(`Wire CSV: ${r.issues.length} row(s) skipped (${r.issues.slice(0, 3).map((i) => `row ${i.row}: ${i.message}`).join("; ")})`);
        }
        if (a.bom_csv) {
          const r = devicesFromBom(a.bom_csv, a.column_map);
          rows.devices.push(...r.devices);
          if (r.issues.length) notes.push(`BOM CSV: ${r.issues.length} row(s) skipped`);
        }
        if (!rows.wires.length && !rows.devices.length) throw new UserError("Nothing to import: pass devices/wires rows, wire_csv or bom_csv.");

        let cat = await wc.catalog();
        let plan = planImport(rows, cat, { level: a.level, title: a.title, acceptSubsystems: a.accept_subsystems });

        const team = a.team ? await wc.writableTeam(a.team) : null;
        // Before any Codex part is made. A dry run still reports the plan, with the reason it can't be applied.
        if (a.apply) await wc.assertCanCreate(team, plan.doc);
        else
          await wc.assertCanCreate(team, plan.doc).catch((e) => {
            if (!(e instanceof UserError)) throw e;
            notes.push(`Can't be applied as it stands. ${e.message}`);
          });

        // Accepted proposals become Codex parts (only on apply).
        if (a.apply && a.accept_parts?.length) {
          const all = a.accept_parts.some((x) => x.toLowerCase() === "all");
          const want = plan.report.proposed.filter((p) => all || a.accept_parts!.some((x) => x.trim().toLowerCase() === p.partNumber.trim().toLowerCase()));
          const fallback = [...cat.signals.values()].find((x) => x.name.toLowerCase().startsWith("digital i/o (24")) ?? [...cat.signals.values()][0];
          for (const p of want) {
            let mfr;
            try {
              mfr = await wc.manufacturer(p.manufacturer ?? "");
            } catch {
              notes.push(`Not created: ${p.partNumber} (manufacturer "${p.manufacturer ?? "?"}" isn't in the Codex; add it, then import again).`);
              continue;
            }
            if (!p.terminals.length) {
              notes.push(`Not created: ${p.partNumber} (no terminals seen on the wires).`);
              continue;
            }
            await savePart(wc, {
              name: p.description?.slice(0, 80) || p.partNumber,
              manufacturer_id: mfr.id,
              serial_number: p.partNumber,
              category: "device",
              description: p.description || `Imported from ${a.title}`,
              ports: p.terminals.map((t) => ({ port: t, connector: null, type: "screw", signal_type_id: fallback.id, max_wires: 1 })),
            });
            notes.push(`Created Codex part ${p.manufacturer} ${p.partNumber} (${p.terminals.length} terminals; check terminal types and signals).`);
          }
          cat = await wc.catalog(true);
          plan = planImport(rows, cat, { level: a.level, title: a.title, acceptSubsystems: a.accept_subsystems });
        }

        const head = [`Import "${a.title}" — ${a.apply ? "applied" : "dry run (nothing saved)"}`, ...notes.map((n) => `- ${n}`), "", reportText(plan.report, cat)];
        if (!a.apply) return [...head, "", "Show this to the user. To create the project: apply=true (and accept_parts for any proposed parts they want in their Codex, accept_subsystems for any proposed subsystems they want)."].join("\n");

        const doc = plan.doc;
        if (team) for (const c of doc.components) if (c.partId) c.partId = await wc.forTeam(team.id, c.partId);
        const row = await wc.createProject(team, a.title, doc);
        return [...head, "", `Created project "${row.title}" [${row.id}]. Open it in Ohmstead; run validate_project / fix_fanouts next.`].join("\n");
      },
    ),
  );
}
