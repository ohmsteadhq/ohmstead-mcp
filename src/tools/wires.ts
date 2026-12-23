// MCP tools. Wires: add, update, remove connections.
// Registered by registerTools in ../tools.ts. Moved out of tools.ts unchanged.

import { nanoid } from "nanoid";
import { z } from "zod";
import { gaugePatch } from "@/lib/doc/gauge";
import type { Connection, WireDoc } from "@/lib/types";
import {
  parseEndpoint,
  resolvePort,
  UserError,
  Ohmstead,
} from "../ohmstead.js";
import { GAUGE_HELP, issuesFooter, joinHarness, lengthArgM, gaugeArg, renamedField, type ToolKit } from "./helpers.js";

export function registerWireTools({ tool, run, rw }: ToolKit) {
  // -------------------------------------------------------------------------
  // Wires
  // -------------------------------------------------------------------------
  const wireInput = z.object({
    from: z.string().describe('"TAG:TERMINAL", e.g. "PSU1:+24V"'),
    to: z.string().describe('"TAG:TERMINAL", e.g. "PLC_MAIN:24V"'),
    signal: z.string().optional().describe("Signal type name or id. Default: the From terminal's Codex signal."),
    note: z.string().optional(),
    draw: z.enum(["auto", "wire", "ref"]).optional().describe("auto (default), force a drawn wire, or force reference flags"),
    gauge: z.string().optional().describe(GAUGE_HELP),
    harness: z.string().optional().describe('Harness tag (H1) or name to build this loose wire into; text that names no harness makes one ("rear loom" becomes H<n> named rear loom). A harness prints and its conductors count together to derate ampacity. "" takes it out. A cable conductor is in its cable\'s harness (update_cable harness).'),
    bundle: z.string().optional().describe("Deprecated: the old name of harness."),
    length: z
      .number()
      .positive()
      .nullable()
      .optional()
      .describe(`Wire length in the project's length unit (ft default, or m; update_project length_unit), for the voltage-drop check. null clears it. Cable conductors inherit the cable's length.`),
  });
  type WireIn = z.infer<typeof wireInput>;

  tool(
    "add_connections",
    {
      title: "Add wires",
      description:
        "Append wires (grid rows) between component terminals. Terminals must exist on the Codex part; terminal strips accept new terminal labels. Returns the issues after the change.",
      inputSchema: { project_id: z.string(), wires: z.array(wireInput).min(1) },
      annotations: rw,
    },
    run(async (wc, { project_id, wires }: { project_id: string; wires: WireIn[] }) => {
      const notes: string[] = [];
      const { doc, result } = await wc.edit(project_id, async (d, cat) => {
        const out: string[] = [];
        for (const w of wires) {
          const conn = await buildConnection(wc, d, cat, w);
          d.connections.push(conn);
          const into = renamedField<string>(w, "harness", "bundle");
          if (into.value?.trim()) joinHarness(d, into.value, { wires: [conn.id] });
          if (into.note && !notes.includes(into.note)) notes.push(into.note);
          out.push(`${w.from} → ${w.to} [${conn.id}]`);
        }
        return out;
      });
      return `Added ${result.length} wire(s)${notes.join("")}:\n${result.join("\n")}` + issuesFooter(doc, await wc.catalog());
    }),
  );

  tool(
    "update_connection",
    {
      title: "Update wire",
      description:
        "Change one wire (grid row) by id: either end, signal, note, draw mode, gauge, harness, or length (in the project's unit; null clears). Omitted fields stay the same; note \"\" clears it, gauge \"\" goes back to the signal type's gauge, harness \"\" takes it out of its harness.",
      inputSchema: { project_id: z.string(), connection_id: z.string(), ...wireInput.partial().shape },
      annotations: rw,
    },
    run(async (wc, a: { project_id: string; connection_id: string } & Partial<WireIn>) => {
      const into = renamedField<string>(a, "harness", "bundle");
      const { doc } = await wc.edit(a.project_id, async (d, cat) => {
        const c = d.connections.find((x) => x.id === a.connection_id);
        if (!c) throw new UserError(`No wire ${a.connection_id}. Get ids from get_project.`);
        for (const end of ["from", "to"] as const) {
          const ref = a[end];
          if (!ref) continue;
          const { comp, port } = parseEndpoint(d, ref);
          const r = resolvePort(comp, port, cat, d);
          addStripTerminalIfNew(d, comp.id, r.port, r.newStripTerminal);
          c[end] = { componentId: comp.id, port: r.port };
        }
        if (a.signal) c.signalTypeId = (await wc.signal(a.signal)).id;
        if (a.note !== undefined) c.note = a.note || undefined;
        if (a.draw) c.display = a.draw === "auto" ? undefined : a.draw;
        if (a.gauge !== undefined) Object.assign(c, gaugePatch(gaugeArg(a.gauge, d)));
        if (into.value !== undefined) {
          if (c.cableId) throw new UserError(`This wire is a conductor of ${d.cables.find((w) => w.id === c.cableId)?.tag ?? "a cable"}; set the cable's harness with update_cable.`);
          joinHarness(d, into.value, { wires: [c.id] }); // "" takes it out
        }
        if (a.length !== undefined) c.length = a.length === null ? undefined : lengthArgM(a.length, d);
      });
      return `Wire updated.${into.note}` + issuesFooter(doc, await wc.catalog());
    }),
  );

  tool(
    "remove_connections",
    {
      title: "Remove wires",
      description: "Remove wires (grid rows) from a project by id. This edits the project; it never deletes projects or Codex parts.",
      inputSchema: { project_id: z.string(), connection_ids: z.array(z.string()).min(1) },
      annotations: { ...rw, destructiveHint: true },
    },
    run(async (wc, { project_id, connection_ids }: { project_id: string; connection_ids: string[] }) => {
      const { doc, result } = await wc.edit(project_id, (d) => {
        const ids = new Set(connection_ids);
        const missing = connection_ids.filter((id) => !d.connections.some((c) => c.id === id));
        if (missing.length) throw new UserError(`No wires with ids: ${missing.join(", ")}.`);
        const before = d.connections.length;
        d.connections = d.connections.filter((c) => !ids.has(c.id));
        return before - d.connections.length;
      });
      return `Removed ${result} wire(s).` + issuesFooter(doc, await wc.catalog());
    }),
  );
}

function addStripTerminalIfNew(d: WireDoc, componentId: string, label: string, isNew: boolean) {
  if (!isNew) return;
  const comp = d.components.find((c) => c.id === componentId);
  comp?.strip?.terminals.push({ id: nanoid(8), label, jumperNext: false });
}

async function buildConnection(
  wc: Ohmstead,
  d: WireDoc,
  cat: Awaited<ReturnType<Ohmstead["catalog"]>>,
  w: { from: string; to: string; signal?: string; note?: string; draw?: "auto" | "wire" | "ref"; gauge?: string; harness?: string; bundle?: string; length?: number | null },
): Promise<Connection> {
  const a = parseEndpoint(d, w.from);
  const b = parseEndpoint(d, w.to);
  const ra = resolvePort(a.comp, a.port, cat, d);
  const rb = resolvePort(b.comp, b.port, cat, d);
  if (a.comp.id === b.comp.id && ra.port === rb.port) throw new UserError(`${w.from} → ${w.to}: a wire can't start and end on the same terminal.`);
  addStripTerminalIfNew(d, a.comp.id, ra.port, ra.newStripTerminal);
  addStripTerminalIfNew(d, b.comp.id, rb.port, rb.newStripTerminal);
  const signalTypeId = w.signal ? (await wc.signal(w.signal)).id : (ra.signalTypeId ?? rb.signalTypeId);
  return {
    id: nanoid(10),
    from: { componentId: a.comp.id, port: ra.port },
    to: { componentId: b.comp.id, port: rb.port },
    signalTypeId,
    ...(w.note ? { note: w.note } : {}),
    ...(w.draw && w.draw !== "auto" ? { display: w.draw } : {}),
    ...(w.gauge ? gaugePatch(gaugeArg(w.gauge, d)) : {}),
    ...(w.length != null ? { length: lengthArgM(w.length, d) } : {}),
  };
}
