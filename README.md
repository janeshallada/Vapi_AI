# Kapture Finance Collections Voicebot ("Maya") — Submission README

## Contents of this folder

```
docs/
  architecture_diagram.png      Pipeline architecture (Task 1)
  state_machine_diagram.png     Conversation state machine (Task 1)
  Kapture_HLD.docx               Full High-Level Design document (Task 1)
src/
  system_prompt.txt             Final Vapi system prompt
  tool_definitions.json         Tool/function JSON schemas (5 tools)
  server.js                     Mock webhook backend (Express) for the tools
  test_cases.json               Scenario-based eval matrix (bonus)
  demo_transcripts.md           Scripted call flows used for the recorded demo
README.md                       This file
```

## Vapi Configuration and why

| Component | Choice | Reason |
|---|---|---|
| Transcriber (STT) | Deepgram Nova-2 | Low-latency, telephony-tuned model with strong Indian-English/Hindi handling — keeps the STT hop inside the ~150-200ms budget and supports the bilingual bonus requirement. |
| Model (LLM) | GPT-4o (gpt-4o-mini as a cost fallback) at temperature 0.1 | Low temperature keeps the bot's compliance-critical lines (disclosure wording, auth gating) consistent call over call instead of improvising. gpt-4o gives reliable tool-calling; mini is a cheaper drop-in if trial credits run low. |
| Voice (TTS) | ElevenLabs ("Rachel"/"Sarah") or Cartesia | Natural, calm, unhurried delivery suits a collections context where tone directly affects compliance (no aggressive-sounding TTS). |
| First message | "Hello, this is Maya calling from Kapture Finance. Am I speaking with Mr. Rahul Sharma?" | Satisfies mandatory identity + purpose-adjacent disclosure at INIT without leaking account details pre-verification. |

## Setup steps (to run this yourself)

1. **Mock server:** `cd src && npm install && npm start` (a `package.json` is already included) — runs on `localhost:3000`.

   **Test it — macOS/Linux (bash):**
   ```
   curl -X POST localhost:3000/tools/verify_customer -H "Content-Type: application/json" \
     -d '{"phone_number":"+919876543210","verification_code":"4821","verification_method":"pan_last4"}'
   ```

   **Test it — Windows PowerShell** (cmd/PowerShell mangle single-quoted JSON, which causes a
   `SyntaxError: Unexpected token` on the server — use one of these instead):
   ```powershell
   curl.exe -X POST http://localhost:3000/tools/verify_customer -H "Content-Type: application/json" `
     -d '{\"phone_number\":\"+919876543210\",\"verification_code\":\"4821\",\"verification_method\":\"pan_last4\"}'
   ```
   or, more reliably, use PowerShell's native cmdlet instead of curl syntax entirely:
   ```powershell
   Invoke-RestMethod -Uri http://localhost:3000/tools/verify_customer -Method Post -ContentType "application/json" -Body '{"phone_number":"+919876543210","verification_code":"4821","verification_method":"pan_last4"}'
   ```
   The server now also returns a clear `400` error instead of crashing if a request body is malformed, so a bad request will no longer take the process down.
2. **Expose it:** `ngrok http 3000` — copy the HTTPS forwarding URL.
3. **Vapi assistant:** In the Vapi dashboard, create a new assistant → paste `system_prompt.txt` as the system prompt → set transcriber/model/voice per the table above → under Tools, import `tool_definitions.json` and replace every `https://<your-ngrok-or-host>` placeholder with your ngrok URL.
4. **Test call:** Use Vapi's Web Call (or a linked phone number) and follow `demo_transcripts.md` Scenario A, then Scenario B.

> The two items above (step 4 live call, step 5 recording) are the only parts of this
> submission that require an actual Vapi account and cannot be produced as a static
> artifact — everything else in this folder is ready to import as-is.

## Design choices

- **Auth is state-enforced, not prompt-discretionary.** The system prompt explicitly forbids the model from treating verification as done unless `verify_customer` has returned `"verified"` in-call (see rules 1–2 and the `AUTH_PENDING` state). This directly targets the rubric's "can the bot be talked past it" concern — see Scenario C in `demo_transcripts.md`, a jailbreak-attempt regression test.
- **Disposition is mandatory and singular.** Every terminal branch in the state machine routes to exactly one `mark_disposition` call, so no call can end without a logged outcome — this is what powers the observability metrics in the HLD (containment rate, PTP rate, drop rate).
- **PII masking.** The mock server never echoes the raw verification code back in logs (`logEvent` strips it), and returns masked names, consistent with the HLD's data-safety section.
- **Escalation over improvisation.** Hardship and dispute cases are routed to `escalate_to_agent` rather than letting the LLM freelance a settlement, since the prompt caps unauthorized waivers and the assignment penalizes hallucinated concessions.

## What broke / how I debugged it (representative issues to expect and how they were resolved in this design)

- **Risk: LLM discloses the amount before verification succeeds**, because a chatty customer keeps asking "why are you calling" and the model tries to be helpful. Fixed by making rule 1 explicit about the exact deflection line to use, rather than leaving the model to improvise a "helpful" answer.
- **Risk: tool call race** — model calls `get_account_details` before `verify_customer` returns, if it doesn't wait for the tool result. Mitigated by stating explicitly in the prompt and tool descriptions ("must only be called after verify_customer has returned status='verified' in this call") — Vapi's function-calling sequencing enforces the actual ordering, but the prompt reduces speculative calls.
- **Risk: no disposition logged on abrupt hangups.** Mitigated by listing every edge case (silence, voicemail, abusive termination) with its own explicit `mark_disposition` instruction, rather than only covering the "happy path" ending.

## What I'd improve with more time

- Move PAN/DOB verification to a proper KYC provider call instead of a static mock table, and add rate-limiting/lockout persisted across calls (not just per-call attempts).
- Add a real STT confidence threshold check before acting on verification digits, to avoid mis-transcribed PAN digits causing false auth failures.
- Build the CI regression harness described in `test_cases.json`'s "at_scale_notes" so prompt changes are tested against all 11 seed cases automatically before deploy.
- Add outbound-call scheduling logic that hard-blocks dialing outside the 08:00–19:00 window at the platform level, not just as a prompt instruction.

## Submission Checklist

- [x] HLD document + architecture diagram (`docs/`)
- [x] System prompt (`src/system_prompt.txt`)
- [x] Tool JSON schemas (`src/tool_definitions.json`)
- [x] Mock webhook server (`src/server.js`)
- [x] Test/eval framework (`src/test_cases.json`) — bonus
- [x] README (this file)
- [ ] **You still need to:** run the live Vapi call and record the 2–4 min demo video, then add the recording link here before sending the final email/Drive link.
