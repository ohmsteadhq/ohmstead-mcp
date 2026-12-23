// MCP tools. Projects: list, get, BOM, project files, create and update.
// Registered by registerTools in ../tools.ts. Moved out of tools.ts unchanged.

import { z } from "zod";
import { setProjectBlock } from "@/lib/doc/strips";
import { bomCsv } from "@/lib/doc/bom";
import { STANDARDS, newProjectDoc } from "@/lib/sizing/standards";
import { SAMPLE_PROJECT_ID } from "@/lib/sample";
import { diffSummary, importOver, parseProject, PROJECT_FILE_EXT, serializeProject, type DocDiff, type ParseProblem } from "@/lib/projectfile";
import { ioExport } from "@/lib/io/points";
import { twinsExport } from "@/lib/pid/twins";
import { emptyDoc, type ProjectType, type Flow, type ProjectRow, type WireDoc } from "@/lib/types";
import {
  check,
  renderBom,
  renderProject,
  roleLabel,
  UserError,
} from "../ohmstead.js";
import { UPGRADE_URL, flow, blockRef, blockName, renamedField, type ToolKit } from "./helpers.js";

export function registerProjectTools({ tool, run, ro, rw }: ToolKit) {
  // -------------------------------------------------------------------------
  // Projects
  // -------------------------------------------------------------------------
  tool(
    "list_projects",
    {
      title: "List projects",
      description: "The user's Ohmstead projects, newest first. Personal workspace by default; pass team (name or id, see whoami) for that team's projects you can see.",
      inputSchema: { team: z.string().optional().describe("Team or class name or id. Omit for your personal projects.") },
      annotations: ro,
    },
    run(async (wc, { team }: { team?: string }) => {
      const t = team ? await wc.team(team) : null;
      const q = wc.db.from("projects").select("id, title, status, visibility, locked_at, updated_at");
      const rows = check(
        await (t ? q.eq("team_id", t.id) : q.eq("user_id", await wc.userId())).order("updated_at", { ascending: false }),
      ) as Pick<ProjectRow, "id" | "title" | "status" | "visibility" | "locked_at" | "updated_at">[];
      if (!rows.length) return t ? `No projects in ${t.name} that you can see yet.` : "No projects yet. Create one with create_project.";
      const locked = t?.kind === "class" ? "submitted" : "issued";
      return rows.map((r) => `- ${r.title}  [${r.id}] · ${r.status} · ${r.visibility}${r.locked_at ? ` · ${locked} (locked)` : ""} · updated ${r.updated_at}`).join("\n");
    }),
  );

  tool(
    "get_project",
    {
      title: "Get project",
      description: "A project's subsystems, components (tag → Codex part), P&ID items and lines, wires (grid rows) and current issues. Set format=json for the raw document.",
      inputSchema: { project_id: z.string(), format: z.enum(["text", "json"]).default("text") },
      annotations: ro,
    },
    run(async (wc, { project_id, format }: { project_id: string; format: "text" | "json" }) => {
      const row = await wc.project(project_id);
      if (format === "json") return JSON.stringify(row.content, null, 2);
      const out = renderProject(row, await wc.catalog());
      if (!row.team_id && !row.locked_at) return out;
      const t = row.team_id ? (await wc.teams()).find((x) => x.id === row.team_id) : undefined;
      const where = row.team_id ? `Team project in ${t?.name ?? row.team_id}${t ? ` (you: ${roleLabel(t.kind, t.role)})` : ""}` : "Personal project";
      const lock = row.locked_at ? ` · ${t?.kind === "class" ? "submitted" : "issued"} ${row.locked_at}, read-only` : "";
      const [head, ...rest] = out.split("\n");
      return [head, `${where}${lock}`, ...rest].join("\n");
    }),
  );

  tool(
    "get_bom",
    {
      title: "Get bill of materials",
      description:
        "The project's bill of materials: devices by Codex part (fuses and breakers per trip rating), terminal strip blocks and accessories, connector housings with their contacts, seals, plugs, backshells and locks, splices, cables by spec with total length, and loose wire by gauge and color with total length. format=csv gives a spreadsheet-ready CSV.",
      inputSchema: { project_id: z.string(), format: z.enum(["table", "csv"]).default("table") },
      annotations: ro,
    },
    run(async (wc, { project_id, format }: { project_id: string; format: "table" | "csv" }) => {
      const row = await wc.project(project_id);
      const cat = await wc.catalog();
      const doc = row.content;
      if (format === "csv") return bomCsv(doc, cat);
      return renderBom(doc, cat) || "Nothing to list yet: the project has no components, wires or cables.";
    }),
  );

  // ---- Project files (roadmap 7C): the .ohmstead text format, docs/design/project-file.md ----
  const problemText = (problems: ParseProblem[]) => `The file can't be imported:\n${problems.map((p) => `- ${p.line ? `line ${p.line}: ` : ""}${p.message}`).join("\n")}`;
  const diffText = (d: DocDiff) => [diffSummary(d), ...d.changes.map((c) => `- ${c.text}`), ...(d.layout.positions || d.layout.pages || d.layout.reordered ? [`- Layout: ${d.layout.positions} position(s), ${d.layout.pages} sheet(s)${d.layout.reordered ? ", list order" : ""}`] : [])].join("\n");

  tool(
    "export_project_file",
    {
      title: "Export project file",
      description: `The project as an Ohmstead project file (${PROJECT_FILE_EXT}): plain text, one line per part and wire, sorted, addressed by tag, with drag positions and draw order in the last section. Commit it to Git or edit it and bring it back with import_project_file. Lines starting with # at the top list references that were left out because what they point at no longer exists.`,
      inputSchema: { project_id: z.string() },
      annotations: ro,
    },
    run(async (wc, { project_id }: { project_id: string }) => {
      const row = await wc.project(project_id);
      const { text, dropped } = serializeProject(row.content, await wc.catalog());
      return dropped.length ? `${dropped.map((d) => `# Left out: ${d}`).join("\n")}\n${text}` : text;
    }),
  );

  tool(
    "export_io_points",
    {
      title: "Export I/O points",
      description:
        'The project\'s PLC I/O as JSON (format "ohmstead-io" 1): one point per wired digital or analog channel of a PLC or I/O module, named by the field device on it (its ISA tag, or TAG.TERMINAL when a device has several), with module, terminal, channel, PLC and slot, kind (digital/analog), direction (in/out), signal, range from the linked P&ID item and subsystem. Follows wires through strips, splices and mates. Cowpoke imports this to make tags (Import from Ohmstead).',
      inputSchema: { project_id: z.string() },
      annotations: ro,
    },
    run(async (wc, { project_id }: { project_id: string }) => {
      const row = await wc.project(project_id);
      return JSON.stringify(ioExport(row.content, await wc.catalog(), { id: row.id, title: row.title }), null, 2);
    }),
  );

  tool(
    "export_twins",
    {
      title: "Export machine twins",
      description:
        'The project\'s machines for digital twins as JSON (format "ohmstead-twins" 1): every motor wired to a drive, named by what it turns (its pump\'s or the tag its P&ID motor service starts with), with the drive and motor tags. Pumps also get the instruments on their piping by ISA tag: discharge and suction pressure (first PT each way, stopping at valves except check valves), flow, temperature, and the level of the tank they draw from, with P&ID ranges. kind is pump_vfd (centrifugal), pump_pd_vfd (positive displacement) or drive_load (no discharge pressure: current against speed). notes say what was guessed; skipped lists machines with no twin and why (direct on line, no motor). Cowpoke matches these tags to the tags it reads and starts a twin per machine.',
      inputSchema: { project_id: z.string() },
      annotations: ro,
    },
    run(async (wc, { project_id }: { project_id: string }) => {
      const row = await wc.project(project_id);
      return JSON.stringify(twinsExport(row.content, await wc.catalog(), { id: row.id, title: row.title }), null, 2);
    }),
  );

  tool(
    "import_project_file",
    {
      title: "Import project file",
      description: `Read an Ohmstead project file (${PROJECT_FILE_EXT} text). With project_id it goes over that project: components, subsystems and wires keep their ids by tag, so saved positions and embeds survive. Without apply it only reports what would change (always do that first and show the user); apply=true saves. Without project_id it makes a new project named title (Free plan: max 3). Parts resolve by id, then by maker and number; anything missing or ambiguous is named and nothing is saved.`,
      inputSchema: {
        text: z.string().min(1),
        project_id: z.string().optional(),
        title: z.string().optional().describe("Name for a new project (without project_id)."),
        team: z.string().optional().describe("Team or class for a new project. Omit for your personal workspace."),
        apply: z.boolean().default(false),
      },
      annotations: rw,
    },
    run(async (wc, a: { text: string; project_id?: string; title?: string; team?: string; apply: boolean }) => {
      const cat = await wc.catalog();
      if (!a.project_id) {
        const r = parseProject(a.text, cat);
        if (!r.ok) return problemText(r.problems);
        const notes = r.notes.length ? `\n${r.notes.map((n) => `Note: ${n}`).join("\n")}` : "";
        const t = a.team ? await wc.writableTeam(a.team) : null;
        await wc.assertCanCreate(t, r.doc);
        if (!a.apply) return `Ready to create "${a.title ?? "Imported project"}": ${r.doc.components.length} components, ${r.doc.connections.length} wires. Call again with apply=true to create it.${notes}`;
        const title = a.title?.trim() || "Imported project";
        const row = await wc.createProject(t, title, r.doc);
        return `Created "${row.title}" [${row.id}] (${row.visibility}${t ? `, in ${t.name}` : ""}) from the file.${notes}`;
      }
      if (!a.apply) {
        const row = await wc.project(a.project_id);
        const r = importOver(row.content, a.text, cat);
        if (!r.ok) return problemText(r.problems);
        return `${diffText(r.diff)}${r.notes.map((n) => `\nNote: ${n}`).join("")}\nNothing saved. Call again with apply=true to import it.`;
      }
      const { result } = await wc.edit(a.project_id, (d, c) => {
        const r = importOver(d, a.text, c);
        if (!r.ok) throw new UserError(problemText(r.problems));
        for (const k of Object.keys(d)) delete (d as Record<string, unknown>)[k];
        Object.assign(d, r.doc);
        return r.diff;
      });
      return `Imported. ${diffText(result)}`;
    }),
  );

  tool(
    "create_project",
    {
      title: "Create project",
      description:
        "Create a new project (Free plan: max 3, always public, and size-capped here: see whoami). sample=true starts from the sample project (the Arduino Parking Sensor template). Pass team (name or id) to create it in a team or class: it starts private to you and the team's owner/admins; share it from Ohmstead.",
      inputSchema: {
        title: z.string().min(1),
        sample: z.boolean().default(false),
        team: z.string().optional().describe("Team or class name or id (you must be an editor/student or up). Omit for your personal workspace."),
      },
      annotations: rw,
    },
    run(async (wc, { title, sample, team }: { title: string; sample: boolean; team?: string }) => {
      const t = team ? await wc.writableTeam(team) : null;
      let content = emptyDoc();
      if (sample) {
        const src = check(await wc.db.from("projects").select("content").eq("id", SAMPLE_PROJECT_ID).maybeSingle()) as { content: WireDoc } | null;
        if (!src) throw new Error("The sample project isn't available.");
        content = src.content;
      }
      const row = await wc.createProject(t, title, newProjectDoc(content));
      return `Created "${row.title}" [${row.id}] (${row.visibility}${t ? `, in ${t.name}` : ""}).`;
    }),
  );

  tool(
    "update_project",
    {
      title: "Update project settings",
      description:
        "Rename, change status/visibility (Pro/Student only for private), default signal flow, title block fields, the sizing standard and its ampacity column, the length unit, the voltage-drop limits, or the spare-terminal percentage. title_block keys are the PDF template's field ids (built-in: drawingNo, drawnBy, customer, rev; custom template fields have their own ids).",
      inputSchema: {
        project_id: z.string(),
        title: z.string().min(1).optional(),
        status: z.enum(["draft", "active", "archived"]).optional(),
        visibility: z.enum(["public", "private"]).optional(),
        flow: flow.optional(),
        title_block: z.record(z.string(), z.string()).optional(),
        default_block: z
          .string()
          .nullable()
          .optional()
          .describe("Terminal block part (id or part number) new strips and strip terminals use when none is picked. null = generic block."),
        default_pe_block: z.string().nullable().optional().describe("Same, for protective-earth strips. null = generic PE block."),
        strip_report: z.boolean().optional().describe("PDF: a terminal strip report page per strip (default true)."),
        sizing_report: z.boolean().optional().describe("PDF: a sizing report page, one section per fuse or breaker (default on when any wire has sizing data)."),
        bom_report: z.boolean().optional().describe("PDF: a bill of materials, the last section (default on when the project has anything to list)."),
        pid_sheets: z.boolean().optional().describe("PDF: P&ID sheets after the schematic (default on when the project has P&ID items)."),
        strip_naming: z.enum(["tb", "iec"]).optional().describe("Tags for new strips: tb = TB1 / TB-PWR1 (default), iec = -X1, -X2. Existing strips keep their tags."),
        connector_tags: z.enum(["x", "jp"]).optional().describe("Tags for new in-line connectors (category connector): x = X10, X11… (default), jp = J1… for female, P1… for male. Existing ones keep their tags."),
        pack_on_fix: z.boolean().optional().describe("fix_fanouts / Fix all re-pack the strips they touch."),
        project_type: z.enum(["enclosure", "vehicle", "electronics"]).nullable().optional().describe("What the project is; sets defaults. vehicle (vehicle / harness): fix_fanouts uses splices; enclosure (cabinet) and electronics: terminal strips. null clears it."),
        harness_report: z.boolean().optional().describe("PDF: a drawing sheet and a breakout table per harness you made (default true). Bundles get none."),
        pinout_report: z.boolean().optional().describe("PDF: a pinout table per mated pair, feed-through and wired unmated connector (default true)."),
        bundle_min: z.number().int().min(1).nullable().optional().describe("Fewest wires between two subsystems that draw as one bundle on screen (one trunk line; in the PDF only between collapsed subsystems, untagged). Default 3; null resets it."),
        harness_min: z.number().int().min(1).nullable().optional().describe("Deprecated: the old name of bundle_min."),
        spare_terminal_pct: z
          .number()
          .min(0)
          .max(50)
          .nullable()
          .optional()
          .describe("Packing (Clean up, fix_fanouts) appends this many spare terminals per strip, in % of its used terminals (0–50), empty and unlocked at the end. null = none."),
        gauge_units: z.enum(["awg", "mm2", "both"]).optional().describe("Wire gauge units in the grid, labels and PDF (default awg). In mm2 projects a bare gauge number means mm²."),
        gauge_on_labels: z.boolean().optional().describe('Printed wire labels include the gauge ("24VDC (+) 18 AWG BU"). Default false.'),
        sizing_standard: z.enum(["nfpa79", "nec", "dc12", "electronics"]).optional().describe("Sizing standard behind gauge and fuse suggestions (default nec). electronics: dev boards, breakouts and header pins, ampacity down to 30 AWG and no minimum size on DC or signal wires."),
        sizing_column: z
          .string()
          .nullable()
          .optional()
          .describe('Ampacity / insulation column of the standard (e.g. "75C", "105C-outside"); must be one of its columns. null = the standard\'s default.'),
        ambient_c: z
          .number()
          .min(0)
          .max(100)
          .nullable()
          .optional()
          .describe("Ambient temperature the ampacity is corrected for, in °C (0–100). null = the default 40 °C (inside the enclosure)."),
        length_unit: z.enum(["ft", "m"]).optional().describe("Unit lengths are entered and shown in (default ft). Stored lengths are metres either way."),
        drop_branch_pct: z
          .number()
          .min(0)
          .max(100)
          .nullable()
          .optional()
          .describe("Branch voltage-drop limit — from the last fuse or breaker to the load — in % of the signal's volts (0–100). null = the default 3 %."),
        drop_total_pct: z.number().min(0).max(100).nullable().optional().describe("Total voltage-drop limit to the supply, in % of the signal's volts (0–100). null = the default 5 %."),
      },
      annotations: rw,
    },
    run(
      async (
        wc,
        a: {
          project_id: string;
          title?: string;
          status?: ProjectRow["status"];
          visibility?: ProjectRow["visibility"];
          flow?: Flow;
          title_block?: Record<string, string>;
          default_block?: string | null;
          default_pe_block?: string | null;
          strip_report?: boolean;
          sizing_report?: boolean;
          bom_report?: boolean;
          pid_sheets?: boolean;
          strip_naming?: "tb" | "iec";
          connector_tags?: "x" | "jp";
          pack_on_fix?: boolean;
          project_type?: ProjectType | null;
          bundle_min?: number | null;
          harness_min?: number | null;
          harness_report?: boolean;
          pinout_report?: boolean;
          spare_terminal_pct?: number | null;
          gauge_units?: "awg" | "mm2" | "both";
          gauge_on_labels?: boolean;
          sizing_standard?: "nfpa79" | "nec" | "dc12" | "electronics";
          sizing_column?: string | null;
          ambient_c?: number | null;
          length_unit?: "ft" | "m";
          drop_branch_pct?: number | null;
          drop_total_pct?: number | null;
        },
      ) => {
        const notes: string[] = [];
        const meta = Object.fromEntries(Object.entries({ title: a.title, status: a.status, visibility: a.visibility }).filter(([, v]) => v !== undefined));
        if (Object.keys(meta).length) {
          await wc.assertEditable(await wc.project(a.project_id));
          const now = check(await wc.db.from("projects").update(meta).eq("id", a.project_id).select("visibility").single()) as { visibility: string };
          // The database keeps Free projects public whatever was asked.
          if (a.visibility && now.visibility !== a.visibility) notes.push(`Still ${now.visibility}: private projects need Pro or Student (${UPGRADE_URL}).`);
        }
        const cat = await wc.catalog();
        const block = a.default_block ? blockRef(cat, a.default_block) : null;
        const pe = a.default_pe_block ? blockRef(cat, a.default_pe_block) : null;
        let sizingNote: string | null = null;
        const min = renamedField<number | null>(a, "bundle_min", "harness_min");
        if (min.note) notes.push(min.note.trim().replace(/^\(|\)$/g, ""));
        if (a.flow || a.title_block || a.default_block !== undefined || a.default_pe_block !== undefined || a.strip_report !== undefined || a.sizing_report !== undefined || a.bom_report !== undefined || a.pid_sheets !== undefined || a.strip_naming !== undefined || a.connector_tags !== undefined || a.project_type !== undefined || a.pack_on_fix !== undefined || a.bundle_min !== undefined || a.harness_min !== undefined || a.harness_report !== undefined || a.pinout_report !== undefined || a.spare_terminal_pct !== undefined || a.gauge_units !== undefined || a.gauge_on_labels !== undefined || a.sizing_standard !== undefined || a.sizing_column !== undefined || a.ambient_c !== undefined || a.length_unit !== undefined || a.drop_branch_pct !== undefined || a.drop_total_pct !== undefined) {
          await wc.edit(a.project_id, (d) => {
            if (a.flow) d.settings.flow = a.flow;
            if (a.title_block) d.settings.titleBlock = { ...d.settings.titleBlock, ...a.title_block };
            if (a.strip_report === false) d.settings.stripReport = false;
            else if (a.strip_report) delete d.settings.stripReport;
            if (a.sizing_report === false) d.settings.sizingReport = false;
            else if (a.sizing_report) delete d.settings.sizingReport;
            if (a.bom_report === false) d.settings.bomReport = false;
            else if (a.bom_report) delete d.settings.bomReport;
            if (a.pid_sheets === false) d.settings.pidSheets = false;
            else if (a.pid_sheets) delete d.settings.pidSheets;
            if (a.strip_naming === "iec") d.settings.stripNaming = "iec";
            else if (a.strip_naming === "tb") delete d.settings.stripNaming;
            if (a.connector_tags === "jp") d.settings.connectorTags = "jp";
            else if (a.connector_tags === "x") delete d.settings.connectorTags;
            if (a.pack_on_fix) d.settings.packOnFix = true;
            else if (a.pack_on_fix === false) delete d.settings.packOnFix;
            if (a.project_type) d.settings.projectType = a.project_type;
            else if (a.project_type === null) delete d.settings.projectType;
            if (min.value != null) d.settings.bundleMin = min.value;
            else if (min.value === null) delete d.settings.bundleMin;
            if (a.harness_report === false) d.settings.harnessReport = false;
            else if (a.harness_report) delete d.settings.harnessReport;
            if (a.pinout_report === false) d.settings.pinoutReport = false;
            else if (a.pinout_report) delete d.settings.pinoutReport;
            if (a.spare_terminal_pct != null && a.spare_terminal_pct > 0) d.settings.spareTerminalPct = a.spare_terminal_pct;
            else if (a.spare_terminal_pct !== undefined) delete d.settings.spareTerminalPct;
            if (a.gauge_units === "awg") delete d.settings.gaugeUnits;
            else if (a.gauge_units) d.settings.gaugeUnits = a.gauge_units;
            if (a.gauge_on_labels) d.settings.gaugeOnLabels = true;
            else if (a.gauge_on_labels === false) delete d.settings.gaugeOnLabels;
            if (a.sizing_standard !== undefined || a.sizing_column !== undefined || a.ambient_c !== undefined || a.length_unit !== undefined || a.drop_branch_pct !== undefined || a.drop_total_pct !== undefined) {
              const std = STANDARDS[a.sizing_standard ?? d.settings.sizing?.standard ?? "nfpa79"];
              const next = { ...d.settings.sizing };
              if (a.sizing_standard !== undefined) next.standard = a.sizing_standard;
              if (a.sizing_column === null) next.column = undefined;
              else if (a.sizing_column !== undefined) {
                if (!std.columns.some((c) => c.id === a.sizing_column))
                  throw new UserError(`"${a.sizing_column}" isn't a column of ${std.name}. Columns: ${std.columns.map((c) => c.id).join(", ")}.`);
                next.column = a.sizing_column;
              } else if (a.sizing_standard !== undefined && next.column && !std.columns.some((c) => c.id === next.column)) next.column = undefined;
              if (a.ambient_c === null) next.ambientC = undefined;
              else if (a.ambient_c !== undefined) next.ambientC = a.ambient_c;
              if (a.length_unit === "ft") next.lengthUnit = undefined;
              else if (a.length_unit === "m") next.lengthUnit = "m";
              if (a.drop_branch_pct === null) next.dropBranchPct = undefined;
              else if (a.drop_branch_pct !== undefined) next.dropBranchPct = a.drop_branch_pct;
              if (a.drop_total_pct === null) next.dropTotalPct = undefined;
              else if (a.drop_total_pct !== undefined) next.dropTotalPct = a.drop_total_pct;
              if (next.standard || next.column || next.ambientC != null || next.lengthUnit || next.dropBranchPct != null || next.dropTotalPct != null) d.settings.sizing = next;
              else delete d.settings.sizing;
              sizingNote = `Sizing: ${std.name}, ${std.columns.find((c) => c.id === next.column)?.label ?? std.columns.find((c) => c.id === std.defaultColumn)?.label}${next.ambientC != null ? `, ambient ${next.ambientC} °C` : ""}${next.lengthUnit === "m" ? ", lengths in m" : ""}${next.dropBranchPct != null || next.dropTotalPct != null ? `, drop limits ${next.dropBranchPct ?? 3} % branch / ${next.dropTotalPct ?? 5} % total` : ""}.`;
            }
            // Terminals following the default move their wires to the new block's levels.
            for (const [which, given, part] of [
              ["default", a.default_block, block],
              ["pe", a.default_pe_block, pe],
            ] as const) {
              if (given === undefined) continue;
              const next = setProjectBlock(d, cat, which, part?.id ?? null);
              if (!next) throw new UserError(`Can't change the ${which === "pe" ? "PE " : ""}default block: wires on strip terminals use a level the new block doesn't have.`);
              Object.assign(d, next);
            }
          });
        }
        if (block) notes.unshift(`Default block: ${blockName(block)}.`);
        if (pe) notes.unshift(`Default PE block: ${blockName(pe)}.`);
        if (sizingNote) notes.unshift(sizingNote);
        return ["Project updated.", ...notes].join("\n");
      },
    ),
  );
}
