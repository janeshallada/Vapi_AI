/**
 * Mock webhook backend for the Kapture Finance collections voicebot (Maya).
 * Implements the 5 core tools defined in tool_definitions.json.
 * Run: node server.js   (then expose with: ngrok http 3000)
 *
 * This is intentionally an in-memory mock — no real PAN/DOB or payment data.
 * Vapi calls each endpoint with { message: { toolCalls: [...] } } in production;
 * this mock accepts both that shape and a flat body for easy local curl testing.
 */

const express = require("express");
const app = express();
app.use(express.json());

// Friendly handler for malformed JSON bodies (e.g. shell-quoting mistakes on
// Windows curl) instead of letting Express crash the process.
app.use((err, req, res, next) => {
  if (err && err.type === "entity.parse.failed") {
    console.error(`[${new Date().toISOString()}] Bad JSON body on ${req.method} ${req.originalUrl}: ${err.message}`);
    return res.status(400).json({ error: "Invalid JSON body. If testing from Windows cmd/PowerShell, see README for the correct quoting, or use test-server.js instead of curl." });
  }
  next(err);
});

const PORT = process.env.PORT || 3000;

/**
 * Extracts the tool arguments regardless of how the caller shaped the
 * request body. Handles:
 *  - Vapi's real webhook shape: { message: { toolCalls: [{ function: { name, arguments } }] } }
 *    (arguments may already be an object, or a JSON string)
 *  - A simple wrapper: { args: {...} }
 *  - A flat body: {...} directly (handy for local curl/Postman testing)
 * Never throws — returns {} if nothing usable is found.
 */
function extractArgs(req) {
  const body = req.body || {};

  const toolCall = body?.message?.toolCalls?.[0];
  if (toolCall?.function?.arguments !== undefined) {
    const raw = toolCall.function.arguments;
    if (typeof raw === "string") {
      try {
        return JSON.parse(raw);
      } catch {
        return {};
      }
    }
    return raw || {};
  }

  if (body.args && typeof body.args === "object") return body.args;

  return typeof body === "object" ? body : {};
}

function toolResultFor(req, result) {
  // Mirror back Vapi's expected { results: [{ toolCallId, result }] } shape
  // when we can see a toolCallId, otherwise just return { result } for
  // simple curl/Postman testing.
  const toolCall = req.body?.message?.toolCalls?.[0];
  if (toolCall?.id) {
    return { results: [{ toolCallId: toolCall.id, result }] };
  }
  return { result };
}

// --- Mock "database" -------------------------------------------------
// Keyed by phone number for production-style lookups, but verify_customer
// below also falls back to matching by claimed_name — this matters because
// Vapi's browser-based "Talk" test calls don't carry a real phone_number,
// so a phone-number-only lookup would always fail during web-call testing.
const CUSTOMERS = {
  "+919876543210": {
    customer_id: "CUST-1001",
    name: "Rahul Sharma",
    pan_last4: "4821",
    dob: "14-03-1990",
    loan_type: "Personal Loan",
    overdue_amount: 8499,
    days_past_due: 12,
    due_date: "2026-07-31",
  },
};

// Strips honorifics/punctuation so "Mr. Rahul Sharma", "rahul sharma.", etc.
// all normalize the same way for comparison — an exact-string name match is
// too brittle when the name comes from an LLM restating what it heard.
function normalizeName(str) {
  if (typeof str !== "string") return "";
  return str
    .toLowerCase()
    .replace(/\b(mr|mrs|ms|miss|dr|mister)\.?\b/g, "")
    .replace(/[^a-z\s]/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

function findCustomer({ phone_number, claimed_name }) {
  if (phone_number && CUSTOMERS[phone_number]) return CUSTOMERS[phone_number];
  if (claimed_name) {
    const target = normalizeName(claimed_name);
    if (!target) return undefined;
    return Object.values(CUSTOMERS).find((c) => {
      const stored = normalizeName(c.name);
      return stored === target || target.includes(stored) || stored.includes(target);
    });
  }
  return undefined;
}

const ATTEMPTS = {}; // customer_id -> failed verify count, per call

function maskPII(name) {
  if (!name) return name;
  const parts = name.split(" ");
  return parts.map((p, i) => (i === 0 ? p : p[0] + "****")).join(" ");
}

// Set DEBUG_VERIFY=1 as an env var to log the raw (unmasked) verification_code
// while you're debugging a mismatch. Turn it back off once verification works,
// since production logs should never contain raw PAN/DOB values.
const DEBUG_VERIFY = process.env.DEBUG_VERIFY === "1";

function logEvent(tool, payload, result) {
  console.log(
    `[${new Date().toISOString()}] ${tool} | in=${JSON.stringify({
      ...payload,
      verification_code: payload.verification_code
        ? (DEBUG_VERIFY ? `RAW:"${payload.verification_code}"` : "***")
        : undefined,
    })} | out=${JSON.stringify(result)}`
  );
}

// Normalizes a spoken/transcribed code for comparison: strips spaces,
// hyphens, and slashes, and lowercases it. This absorbs common STT/LLM
// reformatting like "4 8 2 1" or "4-821" so a correct answer isn't
// rejected just because of formatting differences from the stored value.
function normalizeCode(str) {
  if (typeof str !== "string") return "";
  return str.replace(/[\s\-\/]/g, "").toLowerCase();
}

// Parses a spoken/transcribed date of birth into a canonical DDMMYYYY
// string, or returns null if it can't confidently parse one. Handles:
//   "14-03-1990", "14/03/1990", "14 03 1990"      (pure numeric)
//   "14th March 1990", "March 14 1990"             (month name, ordinal)
//   "14th March 19 90"                             (STT split year into two chunks)
// This matters because live speech-to-text + LLM formatting rarely produces
// the exact stored "DD-MM-YYYY" string verbatim, and a same-length compliance
// gate that's too literal will reject genuinely correct answers.
const MONTHS = {
  january: "01", february: "02", march: "03", april: "04", may: "05", june: "06",
  july: "07", august: "08", september: "09", october: "10", november: "11", december: "12",
};

function pad2(n) {
  n = String(n);
  return n.length === 1 ? "0" + n : n;
}

function parseDobFlexible(str) {
  if (typeof str !== "string" || !str.trim()) return null;
  let s = str.toLowerCase().trim();
  s = s.replace(/(\d+)(st|nd|rd|th)\b/g, "$1"); // "14th" -> "14"

  // Month-name formats, in any order (day-first or month-first)
  for (const [name, num] of Object.entries(MONTHS)) {
    const idx = s.indexOf(name);
    if (idx === -1) continue;
    const rest = s.slice(0, idx) + " " + s.slice(idx + name.length);
    const digitsOnly = rest.replace(/\D/g, "");
    if (digitsOnly.length === 6) {
      // e.g. "14" + "19 90" -> day=14, year=1990
      return digitsOnly.slice(0, 2) + num + digitsOnly.slice(2, 6);
    }
    if (digitsOnly.length === 5) {
      return "0" + digitsOnly.slice(0, 1) + num + digitsOnly.slice(1, 5);
    }
    return null;
  }

  // Pure numeric formats
  const digitsOnly = s.replace(/\D/g, "");
  if (digitsOnly.length === 8) return digitsOnly; // already DDMMYYYY

  const m = s.match(/(\d{1,2})[\s\-\/]+(\d{1,2})[\s\-\/]+(\d{2,4})/);
  if (m) {
    let [, d, mo, y] = m;
    if (y.length === 2) y = (Number(y) > 30 ? "19" : "20") + y;
    return pad2(d) + pad2(mo) + y;
  }
  return null;
}

// --- verify_customer ---------------------------------------------------
app.post("/tools/verify_customer", (req, res) => {
  const args = extractArgs(req);
  const { phone_number, claimed_name, verification_code, verification_method } = args;
  const record = findCustomer({ phone_number, claimed_name });

  let verified = false;
  if (record) {
    if (verification_method === "pan_last4") {
      verified = normalizeCode(verification_code) === normalizeCode(record.pan_last4);
    }
    if (verification_method === "dob") {
      const given = parseDobFlexible(verification_code);
      const stored = parseDobFlexible(record.dob);
      verified = given !== null && stored !== null && given === stored;
    }
  }

  const key = phone_number || claimed_name || "unknown";
  ATTEMPTS[key] = ATTEMPTS[key] || 0;
  if (!verified) ATTEMPTS[key] += 1;

  const result = verified
    ? { status: "verified", customer_id: record.customer_id, name_masked: maskPII(record.name) }
    : { status: "failed", attempts_used: ATTEMPTS[key], attempts_remaining: Math.max(0, 3 - ATTEMPTS[key]) };

  logEvent("verify_customer", args, result);
  res.json(toolResultFor(req, result));
});

// --- get_account_details ------------------------------------------------
app.post("/tools/get_account_details", (req, res) => {
  const args = extractArgs(req);
  const record = Object.values(CUSTOMERS).find((c) => c.customer_id === args.customer_id);

  if (!record) {
    const result = { status: "not_found" };
    logEvent("get_account_details", args, result);
    return res.json(toolResultFor(req, result));
  }

  const result = {
    status: "ok",
    loan_type: record.loan_type,
    overdue_amount: record.overdue_amount,
    days_past_due: record.days_past_due,
    due_date: record.due_date,
  };
  logEvent("get_account_details", args, result);
  res.json(toolResultFor(req, result));
});

// --- log_promise_to_pay ---------------------------------------------------
app.post("/tools/log_promise_to_pay", (req, res) => {
  const args = extractArgs(req);
  const result = {
    status: "logged",
    ptp_id: `PTP-${Date.now()}`,
    customer_id: args.customer_id,
    ptp_date: args.ptp_date,
    ptp_amount: args.ptp_amount,
  };
  logEvent("log_promise_to_pay", args, result);
  res.json(toolResultFor(req, result));
});

// --- send_payment_link ---------------------------------------------------
app.post("/tools/send_payment_link", (req, res) => {
  const args = extractArgs(req);
  const mockLink = `https://pay.kapturefinance.mock/${Buffer.from(
    `${args.customer_id}-${args.amount}`
  ).toString("base64").slice(0, 10)}`;

  const result = {
    status: "sent",
    channel: args.channel,
    link: mockLink,
  };
  logEvent("send_payment_link", args, result);
  res.json(toolResultFor(req, result));
});

// --- escalate_to_agent ---------------------------------------------------
app.post("/tools/escalate_to_agent", (req, res) => {
  const args = extractArgs(req);
  const result = {
    status: "queued",
    ticket_id: `ESC-${Date.now()}`,
    reason: args.reason,
  };
  logEvent("escalate_to_agent", args, result);
  res.json(toolResultFor(req, result));
});

// --- mark_disposition ---------------------------------------------------
app.post("/tools/mark_disposition", (req, res) => {
  const args = extractArgs(req);
  const result = { status: "recorded", disposition: args.status };
  logEvent("mark_disposition", args, result);
  res.json(toolResultFor(req, result));
});

app.get("/health", (_req, res) => res.json({ ok: true }));

app.listen(PORT, () => {
  console.log(`Kapture mock webhook server listening on port ${PORT}`);
  console.log(`Server version: 2026-08-15-v5 (fuzzy name matching + flexible DOB/PAN matching)`);
  console.log(`Test customer: +919876543210 / PAN last4 4821 / DOB 14-03-1990`);
});