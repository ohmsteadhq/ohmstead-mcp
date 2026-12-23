// The update_harness and update_bundle tools' edits (docs/tasks/harness-bundle-flip.md), as pure functions on a doc
// so harnessFlip.check.ts can run them without a server. A harness (H1…) is made by the user and prints; a bundle
// (B1…) is worked out from the wiring and prints only between collapsed subsystems.

import { bundlesOf, bundleToHarness, promoteBundle, updateBundle, withBundleTags } from "@/lib/doc/bundles";
import { createHarness, findHarness, harnessLabel, removeHarness, setHarness, updateHarness, type HarnessPatch } from "@/lib/doc/harnesses";
import { branchNode, harnessEnds, segmentSummary, setHarnessLayout, type LayoutPatch } from "@/lib/doc/segments";
import { ftToM, lengthUnitOf } from "@/lib/sizing/drop";
import type { Cable, Harness, TrunkView, WireDoc } from "@/lib/types";
import { UserError } from "../ohmstead.js";

const H_TAG = /^H\d+$/i;

/** A subsystem name or id for `view`, or null for the top level. */
function scopeOf(d: WireDoc, view: string | null | undefined): string | null {
  if (view == null) return null;
  const g = d.groups.find((x) => x.id === view || x.name.toLowerCase() === view.toLowerCase());
  if (!g) throw new UserError(`No subsystem ${view}.`);
  return g.id;
}

/** A bundle by tag or key, from the doc's saved bundle tags. */
function bundleRef(d: WireDoc, ref: string) {
  const r = ref.trim().toLowerCase();
  const b = bundlesOf(withBundleTags(d)).find((x) => x.key.toLowerCase() === r || x.tag.toLowerCase() === r);
  if (!b) throw new UserError(`No bundle ${ref}. get_project lists them (Bundles).`);
  return b;
}

export type HarnessArgs = {
  harness?: string;
  new_tag?: string;
  name?: string | null;
  part_number?: string | null;
  add_wires?: string[];
  remove_wires?: string[];
  add_cables?: string[];
  remove_cables?: string[];
  from_bundle?: string;
  show?: TrunkView | null;
  view?: string | null;
  view_show?: TrunkView | null;
  delete?: boolean;
  /** Segments (L1), replacing the list; null = back to the default star. Ends are component tags or branch point names. */
  segments?: { name: string; from: string; to: string; length?: number | null; length_ref?: string | null }[] | null;
  branch_points?: string[] | null;
  /** Named lengths in the project's unit, replacing the list; null clears. */
  lengths?: { name: string; length: number }[] | null;
  /** Service allowance per wire end, in the project's unit; null clears. */
  service?: number | null;
};

/** The segment layout args as a LayoutPatch (lengths in metres, ends as node ids). */
function layoutPatch(d: WireDoc, h: Harness, a: HarnessArgs): LayoutPatch {
  const m = (n: number) => (lengthUnitOf(d) === "m" ? n : ftToM(n));
  const out: LayoutPatch = {};
  if (a.lengths !== undefined) out.lengths = a.lengths?.map((l) => ({ name: l.name, length: m(l.length) })) ?? null;
  if (a.service !== undefined) out.service = a.service == null ? null : m(a.service);
  if (a.segments === null) out.segments = null;
  else if (a.segments) {
    const ends = new Map(harnessEnds(d, h).map((id) => [d.components.find((c) => c.id === id)?.tag.toLowerCase() ?? "", id]));
    // Branch point names ignore case: the first spelling wins.
    const bps = new Map((a.branch_points ?? []).map((b) => [b.trim().toLowerCase(), b.trim()]));
    const node = (ref: string) => {
      const r = ref.trim();
      const id = ends.get(r.toLowerCase());
      if (id) return id;
      if (d.components.some((c) => c.tag.toLowerCase() === r.toLowerCase())) throw new UserError(`${ref} is not an end of ${h.tag}: no wire of it lands there.`);
      if (!bps.has(r.toLowerCase())) bps.set(r.toLowerCase(), r);
      return branchNode(bps.get(r.toLowerCase())!);
    };
    out.segments = a.segments.map((sg) => ({
      name: sg.name,
      a: node(sg.from),
      b: node(sg.to),
      ...(sg.length != null ? { length: m(sg.length) } : {}),
      ...(sg.length_ref ? { lengthRef: sg.length_ref } : {}),
    }));
    out.branchPoints = [...bps.values()];
  } else if (a.branch_points !== undefined) throw new UserError("branch_points goes with segments: give the whole segment list.");
  return out;
}

/**
 * update_harness: create a harness (omit `harness`, give a free H tag, or `from_bundle`), change its members, tag,
 * name, part number or drawing, or delete it. Edits `d` in place (its `wireHarnesses`) and says what happened.
 */
export function editHarness(d: WireDoc, a: HarnessArgs, cableRef: (d: WireDoc, ref: string) => Cable): string {
  let next: WireDoc = d;
  let h = a.harness?.trim() ? findHarness(d, a.harness) : undefined;
  let made = false;
  try {
    if (!h) {
      if (a.delete) throw new UserError(`No harness ${a.harness}. get_project lists them.`);
      const tag = a.harness?.trim();
      if (tag && !H_TAG.test(tag) && a.new_tag === undefined) throw new UserError(`No harness ${tag}. To create one, omit harness (next free H tag) or give new_tag; name it with name.`);
      const opts = { tag: a.new_tag?.trim() || (tag ? tag.toUpperCase() : undefined), name: (a.name ?? (tag && !H_TAG.test(tag) ? tag : undefined)) || undefined };
      if (a.from_bundle) {
        const r = bundleToHarness(d, bundleRef(d, a.from_bundle).key, opts);
        next = r.doc;
        h = r.harness;
      } else {
        const r = createHarness(d, opts);
        next = r.doc;
        h = r.harness;
      }
      made = true;
    } else if (a.from_bundle) {
      next = setHarness(next, { wires: bundleRef(d, a.from_bundle).wires.map((w) => w.id) }, h.id);
    }
    if (a.delete) {
      next = removeHarness(next, h.id);
      d.wireHarnesses = next.wireHarnesses;
      return `Deleted ${h.tag}; its wires and cables stay.`;
    }
    const conns = new Map(next.connections.map((c) => [c.id, c]));
    for (const id of [...(a.add_wires ?? []), ...(a.remove_wires ?? [])]) if (!conns.has(id)) throw new UserError(`No wire ${id}. Get ids from get_project.`);
    const cableIds = (refs: string[] | undefined) => (refs ?? []).map((r) => cableRef(next, r).id);
    const addC = cableIds(a.add_cables);
    const remC = cableIds(a.remove_cables);
    if (a.add_wires?.length || addC.length) next = setHarness(next, { wires: a.add_wires, cables: addC }, h.id);
    // Removing only touches members of this harness; a conductor id stands for its cable.
    const cur = next.wireHarnesses!.find((x) => x.id === h!.id)!;
    const remW = (a.remove_wires ?? []).filter((id) => cur.wires.includes(id) || (conns.get(id)?.cableId && cur.cables.includes(conns.get(id)!.cableId!)));
    const remCables = remC.filter((id) => cur.cables.includes(id));
    if (remW.length || remCables.length) next = setHarness(next, { wires: remW, cables: remCables }, null);
    const scope = scopeOf(d, a.view);
    const patch: HarnessPatch = {
      ...(a.new_tag !== undefined && !made ? { tag: a.new_tag } : {}),
      ...(a.name !== undefined && !made ? { name: a.name } : {}),
      ...(a.part_number !== undefined ? { partNumber: a.part_number } : {}),
      ...(a.show !== undefined ? { show: a.show } : {}),
      ...(a.view_show !== undefined ? { view: { scope, show: a.view_show } } : {}),
    };
    next = updateHarness(next, h.id, patch);
    const layout = layoutPatch(next, next.wireHarnesses!.find((x) => x.id === h!.id)!, a);
    if (Object.keys(layout).length) next = setHarnessLayout(next, h.id, layout);
  } catch (e) {
    if (e instanceof UserError) throw e;
    throw new UserError((e as Error).message);
  }
  d.wireHarnesses = next.wireHarnesses;
  const saved = next.wireHarnesses!.find((x) => x.id === h!.id)!;
  const segs = a.segments !== undefined || a.lengths !== undefined || a.service !== undefined ? ` Segments: ${segmentSummary(next, saved) || "none"}.` : "";
  return `${made ? "Created" : "Updated"} harness ${harnessLabel(saved)}${saved.partNumber ? ` (P/N ${saved.partNumber})` : ""}: ${saved.wires.length} wire(s)${saved.cables.length ? `, ${saved.cables.length} cable(s)` : ""}.${segs}`;
}

export type BundleArgs = {
  bundle: string;
  new_tag?: string;
  name?: string | null;
  show?: TrunkView | null;
  view?: string | null;
  view_show?: TrunkView | null;
  min_wires?: number | null;
  promote?: boolean;
  spec?: string;
};

/**
 * update_bundle: a bundle's screen overrides (tag, name, trunk or separate wires, its minimum), or make it a cable
 * (`promote`). Edits `d` in place and says what happened.
 */
export function editBundle(d: WireDoc, a: BundleArgs): string {
  const tagged = withBundleTags(d);
  const o = bundleRef(tagged, a.bundle);
  const scope = scopeOf(d, a.view);
  let next: WireDoc;
  try {
    next = updateBundle(tagged, o.key, {
      ...(a.new_tag !== undefined ? { tag: a.new_tag } : {}),
      ...(a.name !== undefined ? { name: a.name } : {}),
      ...(a.show !== undefined ? { show: a.show } : {}),
      ...(a.min_wires !== undefined ? { minWires: a.min_wires } : {}),
      ...(a.view_show !== undefined ? { view: { scope, show: a.view_show } } : {}),
    });
  } catch (e) {
    throw new UserError((e as Error).message);
  }
  d.bundleTags = next.bundleTags;
  const saved = next.bundleTags!.find((x) => x.key === o.key)!;
  if (!a.promote) return `Updated bundle ${saved.tag}${saved.name ? ` (${saved.name})` : ""}.`;
  let made: ReturnType<typeof promoteBundle>;
  try {
    made = promoteBundle(next, o.key, a.spec);
  } catch {
    throw new UserError(`${saved.tag} has too few wires to be a bundle right now.`);
  }
  d.cables = made.doc.cables;
  d.connections = made.doc.connections;
  d.wireHarnesses = made.doc.wireHarnesses;
  return `${saved.tag} is now cable ${made.cable.tag}: its wires are that cable's conductors, drawn as one trunk.`;
}
