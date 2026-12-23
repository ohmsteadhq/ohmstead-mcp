// MCP tools. Checks and fixes: validate, explain sizing, fan-outs, multiple wires.
// Registered by registerTools in ../tools.ts. Moved out of tools.ts unchanged.

import { z } from "zod";
import { epKey, fixAll, type FixVia, defaultFixVia } from "@/lib/doc/strips";
import { unitsOf } from "@/lib/doc/gauge";
import { standardOf } from "@/lib/sizing/standards";
import { lengthUnitOf, RESISTANCE } from "@/lib/sizing/drop";
import { sizeProject } from "@/lib/sizing/suggest";
import { breakdownLines } from "@/lib/sizing/breakdown";
import { formatAmps } from "@/lib/sizing/current";
import { functionNotes } from "@/lib/schematic/functions";
import type { Connection, TerminalType } from "@/lib/types";
import {
  findIssues,
  parseEndpoint,
  endLabel,
  UserError,
} from "../ohmstead.js";
import { termTypes, issuesFooter, type ToolKit } from "./helpers.js";

export function registerCheckTools({ tool, run, ro, rw }: ToolKit) {
  // -------------------------------------------------------------------------
  // Checks & fixes
  // -------------------------------------------------------------------------
  tool(
    "validate_project",
    {
      title: "Validate project",
      description:
        "Check a project for fan-outs (too many wires on a terminal), signal clashes (different signal types on one net), incomplete rows, missing signals, and terminals/parts that don't exist. Also reports supply overloads, wires outside their terminal block's clamp wire range, and sizing findings (wire too small, below the minimum size, fuse too big, missing fuse rating, voltage drop over the limit) with suggested values from the project's sizing standard. Info notes list relays, I/O, e-stops, breakers, PSUs and motors whose Codex part has no function (or incomplete terminal roles) yet, so they draw as plain blocks.",
      inputSchema: { project_id: z.string() },
      annotations: ro,
    },
    run(async (wc, { project_id }: { project_id: string }) => {
      const row = await wc.project(project_id);
      const cat = await wc.catalog();
      const issues = findIssues(row.content, cat);
      const head = issues.length ? `${issues.length} issue(s):\n${issues.map((i) => `- ${i}`).join("\n")}` : "No issues found.";
      // Info only (ROADMAP 1.5 F): parts that will draw as plain blocks. Not issues, so not on the printed sheet.
      const notes = functionNotes(row.content, cat.parts);
      return notes.length ? `${head}\n\nNotes (info, ${notes.length}):\n${notes.map((n) => `- ${n}`).join("\n")}` : head;
    }),
  );

  tool(
    "explain_sizing",
    {
      title: "Explain sizing",
      description:
        "One wire's sizing breakdown — current, design current, gauge, ampacity and its derating, voltage drop, the fuse or breaker behind it, and the suggested gauge — the same numbers the wire's details show in Ohmstead. Find the wire by id, or by its ends like update_connection takes them.",
      inputSchema: {
        project_id: z.string(),
        connection_id: z.string().optional().describe("Wire id from get_project."),
        from: z.string().optional().describe('"TAG:TERMINAL", e.g. "PSU1:+24V"'),
        to: z.string().optional().describe('"TAG:TERMINAL", e.g. "K1:A1"'),
      },
      annotations: ro,
    },
    run(async (wc, a: { project_id: string; connection_id?: string; from?: string; to?: string }) => {
      const row = await wc.project(a.project_id);
      const doc = row.content;
      const cat = await wc.catalog();
      let c: Connection | undefined;
      if (a.connection_id) {
        c = doc.connections.find((x) => x.id === a.connection_id);
        if (!c) throw new UserError(`No wire ${a.connection_id}. Get ids from get_project.`);
      } else {
        if (!a.from || !a.to) throw new UserError("Pass connection_id, or both from and to (TAG:TERMINAL).");
        const f = parseEndpoint(doc, a.from);
        const t = parseEndpoint(doc, a.to);
        // Either direction: a flipped wire is the same run.
        const hit = (x: Connection) =>
          (x.from.componentId === f.comp.id && x.from.port === f.port && x.to.componentId === t.comp.id && x.to.port === t.port) ||
          (x.from.componentId === t.comp.id && x.from.port === t.port && x.to.componentId === f.comp.id && x.to.port === f.port);
        const wires = doc.connections.filter(hit);
        if (!wires.length) throw new UserError(`No wire ${a.from} → ${a.to}.`);
        if (wires.length > 1) throw new UserError(`${wires.length} wires run ${a.from} → ${a.to}; pass connection_id (${wires.map((x) => x.id).join(", ")}).`);
        c = wires[0];
      }
      const { details } = sizeProject(doc, cat);
      const d = details.get(c.id);
      const head = `${endLabel(doc, c.from)} → ${endLabel(doc, c.to)} [${c.id}]`;
      if (!d) return `${head}: no sizing data (its current is unknown and its signal has no volts, so there is no drop check either).`;
      const std = standardOf(doc);
      const un = std.verified ? "" : " (unverified tables)";
      const unDrop = RESISTANCE.verified && std.verified ? "" : " (unverified tables)";
      const out = [head + ":", ...breakdownLines(d, unitsOf(doc), lengthUnitOf(doc)).map((l) => `${l.label}: ${l.value}`)];
      if (d.findings.length) {
        out.push("", "Findings:");
        for (const f of d.findings) {
          const sug = f.suggested?.awg
            ? ` Suggested: ${f.suggested.awg} AWG.`
            : f.suggested?.tripA != null
              ? ` Suggested: ${formatAmps(f.suggested.tripA)} A.`
              : "";
          out.push(`- ${f.message}${sug} ${f.why}${f.kind === "voltage_drop" ? unDrop : un}`);
        }
      }
      return out.join("\n");
    }),
  );

  tool(
    "fix_fanouts",
    {
      title: "Fix fan-outs",
      description:
        "Route every fan-out through terminal strips (one strip per electrical net, jumpered as needed), same as the app's \"Fix all\". via defaults to the project type (splices in a vehicle project, else strips). New strips use the project default block (update_project default_block); protective-earth fan-outs get the PE block (default_pe_block, else a generic PE block). terminal_type only applies to generic blocks. via \"splice\" routes device fan-outs through splices (SP1…, one per net) instead; over-full strip terminals always stay on their strip.",
      inputSchema: { project_id: z.string(), terminal_type: z.enum(termTypes).default("push"), via: z.enum(["strip", "splice"]).optional().describe("Route fan-outs through terminal strips or splices; omit for the project type's default") },
      annotations: rw,
    },
    run(async (wc, { project_id, terminal_type, via: picked }: { project_id: string; terminal_type: TerminalType; via?: FixVia }) => {
      const { doc, result } = await wc.edit(project_id, (d, cat) => {
        const via = picked ?? defaultFixVia(d);
        const r = fixAll(d, cat, terminal_type, via);
        Object.assign(d, r.doc);
        return { fixed: r.fixed, refused: r.refused, dropped: r.dropped, via };
      });
      return (result.fixed ? `Routed ${result.fixed} fan-out(s) through ${result.via === "splice" ? "splices" : "terminal strips"}${result.dropped ? `; removed ${result.dropped} duplicate wire(s) to the same splice` : ""}.` : "No fan-outs to fix.") + (result.refused ? `\n${result.refused}` : "") + issuesFooter(doc, await wc.catalog());
    }),
  );

  tool(
    "allow_multiple_wires",
    {
      title: "Allow multiple wires on a terminal",
      description: "Let one device terminal take several wires in this project (e.g. a two-level terminal), silencing its fan-out. allow=false reverts.",
      inputSchema: { project_id: z.string(), terminal: z.string().describe('"TAG:TERMINAL"'), allow: z.boolean().default(true) },
      annotations: rw,
    },
    run(async (wc, a: { project_id: string; terminal: string; allow: boolean }) => {
      await wc.edit(a.project_id, (d) => {
        const { comp, port } = parseEndpoint(d, a.terminal);
        const k = epKey(comp.id, port);
        d.allowMulti = d.allowMulti.filter((x) => x !== k);
        if (a.allow) d.allowMulti.push(k);
      });
      return `${a.terminal}: multiple wires ${a.allow ? "allowed" : "no longer allowed"}.`;
    }),
  );
}
