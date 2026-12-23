// MCP tools. Schematic layout and print pages: layout_view, block positions, pages.
// Registered by registerTools in ../tools.ts. Moved out of tools.ts unchanged.

import { z } from "zod";
import { FRAME, paginate } from "@/lib/schematic/pages";
import { computeSchematic, nodeIdForComponent, nodeIdForGroup } from "@/lib/schematic";
import { addPage, clearBlockPositions, movePage, nameAutoPage, positionKey, removePage, renamePage, setBlockPositions } from "@/lib/schematic/placement";
import type { WireDoc } from "@/lib/types";
import { componentByTag, UserError } from "../ohmstead.js";
import { issuesFooter, groupRef, type ToolKit } from "./helpers.js";

export function registerLayoutTools({ tool, run, ro, rw }: ToolKit) {
  const SCOPE_HELP = "Subsystem whose drill-down view this is (name or id). Omit for the project view.";
  const scopeOf = (d: WireDoc, subsystem?: string) => (subsystem ? groupRef(d, subsystem) : null);
  const viewName = (d: WireDoc, scope: string | null) => (scope ? `"${d.groups.find((g) => g.id === scope)?.name}"` : "the project view");

  /** Block reference → node id: a component tag, a subsystem name, or a node id from layout_view (c:…, g:…, x:…). */
  function nodeRef(d: WireDoc, ref: string): string {
    const comp = componentByTag(d, ref);
    if (comp) return nodeIdForComponent(comp.id);
    const g = d.groups.find((x) => x.id === ref || x.name.toLowerCase() === ref.trim().toLowerCase());
    if (g) return nodeIdForGroup(g.id);
    if (/^[a-z]:\S+$/.test(ref.trim())) return ref.trim();
    throw new UserError(`No component or subsystem "${ref}". layout_view lists the blocks of a view.`);
  }

  /** Page frame by id or name in a view; automatic pages are "auto:0", "auto:1"… (as layout_view lists them). */
  function pageRef(d: WireDoc, ref: string, scope: string | null | undefined): { auto: number } | { id: string } {
    const m = /^auto:(\d+)$/.exec(ref.trim());
    if (m) return { auto: Number(m[1]) };
    const inView = (p: { scope: string | null }) => scope === undefined || (p.scope ?? null) === scope;
    const byId = d.pages.find((p) => p.id === ref);
    if (byId) return { id: byId.id };
    const hits = d.pages.filter((p) => inView(p) && p.name.toLowerCase() === ref.trim().toLowerCase());
    if (hits.length > 1) throw new UserError(`${hits.length} pages are named "${ref}": ${hits.map((p) => `[${p.id}]`).join(", ")}. Pass the id, or the subsystem.`);
    if (!hits.length) throw new UserError(`No page "${ref}"${scope !== undefined ? ` in ${viewName(d, scope)}` : ""}. Pages: ${d.pages.map((p) => `${p.name} [${p.id}]`).join(", ") || "none placed"}; automatic pages are auto:0, auto:1… (layout_view lists them).`);
    return { id: hits[0].id };
  }

  tool(
    "layout_view",
    {
      title: "Layout of a view",
      description:
        `Run the schematic layout for one view (the project, or a subsystem's drill-down) and list every block's position and size and every print page's frame, so blocks and pages can be placed without guessing. Block x, y are relative to the block's own subsystem (what set_block_positions takes); ax, ay are absolute in the view (what pages use). Pages are a fixed ${Math.round(FRAME.w)} × ${Math.round(FRAME.h)} frame; automatic pages (auto:0, auto:1…) cover whatever no placed page holds. Takes a few seconds, up to ~15 s on a large project.`,
      inputSchema: { project_id: z.string(), subsystem: z.string().optional().describe(SCOPE_HELP) },
      annotations: ro,
    },
    run(async (wc, a: { project_id: string; subsystem?: string }) => {
      const row = await wc.project(a.project_id);
      const d = row.content;
      const scope = scopeOf(d, a.subsystem);
      const cat = await wc.catalog();
      const s = await computeSchematic(d, cat, scope);
      const comps = new Map(d.components.map((c) => [c.id, c.tag]));
      const r = (n: number) => Math.round(n);
      const blocks = s.nodes
        .filter((n) => n.componentId || n.group)
        .map((n) => {
          const name = n.group && n.kind === "group" ? n.group.name : (comps.get(n.componentId!) ?? n.label);
          const pinned = d.positions[positionKey(scope, n.id)] ? " pinned" : "";
          return `- ${name} [${n.id}] ${n.kind}${n.parentId ? ` in ${n.parentId}` : ""}: x ${r(n.x)}, y ${r(n.y)} (abs ${r(n.ax)}, ${r(n.ay)}), ${r(n.w)} × ${r(n.h)}${pinned}`;
        });
      const pages = paginate(s, d.pages, d.autoPageNames).map(
        (p) => `- ${p.name} [${p.id}]${p.auto ? " automatic" : ""}: frame ${r(p.frame.x)}, ${r(p.frame.y)}, ${r(p.frame.w)} × ${r(p.frame.h)}, ${p.nodeIds.size} block${p.nodeIds.size === 1 ? "" : "s"}`,
      );
      const b = s.bounds;
      return [
        `Layout of ${viewName(d, scope)}: drawing ${r(b.x)}, ${r(b.y)}, ${r(b.w)} × ${r(b.h)}. Page frame ${r(FRAME.w)} × ${r(FRAME.h)}.`,
        `Blocks (${blocks.length}):`,
        ...blocks,
        `Pages (${pages.length}):`,
        ...pages,
      ].join("\n");
    }),
  );

  tool(
    "set_block_positions",
    {
      title: "Set block positions",
      description:
        "Pin blocks (components, terminal strips or subsystems) at positions in one view, instead of where auto-layout puts them. x, y are the block's top-left, relative to its own subsystem in that view (layout_view shows current values). Unpinned blocks keep laying out automatically. Wires reroute in the app.",
      inputSchema: {
        project_id: z.string(),
        subsystem: z.string().optional().describe(SCOPE_HELP),
        blocks: z.array(z.object({ tag: z.string().describe("Component tag, subsystem name, or a node id from layout_view (reference flags are x:…)"), x: z.number(), y: z.number() })).min(1),
      },
      annotations: rw,
    },
    run(async (wc, a: { project_id: string; subsystem?: string; blocks: { tag: string; x: number; y: number }[] }) => {
      const { result, doc } = await wc.edit(a.project_id, (d) => {
        const scope = scopeOf(d, a.subsystem);
        Object.assign(d, setBlockPositions(d, scope, a.blocks.map((b) => ({ nodeId: nodeRef(d, b.tag), x: b.x, y: b.y }))));
        return `Pinned ${a.blocks.length} block${a.blocks.length === 1 ? "" : "s"} in ${viewName(d, scope)}.`;
      });
      return result + issuesFooter(doc, await wc.catalog());
    }),
  );

  tool(
    "clear_block_positions",
    {
      title: "Clear block positions",
      description: "Unpin every block in one view so it goes back to auto-layout. Other views keep theirs.",
      inputSchema: { project_id: z.string(), subsystem: z.string().optional().describe(SCOPE_HELP) },
      annotations: { ...rw, destructiveHint: true },
    },
    run(async (wc, a: { project_id: string; subsystem?: string }) => {
      const { result } = await wc.edit(a.project_id, (d) => {
        const scope = scopeOf(d, a.subsystem);
        const before = Object.keys(d.positions).length;
        Object.assign(d, clearBlockPositions(d, scope));
        return `Cleared ${before - Object.keys(d.positions).length} position${before - Object.keys(d.positions).length === 1 ? "" : "s"} in ${viewName(d, scope)}; it lays out automatically again.`;
      });
      return result;
    }),
  );

  tool(
    "add_page",
    {
      title: "Add print page",
      description:
        `Place a print page: a fixed ${Math.round(FRAME.w)} × ${Math.round(FRAME.h)} frame in one view with its top-left at x, y (absolute view coordinates, as layout_view's ax, ay and frames). Blocks whose centre is inside print on it; the rest go on automatic pages after the placed ones. Pages print in the order they were added within each view.`,
      inputSchema: { project_id: z.string(), name: z.string().min(1), subsystem: z.string().optional().describe(SCOPE_HELP), x: z.number(), y: z.number() },
      annotations: rw,
    },
    run(async (wc, a: { project_id: string; name: string; subsystem?: string; x: number; y: number }) => {
      const { result } = await wc.edit(a.project_id, (d) => {
        const scope = scopeOf(d, a.subsystem);
        const { doc: next, page } = addPage(d, a.name, scope, a.x, a.y);
        Object.assign(d, next);
        return `Page "${page.name}" [${page.id}] added in ${viewName(d, scope)} at ${page.x}, ${page.y}.`;
      });
      return result;
    }),
  );

  tool(
    "update_page",
    {
      title: "Update print page",
      description:
        'Rename or move a print page. page: id or name of a placed page, or an automatic page "auto:0", "auto:1"… (with subsystem for a drill-down view; automatic pages can only be renamed, and an empty name gives back the automatic one).',
      inputSchema: {
        project_id: z.string(),
        page: z.string(),
        subsystem: z.string().optional().describe(SCOPE_HELP),
        name: z.string().optional(),
        x: z.number().optional(),
        y: z.number().optional(),
      },
      annotations: rw,
    },
    run(async (wc, a: { project_id: string; page: string; subsystem?: string; name?: string; x?: number; y?: number }) => {
      const { result } = await wc.edit(a.project_id, (d) => {
        const scope = a.subsystem ? groupRef(d, a.subsystem) : undefined;
        const ref = pageRef(d, a.page, scope);
        if ("auto" in ref) {
          if (a.x !== undefined || a.y !== undefined) throw new UserError("Automatic pages can't be moved; add_page places a page of your own.");
          if (a.name === undefined) throw new UserError("Pass name.");
          Object.assign(d, nameAutoPage(d, scope ?? null, ref.auto, a.name));
          return a.name.trim() ? `Automatic page ${ref.auto} in ${viewName(d, scope ?? null)} is now "${a.name.trim()}".` : `Automatic page ${ref.auto} has its automatic name again.`;
        }
        const p = d.pages.find((x) => x.id === ref.id)!;
        if (a.name !== undefined) {
          if (!a.name.trim()) throw new UserError("A placed page needs a name.");
          Object.assign(d, renamePage(d, p.id, a.name));
        }
        if (a.x !== undefined || a.y !== undefined) Object.assign(d, movePage(d, p.id, a.x ?? p.x, a.y ?? p.y));
        const now = d.pages.find((x) => x.id === p.id)!;
        return `Page "${now.name}" [${now.id}] at ${now.x}, ${now.y}.`;
      });
      return result;
    }),
  );

  tool(
    "remove_page",
    {
      title: "Remove print page",
      description: "Remove a placed print page (id or name). Its blocks stay where they are and print on automatic pages.",
      inputSchema: { project_id: z.string(), page: z.string(), subsystem: z.string().optional().describe(SCOPE_HELP) },
      annotations: { ...rw, destructiveHint: true },
    },
    run(async (wc, a: { project_id: string; page: string; subsystem?: string }) => {
      const { result } = await wc.edit(a.project_id, (d) => {
        const ref = pageRef(d, a.page, a.subsystem ? groupRef(d, a.subsystem) : undefined);
        if ("auto" in ref) throw new UserError("Automatic pages can't be removed; they cover whatever no placed page holds.");
        const p = d.pages.find((x) => x.id === ref.id)!;
        Object.assign(d, removePage(d, p.id));
        return `Removed page "${p.name}".`;
      });
      return result;
    }),
  );
}
