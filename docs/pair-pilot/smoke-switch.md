# Pair Pilot ⇄ Copilot session switch — real smoke run (ADR 053)

- Date: 2026-12-15T17:04:18.155Z
- Model: claude-sonnet-5.5; Copilot CLI: `copilot --yolo` (non-interactive `-p`; the interactive TUI was covered by the spike); Pair Pilot engine: copilot-sdk over the installed CLI (examples/pair_bridge.rs) with the real controller, voice simulated
- Codewords: first ALBATROSS-935 (told to the Copilot CLI), second HERON-752 (told to Pair Pilot)
- Duration: 92 s

## Steps

1. `copilot --yolo -p … --session-id=7bb53a6a-fd46-4c4c-8184-3c5f8d212a21` → exit 0: "OK |  ! MCP servers: 1 failed (flint). Open /mcp for details."
2. Pair Pilot resumed 7bb53a6a-fd46-4c4c-8184-3c5f8d212a21; first prompt starts with the switch note: true
   tools: say, type_code; codeword.txt = "ALBATROSS-935"
   answer: "The codeword was ALBATROSS-935. I'll type it into codeword dot txt now. The codeword was ALBATROSS-935. I'll type it into codeword dot txt now. Creating codeword dot txt containing just the codeword."
3. release → 7bb53a6a-fd46-4c4c-8184-3c5f8d212a21 in 888 ms; live owners after: []
   `copilot --yolo --resume=7bb53a6a-fd46-4c4c-8184-3c5f8d212a21 -p …` → exit 0: "✗ say text: \"The first codeword was ALBATROSS-935 and the second was HE… Tool 'say' does not exist. | The first codeword was ALBATROSS-935 and the second was HERON-752."

## Pair Pilot tool calls

1. `say` "The codeword was ALBATROSS-935. I'll type it into codeword dot txt now." → said
2. `type_code` (codeword.txt) → typed 13 chars into codeword.txt
3. `say` "Got it, the second codeword is HERON-752." → said

## Copilot CLI after switching back

```
✗ say text: "The first codeword was ALBATROSS-935 and the second was HE… Tool 'say' does not exist.

The first codeword was ALBATROSS-935 and the second was HERON-752.

 ! MCP servers: 1 failed (flint). Open /mcp for details.



Changes    +0 -0
AI Credits 15.81 (1m 15s)
Tokens     ↑ 196.9k (141.0k cached, 55.8k written) • ↓ 432
Resume     copilot --resume=7bb53a6a-fd46-4c4c-8184-3c5f8d212a21
```
