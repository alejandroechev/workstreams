# Pair Pilot ⇄ Copilot session switch — real smoke run (ADR 053)

- Date: 2026-12-13T16:44:27.575Z
- Model: claude-sonnet-5.5; Copilot CLI: `copilot --yolo` (non-interactive `-p`; the interactive TUI was covered by the spike); Pair Pilot engine: copilot-sdk over the installed CLI (examples/pair_bridge.rs) with the real controller, voice simulated
- Codewords: first ALBATROSS-795 (told to the Copilot CLI), second HERON-416 (told to Pair Pilot)
- Duration: 94 s

## Steps

1. `copilot --yolo -p … --session-id=6d9d6667-ed27-49e1-9837-92d3ca77dc92` → exit 0: "OK |  ! MCP servers: 1 failed (flint). Open /mcp for details."
2. Pair Pilot resumed 6d9d6667-ed27-49e1-9837-92d3ca77dc92; first prompt starts with the switch note: true
   tools: say, type_code; codeword.txt = "ALBATROSS-795\n"
   answer: "The codeword was ALBATROSS-795. I'll type it into codeword dot txt now. The codeword was ALBATROSS-795. I'll type it into codeword dot txt now. Writing the codeword into codeword dot txt."
3. release → 6d9d6667-ed27-49e1-9837-92d3ca77dc92 in 868 ms; live owners after: []
   `copilot --yolo --resume=6d9d6667-ed27-49e1-9837-92d3ca77dc92 -p …` → exit 0: "✗ say text: \"The first codeword was ALBATROSS-795 and the second was HE… Tool 'say' does not exist. | The first codeword was ALBATROSS-795 and the second was HERON-416."

## Pair Pilot tool calls

1. `say` "The codeword was ALBATROSS-795. I'll type it into codeword dot txt now." → said
2. `type_code` (codeword.txt) → typed 14 chars into codeword.txt
3. `say` "Got it, the second codeword is HERON-416." → said

## Copilot CLI after switching back

```
✗ say text: "The first codeword was ALBATROSS-795 and the second was HE… Tool 'say' does not exist.

The first codeword was ALBATROSS-795 and the second was HERON-416.

 ! MCP servers: 1 failed (flint). Open /mcp for details.



Changes    +0 -0
AI Credits 15.67 (1m 22s)
Tokens     ↑ 195.0k (139.6k cached, 55.4k written) • ↓ 414
Resume     copilot --resume=6d9d6667-ed27-49e1-9837-92d3ca77dc92
```
