// ohmstead-mcp — stdio MCP server for Claude Code / Claude Desktop.
//   ohmstead-mcp login    sign in (once per Supabase project): an emailed code, or email + password on a
//                         company server in password mode, then an authenticator code if the account has one
//       --desktop                    use the same server as the installed Ohmstead app
//       --server <url> --key <anon>  use a company / on-prem server
//       --reset                      forget the saved server (back to env / .env.local)
//   ohmstead-mcp logout   forget the saved session
//   ohmstead-mcp whoami   show who is signed in
//   ohmstead-mcp          serve MCP over stdio (what MCP clients run)

import { createInterface } from "node:readline/promises";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import type { SupabaseClient } from "@supabase/supabase-js";
import { clearSession, makeClient, sessionFile, signedInClient } from "./auth.js";
import { desktopBackend, forgetBackend, loadConfig, saveBackend } from "./config.js";
import { INSTRUCTIONS, registerTools } from "./tools.js";
import { VERSION } from "./version.js";

const arg = (name: string) => {
  const i = process.argv.indexOf(name);
  return i > 0 ? process.argv[i + 1] : undefined;
};

/** `login --desktop | --server <url> --key <anon> | --reset` saves the choice before signing in. */
function chooseBackend() {
  const has = (f: string) => process.argv.includes(f);
  if (has("--reset")) forgetBackend();
  if (has("--desktop")) {
    const b = desktopBackend();
    if (!b) throw new Error("Couldn't find the Ohmstead app's server settings. Install and open the app once, or use --server <url> --key <anon key>.");
    saveBackend(b);
  } else if (has("--server")) {
    const url = arg("--server");
    const anonKey = arg("--key");
    if (!url || !/^https?:\/\//.test(url) || !anonKey) throw new Error("Usage: ohmstead-mcp login --server https://… --key <anon key>");
    saveBackend({ url, anonKey });
  }
}

/**
 * Prompts for the login. On a terminal: plain questions, and passwords without echo. With piped input
 * (scripts, tests) lines are read in order, since readline drops lines that arrive before a question.
 */
function prompter() {
  const stdin = process.stdin;
  if (stdin.isTTY) {
    const ask = async (q: string) => {
      const rl = createInterface({ input: stdin, output: process.stdout });
      const v = await rl.question(q);
      rl.close();
      return v;
    };
    const hidden = (q: string) =>
      new Promise<string>((resolve, reject) => {
        process.stdout.write(q);
        stdin.setRawMode(true);
        stdin.resume();
        stdin.setEncoding("utf8");
        let v = "";
        const onData = (ch: string) => {
          for (const c of ch) {
            if (c === "\r" || c === "\n") {
              stdin.off("data", onData);
              stdin.setRawMode(false);
              stdin.pause();
              process.stdout.write("\n");
              return resolve(v);
            }
            if (c === "\u0003") {
              stdin.setRawMode(false);
              return reject(new Error("Cancelled."));
            }
            if (c === "\u007f" || c === "\b") v = v.slice(0, -1);
            else v += c;
          }
        };
        stdin.on("data", onData);
      });
    return { ask, hidden, close: () => {} };
  }
  const rl = createInterface({ input: stdin });
  const lines = rl[Symbol.asyncIterator]();
  const ask = async (q: string) => {
    process.stdout.write(q);
    const { value, done } = await lines.next();
    process.stdout.write("\n");
    return done ? "" : String(value);
  };
  return { ask, hidden: ask, close: () => rl.close() };
}

async function login() {
  chooseBackend();
  const cfg = loadConfig();
  if (cfg.source === "env" && process.argv.some((a) => ["--desktop", "--server"].includes(a))) {
    console.log("Note: OHMSTEAD_SUPABASE_URL is set, so it wins over the saved server.");
  }
  const sb = makeClient(cfg);
  // A company server says how it signs people in (ROADMAP 3D); older servers and Cloud use the emailed code.
  const { data: auth } = await sb.rpc("server_auth_config");
  const mode = (auth as { mode?: string } | null)?.mode === "password" ? "password" : "email-code";

  const io = prompter();
  console.log(`Ohmstead at ${cfg.url}`);
  const email = (await io.ask("Email: ")).trim();

  if (mode === "password") {
    const password = await io.hidden("Password: ");
    const { error } = await sb.auth.signInWithPassword({ email, password });
    if (error) throw new Error(/banned/i.test(error.message) ? "This account is disabled. Ask your server admin." : "That email and password don't match an account on this server.");
  } else {
    const { error } = await sb.auth.signInWithOtp({ email, options: { shouldCreateUser: false } });
    if (error) {
      io.close();
      throw new Error(/signups? not allowed|not found/i.test(error.message) ? "That email doesn't have a Ohmstead account." : error.message);
    }
    const local = /127\.0\.0\.1|localhost/.test(cfg.url);
    console.log(`Sent a sign-in code to ${email}.${local ? " (Local Supabase: open http://127.0.0.1:54324 to read it.)" : ""}`);
    const code = (await io.ask("Code (or paste the sign-in link): ")).trim();
    // Projects whose email template has no {{ .Token }} send a magic link instead; its `token` is the token hash.
    const link = /^https?:\/\//.test(code) ? new URL(code).searchParams : null;
    const res = link?.get("token")
      ? await sb.auth.verifyOtp({ token_hash: link.get("token")!, type: link.get("type") === "signup" ? "signup" : "magiclink" })
      : await sb.auth.verifyOtp({ email, token: code, type: "email" });
    if (res.error) throw new Error("That code is wrong or expired. Run login again for a new one.");
  }

  // An authenticator on the account: the session isn't complete (aal2) without its code.
  const { data: aal } = await sb.auth.mfa.getAuthenticatorAssuranceLevel();
  if (aal?.nextLevel === "aal2" && aal.currentLevel !== "aal2") {
    const { data: factors } = await sb.auth.mfa.listFactors();
    const factor = factors?.totp.find((f: { status: string }) => f.status === "verified");
    if (!factor) throw new Error("This account needs a second factor the MCP can't use. Sign in to the Ohmstead app first.");
    const totp = (await io.ask("Authenticator code: ")).trim();
    const { error } = await sb.auth.mfa.challengeAndVerify({ factorId: factor.id, code: totp });
    if (error) {
      await sb.auth.signOut();
      throw new Error("That authenticator code didn't match. Run login again.");
    }
  }

  io.close();
  // Steps only the app can finish. The database enforces the authenticator and the seat either way.
  const { data: state } = await sb.rpc("my_sign_in_state");
  const st = state as { must_change_password?: boolean; require_totp?: boolean; has_totp?: boolean; license?: string; seat?: string | null } | null;
  const { data: me } = await sb.auth.getUser();
  console.log(`Signed in as ${me.user?.email}. Session saved to ${sessionFile(cfg)}`);
  if (st?.must_change_password) console.log("Your password is temporary. Open the Ohmstead app and choose a new one.");
  if (st?.require_totp && !st.has_totp) console.log("This server requires an authenticator. Set one up in the Ohmstead app; until then the MCP reads nothing.");
  if (st && st.license !== "none" && !st.seat) console.log("You don't have a seat on this server's license yet, so the MCP can't open projects. Ask your server admin.");
  if (st?.seat === "viewer") console.log("You have a viewer seat: the MCP can read projects but not change them.");
}

async function whoami() {
  const cfg = loadConfig();
  const sb = await signedInClient(cfg);
  const { data } = await sb.auth.getUser();
  console.log(`${data.user?.email} @ ${cfg.url} (config: ${cfg.source})`);
}

async function serve() {
  const server = new McpServer({ name: "ohmstead", version: VERSION }, { instructions: INSTRUCTIONS });
  // Sign-in and config are checked per call so the server still starts and lists its tools (and each call
  // says how to log in) when signed out or with no backend configured, e.g. a directory's inspector.
  // Waits for the plan so a Free user's first tool list is already read-only.
  // One client for the life of the server: a client per call meant a getUser round trip per call, a catalog
  // cache that never hit, and one auto-refresh timer per client all spending the same refresh token (429s).
  // Dropped when it fails, so signing in again (or switching backend) is picked up on the next call.
  let client: Promise<SupabaseClient> | null = null;
  const getClient = () => {
    const c = (client ??= signedInClient(loadConfig()));
    c.catch(() => {
      if (client === c) client = null;
    });
    return c;
  };
  await registerTools(server, { getClient });
  await server.connect(new StdioServerTransport());
}

const cmd = process.argv[2];
const main = cmd === "login" ? login : cmd === "logout" ? async () => (clearSession(loadConfig()), console.log("Signed out.")) : cmd === "whoami" ? whoami : serve;

main()
  .then(() => {
    // supabase-js keeps a refresh timer alive; CLI commands should exit.
    if (cmd) process.exit(0);
  })
  .catch((e) => {
    console.error(e instanceof Error ? e.message : e);
    process.exit(1);
  });
