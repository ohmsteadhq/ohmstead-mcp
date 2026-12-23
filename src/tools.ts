// MCP tools. Transport-agnostic: stdio passes a client signed in from
// ~/.ohmstead; a future HTTP transport passes a per-request client.
// Policy: read + edit, no deleting projects or Codex parts.

import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { SupabaseClient } from "@supabase/supabase-js";
import {
  FREE_MCP_LIMITS,
  UserError,
  Ohmstead,
  type RunOptions,
} from "./ohmstead.js";
import type { ToolKit } from "./tools/helpers.js";
import { registerAccountTools } from "./tools/account.js";
import { registerProjectTools } from "./tools/projects.js";
import { registerComponentTools } from "./tools/components.js";
import { registerLayoutTools } from "./tools/layout.js";
import { registerStripTools } from "./tools/strips.js";
import { registerWireTools } from "./tools/wires.js";
import { registerCableTools } from "./tools/cables.js";
import { registerPidTools } from "./tools/pid.js";
import { registerCheckTools } from "./tools/checks.js";
import { registerReviewTools } from "./tools/reviews.js";
import { registerCodexTools } from "./tools/codex.js";
import { registerImportTools } from "./tools/import.js";
export { contactOverrides } from "./tools/components.js";

export const INSTRUCTIONS = `Ohmstead is electrical CAD software for wiring schematics: the project is data (parts and wire rows) and the drawing is generated from it.

Model:
- A project has components (device instances with a unique tag like PLC_MAIN, PSU1, K1), each linked to a Codex part.
- The Codex is the shared parts library. A part has a name, manufacturer, part number, category, description and terminals (each with a terminal type, a default signal type, and optional load_a / rated_a current in A; protective parts also list their allowed trip ratings). Parts are only created in the Codex (save_part), never invented inside a project. Signal types too (save_signal_type); check list_signal_types first. Search before creating; built-in and community parts can be forked.
- Wires are grid rows: "FROM_TAG:TERMINAL" → "TO_TAG:TERMINAL" with a signal type (e.g. 24VDC (+), 0VDC (-), Protective Earth). If no signal is given, the From terminal's Codex default is used.
- A device terminal takes one wire unless its Codex terminal allows more (max_wires), the user allowed it, or all wires are comms (daisy-chain). Extra wires are a "fan-out": route them through a terminal strip (TB1, TB2…) with fix_fanouts. Strips are project-level, not Codex parts; their terminals are created on demand.
- Splices (SP1, SP2…) are project-level joints like strips: one conductor, every wire lands on "SP1:1", any number of wires. fix_fanouts via "splice" routes fan-outs through splices instead of strips (the default in a project of type vehicle; update_project project_type); add_splice adds one by hand. A splice can name a Codex part of category splice (butt splice, solder sleeve; save_part with block kind other, wire_mm2 and max_conductors): validate_project flags wires outside its range and more wires than it takes.
- Terminal blocks: Codex parts with category terminal can carry block data (kind, width, wire range, ratings, jumper style, accessory parts) and per-terminal level (A/B/C) and side (in/out). End plates, end stops, jumper bars and markers are accessory parts (block.kind accessory, no terminals). On a strip, each terminal is a block (strip default, project default or a generic block); multi-level blocks are addressed with a level letter: TB1:4A, TB1:4B. Set the project's default block and PE block with update_project (default_block, default_pe_block); fix_fanouts and add_terminal_strip use them. Change blocks on existing terminals with set_strip_blocks. A block's wire range is enforced: validate_project flags wires whose gauge is too big or small for the clamp they land on, and packing leaves such nets where they are. Packing can append spare terminals: update_project spare_terminal_pct sets how many, as a % of each strip's used terminals.
- Subsystems group components and can nest; each has a signal flow (LR or TB). update_subsystem renames one, moves it under another parent or changes its flow; remove_subsystem deletes it and moves its contents up a level. split_subsystem moves some of its members into a new subsystem beside it (for a collapsed block too big for a sheet); wires stay. update_components moves components between subsystems; remove_components deletes them with their wires.
- Connectors: a Codex part's terminals can be grouped into named connectors (X1, X2…), each pin with its own type and default signal, plus gender (male/female) and keying (e.g. M12 A). A pin is addressed "TAG:X1.3" in wires. Give terminals a connector in save_part / add_part_terminals.
- Harnesses (H1, H2…): assemblies you make and someone builds: a tag, a name, a part number and the loose wires and cables built into them (update_harness, or the harness field of add_connections / update_connection / add_cable / update_cable: a tag or name, where unknown text makes a new harness). A harness prints as a tagged trunk with a drawing sheet, a breakout table and a BOM line, and its current-carrying conductors, cables' included, count together to derate ampacity. update_harness from_bundle makes one from a bundle's wires. A harness's physical layout is named segments (L1, L2…) between its ends and branch points (BP1…), each with a routed length or one of the harness's named lengths, plus a service allowance per wire end (update_harness segments / lengths / service): a wire with no own length takes the path between its two ends, which the voltage-drop check, breakout table and segment sheet use. get_project lists them.
- Bundles (B1, B2…): worked out automatically. All loose wires between the same two subsystems, or a subsystem and a terminal strip, draw as one trunk line on screen once there are enough of them (update_project bundle_min, default 3). In the PDF they print only between two collapsed subsystems, as one untagged line; pin to pin their wires print separately. They don't derate. get_project lists them; update_bundle sets screen overrides or makes one a cable. A wire set to draw as a reference stays one, and a wire in a harness leaves its bundle.
- Cables (W1, W2…) join two connectors pin for pin (add_cable). Pins map 1:1 by default (same pin names, else pin order); each conductor is its own row with a signal and an optional conductor color (BN, WH, BU…). Edit with update_cable. Validation flags mated ends with the same gender or different keying. Loose wires may still land on single pins.
- In-line connectors: a Codex part in category connector is one housing (all its terminals in one connector, with gender and keying). Placed in a project it hangs free, anywhere (tagged X10, X11…, or J1 / P1 by gender with update_project connector_tags jp), and its pins are addressed by pin alone: "X10:3". mate_connectors plugs two connectors together ("X10" ↔ "X11", or "X10" ↔ "PLC1:X1"); mated pin N is one conductor with pin N (or a pin map), so nets, current, voltage drop and signal checks pass through. A mate isn't a wire: each pin still takes its own. Cables can end on an in-line connector. A mated connector is a harness end, so a run through a mate is two harnesses. Validation flags mates with the same gender, different keying or different pin counts, and in-line connectors with wiring but no mate. unmate_connectors undoes one; get_project lists mates. get_pinouts gives the pinout tables (each mate side by side, feed-throughs, wired unmated connectors) with signal, wire, color, gauge, contact, seal and far end per cavity; the PDF prints the same (update_project pinout_report).
- Flying leads: a Codex terminal can be a flying lead the maker fits (save_part terminal lead: colour, AWG or mm², factory length in metres), like a sensor's BN/BU/BK pigtail. mate_connectors on_leads puts an in-line housing on a device's leads (Codex order, or a lead → cavity map, plus an optional trim in the project's length unit); each lead is one conductor with its cavity and is not a wire, so nets, current and contacts pass through it and its length adds to voltage drop. A housing wired pin for pin to that device (the old way) converts: the wires go. Mate the housing with the harness plug as usual (b in the same call). unmate_connectors from_leads takes it off; get_project lists lead ends; get_pinouts shows each lead in its cavity.
- Contacts: a connector housing lists the accessory parts it takes (save_part block kind other, accessories: contacts, seals, cavity_plug, backshell, lock); each is a Codex part of category connector, block kind accessory, no terminals, and contacts and seals carry a wire range (wire_mm2). Field-wireable housings with their own clamps give block.wire_mm2 instead. Per pin, the tightest contact (and seal) that fits the wire's gauge is picked; update_components contact_by_pin sets one by hand. Empty cavities get the cavity plug; backshell and lock count once per connector. validate_project flags a wire no contact fits; get_project lists the picked contacts and the parts per connector.
- Enclosures (bulkheads): update_subsystem enclosure true marks a subsystem as an enclosure (a cabinet, a box). Every wire or cable crossing its frame must pass its wall: land on a feed-through (a Codex connector part with passthrough and two connectors, inside and outside, e.g. IN and OUT; pins are "X20:IN.3" / "X20:OUT.3", inside pin N is outside pin N, so nets, current and checks pass through like a mate) or go through a cable gland (a Codex part of category gland, no terminals, block {kind accessory, accessory gland, cable_od_mm [min, max]}). Feed-throughs and glands sit on the wall when placed directly in the enclosure subsystem; glands are tagged GL1…. assign_gland puts a cable (one cable per gland) or loose wires (they may share one) through a gland; set the cable's outer diameter with update_cable od_mm. validate_project flags each crossing with neither, a cable OD outside its gland's range, and a gland that isn't on a wall or isn't crossed. Projects with no enclosure are not checked. get_project lists enclosures and their crossings.
- PLC racks: a PLC part (category plc) can have module slots (slot_count). I/O modules are separate Codex parts (category io). In a project, put a module in a PLC slot with update_components (plc + slot).
- Sizing: projects pick a sizing standard (NEC by default, NFPA 79, ABYC E-11 DC for vehicles, vans and boats, or Low-voltage electronics for dev boards, breakouts and header pins), an ampacity column and an ambient temperature (update_project sizing_standard / sizing_column / ambient_c, default 40 °C); validate_project reports wires too small for their current, minimum sizes and fuse ratings with suggested values, from tables labelled "unverified tables" until the owner checks them. Ampacity is derated for bundling: the conductors of a cable count together, and so do all the conductors of a bundle. Voltage drop (set lengths on wires and cables in the project's length unit, volts and phases on signal types, and the drop limits with update_project) is checked along each wire's run to the supply and flags wires over the branch or total limit; explain_sizing walks through any one wire's numbers (current, derating, drop, the fuse behind it, the suggestion).
- P&ID: a project can carry a process view of the same document. Items are symbols from list_pid_symbols (add_pid_items); process lines join them (add_process_lines); update_pid_items moves, resizes or retags a placed item and its lines stay on. Ports are named by angle in the symbol's own frame, clockwise from up: 0, 90, 180, 270, and 90.1, 90.2 on a side with several. link_instrument ties an item to a wiring component, and the project's tag rule decides which tag it prints. An instrument's signal lines are derived from the wiring, so never add them by hand: wire the component and they appear. A hand-drawn signal line is only for something not wired yet, and validate_project flags it once the wiring disagrees. For words on the drawing use symbols note.text and area.frame, with the words as the tag and an at position: a note wraps to its width, an area is a labelled outline behind the drawing (room boundaries, skids) that prints on every sheet it crosses, and neither takes lines. add_pid_sheet places a named print sheet: a fixed frame that prints the items whose centres it holds; everything else tiles onto automatic sheets.
- Schematic layout and pages: the drawing lays out automatically unless blocks are pinned. layout_view shows a view's blocks (position, size) and print pages; set_block_positions pins blocks, clear_block_positions unpins a whole view. A print page is a fixed-size frame placed in a view (add_page, update_page, remove_page); blocks whose centre is inside print on it, and everything else tiles onto automatic pages (auto:0, auto:1…), which update_page can name. Each subsystem's drill-down is its own view (subsystem).
- Bill of materials: get_bom lists everything to buy (devices by Codex part, strip blocks and accessories, connector housings and contacts, splices, cables by spec with length, loose wire by gauge and color with length), as a table or CSV; get_project ends with the same table. Lengths add up the lengths set on wires and cables.
- Import: import_wiring_list turns an existing design (a PDF you read page by page, a wire-list CSV, a BOM) into a new project; dry run first, then apply after the user agrees.
- Layout, routing and PDF are automatic in the app; the user opens the project in Ohmstead to see the drawing.

Reviews: a review cycle checks a project against a pinned revision. Three kinds: a design review before release (every component, cable and wire gets OK or Issue + note), a yellow line / as-built after building (Built as drawn or Deviation + note), and redlines after release (Change / Remove / Add + note, only what must change). list_reviews and get_review read them; set_review_mark and clear_review_mark set marks. A redline Change names what differs (a wire's from / to / color / awg, or a component's tag / part_id); an Add has no target and gives the new wire's from and to. Marks never change the design — only Incorporate in the app applies a change. Starting, closing and incorporating a review stay with a person in the app.

Workflow: list_projects / get_project → search_codex → add_components → add_connections → validate_project → fix_fanouts. Report issues to the user rather than guessing; ask before creating Codex parts with uncertain terminal data.
Changes are saved straight to the database. If the project is open in Ohmstead, the user should reload it to see them.
 - Teams and classes: whoami lists the user's teams and their role (classes say instructor / TA / student / viewer). list_projects, create_project, save_part and import_wiring_list take an optional team (name or id); every other tool follows the project's team. A team project is visible to its creator, the team's owner/admins and members it's shared with. Submitted / issued (locked) projects are read-only, and so is a project a teammate has open for editing in Ohmstead (whichever side — schematic or P&ID — they're on). Using one of your private parts in a team project copies it into the team Codex.
Plans: every tool works on every plan. On the Free plan a personal workspace holds 3 projects, and edits here can't take a project past ${FREE_MCP_LIMITS.components} components (strips and splices included) or ${FREE_MCP_LIMITS.wires} wires (cable conductors included); a project already past that can still be changed and trimmed, not grown. Free projects, and parts saved to the Codex on Free, are public: tell the user before the first one. Pro, Student and team projects have no size cap (whoami shows the plan). When a call is refused for size, tell the user; don't split the design across projects to get around it.`;

type Ctx = RunOptions & {
  getClient: () => Promise<SupabaseClient>;
  /** Runs before every tool call; a returned string refuses the call with that message (hosted: cap + usage log). */
  beforeCall?: (tool: string) => Promise<string | null>;
};

const text = (s: string) => ({ content: [{ type: "text" as const, text: s }] });
const fail = (s: string) => ({ content: [{ type: "text" as const, text: s }], isError: true });

export function registerTools(server: McpServer, ctx: Ctx): void {
  /** Wrap a handler: fresh Ohmstead per call, errors as tool errors. */
  const run =
    <A>(fn: (wc: Ohmstead, args: A) => Promise<string>) =>
    async (args: A) => {
      try {
        return text(await fn(new Ohmstead(await ctx.getClient(), ctx), args));
      } catch (e) {
        return fail(e instanceof UserError ? e.message : `Error: ${(e as Error)?.message ?? String(e)}`);
      }
    };

  const ro = { readOnlyHint: true, openWorldHint: false };
  const rw = { readOnlyHint: false, destructiveHint: false, openWorldHint: false };

  // No plan gate: every plan gets every tool. What Free may build is checked where projects are
  // saved (Ohmstead.edit / createProject): 3 projects and FREE_MCP_LIMITS per personal project.
  const register = server.registerTool.bind(server);
  const tool: McpServer["registerTool"] = (name, config, cb) =>
    register(name, config, (async (...a: unknown[]) => {
      const refused = await ctx.beforeCall?.(name);
      if (refused) return fail(refused);
      return (cb as (...a: unknown[]) => unknown)(...a);
    }) as typeof cb);

  const kit: ToolKit = { tool, run, ro, rw };
  registerAccountTools(kit);
  registerProjectTools(kit);
  registerComponentTools(kit);
  registerLayoutTools(kit);
  registerStripTools(kit);
  registerWireTools(kit);
  registerCableTools(kit);
  registerPidTools(kit);
  registerCheckTools(kit);
  registerReviewTools(kit);
  registerCodexTools(kit);
  registerImportTools(kit);
}
