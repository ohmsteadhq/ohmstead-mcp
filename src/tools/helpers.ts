// Helpers shared by several MCP tool domains (tools/*.ts), moved from tools.ts unchanged.

import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import * as mates from "@/lib/doc/mates";
import { connectorBlockProblem } from "@/lib/doc/contacts";
import { harnessFromText, setHarness } from "@/lib/doc/harnesses";
import { parseGauge, unitsOf } from "@/lib/doc/gauge";
import { ftToM, lengthUnitOf } from "@/lib/sizing/drop";
import { isBlockPart, levelsOf, TERMINAL_TYPES, type Block, type BlockLevel, type PartFunction, type PortRole, type Part, type PartConnector, type PartLead, type TerminalType, type WireDoc } from "@/lib/types";
import {
  check,
  findIssues,
  UserError,
  Ohmstead,
} from "../ohmstead.js";
import type { CallToolResult, ToolAnnotations } from "@modelcontextprotocol/sdk/types.js";

/** What registerTools hands each domain's register function: the plan-gated tool(), run() and the annotation presets. */
export type ToolKit = {
  tool: McpServer["registerTool"];
  run: <A>(fn: (wc: Ohmstead, args: A) => Promise<string>) => (args: A) => Promise<CallToolResult>;
  ro: ToolAnnotations;
  rw: ToolAnnotations;
};

export const GAUGE_HELP = 'Wire gauge: AWG ("18", "14 AWG", "1/0") or mm² ("1.5 mm²"). A bare number follows the project\'s gauge units. Default: the signal type\'s gauge.';

export { UPGRADE_URL } from "../ohmstead.js";

export const termTypes = TERMINAL_TYPES.map((t) => t.value) as [TerminalType, ...TerminalType[]];

export const flow = z.enum(["LR", "TB"]);

export function issuesFooter(doc: WireDoc, cat: Awaited<ReturnType<Ohmstead["catalog"]>>) {
  const issues = findIssues(doc, cat);
  return issues.length ? `\n\nIssues (${issues.length}):\n${issues.map((i) => `- ${i}`).join("\n")}` : "\n\nNo issues.";
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

export function blockRef(cat: Awaited<ReturnType<Ohmstead["catalog"]>>, ref: string): Part {
  const r = ref.trim();
  const byId = cat.parts.get(r);
  const hits = byId ? [byId] : [...cat.parts.values()].filter((p) => p.serial_number.toLowerCase() === r.toLowerCase() && isBlockPart(p));
  if (!hits.length) {
    const any = byId ?? [...cat.parts.values()].find((p) => p.serial_number.toLowerCase() === r.toLowerCase());
    throw new UserError(
      any
        ? `${any.manufacturer} ${any.serial_number} isn't a terminal block (category terminal with block data). Add block data with save_part.`
        : `No terminal block "${ref}" in the Codex. search_codex category terminal lists blocks.`,
    );
  }
  if (!isBlockPart(hits[0])) throw new UserError(`${hits[0].manufacturer} ${hits[0].serial_number} isn't a terminal block (category terminal with block data).`);
  if (hits.length > 1) throw new UserError(`Several blocks have part number ${ref}: ${hits.map((p) => `${p.manufacturer} [${p.id}]`).join(", ")}. Pass the id.`);
  return hits[0];
}

export const blockName = (p: Part) => {
  const lv = levelsOf(p);
  return `${p.manufacturer} ${p.serial_number}${lv.length ? ` (${lv.length} levels)` : ""} [${p.id}]`;
};

export function groupRef(d: WireDoc, ref: string): string {
  const g = d.groups.find((x) => x.id === ref) ?? d.groups.find((x) => x.name.toLowerCase() === ref.trim().toLowerCase());
  if (!g) throw new UserError(`No subsystem "${ref}". Create it with add_subsystem (existing: ${d.groups.map((x) => x.name).join(", ") || "none"}).`);
  return g.id;
}

/**
 * The value of a field renamed in the harness/bundle flip (docs/tasks/harness-bundle-flip.md): the new name, else the
 * old one for one release. `note` tells the agent when it used the old name.
 */
export function renamedField<T>(a: object, now: string, was: string): { value: T | undefined; note: string } {
  const r = a as Record<string, T | undefined>;
  if (r[now] !== undefined) return { value: r[now], note: "" };
  if (r[was] !== undefined) return { value: r[was], note: ` (\`${was}\` is now \`${now}\`; the old name works until the next release.)` };
  return { value: undefined, note: "" };
}

/** Put loose wires or cables in the harness a text names (an existing tag or name, else a new harness); "" takes them out. */
export function joinHarness(d: WireDoc, text: string, members: { wires?: string[]; cables?: string[] }) {
  const t = text.trim();
  if (!t) {
    d.wireHarnesses = setHarness(d, members, null).wireHarnesses;
    return;
  }
  const r = harnessFromText(d, t);
  d.wireHarnesses = setHarness(r.doc, members, r.harness.id).wireHarnesses;
}

/** A length argument in the project's unit, converted to metres (how lengths are stored). */
export function lengthArgM(n: number, d: WireDoc) {
  return lengthUnitOf(d) === "m" ? n : ftToM(n);
}

/** Parse a gauge argument in the project's units; "" = clear (inherit). */
export function gaugeArg(text: string, d: WireDoc) {
  const v = parseGauge(text, unitsOf(d));
  if (!v) throw new UserError(`"${text}" isn't a wire gauge. Use an AWG size (18, 14, 1/0) or mm² ("1.5 mm²").`);
  return v;
}

export type PortDraft = { id?: string; port: string; connector: string | null; type: TerminalType; signal_type_id: string; max_wires: number; load_a?: number | null; rated_a?: number | null; through?: string | null; through_fused?: boolean; charge_a?: number | null; fuse_a?: number | null; level?: BlockLevel | null; side?: "in" | "out" | null; role?: PortRole | null; channel?: number | null; group?: string | null; lead?: PartLead | null };

export async function savePart(
  wc: Ohmstead,
  p: {
    id?: string;
    team_id?: string;
    name: string;
    manufacturer_id: string;
    serial_number: string;
    category: string;
    description: string;
    is_public?: boolean;
    slot_count?: number;
    trip_ratings?: number[] | null;
    connectors?: PartConnector[];
    block?: Block | null;
    function?: PartFunction | null;
    groups?: { name: string; function: PartFunction }[];
    ports: PortDraft[];
  },
): Promise<string> {
  // No block given on an update keeps the stored one: a terminal-less part is then taken as a stored accessory (save_part checks).
  const accessory = p.block !== undefined ? p.block?.kind === "accessory" : !p.ports.length;
  // Likewise a feed-through (G2) keeps its stored passthrough flag when no block is given.
  const passthrough = p.block !== undefined ? !!p.block?.passthrough : !!(p.id && (await wc.catalog()).parts.get(p.id)?.block?.passthrough);
  const housing = mates.connectorPartProblem(p.category, p.ports.map((x) => x.connector), accessory, passthrough, p.ports.map((x) => x.port));
  if (housing) throw new UserError(housing);
  const blockProblem = connectorBlockProblem(await wc.catalog(), p.category, p.block);
  if (blockProblem) throw new UserError(blockProblem);
  if (p.category === "gland" && p.block !== undefined && p.block?.accessory !== "gland")
    throw new UserError('A gland part needs block {kind: "accessory", accessory: "gland", cable_od_mm: [min, max]} and no terminals.');
  const id = check(await wc.db.rpc("save_part", { p })) as string;
  wc.invalidate();
  return id;
}
