// MCP tools. Reviews: list, get, set and clear marks. Registered by registerTools in ../tools.ts.
// Reviews are read against a pinned revision; marks never change the design. Starting, closing and
// incorporating a review stay with a person in the app (src/lib/review/*, the migrations).

import { nanoid } from "nanoid";
import { z } from "zod";
import { normalizeDoc, type Connection, type WireDoc } from "@/lib/types";
import { changeLines, markKey, progressLine, reviewHeader, reviewItems, reviewName, validateMark } from "@/lib/review/review";
import type {
  ComponentChange,
  Mark,
  MarkChange,
  MarkInput,
  MarkState,
  Resolution,
  Review,
  ReviewItem,
  TargetKind,
  WireChange,
} from "@/lib/review/types";
import type { Catalog } from "@/lib/schematic";
import { check, componentByTag, endLabel, parseEndpoint, UserError, type Ohmstead } from "../ohmstead.js";
import type { ToolKit } from "./helpers.js";

const STATE_WORDS: Record<MarkState, string> = { ok: "OK", issue: "Issue", built: "Built", deviation: "Deviation", change: "Change", remove: "Remove", add: "Add" };
const RESOLUTION_WORDS: Record<Resolution, string> = { incorporated: "Incorporated", rejected: "Rejected" };

const ALL_STATES = ["ok", "issue", "built", "deviation", "change", "remove", "add"] as const;

/** Levenshtein distance, for the "three nearest labels" when a target matches nothing. */
function editDistance(a: string, b: string): number {
  const m = a.length;
  const n = b.length;
  const dp: number[][] = Array.from({ length: m + 1 }, (_, i) => [i, ...Array<number>(n).fill(0)]);
  for (let j = 0; j <= n; j++) dp[0][j] = j;
  for (let i = 1; i <= m; i++)
    for (let j = 1; j <= n; j++)
      dp[i][j] = Math.min(dp[i - 1][j] + 1, dp[i][j - 1] + 1, dp[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
  return dp[m][n];
}

function nearestLabels(labels: string[], target: string, n = 3): string[] {
  const t = target.toLowerCase();
  return [...labels]
    .sort((x, y) => editDistance(x.toLowerCase(), t) - editDistance(y.toLowerCase(), t))
    .slice(0, n);
}

/** A wire end named against the pinned revision. parseEndpoint's own message tells the caller to add the
 *  component, which is wrong here: a review reads a frozen revision. */
function pinnedEnd(pinned: WireDoc, ref: string): { componentId: string; port: string } {
  try {
    const { comp, port } = parseEndpoint(pinned, ref);
    return { componentId: comp.id, port };
  } catch {
    const tags = pinned.components.map((c) => c.tag);
    throw new UserError(`"${ref}" isn't a "TAG:TERMINAL" in this review's revision. Nearest tags: ${nearestLabels(tags, ref.split(":")[0]).join(", ") || "none"}.`);
  }
}

type ResolvedTarget = { kind: Exclude<TargetKind, "new">; id: string; label: string };

/** Resolve a target against the pinned revision: an item id, "FROM:TERM>TO:TERM" for a wire, or a TAG. */
function resolveTarget(pinned: WireDoc, items: ReviewItem[], target: string): ResolvedTarget {
  const t = target.trim();
  const byId = items.find((i) => i.id === t);
  if (byId) return byId;
  const ends = t.includes(">") ? t.split(">").map((ref) => { try { return parseEndpoint(pinned, ref); } catch { return null; } }) : [];
  if (ends.length === 2 && ends[0] && ends[1]) {
    const [fromRef, toRef] = t.split(">");
    const [f, to] = [ends[0], ends[1]];
    const hit = (x: Connection) =>
      (x.from.componentId === f.comp.id && x.from.port === f.port && x.to.componentId === to.comp.id && x.to.port === to.port) ||
      (x.from.componentId === to.comp.id && x.from.port === to.port && x.to.componentId === f.comp.id && x.to.port === f.port);
    const wires = pinned.connections.filter(hit);
    if (wires.length === 1) {
      const item = items.find((i) => i.kind === "wire" && i.id === wires[0].id);
      return { kind: "wire", id: wires[0].id, label: item?.label ?? `${endLabel(pinned, wires[0].from, true)} → ${endLabel(pinned, wires[0].to, true)}` };
    }
    if (wires.length > 1)
      throw new UserError(`${wires.length} wires run ${fromRef} → ${toRef}; pass the wire id (${wires.map((x) => x.id).join(", ")}).`);
  }
  const comp = componentByTag(pinned, t);
  if (comp) return { kind: "component", id: comp.id, label: comp.tag };
  const cable = pinned.cables.find((c) => c.tag.toLowerCase() === t.toLowerCase());
  if (cable) return { kind: "cable", id: cable.id, label: cable.tag };
  throw new UserError(`No item "${target}" in this review. Nearest: ${nearestLabels(items.map((i) => i.label), t).join(", ")}.`);
}

/** Load a review with its pinned revision, the item walk and its marks. */
async function loadReview(wc: Ohmstead, reviewId: string): Promise<{ review: Review; pinned: WireDoc; items: ReviewItem[]; marks: Mark[] }> {
  const review = check(await wc.db.from("project_reviews").select("*").eq("id", reviewId).maybeSingle()) as Review | null;
  if (!review) throw new UserError(`No review with id ${reviewId} (or it isn't visible to you).`);
  const rev = check(await wc.db.from("project_revisions").select("content").eq("id", review.revision_id).maybeSingle()) as { content: unknown } | null;
  if (!rev) throw new UserError(`The review's pinned revision ${review.revision_id} is missing.`);
  const pinned = normalizeDoc(rev.content);
  const marks = check(await wc.db.from("review_marks").select("*").eq("review_id", reviewId)) as Mark[];
  return { review, pinned, items: reviewItems(pinned), marks };
}

function headerLine(review: Review, items: ReviewItem[], marks: Mark[], pinned: WireDoc): string {
  return reviewHeader(review, pinned.settings.titleBlock.rev, items, marks);
}


function redlineLabel(m: Mark, items: ReviewItem[], pinned: WireDoc): string {
  if (m.target_kind === "new") {
    const add = m.change?.add;
    return add ? `${endLabel(pinned, add.from, true)} → ${endLabel(pinned, add.to, true)}` : "(new wire)";
  }
  const item = items.find((i) => markKey(i.kind, i.id) === markKey(m.target_kind, m.target_id));
  return item?.label ?? `a ${m.target_kind} that isn't in this review's revision`;
}

export function registerReviewTools({ tool, run, ro, rw }: ToolKit) {
  // -------------------------------------------------------------------------
  // Reviews
  // -------------------------------------------------------------------------
  tool(
    "list_reviews",
    {
      title: "List reviews",
      description:
        "The project's review cycles, newest first: kind, title, id, status and progress. Starting, closing or incorporating a review stays with a person in the app.",
      inputSchema: { project_id: z.string() },
      annotations: ro,
    },
    run(async (wc, { project_id }: { project_id: string }) => {
      await wc.project(project_id); // visibility check, so a bad id says so
      const reviews = check(
        await wc.db.from("project_reviews").select("*").eq("project_id", project_id).order("created_at", { ascending: false }),
      ) as Review[];
      if (!reviews.length) return "No reviews on this project yet. A person starts one in the app.";
      const marks = check(await wc.db.from("review_marks").select("*").in("review_id", reviews.map((r) => r.id))) as Mark[];
      const revIds = [...new Set(reviews.filter((r) => r.kind !== "redline").map((r) => r.revision_id))];
      const revRows = revIds.length
        ? (check(await wc.db.from("project_revisions").select("id, content").in("id", revIds)) as { id: string; content: unknown }[])
        : [];
      const pinnedById = new Map(revRows.map((r) => [r.id, normalizeDoc(r.content)]));
      const marksByReview = new Map<string, Mark[]>();
      for (const m of marks) {
        const list = marksByReview.get(m.review_id) ?? [];
        list.push(m);
        marksByReview.set(m.review_id, list);
      }
      return reviews
        .map((r) => {
          const rm = marksByReview.get(r.id) ?? [];
          const pinned = r.kind === "redline" ? null : pinnedById.get(r.revision_id) ?? null;
          return `- ${reviewName(r)} · [${r.id}] · ${r.status} · ${progressLine(r.kind, pinned ? reviewItems(pinned) : [], rm)}`;
        })
        .join("\n");
    }),
  );

  tool(
    "get_review",
    {
      title: "Get review",
      description:
        "One review's items and marks against its pinned revision. Starting, closing or incorporating a review stays with a person in the app.",
      inputSchema: {
        review_id: z.string(),
        only: z
          .enum(["unchecked", "flagged", "all"])
          .default("flagged")
          .describe("unchecked: items with no mark. flagged (default): issues / deviations. all: everything. A redline review has no unmarked items, so there unchecked and flagged both list the redlines still open."),
      },
      annotations: ro,
    },
    run(async (wc, { review_id, only }: { review_id: string; only: "unchecked" | "flagged" | "all" }) => {
      const { review, pinned, items, marks } = await loadReview(wc, review_id);
      const header = headerLine(review, items, marks, pinned);
      if (review.kind === "redline") {
        const catalog = await wc.catalog();
        let rows = marks;
        if (only !== "all") rows = marks.filter((m) => m.resolution === null);
        if (!rows.length) return `${header}\nNo redlines${only === "all" ? "" : " still open"}.`;
        const out = [header];
        for (const m of rows) {
          const mark = STATE_WORDS[m.state] + (m.resolution ? ` · ${RESOLUTION_WORDS[m.resolution]}` : "");
          const note = m.note ? ` · "${m.note}"` : "";
          out.push(`- ${redlineLabel(m, items, pinned)} [${m.target_id}] · ${mark}${note}`);
          for (const l of changeLines(m, pinned, catalog)) out.push(`    ${l}`);
        }
        return out.join("\n");
      }
      const byKey = new Map(marks.map((m) => [markKey(m.target_kind, m.target_id), m]));
      let list = items;
      if (only === "unchecked") list = items.filter((i) => !byKey.has(markKey(i.kind, i.id)));
      else if (only === "flagged")
        list = items.filter((i) => {
          const m = byKey.get(markKey(i.kind, i.id));
          return !!m && (m.state === "issue" || m.state === "deviation");
        });
      if (!list.length) return `${header}\nNo items${only === "flagged" ? " flagged" : " unchecked"}.`;
      const out = [header];
      for (const item of list) {
        const m = byKey.get(markKey(item.kind, item.id));
        const state = m ? STATE_WORDS[m.state] : "Not checked";
        const note = m?.note ? ` · "${m.note}"` : "";
        out.push(`- ${item.kind} ${item.label} [${item.id}] · ${state}${note}`);
      }
      return out.join("\n");
    }),
  );

  tool(
    "set_review_mark",
    {
      title: "Set review mark",
      description:
        "Set or replace one item's mark on an open review. A redline can change a wire (from / to / color / awg) or a component (tag / part_id), remove an item, or add a wire (state add, no target, from and to given). Marks never change the design; starting, closing or incorporating a review stays with a person in the app.",
      inputSchema: {
        review_id: z.string(),
        target: z
          .string()
          .optional()
          .describe('The item to mark: its id, a component or cable TAG, or a wire as "FROM:TERM>TO:TERM" (e.g. "PSU1:+>K2:A1"). Leave out for state add; to replace an added wire, pass its id.'),
        state: z.enum(ALL_STATES).describe("ok / issue (design), built / deviation (yellow line), change / remove / add (redline)."),
        note: z.string().optional().describe("Required for an issue, a deviation and every redline mark."),
        from: z.string().optional().describe('Wire: the From end, "TAG:TERMINAL". A change gives the new end; an add needs it.'),
        to: z.string().optional().describe('Wire: the To end, "TAG:TERMINAL". A change gives the new end; an add needs it.'),
        color: z.string().optional().describe("Wire: conductor color (change or add)."),
        awg: z.string().optional().describe('Wire: gauge, e.g. "18" (change or add).'),
        tag: z.string().optional().describe("Component change: the new tag."),
        part_id: z.string().optional().describe("Component change: the Codex part id to use instead (search_codex finds it)."),
      },
      annotations: rw,
    },
    run(async (wc, a: { review_id: string; target?: string; state: MarkState; note?: string; from?: string; to?: string; color?: string; awg?: string; tag?: string; part_id?: string }) => {
      const { review, pinned, items, marks } = await loadReview(wc, a.review_id);
      const wirePatch = (): WireChange => {
        const wire: WireChange = {};
        if (a.from) wire.from = pinnedEnd(pinned, a.from);
        if (a.to) wire.to = pinnedEnd(pinned, a.to);
        if (a.color !== undefined) wire.color = a.color.trim().toUpperCase();
        if (a.awg !== undefined) wire.awg = a.awg;
        return wire;
      };
      let t: { kind: TargetKind; id: string; label: string };
      let change: MarkChange | null = null;
      if (a.state === "add") {
        if (!a.from || !a.to) throw new UserError('An added wire needs both ends: from and to, each "TAG:TERMINAL".');
        const { from, to, ...rest } = wirePatch();
        const existing = a.target ? marks.find((m) => m.target_kind === "new" && m.target_id === a.target!.trim()) : undefined;
        if (a.target && !existing) throw new UserError(`No added wire with id "${a.target}" on this review. Leave target out to add a new one.`);
        change = { add: { from: from!, to: to!, signalTypeId: existing?.change?.add?.signalTypeId ?? null, ...rest } };
        t = { kind: "new", id: existing?.target_id ?? nanoid(10), label: `${endLabel(pinned, from!, true)} → ${endLabel(pinned, to!, true)}` };
      } else {
        if (!a.target) throw new UserError("Say which item to mark: target is its id, a TAG, or a wire as FROM:TERM>TO:TERM.");
        t = resolveTarget(pinned, items, a.target);
        if (t.kind === "component") {
          if (a.from || a.to || a.color !== undefined || a.awg !== undefined) throw new UserError(`${t.label} is a component: change its tag or part_id. from, to, color and awg are for wires.`);
          const component: ComponentChange = {};
          if (a.tag !== undefined) component.tag = a.tag.trim();
          if (a.part_id !== undefined) {
            if (!(await wc.catalog()).parts.has(a.part_id)) throw new UserError(`No Codex part with id "${a.part_id}". search_codex finds part ids.`);
            component.partId = a.part_id;
          }
          if (Object.keys(component).length) change = { component };
        } else {
          if (a.tag !== undefined || a.part_id !== undefined) throw new UserError(`${t.label} is a ${t.kind}: tag and part_id are for components.`);
          const wire = wirePatch();
          if (Object.keys(wire).length) change = { wire };
        }
      }
      const input: MarkInput = { target_kind: t.kind, target_id: t.id, state: a.state, note: a.note ?? "", change };
      const problem = validateMark(review.kind, input);
      if (problem) throw new UserError(problem);
      check(
        await wc.db.rpc("set_review_mark", {
          rid: a.review_id,
          t_kind: t.kind,
          t_id: t.id,
          m_state: a.state,
          m_note: input.note,
          m_change: change,
        }),
      );
      return `Marked ${t.label} [${t.id}] ${STATE_WORDS[a.state]}${a.note ? ` · "${a.note}"` : ""}.`;
    }),
  );

  tool(
    "clear_review_mark",
    {
      title: "Clear review mark",
      description:
        "Remove one item's mark from an open review. Starting, closing or incorporating a review stays with a person in the app.",
      inputSchema: {
        review_id: z.string(),
        target: z
          .string()
          .describe('The marked item: its id (an added wire is cleared by its id), a component or cable TAG, or a wire as "FROM:TERM>TO:TERM".'),
      },
      annotations: rw,
    },
    run(async (wc, { review_id, target }: { review_id: string; target: string }) => {
      const { pinned, items, marks } = await loadReview(wc, review_id);
      const added = marks.find((m) => m.target_kind === "new" && m.target_id === target.trim());
      const t = added ? { kind: "new" as const, id: added.target_id, label: redlineLabel(added, items, pinned) } : resolveTarget(pinned, items, target);
      check(await wc.db.rpc("clear_review_mark", { rid: review_id, t_kind: t.kind, t_id: t.id }));
      return `Cleared the mark on ${t.label} [${t.id}].`;
    }),
  );
}