// Ohmstead domain layer for the MCP tools: catalog lookups, project load/save
// with optimistic concurrency, endpoint parsing, and plain-text rendering.

import { segmentSummary } from "@/lib/doc/segments";
import type { SupabaseClient } from "@supabase/supabase-js";
import { blockOf, findStripPort, jumpered, levelsAt, missingLevel, ROLE_LABEL, stripParts } from "@/lib/doc/blocks";
import { conductorsOf, placedConnector } from "@/lib/doc/cables";
import { mateLabel, matePins } from "@/lib/doc/mates";
import { leadEndLabel, leadPins } from "@/lib/doc/leads";
import { CONNECTOR_ROLE_LABEL, connectorParts, hasContactData, housingOf, pinContacts } from "@/lib/doc/contacts";
import { BOM_SECTIONS, bomPartText, bomQtyText, projectBom } from "@/lib/doc/bom";
import { enclosureLines } from "@/lib/doc/bulkheads";
import { bundlesOf, bundleShown, minWiresOf, withBundleTags } from "@/lib/doc/bundles";
import { harnessIndex, harnessShown, harnessSides } from "@/lib/doc/harnesses";
import { trunkOfWire } from "@/lib/doc/trunks";
import { isPlcPart, mountOf } from "@/lib/doc/rack";
import { endLabel, findIssues, signalLabel, tagOf } from "@/lib/doc/issues";
import { connectionGauge, formatGauge, unitsOf } from "@/lib/doc/gauge";
import { currentRollup, formatAmps } from "@/lib/sizing/current";
import { formatLength, lengthOf, lengthUnitOf } from "@/lib/sizing/drop";
import { pidSymbol } from "@/lib/pid/symbols";
import { pidTagOf } from "@/lib/pid/tags";
import type { Catalog } from "@/lib/schematic";
import { sameVersion } from "@/lib/sameVersion";
import { checkRoles, FUNCTION_LABELS, ROLE_LABELS } from "@/lib/schematic/functions";
import { createSplice } from "@/lib/doc/splices";
import { sideChanged, type Side } from "@/lib/doc/sides";
import { defaultFixVia } from "@/lib/doc/strips";
import { connectorsOf, isSplicePart, normalizeDoc, PROJECT_TYPES, normalizePart, SPLICE_PORT, type Block, type Component, type Connection, type Manufacturer, type Part, type ProjectRow, type SignalType, type WireDoc } from "@/lib/types";

export class UserError extends Error {}

export const UPGRADE_URL = "https://ohmstead.io/#pricing";

/**
 * Free plan: the most an MCP edit may grow a personal project to. The app has no size cap, and team
 * projects, Pro and Student have none here either. (Why these numbers: ROADMAP 1.10.)
 * The 3-project limit is the database's.
 */
export const FREE_MCP_LIMITS = { components: 25, wires: 50 };
const FREE_PROJECTS = 3;
const FREE_PROJECTS_MESSAGE = "Free plan is limited to 3 projects. Upgrade to Pro for unlimited projects.";

type Size = Pick<WireDoc, "components" | "connections">;
const NO_SIZE: Size = { components: [], connections: [] };

/** Why Free can't save `after` over `before`, or null. Over the cap is fine as long as that count didn't grow. */
export function freeSizeProblem(before: Size, after: Size): string | null {
  const over = [
    { n: after.components.length, was: before.components.length, max: FREE_MCP_LIMITS.components, unit: "components" },
    { n: after.connections.length, was: before.connections.length, max: FREE_MCP_LIMITS.wires, unit: "wires" },
  ].filter((x) => x.n > x.max && x.n > x.was);
  if (!over.length) return null;
  return (
    `Nothing saved: this would make ${over.map((x) => `${x.n} ${x.unit}`).join(" and ")}. On the Free plan the MCP builds projects of up to ` +
    `${FREE_MCP_LIMITS.components} components and ${FREE_MCP_LIMITS.wires} wires. Keep going by hand in the app, or upgrade to Pro for no cap: ${UPGRADE_URL}`
  );
}

/** Same messages the app shows for Postgres/PostgREST errors. */
export function friendlyError(e: unknown): string {
  const msg = (e as { message?: string })?.message ?? String(e);
  if (msg.includes("FREE_PROJECT_LIMIT")) return FREE_PROJECTS_MESSAGE;
  if (msg.includes("PART_INCOMPLETE:")) return msg.split("PART_INCOMPLETE:")[1].trim();
  if (msg.includes("duplicate key") && msg.includes("part_ports")) return "That terminal already exists on this part.";
  if (msg.includes("duplicate key")) return "That name is already taken.";
  if (msg.includes("row-level security")) return "You don't have permission to change that.";
  // Team rules raise "CODE: sentence"; show the sentence.
  const coded = msg.match(/\b(?:TEAM_[A-Z_]+|PROJECT_(?:LOCKED|MOVE|GUARD)|EDIT_LOCKED|SHARE_NOT_MEMBER|REVIEW_[A-Z_]+):\s*(.+)/);
  if (coded) return coded[1].trim();
  return msg;
}

export type TeamRole = "owner" | "admin" | "editor" | "viewer";
/** A team or class the user is in (my_teams). */
export type MyTeam = {
  id: string;
  name: string;
  kind: "team" | "class";
  role: TeamRole;
  active: boolean;
  writable: boolean;
  term_ends_at: string | null;
  archived_at: string | null;
};

export function roleLabel(kind: MyTeam["kind"], role: TeamRole): string {
  if (kind === "class") return { owner: "Instructor", admin: "TA", editor: "Student", viewer: "Viewer" }[role];
  return { owner: "Owner", admin: "Admin", editor: "Editor", viewer: "Viewer" }[role];
}

const RANK: Record<TeamRole, number> = { viewer: 0, editor: 1, admin: 2, owner: 3 };
export const atLeast = (t: MyTeam, role: TeamRole) => RANK[t.role] >= RANK[role];

export function check<T>(res: { data: T; error: unknown }): T {
  if (res.error) throw new UserError(friendlyError(res.error));
  return res.data;
}

const sortPorts = normalizePart;

/** Hosted runs: the signed-in user is known up front, and background work goes to `defer` (Workers waitUntil). */
export type RunOptions = { userId?: string; defer?: (work: Promise<unknown>) => void };

/**
 * The catalog, shared by every call on the same client. A tool call builds a new Ohmstead, so a
 * per-instance cache meant one full catalog read (~1,000 parts with their ports, several MB) per
 * call. Kept CATALOG_TTL; a lookup that misses
 * reloads it once (a part saved in the app since), and writes through this server drop it.
 */
const CATALOG_TTL = 10 * 60_000;
const catalogs = new WeakMap<SupabaseClient, { cat: Promise<Catalog>; at: number }>();

/**
 * Projects this client has read, by id. Every tool call loads its project; with a copy here it
 * asks only for the version (updated_at) and downloads the row (up to ~300 KB) only when it moved.
 */
const projectCopies = new WeakMap<SupabaseClient, Map<string, ProjectRow>>();

export class Ohmstead {
  private cat: Catalog | null = null;
  /** Whether this.cat was loaded during this call (so a miss isn't worth a reload). */
  private loadedHere = false;
  private myTeams: MyTeam[] | null = null;
  constructor(
    readonly db: SupabaseClient,
    private readonly opts: RunOptions = {},
  ) {}

  async userId(): Promise<string> {
    if (this.opts.userId) return this.opts.userId;
    const { data } = await this.db.auth.getUser();
    if (!data.user) throw new UserError("Not signed in. Run `ohmstead-mcp login`.");
    return data.user.id;
  }

  // -------------------------------------------------------------------------
  // Catalog (parts visible to the user, signal types, manufacturers)
  // -------------------------------------------------------------------------
  async catalog(fresh = false): Promise<Catalog> {
    if (this.cat && !fresh) return this.cat;
    const hit = catalogs.get(this.db);
    if (hit && !fresh && Date.now() - hit.at < CATALOG_TTL) {
      this.cat = await hit.cat;
      return this.cat;
    }
    const load = this.loadCatalog();
    catalogs.set(this.db, { cat: load, at: Date.now() });
    load.catch(() => {
      if (catalogs.get(this.db)?.cat === load) catalogs.delete(this.db);
    });
    this.cat = await load;
    this.loadedHere = true;
    return this.cat;
  }

  private async loadCatalog(): Promise<Catalog> {
    const [parts, signals, mfrs] = await Promise.all([
      this.db.from("parts").select("*, part_ports(*), part_port_groups(*)").order("name"),
      this.db.from("signal_types").select("*").order("name"),
      this.db.from("manufacturers").select("*").order("name"),
    ]);
    return {
      parts: new Map((check(parts) as Part[]).map((p) => [p.id, sortPorts(p)])),
      signals: new Map((check(signals) as SignalType[]).map((s) => [s.id, s])),
      manufacturers: new Map((check(mfrs) as Manufacturer[]).map((m) => [m.id, m])),
    };
  }

  /** The catalog again, from the database, unless this call already loaded it: for a lookup that missed. */
  private async catalogAfterMiss(): Promise<Catalog | null> {
    return this.loadedHere ? null : this.catalog(true);
  }

  invalidate() {
    this.cat = null;
    catalogs.delete(this.db);
  }

  async signal(ref: string): Promise<SignalType> {
    try {
      return this.signalIn(await this.catalog(), ref);
    } catch (e) {
      const again = await this.catalogAfterMiss();
      if (!again) throw e;
      return this.signalIn(again, ref);
    }
  }

  private signalIn(cat: Catalog, ref: string): SignalType {
    const byId = cat.signals.get(ref);
    if (byId) return byId;
    const q = ref.trim().toLowerCase();
    const hits = [...cat.signals.values()].filter((s) => s.name.toLowerCase() === q);
    if (hits.length === 1) return hits[0];
    const loose = [...cat.signals.values()].filter((s) => s.name.toLowerCase().includes(q));
    if (loose.length === 1) return loose[0];
    throw new UserError(
      `Unknown signal type "${ref}". Options: ${[...cat.signals.values()].map((s) => s.name).join(", ")}`,
    );
  }

  async manufacturer(ref: string): Promise<Manufacturer> {
    try {
      return this.manufacturerIn(await this.catalog(), ref);
    } catch (e) {
      const again = await this.catalogAfterMiss();
      if (!again) throw e;
      return this.manufacturerIn(again, ref);
    }
  }

  private manufacturerIn(cat: Catalog, ref: string): Manufacturer {
    const byId = cat.manufacturers.get(ref);
    if (byId) return byId;
    const q = ref.trim().toLowerCase();
    const hit = [...cat.manufacturers.values()].find((m) => m.name.toLowerCase() === q || m.short_code.toLowerCase() === q);
    if (hit) return hit;
    throw new UserError(
      `Unknown manufacturer "${ref}". Options: ${[...cat.manufacturers.values()].map((m) => m.name).join(", ")}`,
    );
  }

  async part(id: string): Promise<Part> {
    const p = (await this.catalog()).parts.get(id) ?? (await this.catalogAfterMiss())?.parts.get(id);
    if (!p) throw new UserError(`No Codex part with id ${id} (or it isn't visible to you).`);
    return p;
  }

  // -------------------------------------------------------------------------
  // Teams
  // -------------------------------------------------------------------------
  async teams(): Promise<MyTeam[]> {
    this.myTeams ??= (check(await this.db.rpc("my_teams")) ?? []) as MyTeam[];
    return this.myTeams;
  }

  /** A team the user is in, by id or name (case-insensitive). */
  async team(ref: string): Promise<MyTeam> {
    const teams = await this.teams();
    const q = ref.trim().toLowerCase();
    const hit = teams.find((t) => t.id === ref.trim()) ?? teams.find((t) => t.name.toLowerCase() === q);
    if (hit) return hit;
    throw new UserError(
      teams.length ? `You aren't in a team "${ref}". Your teams: ${teams.map((t) => t.name).join(", ")}.` : "You aren't in any team or class.",
    );
  }

  /** A team the user can add to: editor or up, and the team is active and before its term end. */
  async writableTeam(ref: string): Promise<MyTeam> {
    const t = await this.team(ref);
    if (!atLeast(t, "editor")) throw new UserError(`You're a ${roleLabel(t.kind, t.role).toLowerCase()} in ${t.name}, so you can't add to it.`);
    if (!t.writable) throw new UserError(`${t.name} is read-only (${t.archived_at ? "archived" : !t.active ? "needs an active plan or a verified class" : "past its term end"}).`);
    return t;
  }

  /** Throws a UserError saying why the user can't change this project, if they can't. */
  async assertEditable(row: ProjectRow): Promise<void> {
    const uid = await this.userId();
    if (!row.team_id) {
      if (row.user_id !== uid) throw new UserError("You can only edit your own projects.");
    } else if (!(check(await this.db.rpc("can_edit_project", { pid: row.id })) as boolean)) {
      const t = (await this.teams()).find((x) => x.id === row.team_id);
      throw new UserError(
        t && !t.writable
          ? `${t.name} is read-only (archived, inactive or past its term end).`
          : "You can view this team project but not edit it. Ask its creator or a team admin to share it with you as an editor.",
      );
    }
    if (row.locked_at) {
      const kind = row.team_id ? (await this.teams()).find((x) => x.id === row.team_id)?.kind : undefined;
      throw new UserError(`This project is ${kind === "class" ? "submitted" : "issued"} and locked read-only. ${row.team_id ? "A team admin can unlock it in Ohmstead." : "Unlock it in Ohmstead to edit."}`);
    }
    if (row.team_id) {
      // The edit lock is per side (roles, 2026-10-30): either side held by someone
      // else keeps the project read-only here, and the message names the side.
      const locks = check(
        await this.db.from("project_locks").select("user_id, side, heartbeat_at").eq("project_id", row.id),
      ) as { user_id: string; side: string; heartbeat_at: string }[];
      const live = locks.filter((l) => l.user_id !== uid && Date.parse(l.heartbeat_at) > Date.now() - 90_000);
      if (live.length) {
        const members = check(await this.db.rpc("team_member_list", { tid: row.team_id })) as { user_id: string; display_name: string | null; email: string }[];
        const held = live[0];
        const who = members.find((m) => m.user_id === held.user_id);
        throw new UserError(
          `${who?.display_name ?? who?.email ?? "A teammate"} has this project's ${held.side === "pid" ? "P&ID" : "schematic"} open for editing in Ohmstead. Try again once they close it.`,
        );
      }
    }
  }

  /**
   * The part a team project should use: the user's own private part is copied into the
   * team Codex (once; later calls reuse the copy) so teammates see it in full. Anything
   * else (built-in, public, already a team part) is used as is.
   */
  async forTeam(teamId: string | null, partId: string): Promise<string> {
    if (!teamId) return partId;
    const part = await this.part(partId);
    if (part.team_id || part.is_public || part.owner_id !== (await this.userId())) return partId;
    const copy = [...(await this.catalog()).parts.values()].find((p) => p.team_id === teamId && p.forked_from === partId);
    if (copy) return copy.id;
    const id = check(await this.db.rpc("copy_part_to_team", { source_id: partId, tid: teamId })) as string;
    this.invalidate();
    return id;
  }

  // -------------------------------------------------------------------------
  // Projects
  // -------------------------------------------------------------------------
  async project(id: string): Promise<ProjectRow> {
    let copies = projectCopies.get(this.db);
    if (!copies) projectCopies.set(this.db, (copies = new Map()));
    const copy = copies.get(id);
    if (copy) {
      const now = check(await this.db.from("projects").select("updated_at").eq("id", id).maybeSingle()) as { updated_at: string } | null;
      if (now && sameVersion(now.updated_at, copy.updated_at)) return structuredClone(copy);
      copies.delete(id);
    }
    const row = check(await this.db.from("projects").select("*").eq("id", id).maybeSingle()) as ProjectRow | null;
    if (!row) throw new UserError(`No project with id ${id} (or it isn't visible to you).`);
    const out = { ...row, content: normalizeDoc(row.content) };
    copies.set(id, structuredClone(out));
    return out;
  }

  /**
   * Load → apply `fn` → save, only if nobody saved in between (updated_at
   * match). Retries on a race so app autosaves and tool edits don't clobber.
   */
  /**
   * The side an admin locked the caller's role to on a project of this team (null = personal), or
   * null when it floats. A team's lock wins over the server admin's. A server without role locks
   * (older migrations) has none.
   */
  async roleLock(teamId: string | null): Promise<Side | null> {
    const { data, error } = await this.db.rpc("my_role_locks");
    if (error || !data) return null;
    const locks = data as { server: Side | null; teams: Record<string, Side> };
    return (teamId ? locks.teams?.[teamId] : undefined) ?? locks.server ?? null;
  }

  private async isFree(): Promise<boolean> {
    return (check(await this.db.rpc("my_plan")) as { plan: string }).plan === "free";
  }

  /** Throws if the Free plan can't make this project. Call it before any other write that belongs to the same tool call. */
  async assertCanCreate(team: MyTeam | null, doc: WireDoc): Promise<void> {
    if (team || !(await this.isFree())) return;
    const problem = freeSizeProblem(NO_SIZE, doc);
    if (problem) throw new UserError(problem);
    const own = check(await this.db.from("projects").select("id").eq("user_id", await this.userId()).limit(FREE_PROJECTS)) as { id: string }[];
    if (own.length >= FREE_PROJECTS) throw new UserError(FREE_PROJECTS_MESSAGE);
  }

  /** The one way tools make a project: in a team, or in the personal workspace within the plan's limits. */
  async createProject(team: MyTeam | null, title: string, content: WireDoc): Promise<{ id: string; title: string; visibility: string }> {
    await this.assertCanCreate(team, content);
    return check(
      await this.db
        .from("projects")
        .insert(team ? { team_id: team.id, title, content } : { user_id: await this.userId(), title, content })
        .select("id, title, visibility")
        .single(),
    ) as { id: string; title: string; visibility: string };
  }

  async edit<T>(id: string, fn: (doc: WireDoc, cat: Catalog) => T | Promise<T>): Promise<{ result: T; doc: WireDoc; row: ProjectRow }> {
    for (let attempt = 0; attempt < 3; attempt++) {
      const row = await this.project(id);
      await this.assertEditable(row);
      const lock = await this.roleLock(row.team_id ?? null);
      const edited = structuredClone(row.content);
      const result = await fn(edited, await this.catalog());
      // A locked role edits only its side; the database would put the other side back, so say why here.
      if (lock && sideChanged(row.content, edited)[lock === "pid" ? "schematic" : "pid"]) {
        const [mine, other] = lock === "pid" ? ["P&ID", "the schematic"] : ["Schematics", "the P&ID"];
        throw new UserError(`Your role is locked to ${mine}, so you can't change ${other}. Ask an admin to change it.`);
      }
      // As in the app: bundle tags are the schematic side's, so a P&ID-locked edit leaves them as they are.
      const doc = lock === "pid" ? edited : withBundleTags(edited);
      // The plan is asked for only when the edit would break the Free cap, so ordinary edits cost no extra read.
      const tooBig = row.team_id ? null : freeSizeProblem(row.content, doc);
      if (tooBig && (await this.isFree())) throw new UserError(tooBig);
      const saved = check(
        await this.db.from("projects").update({ content: doc }).eq("id", id).eq("updated_at", row.updated_at).select("updated_at"),
      ) as { updated_at: string }[];
      if (saved.length) {
        // What we sent is what was stored, unless a role lock made the database put the other side
        // back (projects_role_lock): then the next call downloads the row again.
        const next = { ...row, content: doc, updated_at: saved[0].updated_at };
        if (lock) projectCopies.get(this.db)?.delete(id);
        else projectCopies.get(this.db)?.set(id, structuredClone(next));
        // User embed links are paused (src/lib/embed/links.ts), so edits don't refresh embeds. To bring it back, call
        // embedPublish.ts here again: scheduleEmbedPublish for stdio, publishEmbedNow through opts.defer when hosted.
        return { result, doc, row: next };
      }
    }
    throw new UserError("The project kept changing while saving (is it open and being edited in Ohmstead?). Try again.");
  }
}

// ---------------------------------------------------------------------------
// Endpoints: "TAG:PORT"
// ---------------------------------------------------------------------------
export function componentByTag(doc: WireDoc, tag: string): Component | undefined {
  const t = tag.trim().toLowerCase();
  return doc.components.find((c) => c.tag.toLowerCase() === t);
}

/** Split "TAG:PORT" using the longest tag in the project that matches (ports may contain ':'). */
export function parseEndpoint(doc: WireDoc, ref: string): { comp: Component; port: string } {
  const s = ref.trim();
  const matches = doc.components
    .filter((c) => s.toLowerCase().startsWith(`${c.tag.toLowerCase()}:`))
    .sort((a, b) => b.tag.length - a.tag.length);
  if (!matches.length) {
    const tag = s.split(":")[0];
    throw new UserError(
      `"${ref}": no component tagged "${tag}" in this project. Add it first with add_components (tags: ${doc.components.map((c) => c.tag).join(", ") || "none"}).`,
    );
  }
  const comp = matches[0];
  const port = s.slice(comp.tag.length + 1).trim();
  if (!port) throw new UserError(`"${ref}": missing terminal after the colon.`);
  return { comp, port };
}

/**
 * Normalize a terminal name to the Codex spelling; strips accept new terminals.
 * Strip ports resolve to their canonical address ("4", or "4A" on multi-level blocks).
 */
export function resolvePort(comp: Component, port: string, cat: Catalog, doc: WireDoc): { port: string; signalTypeId: string | null; newStripTerminal: boolean } {
  if (comp.splice) {
    if (port.trim() === SPLICE_PORT) return { port: SPLICE_PORT, signalTypeId: null, newStripTerminal: false };
    throw new UserError(`${comp.tag} is a splice; every wire on it lands on ${comp.tag}:${SPLICE_PORT}.`);
  }
  if (comp.strip) {
    const p = findStripPort(doc, cat, comp.strip, port);
    if (p) return { port: p.address, signalTypeId: null, newStripTerminal: false };
    const miss = missingLevel(doc, cat, comp.strip, port);
    if (miss)
      throw new UserError(
        `${comp.tag}:${miss.terminal.label} has no level ${miss.level}${miss.levels.length ? `; its block has levels ${miss.levels.join(", ")}` : " (single-level block)"}.`,
      );
    return { port, signalTypeId: null, newStripTerminal: true };
  }
  const part = comp.partId ? cat.parts.get(comp.partId) : undefined;
  if (!part) throw new UserError(`${comp.tag} has no Codex part linked; link one with update_components first.`);
  const p =
    part.part_ports.find((x) => x.port === port) ?? part.part_ports.find((x) => x.port.toLowerCase() === port.toLowerCase());
  if (!p) {
    throw new UserError(
      `${comp.tag} (${part.name}) has no terminal "${port}". Terminals: ${part.part_ports.map((x) => x.port).join(", ")}. ` +
        `If the part really has it, add it in the Codex with add_part_terminals.`,
    );
  }
  return { port: p.port, signalTypeId: p.signal_type_id, newStripTerminal: false };
}

/** A splice part by id or part number (Codex category splice). */
export function spliceRef(cat: Catalog, ref: string): Part {
  const r = ref.trim();
  const byId = cat.parts.get(r);
  const same = [...cat.parts.values()].filter((p) => p.serial_number.toLowerCase() === r.toLowerCase());
  const hit = byId ?? same.find(isSplicePart) ?? same[0];
  if (!hit) throw new UserError(`No splice part "${ref}" in the Codex. search_codex category splice lists them; save_part with category splice adds one.`);
  if (!isSplicePart(hit)) throw new UserError(`${hit.manufacturer} ${hit.serial_number} isn't a splice part (category splice).`);
  return hit;
}

/** add_splice: `count` new splices (SP1…) in a subsystem, optionally naming a splice part. Returns their tags. */
export function addSplices(doc: WireDoc, cat: Catalog, a: { groupId: string | null; part?: string; count: number }): { doc: WireDoc; tags: string[]; part: Part | null } {
  const part = a.part ? spliceRef(cat, a.part) : null;
  let d = doc;
  const tags: string[] = [];
  for (let i = 0; i < a.count; i++) {
    d = createSplice(d, a.groupId, part?.id ?? null);
    tags.push(d.components.at(-1)!.tag);
  }
  return { doc: d, tags, part };
}

// ---------------------------------------------------------------------------
// Rendering
// ---------------------------------------------------------------------------
export { endLabel, findIssues, signalLabel };

export const partLabel = (p: Part) => `${p.name} — ${p.manufacturer} ${p.serial_number}`;

export function renderPart(p: Part, cat: Catalog, uid?: string): string {
  const owner = p.team_id ? "team" : p.owner_id === null ? "built-in" : p.owner_id === uid ? "yours" : "community";
  const lines = [
    `### ${p.name}  [id ${p.id}]`,
    `${p.manufacturer} ${p.serial_number} · ${p.category} · ${p.is_public ? "public" : "private"} · ${owner}${p.forked_from ? ` · fork of ${p.forked_from}` : ""}`,
    p.description,
    `Terminals: ${p.part_ports.length ? p.part_ports.map((t) => `${t.port} (${t.type}, ${signalLabel(cat, t.signal_type_id)}${t.load_a != null ? `, load ${t.load_a} A` : ""}${t.rated_a != null ? `, rated ${t.rated_a} A` : ""}${t.charge_a != null ? `, charges ${t.charge_a} A` : ""}${t.fuse_a != null ? `, maker's fuse ${t.fuse_a} A` : ""}${t.through ? `, ${t.through_fused ? "fused from" : "joined to"} ${t.through}` : ""}${t.lead ? `, flying lead${[t.lead.color, t.lead.awg && `${t.lead.awg} AWG`, t.lead.mm2 != null && `${t.lead.mm2} mm²`, t.lead.length_m != null && `${t.lead.length_m} m`].filter(Boolean).map((x) => ` ${x}`).join("")}` : ""}${t.max_wires > 1 ? `, ${t.max_wires} wires` : ""}${t.level ? `, level ${t.level}` : ""}${t.side ? `, ${t.side}` : ""}${roleText(p, t)})`).join("; ") : "none"}`,
  ];
  // Function and roles (1.5 F): only printed when set, so today's parts read as before.
  const groups = p.part_port_groups ?? [];
  if (p.function || groups.length) {
    const fnLines = [];
    if (p.function) fnLines.push(`Function: ${p.function} (${FUNCTION_LABELS[p.function]})`);
    if (groups.length) fnLines.push(`Terminal groups: ${groups.map((g) => `${g.name} (${g.function})`).join("; ")}`);
    const rc = checkRoles(p);
    if (!rc.ok) fnLines.push(`Roles incomplete, so it draws as a plain block: ${rc.problems.join("; ")}`);
    lines.splice(3, 0, ...fnLines);
  }
  if (p.block) lines.push(p.category === "connector" ? renderConnectorBlock(p.block, cat) : renderBlock(p.block, cat));
  if (p.trip_ratings?.length) lines.splice(3, 0, `Allowed trip ratings (A): ${p.trip_ratings.join(", ")}`);
  if (p.slot_count > 0) lines.splice(3, 0, `Module slots: ${p.slot_count}`);
  const conns = connectorsOf(p);
  if (conns.length)
    lines.push(
      `Connectors: ${conns
        .map((c) => `${c.name} (${c.pins.length} pins${c.gender ? `, ${c.gender}` : ""}${c.coding ? `, ${c.coding}-coded` : ""})`)
        .join("; ")}. Pins are addressed CONNECTOR.PIN, e.g. ${conns[0].name}.${conns[0].pins[0]?.pin ?? "1"}.`,
    );
  return lines.join("\n");
}

/** ", role coil_a1", ", role ch_in 3, group DI": a terminal's 1.5 F fields, empty when it has none. */
function roleText(p: Part, t: Part["part_ports"][number]): string {
  const group = t.group_id ? p.part_port_groups?.find((g) => g.id === t.group_id)?.name : undefined;
  return `${t.role ? `, role ${t.role}${t.channel != null ? ` ${t.channel}` : ""} (${ROLE_LABELS[t.role]})` : ""}${group ? `, group ${group}` : ""}`;
}

/** Connector parts (G4): an accessory's type and range, or what a housing takes. */
function renderConnectorBlock(b: Block, cat: Catalog): string {
  const range = (r: [number, number] | undefined) => (r ? `${r[0]}–${r[1]} mm²` : "");
  const ref = (id: string) => {
    const a = cat.parts.get(id);
    return a ? `${a.manufacturer} ${a.serial_number} [${a.id}]${a.block?.wire_mm2 ? ` ${range(a.block.wire_mm2)}` : ""}` : `?${id}`;
  };
  if (b.kind === "accessory") return `Connector accessory: ${b.accessory ?? "?"}${b.wire_mm2 ? `, wire ${range(b.wire_mm2)}` : ""}`;
  const a = b.accessories ?? {};
  const facts = [
    a.contacts?.length && `contacts ${a.contacts.map(ref).join(", ")}`,
    a.seals?.length && `wire seals ${a.seals.map(ref).join(", ")}`,
    a.cavity_plug && `cavity plug ${ref(a.cavity_plug)}`,
    a.backshell && `backshell ${ref(a.backshell)}`,
    a.lock && `secondary lock ${ref(a.lock)}`,
    b.wire_mm2 && `own terminals take ${range(b.wire_mm2)}`,
  ].filter(Boolean);
  return `Connector housing: ${facts.length ? facts.join("; ") : "no contacts or accessories listed"}`;
}

function renderBlock(b: Block, cat: Catalog): string {
  const ref = (id: string | undefined) => {
    const a = id ? cat.parts.get(id) : undefined;
    return a ? `${a.manufacturer} ${a.serial_number}` : id ? `?${id}` : "";
  };
  if (b.kind === "accessory") return `Terminal block accessory: ${b.accessory ?? "?"}${b.poles ? `, ${b.poles}-pole` : ""}`;
  const facts = [
    b.kind,
    b.pitch_mm && `${b.pitch_mm} mm wide`,
    b.wire_mm2 && `${b.wire_mm2[0]}–${b.wire_mm2[1]} mm²`,
    b.max_conductors && b.max_conductors > 1 && `${b.max_conductors} wires per clamp`,
    b.rated_a && `${b.rated_a} A`,
    b.rated_v && `${b.rated_v} V`,
    b.jumper && `${b.jumper} jumpers`,
  ].filter(Boolean);
  const a = b.accessories ?? {};
  const acc = [
    a.end_plate && `end plate ${ref(a.end_plate)}`,
    a.end_stop && `end stop ${ref(a.end_stop)}`,
    a.marker && `marker ${ref(a.marker)}`,
    ...Object.entries(a.jumpers ?? {}).map(([n, id]) => `${n}-pole jumper ${ref(id)}`),
  ].filter(Boolean);
  return `Terminal block: ${facts.join(", ")}${acc.length ? `. Accessories: ${acc.join("; ")}` : ""}`;
}

/**
 * The project bill of materials as a Markdown table, one heading row per section (docs/tasks/bom-plan.md),
 * then what keeps it from being complete. "" for a project with nothing in it.
 */
export function renderBom(doc: WireDoc, cat: Catalog): string {
  const bom = projectBom(doc, cat);
  if (!bom.lines.length && !bom.missing.length) return "";
  const L: string[] = ["| Qty | Part | Role | Tags | Notes |", "|---|---|---|---|---|"];
  for (const s of BOM_SECTIONS) {
    const lines = bom.lines.filter((l) => l.section === s.value);
    if (!lines.length) continue;
    L.push(`| **${s.label}** | | | | |`);
    for (const l of lines) {
      const p = bomPartText(l, cat);
      const what = (l.partId ? `${p.manufacturer} ${p.number} (${p.name})` : p.number).trim();
      const cell = (v: string) => v.replace(/[\r\n]+/g, " ").replace(/\\/g, "\\\\").replace(/\|/g, "\\|");
      L.push(`| ${bomQtyText(doc, l)} | ${cell(what)} | ${cell(l.role ?? "—")} | ${cell(l.tags.join(", ") || "—")} | ${cell((l.notes ?? []).join("; ") || "—")} |`);
    }
  }
  if (bom.missing.length) L.push("", "Not complete:", ...bom.missing.map((m) => `- ${m}`));
  return L.join("\n");
}

export function renderProject(row: ProjectRow, cat: Catalog): string {
  const doc = row.content;
  const groupName = (id: string | null) => (id ? (doc.groups.find((g) => g.id === id)?.name ?? `?${id}`) : "—");
  const tb = doc.settings.titleBlock;
  const L: string[] = [];
  L.push(`# ${row.title}  [project ${row.id}]`);
  L.push(`Status ${row.status} · ${row.visibility} · updated ${row.updated_at} · flow ${doc.settings.flow}`);
  L.push(`Title block: drawing ${tb.drawingNo || "—"}, rev ${tb.rev || "—"}, customer ${tb.customer || "—"}, drawn by ${tb.drawnBy || "—"}`);
  const units = unitsOf(doc);
  // Gauge as shown in the grid; "(own)" marks a wire's or conductor's override.
  const gaugeCell = (c: Connection) => {
    const g = connectionGauge(doc, cat.signals, c);
    return g ? `${formatGauge(g, units)}${g.from === "wire" ? " (own)" : ""}` : "—";
  };
  // Amps as shown in the grid's Amps column, when the rollup knows them.
  const rollup = currentRollup(doc, cat);
  const ampsCell = (c: Connection) => {
    const a = rollup.wireAmps.get(c.id);
    return a != null ? `${formatAmps(a)} A` : "—";
  };
  // Length as shown in the grid's Len column: the wire's own, else its cable's.
  const lenUnit = lengthUnitOf(doc);
  const lenCell = (c: Connection) => {
    const m = lengthOf(doc, c);
    return m != null ? `${formatLength(m, lenUnit)} ${lenUnit}` : "—";
  };
  const pt = PROJECT_TYPES.find((t) => t.value === doc.settings.projectType);
  L.push(`Project type: ${pt ? `${pt.label} (${pt.value})` : "not set"} · fan-outs fix with ${defaultFixVia(doc) === "splice" ? "splices" : "terminal strips"}`);
  L.push(`Gauge units: ${units === "awg" ? "AWG" : units === "mm2" ? "mm²" : "AWG and mm²"}${doc.settings.gaugeOnLabels ? " · printed on wire labels" : ""}`);

  L.push(`\n## Subsystems (${doc.groups.length})`);
  for (const g of doc.groups) L.push(`- ${g.name} [${g.id}] · flow ${g.flow} · parent ${groupName(g.parentId)}${g.enclosure ? " · enclosure" : ""}`);

  const stripNotes: string[] = [];
  L.push(`\n## Components (${doc.components.length})`);
  L.push(`| Tag | Part | Subsystem | Terminals |`);
  L.push(`|---|---|---|---|`);
  for (const c of doc.components) {
    if (c.strip) {
      const s = c.strip;
      // Terminal "4" on a 2-level block reads "4[A=,B]": level A jumpered to the next terminal.
      const terms = s.terminals
        .map((t) => {
          const lv = levelsAt(doc, cat, s, t);
          if (lv.length === 1 && lv[0] === null) return `${t.label}${t.jumperNext ? "=" : ""}`;
          return `${t.label}[${lv.map((l) => `${l}${jumpered(t, l) ? "=" : ""}`).join(",")}]`;
        })
        .join(" ");
      const named = [...new Set(s.terminals.map((t) => blockOf(doc, cat, s, t).partId))].map((id) => {
        const p = cat.parts.get(id);
        return p ? `${p.manufacturer} ${p.serial_number}` : `?${id}`;
      });
      L.push(`| ${c.tag} | terminal strip (${s.term}, ${s.clampsPerSide} clamp/side; blocks ${named.join(", ")}) | ${groupName(c.groupId)} | ${terms || "none"} (= jumpered to next; [A,B] = levels, address as 4A) |`);
      const { lines, missing } = stripParts(doc, cat, s);
      stripNotes.push(
        `- ${c.tag}: ${lines
          .filter((l) => l.qty > 0)
          .map((l) => {
            const p = cat.parts.get(l.partId);
            return `${l.qty} × ${p ? `${p.manufacturer} ${p.serial_number}` : l.partId} (${ROLE_LABEL[l.role].toLowerCase()}${l.generic ? ", generic" : ""}${l.overridden ? ", set by hand" : ""})`;
          })
          .join("; ")}${missing.length ? `. Missing: ${missing.join("; ")}` : ""}`,
      );
      continue;
    }
    if (c.splice) {
      const sp = c.splice.partId ? cat.parts.get(c.splice.partId) : undefined;
      const r = sp?.block?.wire_mm2;
      const spec = sp ? `${partLabel(sp)} [${sp.id}]${r ? `, ${r[0]}–${r[1]} mm²` : ""}${sp.block?.max_conductors ? `, up to ${sp.block.max_conductors} wires` : ""}` : "generic";
      const n = doc.connections.filter((w) => w.from.componentId === c.id || w.to.componentId === c.id).length;
      L.push(`| ${c.tag} | splice (${spec}) | ${groupName(c.groupId)} | ${SPLICE_PORT} (${n} wire${n === 1 ? "" : "s"}; address as ${c.tag}:${SPLICE_PORT}) |`);
      continue;
    }
    const p = c.partId ? cat.parts.get(c.partId) : undefined;
    const m = mountOf(doc, cat, c.id);
    const rack = isPlcPart(p) ? ` · rack, ${p.slot_count} slots` : m ? ` · in ${m.plc.tag} slot ${m.slot}` : "";
    const circuits = Object.entries(c.tripByPort ?? {}).map(([port, a]) => `${port} ${a} A`).join(", ");
    const trip = (c.tripA != null ? ` · trips at ${c.tripA} A` : "") + (circuits ? ` · fuses ${circuits}` : "");
    L.push(`| ${c.tag} | ${p ? `${partLabel(p)} [${p.id}]` : "NO PART"}${trip}${rack} | ${groupName(c.groupId)} | ${p?.part_ports.map((x) => x.port).join(", ") ?? ""} |`);
  }

  if (doc.pid?.items.length) {
    const pid = doc.pid;
    const printed = (id: string) => {
      const item = pid.items.find((i) => i.id === id);
      return item ? pidTagOf(doc, item) || id : `?${id}`;
    };
    L.push(`\n## P&ID (${pid.items.length} items, ${pid.lines.length} lines)`);
    if (pid.pages.length) L.push(`Sheets: ${pid.pages.map((p) => `${p.name} [${p.id}] at ${p.x},${p.y}`).join("; ")}`);
    L.push(`| Tag | Symbol | Component |`);
    L.push(`|---|---|---|`);
    for (const i of pid.items) {
      const comp = i.componentId ? (doc.components.find((c) => c.id === i.componentId)?.tag ?? `?${i.componentId}`) : "—";
      L.push(`| ${pidTagOf(doc, i) || "(no tag)"} [${i.id}] | ${i.symbol} (${pidSymbol(i.symbol).label})${i.location ? `, ${i.location}` : ""} | ${comp} |`);
    }
    if (pid.lines.length) {
      const end = (e: { itemId: string; port?: string }) => `${printed(e.itemId)}${e.port ? `:${e.port}` : ""}`;
      L.push(`\n| Line | Kind | From | To | Label |`);
      L.push(`|---|---|---|---|---|`);
      for (const l of pid.lines) L.push(`| ${l.id} | ${l.kind} | ${end(l.from)} | ${end(l.to)} | ${l.label ?? "—"} |`);
    }
  }

  if (stripNotes.length) {
    L.push(`\n## Strip parts (blocks + accessories)`);
    L.push(...stripNotes);
    if (doc.settings.stripReport === false) L.push("Strip report pages are off in the PDF (update_project strip_report).");
  if (doc.settings.pidSheets === false && doc.pid?.items.length) L.push("P&ID sheets are off in the PDF (update_project pid_sheets).");
  }

  if (doc.cables.length) {
    L.push(`\n## Cables (${doc.cables.length})`);
    for (const w of doc.cables) {
      const a = placedConnector(doc, cat, w.from);
      const b = placedConnector(doc, cat, w.to);
      const side = (c: typeof a, e: typeof w.from) =>
        `${tagOf(doc, e.componentId)}:${e.connector}${c ? ` (${[c.gender, c.coding && `${c.coding}-coded`, `${c.pins.length} pins`].filter(Boolean).join(", ")})` : " (missing)"}`;
      const landing = (c: Connection, e: "from" | "to") => endLabel(doc, c[e]);
      L.push(`### ${w.tag}  [cable ${w.id}] ${w.terminals ? "terminal-end cable (no connectors)" : `${side(a, w.from)} → ${side(b, w.to)}`}${w.spec ? ` · ${w.spec}` : ""}${w.awg || w.mm2 ? ` · gauge ${formatGauge(w, units)}` : ""}${w.length != null ? ` · ${formatLength(w.length, lenUnit)} ${lenUnit}` : ""}${w.od_mm != null ? ` · OD ${w.od_mm} mm` : ""}${w.glandId ? ` · via gland ${tagOf(doc, w.glandId)}` : ""}`);
      L.push(`| From pin | To pin | Signal | Gauge | Color | Id |`);
      L.push(`|---|---|---|---|---|---|`);
      const pin = (c: typeof a, port: string) => c?.pins.find((p) => p.port === port)?.pin ?? port;
      for (const c of conductorsOf(doc, w.id)) L.push(`| ${w.terminals ? landing(c, "from") : pin(a, c.from.port)} | ${w.terminals ? landing(c, "to") : pin(b, c.to.port)} | ${signalLabel(cat, c.signalTypeId)} | ${gaugeCell(c)} | ${c.color ?? "—"} | ${c.id} |`);
    }
  }

  const walls = enclosureLines(doc, cat);
  if (walls.length) {
    L.push(`\n## Enclosures — crossings must pass a feed-through or a gland on the wall`);
    L.push(...walls);
  }

  if (doc.mates?.length) {
    L.push(`\n## Mates (${doc.mates.length}) — mated pins are one conductor; get_pinouts gives each pair's pinout table`);
    L.push(`| Mate | Ends | Pins | Id |`);
    L.push(`|---|---|---|---|`);
    for (const m of doc.mates) {
      const a = placedConnector(doc, cat, m.a);
      const b = placedConnector(doc, cat, m.b);
      const side = (c: typeof a) => (c ? [c.gender, c.coding && `${c.coding}-coded`, `${c.pins.length} pins`].filter(Boolean).join(", ") : "missing");
      const pins = a && b ? matePins(a, b, m.pins).map(([p, q]) => (p.pin === q.pin ? p.pin : `${p.pin}→${q.pin}`)).join(" ") : "—";
      L.push(`| ${mateLabel(doc, cat, m)} | ${side(a)} ⇄ ${side(b)} | ${m.pins ? "mapped: " : "1:1: "}${pins} | ${m.id} |`);
    }
  }

  if (doc.leadEnds?.length) {
    const unit = lengthUnitOf(doc);
    L.push(`\n## On leads (${doc.leadEnds.length}) — housings crimped onto devices' flying leads; each lead is one conductor with its cavity, not a wire`);
    L.push(`| Housing | Device | Lead → cavity | Length (${unit}) |`);
    L.push(`|---|---|---|---|`);
    for (const e of doc.leadEnds) {
      const pins = leadPins(doc, cat, e);
      const factory = pins.map((p) => p.lead.lead?.length_m).find((m) => m != null);
      const len = e.trim != null ? `${formatLength(e.trim, unit)} trimmed` : factory != null ? `${formatLength(factory, unit)} factory` : "—";
      const tag = doc.components.find((c) => c.id === e.device)?.tag ?? "?";
      L.push(`| ${leadEndLabel(doc, cat, e).replace(/ on .* leads$/, "")} | ${tag} | ${pins.map(({ lead, cavity }) => `${lead.port}${lead.lead?.color && lead.lead.color !== lead.port ? ` (${lead.lead.color})` : ""}→${cavity.pin}`).join(" ") || "—"}${e.pins ? " (mapped)" : ""} | ${len} |`);
    }
  }

  // Contacts (1.5 G4): per pin of each in-line connector whose housing lists accessories, and the parts they add up to.
  const withContacts = doc.components.filter((c) => {
    const h = housingOf(cat, c);
    return !!h && (hasContactData(h) || !!c.contactByPort);
  });
  if (withContacts.length) {
    L.push(`\n## Connector contacts (${withContacts.length} connector${withContacts.length === 1 ? "" : "s"}) — picked by wire gauge; update_components contact_by_pin overrides`);
    const sn = (p: Part | null) => (p ? p.serial_number : "—");
    for (const c of withContacts) {
      const pins = pinContacts(doc, cat, c).map((p) => {
        if (p.empty) return `${p.pin.port}: ${p.contact ? `${sn(p.contact)} (set by hand, no wire)` : p.plug ? `plug ${sn(p.plug)}` : "empty"}`;
        const g = p.mm2 != null ? `${Number(p.mm2.toFixed(2))} mm²` : "no gauge";
        const how = p.fit === "no_fit" ? "NO FITTING CONTACT" : p.fit === "bad_override" ? `${sn(p.contact)} (set by hand, DOESN'T FIT)` : `${sn(p.contact)}${p.overridden ? " (set by hand)" : p.fit === "no_gauge" ? " (first listed, wire has no gauge)" : ""}`;
        return `${p.pin.port}: ${g} → ${p.contact || p.fit !== "ok" ? how : "own terminal"}${p.seal ? `, seal ${sn(p.seal)}` : p.sealFit === "no_fit" ? ", NO FITTING SEAL" : ""}`;
      });
      const parts = connectorParts(doc, cat, c).map((l) => `${l.qty} × ${cat.parts.get(l.partId)?.serial_number ?? l.partId} (${CONNECTOR_ROLE_LABEL[l.role].toLowerCase()})`);
      L.push(`- ${c.tag}: ${pins.join("; ")}. Parts: ${parts.join(", ")}`);
    }
  }

  // Harnesses: made by the user; they print, and their conductors derate together.
  const harnesses = [...(doc.wireHarnesses ?? [])].sort((x, y) => x.tag.localeCompare(y.tag, undefined, { numeric: true }));
  const inHarness = harnessIndex(doc);
  if (harnesses.length) {
    L.push(`\n## Harnesses (${harnesses.length})`);
    L.push(`| Tag | Name | Part no. | Ends | Wires | Cables | Drawn |`);
    L.push(`|---|---|---|---|---|---|---|`);
    for (const b of harnesses) {
      const sides = harnessSides(doc, b);
      const views = Object.entries(b.views ?? {}).map(([k, v]) => `${k === "root" ? "top level" : groupName(k)}: ${v}`);
      const cableTags = b.cables.map((id) => doc.cables.find((w) => w.id === id)?.tag ?? "?").join(", ") || "—";
      L.push(`| ${b.tag} | ${b.name ?? "—"} | ${b.partNumber ?? "—"} | ${sides.wires.length ? `${sides.aName} ↔ ${sides.bName}` : "—"} | ${b.wires.length} | ${cableTags} | ${harnessShown(b, null) ? "trunk" : "separate wires"}${views.length ? ` (${views.join(", ")})` : ""} |`);
    }
    // Segments (L1), for harnesses with a saved layout or any length.
    const laid = harnesses.filter((b) => b.segments?.length || b.lengths?.length || b.service);
    if (laid.length) {
      L.push(`\nSegments (update_harness segments / lengths / service; wires with no own length take the path between their ends):`);
      for (const b of laid) L.push(`- ${b.tag}: ${segmentSummary(doc, b)}`);
    }
  }

  // Bundles: automatic; they print only between collapsed subsystems, untagged.
  const bundles = bundlesOf(doc);
  if (bundles.length) {
    L.push(`\n## Bundles (${bundles.length}, automatic at ${minWiresOf(doc)}+ wires; print only between collapsed subsystems)`);
    // Once after the harness/bundle flip, until the user dismisses the app's notice.
    const flip = doc.settings.flipNotice ?? [];
    if (flip.length) L.push(`Note: before 2026-11-16 these were automatic harnesses (${flip.map((r) => `${r.from} → ${r.to}`).join(", ")}). Bundles don't print; update_harness from_bundle makes one a harness again.`);
    L.push(`| Tag | Name | Ends | Wires | Signals | Drawn | Key |`);
    L.push(`|---|---|---|---|---|---|---|`);
    for (const h of bundles) {
      const signals = [...new Set(h.wires.map((c) => signalLabel(cat, c.signalTypeId)))].join(", ");
      const views = Object.entries(h.override?.views ?? {}).map(([k, v]) => `${k === "root" ? "top level" : groupName(k)}: ${v}`);
      L.push(`| ${h.tag} | ${h.name ?? "—"} | ${h.aName} ↔ ${h.bName} | ${h.wires.length} | ${signals} | ${bundleShown(h, null) ? "trunk" : "separate wires"}${views.length ? ` (${views.join(", ")})` : ""} | ${h.key} |`);
    }
  }
  const bundleOf = trunkOfWire(bundles);

  const loose = doc.connections.filter((c) => !c.cableId);
  L.push(`\n## Wires / grid rows (${loose.length})${doc.cables.length ? " — cable conductors are listed under Cables" : ""}`);
  L.push(`| # | From | To | Signal | Gauge | Amps | Len (${lenUnit}) | Harness | Bundle | Note | Id |`);
  L.push(`|---|---|---|---|---|---|---|---|---|---|---|`);
  loose.forEach((c, i) => {
    const draw = (c.display ? ` [draw ${c.display}]` : "") + (c.glandId ? ` [via gland ${tagOf(doc, c.glandId)}]` : "");
    L.push(
      `| ${i + 1} | ${endLabel(doc, c.from)} | ${endLabel(doc, c.to)} | ${signalLabel(cat, c.signalTypeId)} | ${gaugeCell(c)} | ${ampsCell(c)} | ${lenCell(c)} | ${inHarness.wire.get(c.id)?.tag ?? "—"} | ${bundleOf.get(c.id)?.tag ?? "—"} | ${(c.note ?? "") + draw} | ${c.id} |`,
    );
  });

  const bom = renderBom(doc, cat);
  if (bom) L.push(`\n## Bill of materials — get_bom for CSV`, bom);
  if (bom && doc.settings.bomReport === false) L.push("BOM pages are off in the PDF (update_project bom_report).");

  const issues = findIssues(doc, cat);
  L.push(`\n## Issues (${issues.length})`);
  for (const i of issues) L.push(`- ${i}`);
  return L.join("\n");
}
