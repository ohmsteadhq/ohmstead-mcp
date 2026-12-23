// MCP tools. Codex: search, signal types, manufacturers, parts.
// Registered by registerTools in ../tools.ts. Moved out of tools.ts unchanged.

import { z } from "zod";
import { formatGauge, normalizeAwg } from "@/lib/doc/gauge";
import { checkRoles, roleInputOf, type RoleCheckInput } from "@/lib/schematic/functions";
import { pairingNote } from "@/lib/sizing/pairs";
import { layoutFor, mirrored } from "@/lib/connectors/layouts";
import { BLOCK_ACCESSORIES, BLOCK_KINDS, CONNECTOR_ACCESSORIES, BLOCK_LEVELS, isProtectivePart, PART_CATEGORIES, PART_FUNCTIONS, PORT_ROLES, portKey, type Block, type BlockLevel, type PartFunction, type PortRole, type Part, type PartConnector, type PartLead, type SignalCategory, type SignalType, type TerminalType } from "@/lib/types";
import {
  atLeast,
  check,
  renderPart,
  UserError,
  Ohmstead,
} from "../ohmstead.js";
import { termTypes, type PortDraft, savePart, type ToolKit } from "./helpers.js";

const SIGNAL_CATEGORIES = ["power", "ground", "analog", "digital", "comms", "ac", "other"] as const satisfies readonly SignalCategory[];

const HEX = /^#[0-9a-fA-F]{6}$/;

export function registerCodexTools({ tool, run, ro, rw }: ToolKit) {
  // -------------------------------------------------------------------------
  // Codex
  // -------------------------------------------------------------------------
  tool(
    "search_codex",
    {
      title: "Search Codex",
      description: "Search the parts library (built-in, community and yours) by name, part number, manufacturer, description or terminal name.",
      inputSchema: {
        query: z.string().default(""),
        category: z.string().optional().describe(`One of: ${PART_CATEGORIES.join(", ")}`),
        manufacturer: z.string().optional(),
        mine_only: z.boolean().default(false),
        limit: z.number().int().min(1).max(100).default(20),
      },
      annotations: ro,
    },
    run(async (wc, a: { query: string; category?: string; manufacturer?: string; mine_only: boolean; limit: number }) => {
      const uid = await wc.userId();
      const cat = await wc.catalog();
      const words = a.query.toLowerCase().split(/\s+/).filter(Boolean);
      const hits = [...cat.parts.values()].filter((p) => {
        if (a.mine_only && p.owner_id !== uid) return false;
        if (a.category && p.category.toLowerCase() !== a.category.toLowerCase()) return false;
        if (a.manufacturer && !p.manufacturer.toLowerCase().includes(a.manufacturer.toLowerCase())) return false;
        const hay = [p.name, p.serial_number, p.manufacturer, p.category, p.description, ...p.part_ports.map((t) => t.port)].join(" ").toLowerCase();
        return words.every((w) => hay.includes(w));
      });
      if (!hits.length) return "No matching parts. Create one with save_part (ask the user for terminal details if unsure).";
      const shown = hits.slice(0, a.limit);
      return `${hits.length} match(es)${hits.length > shown.length ? `, showing ${shown.length}` : ""}:\n\n${shown.map((p) => renderPart(p, cat, uid)).join("\n\n")}`;
    }),
  );

  tool(
    "list_signal_types",
    { title: "List signal types", description: "Signal types (name, category, wire color, gauge, volts) available for terminals and wires.", inputSchema: {}, annotations: ro },
    run(async (wc) => {
      const cat = await wc.catalog();
      return [...cat.signals.values()]
        .map((s) => `- ${s.name} · ${s.category} · ${s.color_name ?? s.color}${s.awg || s.mm2 ? ` · ${formatGauge(s, "both")}` : ""}${s.volts != null ? ` · ${s.volts} V` : ""}${s.phases === 3 ? " · 3-phase" : ""}${s.dashed ? " · dashed" : ""}${s.owner_id ? "" : " · built-in"}  [${s.id}]`)
        .join("\n");
    }),
  );

  tool(
    "save_signal_type",
    {
      title: "Create or update a signal type",
      description:
        "Create a signal type (what a wire carries and the color it draws in), or update one you own (pass signal_id). Comms types draw dashed and let a terminal take several wires without a fan-out. Free users' signal types are always public; Pro ones default to private. Built-in types are read-only.",
      inputSchema: {
        signal_id: z.string().optional(),
        name: z.string().min(1),
        category: z.enum(SIGNAL_CATEGORIES).default("other"),
        color: z.string().regex(HEX, "Hex color, e.g. #7C3AED").describe("Insulation color as hex, e.g. #7C3AED"),
        stripe_color: z.string().regex(HEX, "Hex color, e.g. #FFFFFF").nullable().optional().describe("Tracer stripe as hex, or null for none"),
        color_name: z.string().optional().describe('Readable color name, e.g. "Violet" or "White/Blue"'),
        dashed: z.boolean().optional().describe("Draw dashed (cables / comms). Default: true for comms"),
        awg: z.string().nullable().optional().describe('Default wire gauge, AWG: "18", "14", "1/0". null clears it.'),
        mm2: z.number().positive().nullable().optional().describe("Default wire gauge as a cross-section in mm², e.g. 0.75. null clears it. Set either or both."),
        volts: z.number().positive().nullable().optional().describe("Nominal voltage of this signal, e.g. 24 or 120; the voltage-drop check divides by it. null clears it (no drop check)."),
        phases: z
          .union([z.literal(1), z.literal(3)])
          .nullable()
          .optional()
          .describe("1 for DC and single-phase (the default), 3 for three-phase (√3 in the drop formula). null clears it (treated as 1)."),
        public: z.boolean().optional(),
      },
      annotations: rw,
    },
    run(
      async (
        wc,
        a: {
          signal_id?: string;
          name: string;
          category: SignalCategory;
          color: string;
          stripe_color?: string | null;
          color_name?: string;
          dashed?: boolean;
          awg?: string | null;
          mm2?: number | null;
          volts?: number | null;
          phases?: 1 | 3 | null;
          public?: boolean;
        },
      ) => {
      const uid = await wc.userId();
      const cat = await wc.catalog();
      const name = a.name.trim();
      const clash = [...cat.signals.values()].find((s) => s.id !== a.signal_id && s.name.toLowerCase() === name.toLowerCase() && (s.owner_id === uid || !s.owner_id));
      if (clash) throw new UserError(`A signal type named "${clash.name}" already exists [${clash.id}].`);
      const row = {
        name,
        category: a.category,
        color: a.color,
        ...(a.stripe_color !== undefined ? { stripe_color: a.stripe_color } : {}),
        ...(a.color_name !== undefined ? { color_name: a.color_name.trim() || null } : {}),
        dashed: a.dashed ?? a.category === "comms",
        ...(a.awg !== undefined ? { awg: awgArg(a.awg) } : {}),
        ...(a.mm2 !== undefined ? { mm2: a.mm2 } : {}),
        ...(a.volts !== undefined ? { volts: a.volts } : {}),
        ...(a.phases !== undefined ? { phases: a.phases } : {}),
        ...(a.public !== undefined ? { is_public: a.public } : {}),
      };
      let saved: SignalType;
      if (a.signal_id) {
        const s = cat.signals.get(a.signal_id);
        if (!s) throw new UserError(`Unknown signal type ${a.signal_id}.`);
        if (s.owner_id !== uid) throw new UserError(`"${s.name}" isn't yours to edit${s.owner_id ? "" : " (built-in)"}.`);
        saved = check(await wc.db.from("signal_types").update(row).eq("id", s.id).select("*").single()) as SignalType;
      } else {
        saved = check(await wc.db.from("signal_types").insert({ ...row, owner_id: uid }).select("*").single()) as SignalType;
      }
      wc.invalidate();
      const s = saved;
      return `${a.signal_id ? "Updated" : "Created"} signal type: ${s.name} · ${s.category} · ${s.color_name ?? s.color}${s.awg || s.mm2 ? ` · ${formatGauge(s, "both")}` : ""}${s.volts != null ? ` · ${s.volts} V` : ""}${s.phases === 3 ? " · 3-phase" : ""}${s.dashed ? " · dashed" : ""} · ${s.is_public ? "public" : "private"}  [${s.id}]`;
    }),
  );

  tool(
    "list_manufacturers",
    { title: "List manufacturers", description: "Manufacturers available for Codex parts.", inputSchema: {}, annotations: ro },
    run(async (wc) => {
      const cat = await wc.catalog();
      return [...cat.manufacturers.values()].map((m) => `- ${m.name} (${m.short_code})  [${m.id}]`).join("\n");
    }),
  );

  const terminalInput = z.object({
    name: z.string().min(1).describe("Terminal name, or the pin name when connector is set (\"1\" in X1)"),
    connector: z.string().optional().describe('Connector this terminal is a pin of, e.g. "X1". Omit for a loose terminal.'),
    type: z.enum(termTypes),
    signal: z.string().describe("Default signal type name or id"),
    max_wires: z.number().int().min(1).max(8).default(1),
    load_a: z.number().min(0).nullable().optional().describe("Current this terminal draws in A (coil, sensor, motor FLA, VFD input). null clears it; omit to keep what's stored."),
    rated_a: z.number().min(0).nullable().optional().describe("The most this terminal supplies or carries in A (PSU output, contact rating). null clears it; omit to keep what's stored."),
    through: z.string().nullable().optional().describe('The terminal this one is joined to inside the part, so current passes between them: a switch\'s other stud, a shunt\'s other side, a bus bar\'s other end, a fuse block\'s common. null clears it; omit to keep what\'s stored.'),
    through_fused: z.boolean().optional().describe("The through link has its own fuse, sized per circuit (update_components trip_a_by_terminal): a fuse block circuit, a distributor's fused output. Omit to keep what's stored."),
    fuse_a: z.number().positive().nullable().optional().describe("The fuse the maker specifies for the wire feeding this terminal, in A (datasheet value). Sizing suggests it ahead of any calculation. null clears it; omit to keep what's stored."),
    charge_a: z.number().min(0).nullable().optional().describe("Current a charger pushes into this terminal's net in A (solar controller or DC-DC output, both polarities). Sizes its wires; never a load on the supply. null clears it; omit to keep what's stored."),
    level: z.enum(BLOCK_LEVELS as [BlockLevel, ...BlockLevel[]]).optional().describe("Terminal blocks: level A/B/C on a multi-level block. Terminals on one level are one conductor. Omit to keep what's stored."),
    side: z.enum(["in", "out"]).optional().describe("Terminal blocks: which side of the block this clamp is on. Omit to keep what's stored."),
    role: z
      .enum(PORT_ROLES as unknown as [PortRole, ...PortRole[]])
      .nullable()
      .optional()
      .describe("What this terminal is to the part's function (or its group's): coil_a1/coil_a2 (or coil_in for a relay board's IN pin that drives an onboard coil), no/nc/com contacts, ch_in/ch_common channel terminals, supply_pos/supply_neg, led_a/led_k, out_c/out_e. null clears it; omit to keep what's stored."),
    channel: z.number().int().min(0).max(999).nullable().optional().describe("Channel number for ch_in / ch_common (AI0 = 0) and coil_in (IN1 = 1, matching its contacts' pole), pole number for no / nc / com (11/12/14 = 1). null clears it; omit to keep what's stored."),
    group: z.string().nullable().optional().describe("Terminal group (from groups) this terminal belongs to, for a mixed part such as a PLC CPU's onboard DI. null = the part's own function; omit to keep what's stored."),
    lead: z
      .object({
        color: z.string().optional().describe('Lead colour as the maker codes it, e.g. "BN", "BU", "BK", "WH/GN".'),
        awg: z.string().optional().describe('Gauge in AWG, e.g. "22".'),
        mm2: z.number().positive().optional().describe("Cross-section in mm²."),
        length_m: z.number().positive().optional().describe("Factory lead length in metres (the part's own unit, whatever the project shows)."),
      })
      .nullable()
      .optional()
      .describe("This terminal is a flying lead the maker fits (a sensor's or solenoid's pigtail): its colour, gauge and factory length. A housing goes on a device's leads with fit_lead_connector. null clears it; omit to keep what's stored."),
  });
  type TerminalIn = z.infer<typeof terminalInput>;
  const functionInput = z
    .enum(PART_FUNCTIONS as unknown as [PartFunction, ...PartFunction[]])
    .nullable()
    .optional()
    .describe(
      "What the part does, beside its category: analog_in, analog_out, digital_in, digital_out, relay, contactor, ssr, optocoupler, switch, pushbutton, estop, fuse, breaker, psu, motor, vfd, safety_relay, overload_relay, battery, plain (checked, draws as a plain block on purpose). Its terminals then need roles (a relay: coil_a1 + coil_a2, or coil_in on a relay board, + com with no/nc; a channel card: one ch_in per channel). Only set it from the datasheet. null clears it; omit to keep what's stored.",
    );
  const groupInput = z.object({
    name: z.string().min(1).describe('Group name used by the terminals, e.g. "DI" or "AI"'),
    function: z.enum(PART_FUNCTIONS as unknown as [PartFunction, ...PartFunction[]]),
  });
  type GroupIn = z.infer<typeof groupInput>;
  const connectorInput = z.object({
    name: z.string().min(1).describe('Connector name used by the terminals, e.g. "X1"'),
    gender: z.enum(["male", "female"]).optional(),
    coding: z.string().optional().describe('Keying / coding, e.g. "A" for M12 A-coded'),
    layout: z
      .union([
        z.object({ kind: z.literal("dsub"), size: z.union([z.literal(9), z.literal(15), z.literal(25), z.literal(37), z.literal(50)]) }),
        z.object({
          kind: z.literal("grid"),
          rows: z.number().int().min(1).max(40),
          cols: z.number().int().min(1).max(60),
          pitch: z.number().positive().describe("mm between columns"),
          row_pitch: z.number().positive().optional().describe("mm between rows; default = pitch"),
          numbering: z.enum(["rows", "columns", "u"]).describe("rows: 1,2,3 across each row; columns: down each column (pin headers, odd/even); u: back along each next row"),
        }),
        z.object({ kind: z.literal("ring"), count: z.number().int().min(1).max(60), center: z.boolean(), diameter: z.number().positive().describe("mm, the pin circle") }),
        z.null(),
      ])
      .optional()
      .describe(
        "Insert layout: where each cavity sits on the mating face, for harness drawings. A pattern for the male face (mirrored automatically for female): dsub (standard D-sub numbering), grid or ring (generic: match the maker's drawing; ring numbers clockwise from the top, center last). Pins named 1…N go to their numbered position, other names take positions in order. null clears it; omit to keep what's stored (a gender change re-mirrors it).",
      ),
  });
  type ConnectorIn = z.infer<typeof connectorInput>;
  const blockInput = z
    .object({
      kind: z.enum(BLOCK_KINDS.map((k) => k.value) as [Block["kind"], ...Block["kind"][]]).describe("feedthrough, pe, fuse, disconnect, diode, led, sensor, other; or accessory for end plates, end stops, jumper bars, markers"),
      pitch_mm: z.number().positive().optional().describe("Block width on the DIN rail"),
      wire_mm2: z.tuple([z.number().positive(), z.number().positive()]).optional().describe("Wire range per clamp [min, max] in mm²"),
      max_conductors: z.number().int().positive().optional().describe("Wires per clamp (2 = twin ferrule)"),
      rated_a: z.number().positive().optional(),
      rated_v: z.number().positive().optional(),
      jumper: z.enum(["plugin", "screw", "none"]).optional().describe("plugin = center-slot jumper (uses no clamp), screw = uses a clamp"),
      accessory: z
        .enum(["gland", ...BLOCK_ACCESSORIES.map((a) => a.value), ...CONNECTOR_ACCESSORIES.map((a) => a.value)] as [NonNullable<Block["accessory"]>, ...NonNullable<Block["accessory"]>[]])
        .optional()
        .describe("kind accessory only. Terminal parts: end_plate, end_stop, jumper, marker. Connector parts: contact, seal (both with wire_mm2), cavity_plug, backshell, lock. Gland parts (category gland): gland"),
      passthrough: z.boolean().optional().describe("Feed-through (category connector, kind other): its two connectors, inside and outside, are pin N to pin N"),
      cable_od_mm: z.tuple([z.number().positive(), z.number().positive()]).optional().describe("Cable gland (category gland, kind accessory, accessory gland): cable outer diameter range [min, max] in mm"),
      poles: z.number().int().min(2).optional().describe("Jumper bar accessories: pole count"),
      accessories: z
        .object({
          end_plate: z.string().optional(),
          end_stop: z.string().optional(),
          marker: z.string().optional(),
          jumpers: z.record(z.string(), z.string()).optional().describe('Pole count → jumper part id, e.g. {"2": "<id>", "10": "<id>"}'),
          contacts: z.array(z.string()).optional().describe("Connector housings: contact part ids it takes; each pin gets the tightest one whose wire_mm2 fits its wire"),
          seals: z.array(z.string()).optional().describe("Connector housings: wire seal part ids, picked per wired cavity like contacts. Omit for integral seals"),
          cavity_plug: z.string().optional().describe("Connector housings: plug for each empty cavity"),
          backshell: z.string().optional().describe("Connector housings: one per connector"),
          lock: z.string().optional().describe("Connector housings: secondary lock / wedgelock, one per connector"),
        })
        .optional()
        .describe("Accessory part ids this block uses"),
    })
    .describe(
      "Terminal blocks (category terminal), a splice part (category splice: kind other with wire_mm2 and max_conductors = most wires), or connector parts (category connector): a housing is kind other with accessories {contacts, seals, cavity_plug, backshell, lock} and wire_mm2 only for its own field-wireable clamps; a contact, seal, cavity plug, backshell or lock is kind accessory with no terminals. A feed-through is a connector housing (kind other) with passthrough true and two connectors; a cable gland is category gland, kind accessory, accessory gland, cable_od_mm, no terminals. Pass null to clear; omit to keep what's stored.",
    );

  /** Connector entries to save. A layout given is made for the connector's pins; one omitted stays, flipped when the gender flips. */
  const toConnectors = (list: ConnectorIn[], ports: PortDraft[], existing: Part | null | undefined): PartConnector[] =>
    list.map((c) => {
      const name = c.name.trim();
      const gender = c.gender ?? null;
      const out: PartConnector = { name, gender, coding: c.coding?.trim() || null };
      const pins = ports.filter((p) => (p.connector ?? "").trim() === name).map((p) => p.port.trim());
      if (c.layout === null) out.layout = null;
      else if (c.layout) {
        const r = c.layout;
        out.layout = layoutFor(r.kind === "grid" ? { kind: "grid", rows: r.rows, cols: r.cols, pitch: r.pitch, rowPitch: r.row_pitch, numbering: r.numbering } : r, pins, gender);
      } else {
        const old = existing?.connectors.find((x) => x.name === name);
        if (old?.layout && (old.gender === "female") !== (gender === "female"))
          out.layout = old.layout.from.kind === "custom" ? mirrored(old.layout) : layoutFor(old.layout.from, pins, gender);
      }
      return out;
    });

  tool(
    "save_part",
    {
      title: "Create or update Codex part",
      description:
        "Create a Codex part, or update one you own (pass part_id). A part must be complete: name, manufacturer, part number, category, description and at least one terminal (accessory parts, block.kind accessory, need none). A part can say what it does (function) and what each terminal is to it (terminal role / channel); a part with a function must have every role it needs or the save is refused. Mixed parts (a PLC CPU with onboard DI and AI) list groups, each with its own function, and put terminals in them. Terminal blocks (category terminal) carry block data and per-terminal level/side; terminals can carry load_a / rated_a current data, and protective parts (fuse, breaker) list their allowed trip_ratings. Passive parts (category resistor, capacitor, inductor or diode) with exactly two terminals and no connectors draw on the schematic as inline glyphs, not blocks. Ask the user for datasheet values rather than guessing. On update the terminal list REPLACES the existing one, so include every terminal (use add_part_terminals to just add some). Free users' parts are always public; Pro parts default to private. Pass team (name or id) to create it in that team's Codex (team-only; any editor in the team can edit it later). A part using one of your own signal types in a team needs that signal type in the team too.",
      inputSchema: {
        part_id: z.string().optional(),
        team: z.string().optional().describe("New parts: team or class whose Codex it goes in. Ignored on update (a part stays where it is)."),
        name: z.string().min(1),
        manufacturer: z.string().describe("Manufacturer name, short code or id (see list_manufacturers)"),
        part_number: z.string().min(1),
        category: z.string().describe(`One of: ${PART_CATEGORIES.join(", ")}`),
        description: z.string().min(1),
        public: z.boolean().optional(),
        slot_count: z.number().int().min(0).max(64).optional().describe("PLCs: number of I/O module slots"),
        trip_ratings: z.array(z.number().positive()).nullable().optional().describe("Protective parts (fuse, breaker): trip ratings in A it can be set to, e.g. [1, 2, 4, 6, 10]. null or [] clears it; omit to keep what's stored."),
        terminals: z.array(terminalInput).default([]),
        connectors: z.array(connectorInput).optional().describe("Gender / keying per connector named by the terminals. Omit to keep what's stored."),
        block: blockInput.nullable().optional(),
        function: functionInput,
        groups: z.array(groupInput).optional().describe("Terminal groups with their own function. Replaces the stored groups; omit to keep them."),
      },
      annotations: rw,
    },
    run(async (wc, a: { part_id?: string; team?: string; name: string; manufacturer: string; part_number: string; category: string; description: string; public?: boolean; slot_count?: number; trip_ratings?: number[] | null; terminals: TerminalIn[]; connectors?: ConnectorIn[]; block?: Block | null; function?: PartFunction | null; groups?: GroupIn[] }) => {
      const existing = a.part_id ? await wc.part(a.part_id) : undefined;
      const team = !a.part_id && a.team ? await wc.writableTeam(a.team) : null;
      if (team && a.public) throw new UserError("Team parts start team-only. A team owner or admin can publish one to the public Codex from Ohmstead.");
      const ports = await toPorts(wc, a.terminals, existing);
      const groups = a.groups?.map((g) => ({ name: g.name.trim(), function: g.function }));
      refuseMissingRoles(a.function !== undefined ? a.function : (existing?.function ?? null), groups ?? existing?.part_port_groups ?? [], ports, { category: a.category, block: a.block !== undefined ? a.block : (existing?.block ?? null) });
      const id = await savePart(wc, {
        id: a.part_id,
        ...(team ? { team_id: team.id } : {}),
        name: a.name,
        manufacturer_id: (await wc.manufacturer(a.manufacturer)).id,
        serial_number: a.part_number,
        category: a.category,
        description: a.description,
        is_public: a.public,
        ...(a.slot_count !== undefined ? { slot_count: a.slot_count } : {}),
        ...(a.trip_ratings !== undefined ? { trip_ratings: a.trip_ratings && [...new Set(a.trip_ratings)].sort((x, y) => x - y) } : {}),
        ...(a.connectors ? { connectors: toConnectors(a.connectors, ports, existing) } : {}),
        ...(a.block !== undefined ? { block: a.block } : {}),
        ...(a.function !== undefined ? { function: a.function } : {}),
        ...(groups ? { groups } : {}),
        ports,
      });
      const cat = await wc.catalog(true);
      const saved = cat.parts.get(id)!;
      return [`${a.part_id ? "Updated" : "Created"} part:`, "", renderPart(saved, cat, await wc.userId()), ...pairingLines(saved)].join("\n");
    }),
  );

  tool(
    "add_part_terminals",
    {
      title: "Add terminals to a Codex part",
      description:
        "Add terminals to a Codex part. Terminals can carry load_a / rated_a current data (datasheet values, not guesses) and a role / channel / group; the part's other data stays as it is, and a part with a function is checked again for the roles it needs. Your own parts, and team parts in a team where you're an editor or up, are changed in place; anything else is forked into your Codex first (into the team's Codex when project_id is a team project). Pass project_id to relink that project's components to the fork.",
      inputSchema: { part_id: z.string(), terminals: z.array(terminalInput).min(1), project_id: z.string().optional() },
      annotations: rw,
    },
    run(async (wc, a: { part_id: string; terminals: TerminalIn[]; project_id?: string }) => {
      const uid = await wc.userId();
      let part = await wc.part(a.part_id);
      const notes: string[] = [];
      // Check the roles before anything is forked, so a refused change leaves nothing behind.
      const keepOf = (pt: Part): TerminalIn[] => pt.part_ports.map((p) => ({ name: p.pin, connector: p.connector ?? undefined, type: p.type, signal: p.signal_type_id ?? "", max_wires: p.max_wires }));
      refuseMissingRoles(part.function ?? null, part.part_port_groups ?? [], await toPorts(wc, [...keepOf(part), ...a.terminals], part), part);
      const partTeam = part.team_id ? (await wc.teams()).find((t) => t.id === part.team_id) : undefined;
      const editable = part.owner_id === uid || (partTeam && atLeast(partTeam, "editor") && partTeam.writable);
      if (!editable) {
        const projectTeam = a.project_id ? (await wc.project(a.project_id)).team_id : null;
        const forkId = check(
          await wc.db.rpc(projectTeam ? "copy_part_to_team" : "fork_part", projectTeam ? { source_id: part.id, tid: projectTeam } : { source_id: part.id }),
        ) as string;
        part = await wc.catalog(true).then((c) => c.parts.get(forkId)!);
        notes.push(`Forked into ${projectTeam ? "the team's" : "your"} Codex as ${part.id}.`);
      }
      const addr = (t: TerminalIn) => portKey(t.connector?.trim() || null, t.name.trim()).toLowerCase();
      const dupes = a.terminals.filter((t) => part.part_ports.some((p) => p.port.toLowerCase() === addr(t)));
      if (dupes.length) throw new UserError(`${part.name} already has: ${dupes.map((d) => portKey(d.connector, d.name)).join(", ")}.`);
      const keep = keepOf(part);
      await savePart(wc, {
        id: part.id,
        name: part.name,
        manufacturer_id: part.manufacturer_id ?? (await wc.manufacturer(part.manufacturer)).id,
        serial_number: part.serial_number,
        category: part.category,
        description: part.description,
        ports: await toPorts(wc, [...keep, ...a.terminals], part),
      });
      if (a.project_id && part.id !== a.part_id) {
        const { result } = await wc.edit(a.project_id, (d) => {
          const hit = d.components.filter((c) => c.partId === a.part_id);
          for (const c of hit) c.partId = part.id;
          return hit.map((c) => c.tag);
        });
        notes.push(result.length ? `Relinked ${result.join(", ")} to the fork.` : "No components in the project used the original part.");
      }
      const cat = await wc.catalog(true);
      const saved = cat.parts.get(part.id)!;
      return [...notes, "", renderPart(saved, cat, uid), ...pairingLines(saved)].join("\n");
    }),
  );

  tool(
    "fork_part",
    {
      title: "Fork Codex part",
      description: "Copy a built-in or community part into your own Codex so you can edit it.",
      inputSchema: { part_id: z.string() },
      annotations: rw,
    },
    run(async (wc, { part_id }: { part_id: string }) => {
      const id = check(await wc.db.rpc("fork_part", { source_id: part_id })) as string;
      const cat = await wc.catalog(true);
      return `Forked:\n\n${renderPart(cat.parts.get(id)!, cat, await wc.userId())}`;
    }),
  );
}

function awgArg(text: string | null): string | null {
  if (text === null || !text.trim()) return null;
  const v = normalizeAwg(text);
  if (!v) throw new UserError(`"${text}" isn't an AWG size. Use e.g. 18, 14 or 1/0.`);
  return v;
}

/** For a fuse or breaker with no joins: how wire sizing pairs its terminals by order, and a warning when the names say that's wrong. */
function pairingLines(p: Part): string[] {
  if (!isProtectivePart(p)) return [];
  const note = pairingNote(roleInputOf(p).ports);
  return note ? ["", note] : [];
}

/** Refuse a save whose function lacks a role it needs (or has one out of place), naming the role. */
function refuseMissingRoles(fn: PartFunction | null, groups: { name: string; function: PartFunction }[], ports: PortDraft[], protective: Pick<Part, "category" | "block">) {
  const input: RoleCheckInput = {
    // Fuses and breakers with no joins pair their terminals in order, as sizing does.
    pairsInOrder: isProtectivePart(protective),
    function: fn,
    groups,
    ports: ports.map((p) => ({ port: portKey(p.connector, p.port), role: p.role ?? null, channel: p.channel ?? null, group: p.group ?? null, through: p.through ?? null })),
  };
  const r = checkRoles(input);
  if (!r.ok) throw new UserError(`Not saved. ${r.problems.join(". ")}.`);
}

/**
 * Resolve signal names and keep existing terminal ids (matched by address) so the RPC
 * updates in place. A name written as an address ("X1.3") of an existing pin keeps its connector.
 */
async function toPorts(
  wc: Ohmstead,
  terms: { name: string; connector?: string; type: TerminalType; signal: string; max_wires: number; load_a?: number | null; rated_a?: number | null; through?: string | null; through_fused?: boolean; charge_a?: number | null; fuse_a?: number | null; level?: BlockLevel; side?: "in" | "out"; role?: PortRole | null; channel?: number | null; group?: string | null; lead?: PartLead | null }[],
  existing?: Part,
): Promise<PortDraft[]> {
  const out: PortDraft[] = [];
  for (const t of terms) {
    const name = t.name.trim();
    const byAddr = !t.connector ? existing?.part_ports.find((p) => p.connector && p.port === name) : undefined;
    const connector = t.connector?.trim() || byAddr?.connector || null;
    const pin = byAddr ? byAddr.pin : name;
    const prev = existing?.part_ports.find((p) => p.port === portKey(connector, pin));
    // Level / side only when given, so the RPC keeps what's stored otherwise.
    // Current: omitted keeps the stored value (the RPC would null it), null clears it.
    out.push({
      id: prev?.id,
      port: pin,
      connector,
      type: t.type,
      signal_type_id: (await wc.signal(t.signal)).id,
      max_wires: t.max_wires ?? 1,
      load_a: t.load_a !== undefined ? t.load_a : (prev?.load_a ?? null),
      rated_a: t.rated_a !== undefined ? t.rated_a : (prev?.rated_a ?? null),
      through: t.through !== undefined ? t.through : (prev?.through ?? null),
      through_fused: t.through_fused !== undefined ? t.through_fused : (prev?.through_fused ?? false),
      charge_a: t.charge_a !== undefined ? t.charge_a : (prev?.charge_a ?? null),
      fuse_a: t.fuse_a !== undefined ? t.fuse_a : (prev?.fuse_a ?? null),
      // Role fields: omitted keeps the stored value, null clears it. The group goes by name.
      role: t.role !== undefined ? t.role : (prev?.role ?? null),
      channel: t.channel !== undefined ? t.channel : (prev?.channel ?? null),
      group: t.group !== undefined ? t.group?.trim() || null : ((prev?.group_id && existing?.part_port_groups?.find((g) => g.id === prev.group_id)?.name) || null),
      ...(t.level ? { level: t.level } : {}),
      ...(t.side ? { side: t.side } : {}),
      // Flying lead (L2): omitted keeps the stored value, null clears it.
      lead: t.lead !== undefined ? (t.lead && Object.keys(t.lead).length ? t.lead : null) : (prev?.lead ?? null),
    });
  }
  return out;
}
