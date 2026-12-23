// MCP tools. Cables, mates, pinouts, glands, harnesses (made by the user) and bundles (automatic).
// Registered by registerTools in ../tools.ts. Moved out of tools.ts unchanged.

import { nanoid } from "nanoid";
import { z } from "zod";
import * as cables from "@/lib/doc/cables";
import * as mates from "@/lib/doc/mates";
import * as leads from "@/lib/doc/leads";
import { formatLength, ftToM, lengthUnitOf } from "@/lib/sizing/drop";
import * as pinouts from "@/lib/doc/pinouts";
import * as bulkheads from "@/lib/doc/bulkheads";
import { gaugePatch } from "@/lib/doc/gauge";
import { connectorsOf, type Cable, type Connection, type ConnectorEnd, type LeadEnd, type Mate, type WireDoc } from "@/lib/types";
import { parseEndpoint, UserError, Ohmstead } from "../ohmstead.js";
import { GAUGE_HELP, issuesFooter, joinHarness, lengthArgM, gaugeArg, renamedField, type ToolKit } from "./helpers.js";
import { editBundle, editHarness, type BundleArgs, type HarnessArgs } from "./harnessEdits.js";


export function registerCableTools({ tool, run, ro, rw }: ToolKit) {
  // -------------------------------------------------------------------------
  // Cables
  // -------------------------------------------------------------------------
  const conductorInput = z.object({
    from_pin: z.string().describe("Pin name on the From connector, e.g. \"1\""),
    to_pin: z.string().describe("Pin name on the To connector"),
    signal: z.string().optional().describe("Signal type name or id. Default: the From pin's Codex signal."),
    color: z.string().optional().describe("Conductor color, IEC code or name (BN, WH, BU, BK, GN/YE…)"),
    gauge: z.string().optional().describe(`Conductor gauge; default the cable's gauge, then the signal type's. ${GAUGE_HELP}`),
  });
  type ConductorIn = z.infer<typeof conductorInput>;

  tool(
    "add_cable",
    {
      title: "Add cable",
      description:
        'Add a multi-conductor cable between two connectors, e.g. from "B1:X1" to "IO1:X2". Pins are mapped 1:1 (same pin names, else pin order) unless conductors are given. Tag defaults to the next free W1, W2…',
      inputSchema: {
        project_id: z.string(),
        from: z.string().describe('"TAG:CONNECTOR"'),
        to: z.string().describe('"TAG:CONNECTOR"'),
        tag: z.string().optional(),
        spec: z.string().optional().describe('Printed on the cable, e.g. "4×0.34 PUR 5m"'),
        gauge: z.string().optional().describe(`Default gauge for its conductors. ${GAUGE_HELP}`),
        length: z
          .number()
          .positive()
          .nullable()
          .optional()
          .describe(`Cable length in the project's length unit (ft default, or m; update_project length_unit). Its conductors inherit it. null = unset.`),
        conductors: z.array(conductorInput).optional().describe("Explicit pin map instead of 1:1"),
        harness: z.string().optional().describe("Harness tag (H1) or name to build the cable into; text that names no harness makes one. Its conductors count with the harness's other wires for derating."),
        bundle: z.string().optional().describe("Deprecated: the old name of harness."),
      },
      annotations: rw,
    },
    run(async (wc, a: { project_id: string; from: string; to: string; tag?: string; spec?: string; gauge?: string; length?: number | null; conductors?: ConductorIn[]; harness?: string; bundle?: string }) => {
      const into = renamedField<string>(a, "harness", "bundle");
      const { doc, result } = await wc.edit(a.project_id, async (d, cat) => {
        const from = connectorRef(d, cat, a.from);
        const to = connectorRef(d, cat, a.to);
        if (a.tag && d.cables.some((w) => w.tag.toLowerCase() === a.tag!.trim().toLowerCase())) throw new UserError(`Cable tag ${a.tag} is already used.`);
        const r = cables.addCable(d, cat, from, to, a.spec?.trim() || undefined);
        Object.assign(d, r.doc);
        const cable = d.cables.find((w) => w.id === r.cable.id)!;
        if (a.tag) cable.tag = a.tag.trim();
        if (a.gauge) Object.assign(cable, gaugePatch(gaugeArg(a.gauge, d)));
        if (a.length != null) cable.length = lengthArgM(a.length, d);
        if (a.conductors) await setPinMap(wc, d, cat, cable, a.conductors);
        if (into.value?.trim()) joinHarness(d, into.value, { cables: [cable.id] });
        return cable;
      });
      return `Added ${result.tag} with ${cables.conductorsOf(doc, result.id).length} conductor(s).${into.note}` + issuesFooter(doc, await wc.catalog());
    }),
  );

  tool(
    "mate_connectors",
    {
      title: "Mate connectors",
      description:
        'Plug two connectors together: an in-line connector and its other half ("X10" and "X11"), or an in-line connector on a device\'s connector ("X10" and "PLC1:X1"). Mated pins are one conductor, 1:1 (same pin names, else pin order) unless pins are given. Each connector can be in one mate. Gender, keying and pin counts are checked by validate_project.\n' +
        'on_leads puts housing a on a device\'s flying leads (a sensor\'s BN/BU/BK pigtail) instead of, or as well as, mating it with b: each lead is one conductor with its cavity and is not a wire. Leads go into cavities in Codex order unless on_leads.pins maps them; when the housing is already wired pin for pin to that device (the old way of drawing it), those wires are removed and their pairs kept. Mark the leads in the Codex first (save_part terminal lead) so their colour, gauge and length print.',
      inputSchema: {
        project_id: z.string(),
        a: z.string().describe('"X10" (an in-line connector) or "TAG:CONNECTOR"; the housing when on_leads is given'),
        b: z.string().optional().describe('"X11" or "TAG:CONNECTOR". Required unless on_leads is given.'),
        pins: z.array(z.object({ a_pin: z.string(), b_pin: z.string() })).optional().describe("Explicit pin map for the a ⇄ b mate instead of 1:1"),
        on_leads: z
          .object({
            device: z.string().describe("Tag of the device whose leads the housing goes on"),
            pins: z.array(z.object({ lead: z.string().describe('The device terminal: "BN"'), cavity: z.string().describe('The housing pin: "1"') })).optional().describe("Lead → cavity map; omit for Codex order"),
            trim: z.number().min(0).optional().describe("Length the leads are cut to, in the project's length unit; omit for the factory length"),
          })
          .optional(),
      },
      annotations: rw,
    },
    run(async (wc, a: { project_id: string; a: string; b?: string; pins?: { a_pin: string; b_pin: string }[]; on_leads?: { device: string; pins?: { lead: string; cavity: string }[]; trim?: number } }) => {
      if (!a.b && !a.on_leads) throw new UserError("Give b (the connector to mate with), on_leads (the device whose leads it goes on), or both.");
      const { doc, result } = await wc.edit(a.project_id, async (d, cat) => {
        try {
          const ea = mates.parseConnectorEnd(d, cat, a.a);
          let leadEnd: LeadEnd | null = null;
          let removed = 0;
          if (a.on_leads) {
            const dev = d.components.find((c) => c.tag === a.on_leads!.device.trim()) ?? d.components.find((c) => c.tag.toLowerCase() === a.on_leads!.device.trim().toLowerCase());
            if (!dev) throw new Error(`No component ${a.on_leads.device} in this project.`);
            const trim = a.on_leads.trim == null ? undefined : lengthUnitOf(d) === "ft" ? ftToM(a.on_leads.trim) : a.on_leads.trim;
            const typed = a.on_leads.pins?.length ? leads.leadPinArg(d, cat, dev.id, ea, a.on_leads.pins.map((p) => [p.lead, p.cavity])) : undefined;
            const cand = typed ? undefined : leads.leadCandidates(d, cat, { anyTerminals: true }).find((c) => c.device === dev.id && c.housing.componentId === ea.componentId && c.housing.connector === ea.connector);
            const r = cand ? leads.convertToLeadEnd(d, cat, cand) : leads.addLeadEnd(d, cat, dev.id, ea, { pins: typed });
            if (cand) removed = cand.wireIds.length;
            leadEnd = trim != null ? { ...r.leadEnd, trim } : r.leadEnd;
            Object.assign(d, trim != null ? leads.setLeadTrim(r.doc, r.leadEnd.id, trim) : r.doc);
          }
          let mate: Mate | null = null;
          if (a.b) {
            const eb = mates.parseConnectorEnd(d, cat, a.b);
            const r = mates.addMate(d, cat, ea, eb, a.pins && mates.pinMapArg(d, cat, ea, eb, a.pins.map((p) => [p.a_pin, p.b_pin])));
            Object.assign(d, r.doc);
            mate = r.mate;
          }
          return { mate, leadEnd, removed };
        } catch (e) {
          throw new UserError((e as Error).message);
        }
      });
      const cat = await wc.catalog();
      const out: string[] = [];
      if (result.leadEnd) {
        const pins = leads.leadPins(doc, cat, result.leadEnd);
        out.push(
          `${leads.leadEndLabel(doc, cat, result.leadEnd)}: ${pins.map(({ lead, cavity }) => `${lead.port} → ${cavity.pin}`).join(", ")}` +
            (result.leadEnd.trim != null ? `; trimmed to ${formatLength(result.leadEnd.trim, lengthUnitOf(doc))} ${lengthUnitOf(doc)}` : "") +
            (result.removed ? `; ${result.removed} wire${result.removed === 1 ? "" : "s"} between them removed` : "") +
            ".",
        );
      }
      if (result.mate) out.push(`Mated ${mates.mateLabel(doc, cat, result.mate)} (${mates.matePinLinks({ ...doc, mates: [result.mate] }, cat).length} pins).`);
      return out.join("\n") + issuesFooter(doc, cat);
    }),
  );

  tool(
    "unmate_connectors",
    {
      title: "Unmate connectors",
      description:
        'Unplug a mate: name either of its connectors ("X10" or "TAG:CONNECTOR") or its id from get_project. The connectors and their wires stay. With from_leads, take a housing off the device leads it\'s on instead (its mate stays).',
      inputSchema: {
        project_id: z.string(),
        connector: z.string().describe('"X10", "TAG:CONNECTOR" or a mate id'),
        from_leads: z.boolean().optional().describe("Take the housing off its device's flying leads instead of unmating it"),
      },
      annotations: rw,
    },
    run(async (wc, a: { project_id: string; connector: string; from_leads?: boolean }) => {
      if (a.from_leads) {
        const { doc, result } = await wc.edit(a.project_id, async (d, cat) => {
          let end: ConnectorEnd;
          try {
            end = mates.parseConnectorEnd(d, cat, a.connector);
          } catch (e) {
            throw new UserError((e as Error).message);
          }
          const e = leads.leadEndOfHousing(d, end);
          if (!e) throw new UserError(`${a.connector} isn't on any device's leads.`);
          const label = leads.leadEndLabel(d, cat, e);
          const next = leads.removeLeadEnd(d, e.id);
          if (next.leadEnds) d.leadEnds = next.leadEnds;
          else delete d.leadEnds;
          return label;
        });
        return `Took off: ${result}.` + issuesFooter(doc, await wc.catalog());
      }
      const { doc, result } = await wc.edit(a.project_id, async (d, cat) => {
        let m = (d.mates ?? []).find((x) => x.id === a.connector.trim());
        if (!m) {
          try {
            m = mates.mateAt(d, mates.parseConnectorEnd(d, cat, a.connector));
          } catch (e) {
            throw new UserError((e as Error).message);
          }
        }
        if (!m) throw new UserError(`${a.connector} isn't mated.`);
        const label = mates.mateLabel(d, cat, m);
        const id = m.id;
        d.mates = (d.mates ?? []).filter((x) => x.id !== id);
        if (!d.mates.length) delete d.mates;
        return label;
      });
      return `Unmated ${result}.` + issuesFooter(doc, await wc.catalog());
    }),
  );

  tool(
    "get_pinouts",
    {
      title: "Get pinouts",
      description:
        'Pinout tables, as printed in the PDF: each mate with both halves side by side, each feed-through with its two sides, and each unmated connector that has wiring. Per cavity: signal, wire (cable or harness tag), color, gauge, contact and seal or cavity plug (in-line housings), and the far end. Name a connector ("X10", "PLC1:X1") for its table only; omit for all.',
      inputSchema: { project_id: z.string(), connector: z.string().optional().describe('"X10", "TAG:CONNECTOR", or a feed-through tag; omit for every table') },
      annotations: ro,
    },
    run(async (wc, a: { project_id: string; connector?: string }) => {
      const doc = (await wc.project(a.project_id)).content;
      const cat = await wc.catalog();
      const all = pinouts.pinoutTables(doc, cat);
      let list = all;
      if (a.connector?.trim()) {
        const q = a.connector.trim().toLowerCase();
        const tagOf = (id: string) => doc.components.find((c) => c.id === id)?.tag.toLowerCase();
        // A table's title, a side's label, or a component tag (every table that component is in).
        list = all.filter((t) => t.title.toLowerCase() === q || t.sides.some((s) => s.label.toLowerCase() === q || tagOf(s.componentId) === q));
        if (!list.length) {
          // Not found: name what exists, or say why it has no table.
          try {
            mates.parseConnectorEnd(doc, cat, a.connector);
          } catch (e) {
            throw new UserError((e as Error).message);
          }
          return `${a.connector.trim()} isn't mated and has no wiring, so it has no pinout table.`;
        }
      }
      if (!list.length) return "No pinout tables: the project has no mates, no feed-throughs and no wired connectors.";
      return [`${list.length} pinout table${list.length === 1 ? "" : "s"}. "empty" = no wire on the cavity; contact "(set)" = picked by hand (update_components contact_by_pin).`, ...list.flatMap((t) => ["", ...pinouts.pinoutMarkdown(t)])].join("\n");
    }),
  );

  tool(
    "assign_gland",
    {
      title: "Assign gland",
      description:
        'Put a cable, or a loose wire, through a cable gland on an enclosure wall (G2): gland "GL1", or null to take it out. One cable per gland; loose wires may share a gland but not with a cable. Set the cable\'s outer diameter with update_cable od_mm so validate_project can check it fits.',
      inputSchema: {
        project_id: z.string(),
        gland: z.string().nullable().describe('Gland tag (GL1), or null to clear'),
        cable: z.string().optional().describe("Cable tag (W1) or id"),
        wire: z.string().optional().describe('A loose wire: its id from get_project, or "FROM:TERM -> TO:TERM"'),
      },
      annotations: rw,
    },
    run(async (wc, a: { project_id: string; gland: string | null; cable?: string; wire?: string }) => {
      const { doc, result } = await wc.edit(a.project_id, async (d, cat) => {
        try {
          const r = bulkheads.assignGland(d, cat, a);
          Object.assign(d, r.doc);
          return r.text;
        } catch (e) {
          throw new UserError((e as Error).message);
        }
      });
      return `${result}.` + issuesFooter(doc, await wc.catalog());
    }),
  );

  tool(
    "update_harness",
    {
      title: "Update harness",
      description:
        "Harnesses (H1, H2…) are assemblies you make and someone builds: a tag, a name, a part number and the loose wires and cables built into them. They print (tagged trunk, drawing sheet, breakout table, BOM line) and their current-carrying conductors, cables' included, count together to derate ampacity. Create one (omit harness, give a new H tag, or from_bundle to start from a bundle's wires), add or remove wires (ids from get_project) and cables (tags), retag, name it, set its part number, draw it as a trunk or as separate wires (everywhere or in one view), lay it out as named segments with lengths (segments, lengths, service), or delete it (its wires and cables stay). A wire or cable is in one harness at most: adding it moves it. A cable conductor id stands for its cable.",
      inputSchema: {
        project_id: z.string(),
        harness: z.string().optional().describe("Harness tag (H1) or name. Omit, or give a tag no harness has, to create one."),
        new_tag: z.string().optional(),
        name: z.string().nullable().optional().describe("null clears it"),
        part_number: z.string().nullable().optional().describe("Part or drawing number of the built harness, for the BOM and its drawing sheet. null clears it."),
        from_bundle: z.string().optional().describe("Bundle tag (B1) or key from get_project: its wires go into the harness (a new one unless harness names one)."),
        add_wires: z.array(z.string()).optional().describe("Wire ids to put in it"),
        remove_wires: z.array(z.string()).optional(),
        add_cables: z.array(z.string()).optional().describe("Cable tags or ids to put in it"),
        remove_cables: z.array(z.string()).optional(),
        show: z.enum(["trunk", "wires"]).nullable().optional().describe("One trunk or separate wires, in every view."),
        view: z.string().nullable().optional().describe("Subsystem name or id for view_show; null = the top-level view."),
        view_show: z.enum(["trunk", "wires"]).nullable().optional().describe("Trunk or separate wires in that view; null goes back to `show`."),
        delete: z.boolean().optional(),
        segments: z
          .array(
            z.object({
              name: z.string().describe("L1, L2… unique in the harness"),
              from: z.string().describe("Component tag of an end (a device, housing, splice or strip its wires land on) or a branch point name (BP1)"),
              to: z.string(),
              length: z.number().min(0).nullable().optional().describe("Routed length in the project's length unit"),
              length_ref: z.string().nullable().optional().describe("Use one of this harness's named lengths instead"),
            }),
          )
          .nullable()
          .optional()
          .describe("Physical layout: segments forming a tree over the harness's ends and branch points, replacing the list. Every end must be on it. Names that aren't component tags are branch points. null goes back to the default (one trunk from the busiest end to BP1, a drop per other end). Wires with no own length take the sum of the segments between their two ends, plus service at each end."),
        branch_points: z.array(z.string()).nullable().optional().describe("With segments: branch point names, if you want to list them; otherwise taken from segments"),
        lengths: z
          .array(z.object({ name: z.string(), length: z.number().min(0).describe("In the project's length unit") }))
          .nullable()
          .optional()
          .describe("Lengths named within this harness, replacing the list; segments use them with length_ref. null clears."),
        service: z.number().min(0).nullable().optional().describe("Strip / termination allowance added at each end of every wire, in the project's length unit. null clears."),
      },
      annotations: rw,
    },
    run(async (wc, a: { project_id: string } & HarnessArgs) => {
      const { doc, result } = await wc.edit(a.project_id, (d) => editHarness(d, a, cableRef));
      return result + issuesFooter(doc, await wc.catalog());
    }),
  );

  tool(
    "update_bundle",
    {
      title: "Update bundle",
      description:
        "Screen overrides for a bundle: all loose wires between the same two subsystems (or a subsystem and a terminal strip), worked out automatically and drawn on screen as one line with a tag (B1, B2…). In the PDF a bundle prints only between two collapsed subsystems, as one untagged line; pin to pin its wires print separately. Bundles don't derate. get_project lists them. Retag, name it, draw it as a trunk or as separate wires, everywhere or in one view, change its minimum wire count, or make it one multi-core cable (promote). null clears a field back to automatic. The project-wide minimum is update_project bundle_min. To make a bundle's wires a harness that prints, use update_harness from_bundle.",
      inputSchema: {
        project_id: z.string(),
        bundle: z.string().describe("Bundle tag (B1) or key from get_project"),
        new_tag: z.string().optional(),
        name: z.string().nullable().optional(),
        show: z.enum(["trunk", "wires"]).nullable().optional().describe("Trunk or separate wires, in every view."),
        view: z.string().nullable().optional().describe("With view_show: a subsystem name or id to set it for, or null for the top level."),
        view_show: z.enum(["trunk", "wires"]).nullable().optional().describe("Trunk or separate wires in that view; null goes back to `show`."),
        min_wires: z.number().int().min(1).nullable().optional().describe("Fewest wires for this pair to draw as a bundle."),
        promote: z.boolean().optional().describe("These wires really are one multi-core cable: they become conductors of a new W-tagged cable landing on the same terminals."),
        spec: z.string().optional().describe('With promote: the cable spec, e.g. "4×0.75 PUR"'),
      },
      annotations: rw,
    },
    run(async (wc, a: { project_id: string } & BundleArgs) => {
      const { result } = await wc.edit(a.project_id, (d) => editBundle(d, a));
      return result;
    }),
  );

  tool(
    "update_cable",
    {
      title: "Update cable",
      description:
        "Change a cable by tag or id: retag, spec, gauge, length, outer diameter (od_mm), either end (the pin map resets to 1:1), replace the whole pin map (conductors), reset it (reset_pin_map), set the draw mode, or build it into a harness. Omitted fields stay the same.",
      inputSchema: {
        project_id: z.string(),
        cable: z.string().describe("Cable tag (W1) or id"),
        new_tag: z.string().optional(),
        spec: z.string().optional().describe('"" clears it'),
        gauge: z.string().optional().describe(`Default gauge for its conductors; "" clears it. ${GAUGE_HELP}`),
        length: z.number().positive().nullable().optional().describe(`Cable length in the project's length unit; its conductors inherit it. null clears it.`),
        od_mm: z.number().positive().nullable().optional().describe("Outer diameter in mm, checked against the gland it passes (assign_gland). null clears it."),
        from: z.string().optional().describe('"TAG:CONNECTOR"'),
        to: z.string().optional().describe('"TAG:CONNECTOR"'),
        conductors: z.array(conductorInput).optional().describe("Replaces the pin map"),
        reset_pin_map: z.boolean().optional(),
        draw: z.enum(["auto", "wire", "ref"]).optional(),
        harness: z.string().optional().describe('Harness tag (H1) or name to build it into (text that names no harness makes one); "" takes it out.'),
        bundle: z.string().optional().describe("Deprecated: the old name of harness."),
      },
      annotations: rw,
    },
    run(
      async (
        wc,
        a: {
          project_id: string;
          harness?: string;
          bundle?: string;
          cable: string;
          new_tag?: string;
          spec?: string;
          gauge?: string;
          length?: number | null;
          od_mm?: number | null;
          from?: string;
          to?: string;
          conductors?: ConductorIn[];
          reset_pin_map?: boolean;
          draw?: "auto" | "wire" | "ref";
        },
      ) => {
        const into = renamedField<string>(a, "harness", "bundle");
        const { doc, result } = await wc.edit(a.project_id, async (d, cat) => {
          const cable = cableRef(d, a.cable);
          if (cable.terminals && (a.from || a.to || a.conductors || a.reset_pin_map)) throw new UserError(`${cable.tag} lands on terminals and has no connectors or pin map; change its wires with update_connection.`);
          for (const end of ["from", "to"] as const) {
            const ref = a[end];
            if (ref) Object.assign(d, cables.setCableEnd(d, cat, cable.id, end, connectorRef(d, cat, ref)));
          }
          if (a.reset_pin_map) Object.assign(d, cables.resetPinMap(d, cat, cable.id));
          const cur = d.cables.find((w) => w.id === cable.id)!;
          if (a.new_tag !== undefined) {
            const t = a.new_tag.trim();
            if (!t || d.cables.some((w) => w.id !== cur.id && w.tag.toLowerCase() === t.toLowerCase())) throw new UserError(`Cable tag "${t}" is empty or already used.`);
            cur.tag = t;
          }
          if (a.spec !== undefined) cur.spec = a.spec.trim() || undefined;
          if (a.gauge !== undefined) Object.assign(cur, gaugePatch(gaugeArg(a.gauge, d)));
          if (a.length !== undefined) cur.length = a.length === null ? undefined : lengthArgM(a.length, d);
          if (a.od_mm !== undefined) cur.od_mm = a.od_mm ?? undefined;
          if (a.conductors) await setPinMap(wc, d, cat, cur, a.conductors);
          if (a.draw) for (const c of d.connections) if (c.cableId === cur.id) c.display = a.draw === "auto" ? undefined : a.draw;
          if (into.value !== undefined) joinHarness(d, into.value, { cables: [cur.id] });
          return cur.tag;
        });
        return `Cable ${result} updated.${into.note}` + issuesFooter(doc, await wc.catalog());
      },
    ),
  );

  tool(
    "remove_cable",
    {
      title: "Remove cable",
      description: "Remove a cable and its conductors from a project (the connectors stay on their parts). A terminal-end cable's conductors stay as loose wires. This edits the project; it never deletes projects or Codex parts.",
      inputSchema: { project_id: z.string(), cable: z.string().describe("Cable tag (W1) or id") },
      annotations: { ...rw, destructiveHint: true },
    },
    run(async (wc, a: { project_id: string; cable: string }) => {
      const { doc, result } = await wc.edit(a.project_id, (d) => {
        const cable = cableRef(d, a.cable);
        Object.assign(d, cables.removeCable(d, cable.id));
        return cable.tag;
      });
      return `Removed ${result}.` + issuesFooter(doc, await wc.catalog());
    }),
  );
}

/** "TAG:X1" → a connector end that exists on that component's Codex part. */
function connectorRef(d: WireDoc, cat: Awaited<ReturnType<Ohmstead["catalog"]>>, ref: string): ConnectorEnd {
  const { comp, port } = parseEndpoint(d, ref);
  const part = comp.partId ? cat.parts.get(comp.partId) : undefined;
  const conns = connectorsOf(part);
  const hit = conns.find((c) => c.name === port) ?? conns.find((c) => c.name.toLowerCase() === port.toLowerCase());
  if (!hit)
    throw new UserError(
      `${comp.tag} has no connector "${port}". ${conns.length ? `Connectors: ${conns.map((c) => c.name).join(", ")}.` : "Its Codex part has no connectors; group terminals into one with save_part (terminal.connector)."}`,
    );
  return { componentId: comp.id, connector: hit.name };
}

function cableRef(d: WireDoc, ref: string): Cable {
  const w = d.cables.find((x) => x.id === ref) ?? d.cables.find((x) => x.tag.toLowerCase() === ref.trim().toLowerCase());
  if (!w) throw new UserError(`No cable "${ref}" (cables: ${d.cables.map((x) => x.tag).join(", ") || "none"}).`);
  return w;
}

/** Replace a cable's conductors with an explicit pin map. */
async function setPinMap(wc: Ohmstead, d: WireDoc, cat: Awaited<ReturnType<Ohmstead["catalog"]>>, cable: Cable, list: { from_pin: string; to_pin: string; signal?: string; color?: string; gauge?: string }[]) {
  const a = cables.placedConnector(d, cat, cable.from);
  const b = cables.placedConnector(d, cat, cable.to);
  if (!a || !b) throw new UserError(`${cable.tag}: a connector on this cable no longer exists on its part.`);
  const pin = (pins: typeof a.pins, name: string, where: string) => {
    const p = pins.find((x) => x.pin === name) ?? pins.find((x) => x.pin.toLowerCase() === name.trim().toLowerCase());
    if (!p) throw new UserError(`${where} has no pin "${name}" (pins: ${pins.map((x) => x.pin).join(", ")}).`);
    return p;
  };
  const next: Connection[] = [];
  for (const c of list) {
    const p = pin(a.pins, c.from_pin, `${a.comp.tag}:${a.name}`);
    const q = pin(b.pins, c.to_pin, `${b.comp.tag}:${b.name}`);
    next.push({
      id: nanoid(10),
      from: { componentId: a.comp.id, port: p.port },
      to: { componentId: b.comp.id, port: q.port },
      signalTypeId: c.signal ? (await wc.signal(c.signal)).id : (p.signal_type_id ?? q.signal_type_id ?? null),
      cableId: cable.id,
      ...(c.color?.trim() ? { color: c.color.trim().toUpperCase() } : {}),
      ...(c.gauge?.trim() ? gaugePatch(gaugeArg(c.gauge, d)) : {}),
    });
  }
  d.connections = [...d.connections.filter((c) => c.cableId !== cable.id), ...next];
}
