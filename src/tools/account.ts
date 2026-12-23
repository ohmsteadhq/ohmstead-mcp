// MCP tools. Account: whoami.
// Registered by registerTools in ../tools.ts. Moved out of tools.ts unchanged.

import { check, FREE_MCP_LIMITS, roleLabel } from "../ohmstead.js";
import { UPGRADE_URL, type ToolKit } from "./helpers.js";

const FREE_LIMITS = `3 projects, each up to ${FREE_MCP_LIMITS.components} components and ${FREE_MCP_LIMITS.wires} wires`;

export function registerAccountTools({ tool, run, ro }: ToolKit) {
  // -------------------------------------------------------------------------
  // Account
  // -------------------------------------------------------------------------
  tool(
    "whoami",
    { title: "Who am I", description: "The signed-in Ohmstead user, plan, and the teams and classes they're in (with their role).", inputSchema: {}, annotations: ro },
    run(async (wc) => {
      const uid = await wc.userId();
      const p = check(await wc.db.from("profiles").select("email, display_name").eq("id", uid).single()) as { email: string; display_name: string | null };
      const { plan, free_pro, free_pro_until } = check(await wc.db.rpc("my_plan")) as { plan: "free" | "student" | "pro"; free_pro?: "trial" | "promo" | null; free_pro_until?: string | null };
      const lines = [`${p.display_name ?? p.email} <${p.email}> · ${{ free: "Free", student: "Student", pro: "Pro" }[plan]} plan · user ${uid}`];
      // Pro for free: the new-account trial or a promo window. Free again when it ends.
      if (free_pro && free_pro_until)
        lines.push(`${free_pro === "trial" ? "Free Pro trial" : "Pro is free for everyone"} until ${free_pro_until.slice(0, 10)}: no limits here. After that the Free plan's limits apply (${FREE_LIMITS}). Keep Pro: ${UPGRADE_URL}`);
      const teams = await wc.teams();
      if (plan === "free") lines.push(`Free plan: every tool works, with ${FREE_LIMITS}. Team projects have no size cap. Upgrade for no limits: ${UPGRADE_URL}`);
      if (teams.length) {
        lines.push("", "Teams (pass the name or id as `team` to list_projects, create_project, save_part):");
        for (const t of teams) {
          const state = t.archived_at ? "archived" : !t.active ? (t.kind === "class" ? "not verified yet" : "no active plan") : !t.writable ? "past term end, read-only" : "active";
          lines.push(`- ${t.name} [${t.id}] · ${t.kind} · ${roleLabel(t.kind, t.role)} · ${state}${t.term_ends_at ? ` · term ends ${t.term_ends_at.slice(0, 10)}` : ""}`);
        }
      }
      return lines.join("\n");
    }),
  );
}
