// MCP tools. P&ID: items, process lines, instrument links, sheets, symbols.
// Registered by registerTools in ../tools.ts. Moved out of tools.ts unchanged.

import { z } from "zod";
import { addPidItem, addPidLine, addPidSheet, movePidItems, orderPidSheet, pidEndPoint, pidItemByRef, pidPortRef, pidPortToward, removePidItems, removePidLines, removePidSheet, resizePidItem, setPidItemSymbol, updatePidItem, updatePidLine, updatePidSheet } from "@/lib/pid/edit";
import { splitPidSheets } from "@/lib/pid/sheets";
import { FRAME } from "@/lib/schematic/pages";
import { linkPidItem, renamePidTag } from "@/lib/pid/link";
import { PID_LINE_STYLES, PID_SYMBOLS, pidShape, type PidSymbol, isPidAnnotation, pidSymbol } from "@/lib/pid/symbols";
import { pidTagOf } from "@/lib/pid/tags";
import type { PidItem, PidLine, WireDoc } from "@/lib/types";
import { componentByTag, UserError } from "../ohmstead.js";
import { issuesFooter, type ToolKit } from "./helpers.js";

const pidLocation = z.enum(["field", "panel", "panel_rear", "dcs", "plc"]);
const pidLineKinds = Object.keys(PID_LINE_STYLES) as [PidLine["kind"], ...PidLine["kind"][]];

/** Put a pure P&ID edit's result on the doc being saved; an emptied `pid` comes off it too. */
function applyPid(d: WireDoc, next: WireDoc) {
  Object.assign(d, next);
  if (!next.pid) delete d.pid;
}

function pidSymbolsByGroup() {
  const groups = new Map<string, PidSymbol[]>();
  for (const s of Object.values(PID_SYMBOLS)) groups.set(s.group, [...(groups.get(s.group) ?? []), s]);
  return [...groups];
}

function pidSymbolOf(key: string) {
  const symbol = Object.hasOwn(PID_SYMBOLS, key) ? PID_SYMBOLS[key] : undefined;
  if (!symbol) throw new UserError(`Unknown P&ID symbol "${key}". ${pidSymbolGroups()}`);
  return symbol;
}

/** The valid symbol keys, for an error that names them. */
function pidSymbolGroups() {
  return `By group: ${pidSymbolsByGroup().map(([g, list]) => `${g}: ${list.map((s) => s.key).join(", ")}`).join("; ")}.`;
}

function pidItemRef(doc: WireDoc, ref: string) {
  const item = pidItemByRef(doc, ref);
  if (item) return item;
  throw new UserError(`P&ID item "${ref}": no item has that id or tag, or two items print that tag. Items: ${(doc.pid?.items ?? []).map((i) => `${pidTagOf(doc, i) || "(no tag)"} [${i.id}]`).join(", ") || "none"}.`);
}

/** "TAG:PORT" or "TAG" to a line end; the port is whatever follows the last colon. */
function pidEnd(doc: WireDoc, ref: string): { itemId: string; port?: string } {
  const at = ref.lastIndexOf(":");
  const item = pidItemRef(doc, at === -1 ? ref : ref.slice(0, at));
  if (isPidAnnotation(item.symbol)) throw new UserError(`"${ref}": a ${pidSymbol(item.symbol).label.toLowerCase()} has no ports, so no line lands on it.`);
  if (at === -1) return { itemId: item.id };
  const port = pidPortRef(item, ref.slice(at + 1));
  if (!port) throw new UserError(`"${ref}": ${pidTagOf(doc, item) || item.id} (${item.symbol}) has no such port. Ports: ${pidShape(item).ports.map((p) => p.id).join(", ") || "none"}.`);
  return { itemId: item.id, port };
}

/** A placed sheet by id or name; a name on two sheets has to go by id. */
function pidSheetRef(doc: WireDoc, ref: string) {
  const pages = doc.pid?.pages ?? [];
  const byId = pages.find((p) => p.id === ref);
  if (byId) return byId;
  const named = pages.filter((p) => p.name.toLowerCase() === ref.trim().toLowerCase());
  if (named.length > 1) throw new UserError(`${named.length} P&ID sheets are named "${ref}". Use the id: ${named.map((p) => p.id).join(", ")}.`);
  if (!named[0]) throw new UserError(`No P&ID sheet "${ref}". Sheets: ${pages.map((p) => p.name).join(", ") || "none"}.`);
  return named[0];
}

/** What each sheet holds, from stored positions: items the auto-layout hasn't placed count as unplaced. */
function pidSheetsText(doc: WireDoc) {
  const pid = doc.pid;
  if (!pid) return "No sheets.";
  const placed = pid.items.filter((i) => pid.positions[i.id]);
  const rows = splitPidSheets(placed, pid.lines, pid.positions, pid.pages).map(
    (s, n) => `${n + 1}. ${s.auto ? `${s.name} (automatic)` : `${s.name} [${s.id}] at ${s.frame.x},${s.frame.y}`}: ${s.itemIds.size} item(s)${s.overflow.size ? `, ${s.overflow.size} sticking out` : ""}`,
  );
  const unplaced = pid.items.length - placed.length;
  return [...rows, ...(unplaced ? [`${unplaced} item(s) have no position yet, so the auto-layout decides their sheet.`] : [])].join("\n");
}

/** A symbol's ports at a size, each with its offset from the item's centre: "270 (-12,0), 90 (12,0)". */
const portOffsets = (item: { symbol: string; size?: { w: number; h: number } }) =>
  pidShape(item).ports.map((p) => `${p.id} (${p.x},${p.y})`).join(", ");

/** A line end naming a side only ("TK-1:90"), not one port on it ("TK-1:90.2"). */
const isBareSide = (ref: string) => /:\d+$/.test(ref);

/** A line end as get_project prints it: the item's printed tag, then its port. */
function pidEndText(doc: WireDoc, end: { itemId: string; port?: string }) {
  const item = doc.pid?.items.find((i) => i.id === end.itemId);
  return `${(item && pidTagOf(doc, item)) || end.itemId}${end.port ? `:${end.port}` : ""}`;
}

export function registerPidTools({ tool, run, ro, rw }: ToolKit) {
  // -------------------------------------------------------------------------
  // P&ID
  // -------------------------------------------------------------------------
  tool(
    "add_pid_items",
    {
      title: "Add P&ID items",
      description:
        "Add symbols to the project's P&ID (list_pid_symbols has the keys). With no tag an item gets the next free one (I-1, V-1, P-1, TK-1, E-1; actuators get none). With no position the auto-layout places it. size is for equipment only and snaps to the symbol's 10-unit steps. With component, the item links to that wiring component and the project's tag rule decides what it prints, so the result shows the printed tag.",
      inputSchema: {
        project_id: z.string(),
        items: z
          .array(
            z.object({
              symbol: z.string().describe('Symbol key from list_pid_symbols, e.g. "instr.field", "valve.globe"'),
              tag: z.string().optional().describe('ISA tag, e.g. "FT-101". On note.text and area.frame, the words it shows.'),
              at: z.object({ x: z.number(), y: z.number() }).optional().describe("Top-left of the item's box. A port sits at x + w/2 + its x offset, y + h/2 + its y offset (list_pid_symbols has the offsets), so level ports need different y on items of different heights."),
              size: z.object({ w: z.number().positive(), h: z.number().positive() }).optional(),
              component: z.string().optional().describe("Tag of the wiring component to link"),
              location: pidLocation.optional().describe("Where the instrument sits; sets its ISA bubble"),
              props: z.record(z.string(), z.string()).optional().describe("Free fields: size, range, set point, fail position…"),
            }).strict(),
          )
          .min(1),
      },
      annotations: rw,
    },
    run(
      async (
        wc,
        a: {
          project_id: string;
          items: {
            symbol: string;
            tag?: string;
            at?: { x: number; y: number };
            size?: { w: number; h: number };
            component?: string;
            location?: PidItem["location"];
            props?: Record<string, string>;
          }[];
        },
      ) => {
        const { doc, result } = await wc.edit(a.project_id, (d) => {
          let cur: WireDoc = d;
          const rows: string[] = [];
          for (const it of a.items) {
            const symbol = pidSymbolOf(it.symbol);
            if (it.size && !symbol.scalable) throw new UserError(`${it.symbol} keeps its ISA size; only equipment, notes and areas resize.`);
            const comp = it.component ? componentByTag(cur, it.component) : undefined;
            if (it.component && !comp) throw new UserError(`No component tagged "${it.component}" in this project.`);
            cur = addPidItem(cur, it.symbol, it.at);
            const id = cur.pid!.items.at(-1)!.id;
            cur = updatePidItem(cur, id, {
              ...(it.tag !== undefined ? { tag: it.tag.trim() } : {}),
              ...(it.location ? { location: it.location } : {}),
              ...(it.props ? { props: it.props } : {}),
            });
            if (it.size) cur = resizePidItem(cur, id, it.size.w, it.size.h);
            if (comp) cur = linkPidItem(cur, id, comp.id);
            const item = cur.pid!.items.at(-1)!;
            const sized = it.size ? ` · ports ${portOffsets(item)}` : "";
            rows.push(`- ${pidTagOf(cur, item) || "(no tag)"} [${id}] ${it.symbol}${comp ? ` → ${comp.tag}` : ""}${sized}`);
          }
          applyPid(d, cur);
          return rows;
        });
        return [`Added ${result.length} P&ID item(s):`, ...result].join("\n") + issuesFooter(doc, await wc.catalog());
      },
    ),
  );

  tool(
    "update_pid_items",
    {
      title: "Update P&ID items",
      description:
        "Change placed P&ID items without touching their lines: position, size, symbol, tag, location, props. Lines keep their spot through a resize or symbol change. A tag follows the project's tag rule: renaming an item linked under the \"same\" rule renames its wiring component too. A blank location unsets it, and so does a blank props field.",
      inputSchema: {
        project_id: z.string(),
        items: z
          .array(
            z.object({
              item: z.string().describe("P&ID item tag or id"),
              at: z.object({ x: z.number(), y: z.number() }).optional(),
              size: z.object({ w: z.number().positive(), h: z.number().positive() }).optional(),
              symbol: z.string().optional().describe("New symbol key from list_pid_symbols"),
              tag: z.string().optional(),
              location: pidLocation.or(z.literal("")).optional(),
              props: z.record(z.string(), z.string()).optional(),
            }).strict(),
          )
          .min(1),
      },
      annotations: rw,
    },
    run(
      async (
        wc,
        a: {
          project_id: string;
          items: {
            item: string;
            at?: { x: number; y: number };
            size?: { w: number; h: number };
            symbol?: string;
            tag?: string;
            location?: PidItem["location"] | "";
            props?: Record<string, string>;
          }[];
        },
      ) => {
        const { doc, result } = await wc.edit(a.project_id, (d) => {
          let cur: WireDoc = d;
          const rows: string[] = [];
          for (const it of a.items) {
            const { id } = pidItemRef(cur, it.item);
            if (it.symbol) {
              pidSymbolOf(it.symbol);
              if (isPidAnnotation(it.symbol) !== isPidAnnotation(pidItemRef(cur, it.item).symbol)) throw new UserError(`"${it.item}": notes and areas can only change into each other.`);
              cur = setPidItemSymbol(cur, id, it.symbol);
            }
            const now = () => cur.pid!.items.find((i) => i.id === id)!;
            if (it.size) {
              if (!pidSymbolOf(now().symbol).scalable) throw new UserError(`${now().symbol} keeps its ISA size; only equipment resizes.`);
              cur = resizePidItem(cur, id, it.size.w, it.size.h);
            }
            if (it.at) cur = movePidItems(cur, { [id]: it.at });
            cur = updatePidItem(cur, id, {
              ...(it.location !== undefined ? { location: it.location || undefined } : {}),
              ...(it.props ? { props: it.props } : {}),
            });
            if (it.tag !== undefined) {
              cur = renamePidTag(cur, id, it.tag);
              if (it.tag.trim() && pidTagOf(cur, now()) !== it.tag.trim()) throw new UserError(`${pidTagOf(cur, now()) || id}: can't rename it to "${it.tag}". Another component already uses that tag.`);
            }
            rows.push(`- ${pidTagOf(cur, now()) || "(no tag)"} [${id}] ${now().symbol}`);
          }
          applyPid(d, cur);
          return rows;
        });
        return [`Updated ${result.length} P&ID item(s):`, ...result].join("\n") + issuesFooter(doc, await wc.catalog());
      },
    ),
  );

  tool(
    "add_process_lines",
    {
      title: "Add process lines",
      description:
        'Draw lines between P&ID items. from and to are "TAG:PORT" or "TAG" (tag or item id; list_pid_symbols has each symbol\'s ports, and a bare side like 90 on a side with several ports takes the one closest to the other end, so the line runs straight when a port lines up; with no positions, the one closest to the side\'s centre). kind defaults to process. Signal lines come from the wiring, so draw one only for something not wired yet. A line from an item to itself or an exact duplicate is skipped.',
      inputSchema: {
        project_id: z.string(),
        lines: z
          .array(
            z.object({
              from: z.string(),
              to: z.string(),
              kind: z.enum(pidLineKinds).default("process"),
              label: z.string().optional().describe('Line number or pipe spec, e.g. 2"-CW-101-A1'),
            }),
          )
          .min(1),
      },
      annotations: rw,
    },
    run(async (wc, a: { project_id: string; lines: { from: string; to: string; kind: PidLine["kind"]; label?: string }[] }) => {
      const { doc, result } = await wc.edit(a.project_id, (d) => {
        let cur: WireDoc = d;
        const rows: string[] = [];
        for (const l of a.lines) {
          let from = pidEnd(cur, l.from);
          let to = pidEnd(cur, l.to);
          if (isBareSide(l.from)) from = pidPortToward(cur, from, pidEndPoint(cur, to));
          if (isBareSide(l.to)) to = pidPortToward(cur, to, pidEndPoint(cur, from));
          const before = cur;
          cur = addPidLine(cur, from, to, l.kind);
          if (cur === before) {
            rows.push(`- skipped ${pidEndText(cur, from)} → ${pidEndText(cur, to)} (same item, or already drawn)`);
            continue;
          }
          const id = cur.pid!.lines.at(-1)!.id;
          if (l.label) cur = updatePidLine(cur, id, { label: l.label });
          rows.push(`- [${id}] ${pidEndText(cur, from)} → ${pidEndText(cur, to)} (${l.kind})`);
        }
        applyPid(d, cur);
        return rows;
      });
      return ["P&ID lines:", ...result].join("\n") + issuesFooter(doc, await wc.catalog());
    }),
  );

  tool(
    "link_instrument",
    {
      title: "Link instrument",
      description: "Link a P&ID item to a wiring component by tag, or clear the link with component null. The project's tag rule decides which tag the item prints, and the result shows it.",
      inputSchema: {
        project_id: z.string(),
        item: z.string().describe("P&ID item tag or id"),
        component: z.string().nullable().describe("Wiring component tag, or null to clear the link"),
      },
      annotations: rw,
    },
    run(async (wc, a: { project_id: string; item: string; component: string | null }) => {
      const { doc, result } = await wc.edit(a.project_id, (d) => {
        const item = pidItemRef(d, a.item);
        if (isPidAnnotation(item.symbol) && a.component !== null) throw new UserError(`"${a.item}": a note or area doesn't link to wiring.`);
        const comp = a.component === null ? null : componentByTag(d, a.component);
        if (comp === undefined) throw new UserError(`No component tagged "${a.component}" in this project.`);
        const next = linkPidItem(d, item.id, comp?.id ?? null);
        applyPid(d, next);
        const printed = pidTagOf(next, next.pid!.items.find((i) => i.id === item.id)!) || "(no tag)";
        return comp ? `${printed} [${item.id}] linked to ${comp.tag}.` : `${printed} [${item.id}] has no link now.`;
      });
      return result + issuesFooter(doc, await wc.catalog());
    }),
  );

  tool(
    "remove_pid_items",
    {
      title: "Remove P&ID items",
      description: "Remove items from the P&ID, and every line touching them. Linked wiring components stay in the schematic.",
      inputSchema: { project_id: z.string(), items: z.array(z.string()).min(1).describe("Item tags or ids") },
      annotations: { ...rw, destructiveHint: true },
    },
    run(async (wc, a: { project_id: string; items: string[] }) => {
      const { doc, result } = await wc.edit(a.project_id, (d) => {
        const gone = a.items.map((ref) => pidItemRef(d, ref));
        const before = d.pid!.lines.length;
        const next = removePidItems(d, gone.map((i) => i.id));
        const tags = [...new Set(gone.map((i) => `${pidTagOf(d, i) || "(no tag)"} [${i.id}]`))];
        applyPid(d, next);
        return { tags, lines: before - (next.pid?.lines.length ?? 0) };
      });
      return `Removed ${result.tags.join(", ")} and ${result.lines} line(s).` + issuesFooter(doc, await wc.catalog());
    }),
  );

  tool(
    "remove_process_lines",
    {
      title: "Remove process lines",
      description: "Remove lines from the P&ID by id (get_project lists them). Signal lines derived from the wiring aren't stored here; change the wiring to change them.",
      inputSchema: { project_id: z.string(), lines: z.array(z.string()).min(1).describe("Line ids") },
      annotations: { ...rw, destructiveHint: true },
    },
    run(async (wc, a: { project_id: string; lines: string[] }) => {
      const { doc, result } = await wc.edit(a.project_id, (d) => {
        const have = new Set(d.pid?.lines.map((l) => l.id));
        const missing = a.lines.filter((id) => !have.has(id));
        if (missing.length) throw new UserError(`No P&ID line ${missing.join(", ")}. get_project lists the line ids.`);
        applyPid(d, removePidLines(d, a.lines));
        return new Set(a.lines).size;
      });
      return `Removed ${result} line(s).` + issuesFooter(doc, await wc.catalog());
    }),
  );

  tool(
    "add_pid_sheet",
    {
      title: "Add P&ID sheet",
      description: `Add a named print sheet to the P&ID: a frame of ${FRAME.w} × ${FRAME.h} units with its top-left at x,y. An item prints on the sheet holding its centre, sheets print in the order listed, and items outside every sheet tile onto automatic sheets after them. The result lists what each sheet holds.`,
      inputSchema: { project_id: z.string(), name: z.string().min(1), x: z.number(), y: z.number() },
      annotations: rw,
    },
    run(async (wc, a: { project_id: string; name: string; x: number; y: number }) => {
      const { doc } = await wc.edit(a.project_id, (d) => {
        const name = a.name.trim();
        if (!name) throw new UserError("A sheet needs a name.");
        if (d.pid?.pages.some((p) => p.name.toLowerCase() === name.toLowerCase())) throw new UserError(`A P&ID sheet is already named "${name}".`);
        applyPid(d, addPidSheet(d, name, { x: a.x, y: a.y }));
      });
      return `Added sheet "${a.name.trim()}".\n\n${pidSheetsText(doc)}`;
    }),
  );

  tool(
    "update_pid_sheet",
    {
      title: "Update P&ID sheet",
      description: "Rename a placed P&ID sheet, move its frame (x,y is the top-left), or change where it prints (position, 1 = first). sheet is its id or name. The result lists what each sheet holds.",
      inputSchema: {
        project_id: z.string(),
        sheet: z.string(),
        name: z.string().min(1).optional(),
        x: z.number().optional(),
        y: z.number().optional(),
        position: z.number().int().min(1).optional().describe("Place in print order among the placed sheets"),
      },
      annotations: rw,
    },
    run(async (wc, a: { project_id: string; sheet: string; name?: string; x?: number; y?: number; position?: number }) => {
      const { doc } = await wc.edit(a.project_id, (d) => {
        const page = pidSheetRef(d, a.sheet);
        const name = a.name?.trim();
        if (a.name !== undefined && !name) throw new UserError("A sheet needs a name.");
        if (name && d.pid!.pages.some((p) => p.id !== page.id && p.name.toLowerCase() === name.toLowerCase())) throw new UserError(`A P&ID sheet is already named "${name}".`);
        let cur = updatePidSheet(d, page.id, { ...(name ? { name } : {}), ...(a.x !== undefined ? { x: a.x } : {}), ...(a.y !== undefined ? { y: a.y } : {}) });
        if (a.position !== undefined) cur = orderPidSheet(cur, page.id, a.position - 1);
        applyPid(d, cur);
      });
      return `Updated.\n\n${pidSheetsText(doc)}`;
    }),
  );

  tool(
    "remove_pid_sheet",
    {
      title: "Remove P&ID sheet",
      description: "Remove a placed P&ID sheet by id or name. Its items stay on the drawing and move to the automatic sheets.",
      inputSchema: { project_id: z.string(), sheet: z.string() },
      annotations: rw,
    },
    run(async (wc, a: { project_id: string; sheet: string }) => {
      const { doc } = await wc.edit(a.project_id, (d) => {
        applyPid(d, removePidSheet(d, pidSheetRef(d, a.sheet).id));
      });
      return `Removed.\n\n${pidSheetsText(doc)}`;
    }),
  );

  tool(
    "list_pid_symbols",
    { title: "List P&ID symbols", description: "P&ID symbols by group: key, label, base size, whether it resizes, and its ports with their x,y offset from the item's centre at that size. A resized item's ports are listed when it is added.", inputSchema: {}, annotations: ro },
    run(async () => {
      const L: string[] = [];
      for (const [group, list] of pidSymbolsByGroup()) {
        L.push(`## ${group}`);
        for (const s of list) L.push(`- ${s.key} · ${s.label} · ${s.w}×${s.h}${s.scalable ? " · resizes" : ""} · ports ${portOffsets({ symbol: s.key }) || "none"}`);
      }
      return L.join("\n");
    }),
  );
}
