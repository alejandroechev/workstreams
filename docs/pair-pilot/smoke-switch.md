# Pair Pilot ⇄ Copilot session switch — real smoke run (ADR 053)

- Date: 2026-12-14T18:50:33.746Z
- Model: claude-sonnet-5.5; Copilot CLI: `copilot --yolo` (non-interactive `-p`; the interactive TUI was covered by the spike); Pair Pilot engine: copilot-sdk over the installed CLI (examples/pair_bridge.rs) with the real controller, voice simulated
- Codewords: first ALBATROSS-835 (told to the Copilot CLI), second HERON-206 (told to Pair Pilot)
- Duration: 84 s

## Steps

1. `copilot --yolo -p … --session-id=52608134-8bf5-4575-893d-f0dbf2a6a973` → exit 0: "OK |  ! MCP servers: 1 failed (flint). Open /mcp for details."
2. Pair Pilot resumed 52608134-8bf5-4575-893d-f0dbf2a6a973; first prompt starts with the switch note: true
   tools: say, type_code; codeword.txt = "ALBATROSS-835"
   answer: "The codeword was ALBATROSS-835. I'll type it into codeword dot txt now. The codeword was ALBATROSS-835. I'll type it into codeword dot txt now. Creating codeword dot txt containing just the codeword."
3. release → 52608134-8bf5-4575-893d-f0dbf2a6a973 in 845 ms; live owners after: []
   `copilot --yolo --resume=52608134-8bf5-4575-893d-f0dbf2a6a973 -p …` → exit 0: "✗ say text: \"The first codeword was ALBATROSS-835 and the second was HE… Tool 'say' does not exist. | The first codeword was ALBATROSS-835 and the second was HERON-206."

## Pair Pilot tool calls

1. `say` "The codeword was ALBATROSS-835. I'll type it into codeword dot txt now." → said
2. `type_code` (codeword.txt) → typed 13 chars into codeword.txt
3. `say` "Got it, the second codeword is HERON-206." → said

## Copilot CLI after switching back

```
✗ say text: "The first codeword was ALBATROSS-835 and the second was HE… Tool 'say' does not exist.

The first codeword was ALBATROSS-835 and the second was HERON-206.

 ! MCP servers: 1 failed (flint). Open /mcp for details.



Changes    +0 -0
AI Credits 15.77 (1m 10s)
Tokens     ↑ 196.1k (140.4k cached, 55.7k written) • ↓ 438
Resume     copilot --resume=52608134-8bf5-4575-893d-f0dbf2a6a973
```
