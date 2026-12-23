// MCP tools. Components and subsystems.
// Registered by registerTools in ../tools.ts. Moved out of tools.ts unchanged.

import { nanoid } from "nanoid";
import { z } from "zod";
import { removeComponents, suggestTag } from "@/lib/doc/components";
import { housingOf } from "@/lib/doc/contacts";
import * as bulkheads from "@/lib/doc/bulkheads";
import { groupPath, moveGroup, removeGroup } from "@/lib/doc/groups";
import { isModulePart, isPlcPart, mountModule } from "@/lib/doc/rack";
import { crossingWires, halfByWiring, membersOf, splitGroup } from "@/lib/doc/subsystemSplit";
import { isConnectorAccessory, isProtectivePart, type Component, type Flow } from "@/lib/types";
import { componentByTag, UserError, Ohmstead } from "../ohmstead.js";
import { flow, issuesFooter, groupRef, type ToolKit } from "./helpers.js";

export function registerComponentTools({ tool, run, rw }: ToolKit) {
  // -------------------------------------------------------------------------
  // Components & subsystems
  // -------------------------------------------------------------------------
  tool(
    "add_components",
    {
      title: "Add components",
      description:
        "Place Codex parts in a project under unique tags (e.g. PLC_MAIN, PSU1, K1); no tag = the next free one for the part's category (in-line connectors: X10… or J1 / P1, see update_project connector_tags). The part must already exist in the Codex (search_codex / save_part). subsystem = name or id of an existing subsystem.",
      inputSchema: {
        project_id: z.string(),
        components: z.array(z.object({ tag: z.string().min(1).optional(), part_id: z.string(), subsystem: z.string().optional() })).min(1),
      },
      annotations: rw,
    },
    run(async (wc, { project_id, components }: { project_id: string; components: { tag?: string; part_id: string; subsystem?: string }[] }) => {
      const { team_id } = await wc.project(project_id);
      for (const c of components) c.part_id = await wc.forTeam(team_id, c.part_id);
      const { doc, result } = await wc.edit(project_id, async (d, cat) => {
        const added: string[] = [];
        for (const c of components) {
          const part = cat.parts.get(c.part_id);
          if (!part) throw new UserError(`No Codex part ${c.part_id}. Find it with search_codex or create it with save_part.`);
          const tag = c.tag?.trim() || suggestTag(d, part);
          if (componentByTag(d, tag)) throw new UserError(`Tag ${tag} is already used in this project.`);
          const groupId = c.subsystem ? groupRef(d, c.subsystem) : null;
          d.components.push({ id: nanoid(10), tag, partId: part.id, groupId });
          added.push(`${tag} → ${part.name}`);
        }
        return added;
      });
      return `Added ${result.length}: ${result.join(", ")}.` + issuesFooter(doc, await wc.catalog());
    }),
  );

  tool(
    "update_components",
    {
      title: "Update components",
      description:
        'Retag a component, relink it to another Codex part, move it into a subsystem (subsystem: name/id, or "" for top level), put an I/O module in a PLC slot (plc + slot; a module already in that slot is taken out), or set a fuse/breaker\'s trip rating (trip_a; must be one of the part\'s allowed ratings when it lists any), or pick the contact of an in-line connector\'s pin by hand (contact_by_pin). Identify by current tag.',
      inputSchema: {
        project_id: z.string(),
        changes: z
          .array(
            z.object({
              tag: z.string(),
              new_tag: z.string().optional(),
              part_id: z.string().optional(),
              subsystem: z.string().optional(),
              plc: z.string().optional().describe('I/O modules: tag of the PLC whose rack it goes in, or "" to take it out'),
              slot: z.number().int().min(1).max(64).optional().describe("I/O modules: 1-based slot (with plc)"),
              trip_a_by_terminal: z.record(z.string(), z.number().positive().nullable()).optional().describe('Fused circuits (a fuse block, a distributor): the fuse in A per terminal, e.g. {"1": 15, "2": 20}. null clears one.'),
              trip_a: z.number().positive().nullable().optional().describe("Fuse/breaker components: the trip rating in A chosen for this instance. null clears it."),
              contact_by_pin: z
                .record(z.string(), z.string().nullable())
                .optional()
                .describe('In-line connectors: contact part (id or part number, category connector, accessory contact) per pin, overriding the pick by wire gauge, e.g. {"3": "GEN-DT-P16-14"}. null = back to automatic.'),
            }),
          )
          .min(1),
      },
      annotations: rw,
    },
    run(async (wc, { project_id, changes }: { project_id: string; changes: { tag: string; contact_by_pin?: Record<string, string | null>; trip_a_by_terminal?: Record<string, number | null>; new_tag?: string; part_id?: string; subsystem?: string; plc?: string; slot?: number; trip_a?: number | null }[] }) => {
      const { team_id } = await wc.project(project_id);
      for (const ch of changes) if (ch.part_id) ch.part_id = await wc.forTeam(team_id, ch.part_id);
      const { doc } = await wc.edit(project_id, (d, cat) => {
        for (const ch of changes) {
          const comp = componentByTag(d, ch.tag);
          if (!comp) throw new UserError(`No component tagged ${ch.tag}.`);
          if (ch.new_tag !== undefined) {
            const other = componentByTag(d, ch.new_tag);
            if (other && other.id !== comp.id) throw new UserError(`Tag ${ch.new_tag} is already used.`);
            comp.tag = ch.new_tag.trim();
          }
          if (ch.part_id !== undefined) {
            if (comp.strip) throw new UserError(`${comp.tag} is a terminal strip; it has no Codex part.`);
            if (comp.splice) throw new UserError(`${comp.tag} is a splice; set its splice part in the app's Strips tab, or remove it and add_splice with part.`);
            if (!cat.parts.has(ch.part_id)) throw new UserError(`No Codex part ${ch.part_id}.`);
            if (comp.partId !== ch.part_id) delete comp.contactByPort; // hand-picked contacts belong to the old housing's pins
            comp.partId = ch.part_id;
          }
          if (ch.subsystem !== undefined) comp.groupId = ch.subsystem === "" ? null : groupRef(d, ch.subsystem);
          if (ch.plc !== undefined) {
            if (!isModulePart(comp.partId ? cat.parts.get(comp.partId) : undefined)) throw new UserError(`${comp.tag} is not an I/O module (Codex category io).`);
            if (ch.plc === "") {
              Object.assign(d, mountModule(d, comp.id, null));
            } else {
              const plc = componentByTag(d, ch.plc);
              const pp = plc?.partId ? cat.parts.get(plc.partId) : undefined;
              if (!plc || !isPlcPart(pp)) throw new UserError(`${ch.plc} is not a PLC with module slots in this project.`);
              if (!ch.slot || ch.slot > pp.slot_count) throw new UserError(`${plc.tag} has slots 1–${pp.slot_count}; pass slot.`);
              Object.assign(d, mountModule(d, comp.id, plc.id, ch.slot));
            }
          }
          if (ch.trip_a_by_terminal !== undefined) {
            const part = comp.partId ? cat.parts.get(comp.partId) : undefined;
            const trips = { ...comp.tripByPort };
            for (const [port, amps] of Object.entries(ch.trip_a_by_terminal)) {
              if (!part?.part_ports.some((p) => p.port === port && p.through && p.through_fused)) throw new UserError(`${comp.tag}: ${port} isn't a fused circuit on ${part?.name ?? "this part"}.`);
              if (amps === null) delete trips[port];
              else if (part!.trip_ratings?.length && !part!.trip_ratings.includes(amps)) throw new UserError(`${comp.tag}: ${amps} A isn't an allowed rating for ${part!.name}. Allowed: ${part!.trip_ratings.join(", ")} A.`);
              else trips[port] = amps;
            }
            comp.tripByPort = Object.keys(trips).length ? trips : undefined;
          }
          if (ch.contact_by_pin !== undefined) Object.assign(comp, contactOverrides(cat, comp, ch.contact_by_pin));
          if (ch.trip_a !== undefined) {
            const part = comp.partId ? cat.parts.get(comp.partId) : undefined;
            if (!isProtectivePart(part)) throw new UserError(`${comp.tag} is not a fuse or breaker, so it has no trip rating.`);
            if (ch.trip_a === null) {
              comp.tripA = undefined;
            } else if (part!.trip_ratings?.length && !part!.trip_ratings.includes(ch.trip_a)) {
              throw new UserError(`${comp.tag}: ${ch.trip_a} A isn't an allowed rating for ${part!.name}. Allowed: ${part!.trip_ratings.join(", ")} A.`);
            } else {
              comp.tripA = ch.trip_a;
            }
          }
        }
      });
      return "Components updated." + issuesFooter(doc, await wc.catalog());
    }),
  );

  tool(
    "remove_components",
    {
      title: "Remove components",
      description:
        "Delete components (devices or terminal strips) by tag, with every wire and cable on them. Modules in a removed PLC's rack come out of it; linked P&ID items stay and are unlinked. Nothing is deleted if any tag is unknown.",
      inputSchema: { project_id: z.string(), tags: z.array(z.string()).min(1) },
      annotations: { ...rw, destructiveHint: true },
    },
    run(async (wc, a: { project_id: string; tags: string[] }) => {
      const { result, doc } = await wc.edit(a.project_id, (d) => {
        const comps = a.tags.map((t) => componentByTag(d, t) ?? t);
        const missing = comps.filter((c): c is string => typeof c === "string");
        if (missing.length) throw new UserError(`No component tagged ${missing.join(", ")}. Nothing was removed.`);
        const ids = [...new Set(comps.map((c) => (c as { id: string }).id))];
        const next = removeComponents(d, ids);
        const counts = { wires: d.connections.length - next.connections.length, cables: d.cables.length - next.cables.length };
        const tags = ids.map((id) => d.components.find((c) => c.id === id)!.tag);
        Object.assign(d, next);
        if (!next.mates) delete d.mates; // their last mate went with them
        return `Removed ${tags.join(", ")}` + (counts.wires || counts.cables ? `, with ${counts.wires} wire${counts.wires === 1 ? "" : "s"}${counts.cables ? ` and ${counts.cables} cable${counts.cables === 1 ? "" : "s"}` : ""}` : "") + ".";
      });
      return result + issuesFooter(doc, await wc.catalog());
    }),
  );

  tool(
    "add_subsystem",
    {
      title: "Add subsystem",
      description: "Create a subsystem (group) to organize components, optionally nested under a parent subsystem, with its own signal flow.",
      inputSchema: { project_id: z.string(), name: z.string().min(1), parent: z.string().optional(), flow: flow.optional() },
      annotations: rw,
    },
    run(async (wc, a: { project_id: string; name: string; parent?: string; flow?: Flow }) => {
      const { result } = await wc.edit(a.project_id, (d) => {
        if (d.groups.some((g) => g.name.toLowerCase() === a.name.toLowerCase())) throw new UserError(`Subsystem "${a.name}" already exists.`);
        const id = nanoid(8);
        d.groups.push({ id, name: a.name, parentId: a.parent ? groupRef(d, a.parent) : null, flow: a.flow ?? d.settings.flow, collapsed: false });
        return id;
      });
      return `Subsystem "${a.name}" created [${result}].`;
    }),
  );

  tool(
    "update_subsystem",
    {
      title: "Update subsystem",
      description:
        'Rename a subsystem, move it under another parent (parent: name/id, or "" for top level; its components and child subsystems come with it), change its signal flow, or mark it as an enclosure (every wire or cable crossing its frame must then pass a feed-through or gland on its wall).',
      inputSchema: {
        project_id: z.string(),
        subsystem: z.string().describe("Name or id"),
        name: z.string().min(1).optional(),
        parent: z.string().optional(),
        flow: flow.optional(),
        enclosure: z.boolean().optional().describe("true = an enclosure (cabinet, box): crossings need a feed-through or gland; false = a plain subsystem"),
      },
      annotations: rw,
    },
    run(async (wc, a: { project_id: string; subsystem: string; name?: string; parent?: string; flow?: Flow; enclosure?: boolean }) => {
      const { doc, result } = await wc.edit(a.project_id, (d) => {
        const id = groupRef(d, a.subsystem);
        const g = d.groups.find((x) => x.id === id)!;
        if (a.name !== undefined) {
          const name = a.name.trim();
          if (d.groups.some((x) => x.id !== id && x.name.toLowerCase() === name.toLowerCase())) throw new UserError(`Subsystem "${name}" already exists.`);
          g.name = name;
        }
        if (a.flow) g.flow = a.flow;
        if (a.enclosure !== undefined) Object.assign(d, bulkheads.setEnclosure(d, id, a.enclosure));
        if (a.parent !== undefined) {
          const parentId = a.parent === "" ? null : groupRef(d, a.parent);
          const moved = moveGroup(d, id, parentId);
          if (!moved) throw new UserError(`"${g.name}" can't go inside ${parentId === id ? "itself" : `"${a.parent}", which is inside it`}.`);
          Object.assign(d, moved);
        }
        const now = d.groups.find((x) => x.id === id)!;
        return `${now.name}${now.parentId ? ` (in ${groupPath(d.groups, now.parentId)})` : " (top level)"}, flow ${now.flow}${now.enclosure ? ", enclosure" : ""}`;
      });
      if (a.enclosure === undefined) return `Subsystem updated: ${result}.`;
      return `Subsystem updated: ${result}.` + issuesFooter(doc, await wc.catalog());
    }),
  );

  tool(
    "split_subsystem",
    {
      title: "Split subsystem",
      description:
        "Split a subsystem in two: move some of its own components and child subsystems into a new subsystem beside it (same parent, signal flow and collapsed state; not an enclosure). Use it when a collapsed block has too many ports to fit a sheet. Wires and cables don't change; the ones between the two halves run between two blocks. Name what moves with components (tags) and/or subsystems (names or ids), all directly inside the subsystem, or pass half: true to move about half, keeping blocks wired to each other together. At least one member must stay.",
      inputSchema: {
        project_id: z.string(),
        subsystem: z.string().describe("Name or id of the subsystem to split"),
        name: z.string().min(1).describe("Name of the new subsystem"),
        components: z.array(z.string()).optional().describe("Tags of components directly in the subsystem to move"),
        subsystems: z.array(z.string()).optional().describe("Names or ids of child subsystems to move (with everything in them)"),
        half: z.boolean().optional().describe("true = pick about half automatically, by wiring; don't combine with components / subsystems"),
      },
      annotations: rw,
    },
    run(async (wc, a: { project_id: string; subsystem: string; name: string; components?: string[]; subsystems?: string[]; half?: boolean }) => {
      const { result } = await wc.edit(a.project_id, (d) => {
        const id = groupRef(d, a.subsystem);
        const src = d.groups.find((x) => x.id === id)!;
        const listed = (a.components?.length ?? 0) + (a.subsystems?.length ?? 0);
        if (a.half && listed) throw new UserError("Pass half: true or a list of components / subsystems, not both.");
        if (!a.half && !listed) throw new UserError("Name the components and/or subsystems to move, or pass half: true.");
        const chosen = a.half
          ? halfByWiring(d, id)
          : [
              ...(a.components ?? []).map((t) => {
                const c = componentByTag(d, t);
                if (!c) throw new UserError(`No component "${t}".`);
                if (c.groupId !== id) throw new UserError(`${c.tag} isn't directly in "${src.name}"${c.groupId ? ` (it's in ${groupPath(d.groups, c.groupId)})` : " (it's at the top level)"}.`);
                return `c:${c.id}`;
              }),
              ...(a.subsystems ?? []).map((ref) => {
                const gid = groupRef(d, ref);
                if (d.groups.find((x) => x.id === gid)!.parentId !== id) throw new UserError(`"${ref}" isn't a subsystem directly inside "${src.name}".`);
                return `g:${gid}`;
              }),
            ];
        const total = membersOf(d, id).length;
        const crossing = crossingWires(d, id, chosen);
        const r = splitGroup(d, id, a.name, chosen);
        if ("error" in r) throw new UserError(r.error);
        Object.assign(d, r.doc);
        const tags = d.components.filter((c) => c.groupId === r.id).map((c) => c.tag);
        const kids = d.groups.filter((x) => x.parentId === r.id).map((x) => x.name);
        const moved = [tags.length ? `components ${tags.join(", ")}` : "", kids.length ? `subsystems ${kids.join(", ")}` : ""].filter(Boolean).join(" and ");
        return `Split "${src.name}": moved ${chosen.length} of ${total} members (${moved}) into new subsystem "${a.name.trim()}" [${r.id}]. ${crossing} wire${crossing === 1 ? "" : "s"} now run${crossing === 1 ? "s" : ""} between the two.`;
      });
      return result;
    }),
  );

  tool(
    "remove_subsystem",
    {
      title: "Remove subsystem",
      description:
        "Delete a subsystem. Nothing else is deleted: its components and child subsystems move up to its parent (or the top level).",
      inputSchema: { project_id: z.string(), subsystem: z.string().describe("Name or id") },
      annotations: { ...rw, destructiveHint: true },
    },
    run(async (wc, a: { project_id: string; subsystem: string }) => {
      const { result } = await wc.edit(a.project_id, (d) => {
        const id = groupRef(d, a.subsystem);
        const g = d.groups.find((x) => x.id === id)!;
        const to = g.parentId ? `"${d.groups.find((x) => x.id === g.parentId)?.name}"` : "the top level";
        const kids = d.groups.filter((x) => x.parentId === id).map((x) => x.name);
        const comps = d.components.filter((c) => c.groupId === id).map((c) => c.tag);
        Object.assign(d, removeGroup(d, id));
        const moved = [comps.length ? `components ${comps.join(", ")}` : "", kids.length ? `subsystems ${kids.join(", ")}` : ""].filter(Boolean).join(" and ");
        return `Removed "${g.name}".` + (moved ? ` Moved ${moved} to ${to}.` : "");
      });
      return result;
    }),
  );
}

/** A terminal block part by id or part number (case-insensitive). */
/** update_components contact_by_pin: the component's new contactByPort (G4). Pins by name, contacts by id or part number. */
export function contactOverrides(cat: Awaited<ReturnType<Ohmstead["catalog"]>>, comp: Component, byPin: Record<string, string | null>): Pick<Component, "contactByPort"> {
  const housing = housingOf(cat, comp);
  if (!housing) throw new UserError(`${comp.tag} isn't an in-line connector (a Codex part in category connector), so it has no contacts to pick.`);
  const map = { ...(comp.contactByPort ?? {}) };
  for (const [pinIn, ref] of Object.entries(byPin)) {
    const pin = housing.part_ports.find((p) => p.port === pinIn.trim()) ?? housing.part_ports.find((p) => p.port.toLowerCase() === pinIn.trim().toLowerCase());
    if (!pin) throw new UserError(`${comp.tag} has no pin ${pinIn}. Pins: ${housing.part_ports.map((p) => p.port).join(", ")}.`);
    if (ref === null) {
      delete map[pin.port];
      continue;
    }
    const r = ref.trim();
    const byId = cat.parts.get(r);
    const hits = byId ? [byId] : [...cat.parts.values()].filter((p) => p.serial_number.toLowerCase() === r.toLowerCase() && isConnectorAccessory(p, "contact"));
    if (!hits.length) throw new UserError(`No contact "${ref}" in the Codex (category connector, block kind accessory, accessory contact). search_codex category connector lists them.`);
    if (hits.length > 1) throw new UserError(`Several contacts have part number ${ref}: ${hits.map((p) => `${p.manufacturer} [${p.id}]`).join(", ")}. Pass the id.`);
    if (!isConnectorAccessory(hits[0], "contact")) throw new UserError(`${hits[0].manufacturer} ${hits[0].serial_number} isn't a contact (category connector, block kind accessory, accessory contact).`);
    map[pin.port] = hits[0].id;
  }
  return { contactByPort: Object.keys(map).length ? map : undefined };
}
