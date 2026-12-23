// MCP tools. Terminal strips and splices: add, blocks, packing, splitting, parts.
// Registered by registerTools in ../tools.ts. Moved out of tools.ts unchanged.

import { z } from "zod";
import { createStrip, packAll, packStrip, setStripPartQty, setTerminalBlock, splitAll, splitStripBy, type SplitBy } from "@/lib/doc/strips";
import { GENERIC_BLOCK, levelsAt, ROLE_LABEL, stripParts } from "@/lib/doc/blocks";
import { SPLICE_PORT, type TerminalType, type WireDoc } from "@/lib/types";
import { addSplices, UserError } from "../ohmstead.js";
import { termTypes, issuesFooter, blockRef, blockName, groupRef, type ToolKit } from "./helpers.js";

export function registerStripTools({ tool, run, rw }: ToolKit) {
  tool(
    "add_terminal_strip",
    {
      title: "Add terminal strip",
      description:
        "Add a terminal strip (auto-tagged TB1, TB2…). Usually fix_fanouts creates strips for you; use this for planned strips. Its terminals use `block` if given, else the project default block, else a generic block (terminal_type, clamps_per_side).",
      inputSchema: {
        project_id: z.string(),
        terminals: z.number().int().min(1).max(200).default(4),
        terminal_type: z.enum(termTypes).default("push"),
        clamps_per_side: z.number().int().min(1).max(8).default(1),
        block: z.string().optional().describe('Terminal block part for this strip: part id or part number, or "PE" for the project\'s PE block. Omit for the project default.'),
        subsystem: z.string().optional(),
      },
      annotations: rw,
    },
    run(async (wc, a: { project_id: string; terminals: number; terminal_type: TerminalType; clamps_per_side: number; block?: string; subsystem?: string }) => {
      const cat = await wc.catalog();
      const { doc } = await wc.edit(a.project_id, (d) => {
        const block = !a.block ? null : a.block.trim().toLowerCase() === "pe" ? (d.settings.defaultPeBlockPartId || GENERIC_BLOCK.pe) : blockRef(cat, a.block).id;
        const next = createStrip(d, a.subsystem ? groupRef(d, a.subsystem) : null, a.terminal_type, a.terminals, a.clamps_per_side, block);
        Object.assign(d, next);
      });
      const strip = doc.components.at(-1)!;
      const s = strip.strip!;
      const lv = levelsAt(doc, cat, s, s.terminals[0]).filter(Boolean);
      const id = s.blockPartId || doc.settings.defaultBlockPartId;
      const p = id ? cat.parts.get(id) : undefined;
      return (
        `Added ${strip.tag} with ${a.terminals} terminals (1…${a.terminals})` +
        (p ? `, blocks ${blockName(p)}` : ", generic blocks") +
        (lv.length ? `. Levels ${lv.join(", ")}: address them as ${strip.tag}:1${lv[0]}, ${strip.tag}:1${lv[1] ?? lv[0]}.` : ".")
      );
    }),
  );

  tool(
    "add_splice",
    {
      title: "Add splice",
      description:
        "Add splices (auto-tagged SP1, SP2…): one-conductor joints like a terminal strip, created on demand. Every wire lands on SP1:1 and a splice takes any number of wires. Usually fix_fanouts via \"splice\" creates them for you. part = a Codex splice part (id or part number, category splice) whose wire range and most wires validate_project checks; omit for a generic splice. Remove one with remove_components.",
      inputSchema: {
        project_id: z.string(),
        part: z.string().optional().describe("Splice part id or part number (category splice). Omit for a generic splice."),
        count: z.number().int().min(1).max(50).default(1),
        subsystem: z.string().optional(),
      },
      annotations: rw,
    },
    run(async (wc, a: { project_id: string; part?: string; count: number; subsystem?: string }) => {
      const cat = await wc.catalog();
      const { result } = await wc.edit(a.project_id, (d) => {
        const r = addSplices(d, cat, { groupId: a.subsystem ? groupRef(d, a.subsystem) : null, part: a.part, count: a.count });
        Object.assign(d, r.doc);
        return r;
      });
      return `Added ${result.tags.join(", ")}${result.part ? ` (${result.part.manufacturer} ${result.part.serial_number})` : " (generic)"}. Wire to ${result.tags[0]}:${SPLICE_PORT}.`;
    }),
  );

  tool(
    "set_strip_blocks",
    {
      title: "Set strip terminal blocks",
      description:
        "Set the terminal block part of strip terminals (a range by label, or all). Wires keep their level: bare labels become level A on a multi-level block and back. Refused if wires sit on a level the new block doesn't have. block = part id or part number; omit (null) to return the terminals to the strip default.",
      inputSchema: {
        project_id: z.string(),
        strip: z.string().describe("Strip tag, e.g. TB1"),
        block: z.string().nullable().optional(),
        from: z.string().optional().describe("First terminal label (default: first)"),
        to: z.string().optional().describe("Last terminal label (default: last)"),
      },
      annotations: rw,
    },
    run(async (wc, a: { project_id: string; strip: string; block?: string | null; from?: string; to?: string }) => {
      const cat = await wc.catalog();
      const part = a.block ? blockRef(cat, a.block) : null;
      const { doc, result } = await wc.edit(a.project_id, (d) => {
        const comp = d.components.find((c) => c.strip && c.tag.toLowerCase() === a.strip.toLowerCase());
        if (!comp?.strip) throw new UserError(`No terminal strip ${a.strip}.`);
        const idx = (label: string | undefined, fallback: number) => {
          if (label === undefined) return fallback;
          const i = comp.strip!.terminals.findIndex((t) => t.label.toLowerCase() === label.toLowerCase());
          if (i < 0) throw new UserError(`${comp.tag} has no terminal ${label}.`);
          return i;
        };
        const from = idx(a.from, 0);
        const to = idx(a.to, comp.strip.terminals.length - 1);
        if (from > to) throw new UserError(`from (${a.from}) comes after to (${a.to}) on ${comp.tag}.`);
        const next = setTerminalBlock(d, cat, comp.id, from, to, part?.id ?? null);
        if (!next) throw new UserError(`Wires on ${comp.tag} use a level the new block doesn't have; move them first.`);
        Object.assign(d, next);
        return { tag: comp.tag, n: to - from + 1 };
      });
      return `Set ${result.n} terminal(s) on ${result.tag} to ${part ? blockName(part) : "the strip default"}.` + issuesFooter(doc, cat);
    }),
  );

  tool(
    "optimize_strips",
    {
      title: "Optimize terminal strips",
      description:
        "Re-pack terminal strips to the fewest terminals: each net becomes one jumpered run sized to its wires (block capacity), empty spares go, like signals sit together, unlocked terminals are renumbered 1..n (locked ones keep their numbers). Multi-level and diode/LED blocks, cabled nets, and nets whose wires don't fit a run's clamp range (block wire_mm2) are left as they are. With spare_terminal_pct set (update_project), each packed strip ends with that share of its used terminals as empty spare terminals. Device connections never change. apply=false (default) only reports the before/after counts; ask the user before applying, since terminal numbers change.",
      inputSchema: {
        project_id: z.string(),
        strip: z.string().optional().describe("Strip tag; omit for every strip"),
        apply: z.boolean().default(false),
      },
      annotations: rw,
    },
    run(async (wc, a: { project_id: string; strip?: string; apply: boolean }) => {
      const cat = await wc.catalog();
      const plan = (d: WireDoc) => {
        const targets = d.components.filter((c) => c.strip && (!a.strip || c.tag.toLowerCase() === a.strip.toLowerCase()));
        if (!targets.length) throw new UserError(a.strip ? `No terminal strip ${a.strip}.` : "This project has no terminal strips.");
        let cur = d;
        const rows: string[] = [];
        for (const c of targets) {
          const r = packStrip(cur, cat, c.id)!;
          if (r.refused) {
            rows.push(`- ${r.refused}`);
          } else {
            const locked = c.strip!.terminals.filter((t) => t.locked).length;
            rows.push(`- ${c.tag}: ${r.before} → ${r.after} terminals${locked ? ` (${locked} locked)` : ""}`);
          }
          cur = r.doc;
        }
        return { doc: cur, rows };
      };
      if (!a.apply) {
        const proj = await wc.project(a.project_id);
        const { rows } = plan(proj.content);
        return ["Dry run (nothing changed):", ...rows, "", "Call again with apply=true to re-pack. Terminal numbers change; lock them first if they're already on labels."].join("\n");
      }
      const { doc, result } = await wc.edit(a.project_id, (d) => {
        const r = plan(d);
        Object.assign(d, r.doc);
        return r.rows;
      });
      return ["Re-packed:", ...result].join("\n") + issuesFooter(doc, cat);
    }),
  );

  tool(
    "split_strips",
    {
      title: "Split terminal strips by subsystem / function",
      description:
        "Split strips so each serves one subsystem and/or one function: power (TB-PWR), PE (TB-PE), AC (TB-AC), field I/O per PLC module (TB-IO); the rest stays on plain TB strips. Everything tied together on a strip moves as one unit; a unit serving several subsystems goes to their common parent (shared distribution at the level above). Wires move with their terminals; device connections never change. apply=false (default) reports the plan; ask the user before applying. pack=true also re-packs the results (like optimize_strips).",
      inputSchema: {
        project_id: z.string(),
        strip: z.string().optional().describe("Strip tag; omit for every strip"),
        by: z.enum(["subsystem", "function", "both"]).default("both"),
        pack: z.boolean().default(false),
        apply: z.boolean().default(false),
      },
      annotations: rw,
    },
    run(async (wc, a: { project_id: string; strip?: string; by: SplitBy; pack: boolean; apply: boolean }) => {
      const cat = await wc.catalog();
      const plan = (d: WireDoc) => {
        const target = a.strip ? d.components.find((c) => c.strip && c.tag.toLowerCase() === a.strip!.toLowerCase()) : undefined;
        if (a.strip && !target) throw new UserError(`No terminal strip ${a.strip}.`);
        const r = target ? splitStripBy(d, cat, target.id, a.by) : splitAll(d, cat, a.by);
        const out = r?.doc ?? d;
        const packed = a.pack ? packAll(out, cat) : null;
        const group = (g: string | null) => (g ? (d.groups.find((x) => x.id === g)?.name ?? `?${g}`) : "project level");
        const rows = (r?.strips ?? []).map((x) => `- ${x.tag}${x.keeps ? " (kept strip)" : ""}: ${x.terminals} terminal(s), ${x.fn === "OTHER" ? "general" : x.fn}, in ${group(x.groupId)}`);
        return { doc: packed?.doc ?? out, rows: rows.length ? rows : ["- nothing to split"], packed };
      };
      const tail = (p: { before: number; after: number; refused?: string } | null) => (p ? `\nPacked: ${p.before} → ${p.after} terminals.${p.refused ? ` ${p.refused}` : ""}` : "");
      if (!a.apply) {
        const { rows, packed } = plan((await wc.project(a.project_id)).content);
        return ["Dry run (nothing changed):", ...rows].join("\n") + tail(packed) + "\n\nCall again with apply=true to split.";
      }
      const { doc, result } = await wc.edit(a.project_id, (d) => {
        const r = plan(d);
        Object.assign(d, r.doc);
        return r;
      });
      return ["Split:", ...result.rows].join("\n") + tail(result.packed) + issuesFooter(doc, cat);
    }),
  );

  tool(
    "set_strip_parts",
    {
      title: "Override strip part quantities",
      description:
        "Override how many of a part a strip needs (accessories: end plates, end stops, jumper bars, markers, or any extra part). Ohmstead works these out from the blocks; an override replaces that count (0 removes the part). qty null = back to the worked-out count. Block counts can't be overridden; change the terminals instead.",
      inputSchema: {
        project_id: z.string(),
        strip: z.string().describe("Strip tag, e.g. TB1"),
        parts: z.array(z.object({ part: z.string().describe("Part id or part number"), qty: z.number().int().min(0).nullable() })).min(1),
      },
      annotations: rw,
    },
    run(async (wc, a: { project_id: string; strip: string; parts: { part: string; qty: number | null }[] }) => {
      const cat = await wc.catalog();
      const { doc, result } = await wc.edit(a.project_id, (d) => {
        const comp = d.components.find((c) => c.strip && c.tag.toLowerCase() === a.strip.toLowerCase());
        if (!comp?.strip) throw new UserError(`No terminal strip ${a.strip}.`);
        const derived = stripParts(d, cat, comp.strip).lines;
        for (const x of a.parts) {
          const ref = x.part.trim();
          const hits = cat.parts.has(ref) ? [cat.parts.get(ref)!] : [...cat.parts.values()].filter((p) => p.serial_number.toLowerCase() === ref.toLowerCase());
          if (!hits.length) throw new UserError(`No Codex part "${x.part}".`);
          if (hits.length > 1) throw new UserError(`Several parts have part number ${x.part}: ${hits.map((p) => `${p.manufacturer} [${p.id}]`).join(", ")}. Pass the id.`);
          if (derived.some((l) => l.partId === hits[0].id && l.role === "block")) throw new UserError(`${hits[0].serial_number} is a block on ${comp.tag}; block counts come from the terminals.`);
          Object.assign(d, setStripPartQty(d, comp.id, hits[0].id, x.qty));
        }
        return comp.id;
      });
      const s = doc.components.find((c) => c.id === result)!.strip!;
      const { lines, missing } = stripParts(doc, cat, s);
      const list = lines.map((l) => {
        const p = cat.parts.get(l.partId);
        return `- ${l.qty} × ${p ? `${p.manufacturer} ${p.serial_number}` : l.partId} (${ROLE_LABEL[l.role].toLowerCase()}${l.overridden ? `, set by hand; worked out ${l.derived}` : ""})`;
      });
      return [`Parts for ${a.strip}:`, ...list, ...(missing.length ? [`Missing: ${missing.join("; ")}`] : [])].join("\n");
    }),
  );
}
