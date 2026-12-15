# Pair Pilot ⇄ Copilot session switch — real smoke run (ADR 053)

- Date: 2026-12-15T16:06:24.284Z
- Model: claude-sonnet-5.5; Copilot CLI: `copilot --yolo` (non-interactive `-p`; the interactive TUI was covered by the spike); Pair Pilot engine: copilot-sdk over the installed CLI (examples/pair_bridge.rs) with the real controller, voice simulated
- Codewords: first ALBATROSS-516 (told to the Copilot CLI), second HERON-181 (told to Pair Pilot)
- Duration: 97 s

## Steps

1. `copilot --yolo -p … --session-id=11b93290-0dcd-48ea-8659-224be7fbd17f` → exit 0: "OK |  ! MCP servers: 1 failed (flint). Open /mcp for details."
2. Pair Pilot resumed 11b93290-0dcd-48ea-8659-224be7fbd17f; first prompt starts with the switch note: true
   tools: say, type_code; codeword.txt = "ALBATROSS-516"
   answer: "The codeword was ALBATROSS-516. I'll type it into codeword dot txt now. The codeword was ALBATROSS-516. I'll type it into codeword dot txt now. Creating codeword dot txt containing just the codeword."
3. release → 11b93290-0dcd-48ea-8659-224be7fbd17f in 1801 ms; live owners after: []
   `copilot --yolo --resume=11b93290-0dcd-48ea-8659-224be7fbd17f -p …` → exit 0: "✗ say text: \"The first codeword was ALBATROSS-516 and the second was HE… Tool 'say' does not exist. | The first codeword was ALBATROSS-516 and the second was HERON-181."

## Pair Pilot tool calls

1. `say` "The codeword was ALBATROSS-516. I'll type it into codeword dot txt now." → said
2. `type_code` (codeword.txt) → typed 13 chars into codeword.txt
3. `say` "Got it. The second codeword is HERON-181." → said

## Copilot CLI after switching back

```
✗ say text: "The first codeword was ALBATROSS-516 and the second was HE… Tool 'say' does not exist.

The first codeword was ALBATROSS-516 and the second was HERON-181.

 ! MCP servers: 1 failed (flint). Open /mcp for details.



Changes    +0 -0
AI Credits 20.79 (1m 16s)
Tokens     ↑ 196.8k (120.2k cached, 76.6k written) • ↓ 440
Resume     copilot --resume=11b93290-0dcd-48ea-8659-224be7fbd17f
```
