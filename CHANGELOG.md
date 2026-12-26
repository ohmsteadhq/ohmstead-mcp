# Changelog

## 0.1.5 (2026-12-25)

- Requests to Ohmstead name the MCP version (`X-Client-Info: ohmstead-mcp/0.1.5`, with the transport and Node
  version), so old versions still in use can be spotted.

## 0.1.4 (2026-12-22)

- Every tool now works on the Free plan: 3 projects, and your assistant can build each one up to 25 components
  and 50 wires. Pro, Student and team projects have no size cap. Free could only read before.
- Review tools: `list_reviews`, `get_review`, `set_review_mark`, `clear_review_mark`.
- `export_io_points` and `export_twins`.

## 0.1.3 (2026-11-17)

- Connectors and harnesses: `mate_connectors`, `unmate_connectors`, `get_pinouts`, `assign_gland`, `update_bundle`,
  `add_splice`.
- `get_bom` (bill of materials) and `split_subsystem`.

## 0.1.2 (2026-11-14)

- The server now starts and lists its tools with no Ohmstead backend configured (a fresh machine, or a
  directory's inspector). Each tool call then says how to sign in.

## 0.1.1 (2026-11-12)

- Subsystem, component, page and position tools: `update_subsystem`, `remove_subsystem`, `update_components`,
  `remove_components`, `add_page`, `update_page`, `remove_page`, `set_block_positions`, `clear_block_positions`.

## 0.1.0 (2026-11-05)

- First release on npm (`npx -y ohmstead`) and the MCP Registry (`io.ohmstead/mcp`).
