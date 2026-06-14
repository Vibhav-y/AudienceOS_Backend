// End-to-end smoke + load test. Run with both services up:
//   backend:          npm run dev          (port 3000)
//   channel-service:  npm run dev          (port 4000)
// Then:               npm run test:smoke
//
// It exercises the real flow — health checks, chat sessions, customer
// ingest, campaign create + launch — and, while the receipt callback storm
// is in flight, measures how responsive the API stays (the "app freezes
// during a launch" regression check).
const API = process.env.SMOKE_API ?? "http://localhost:3000";
const CHANNEL = process.env.SMOKE_CHANNEL ?? "http://localhost:4000";
const AUDIENCE = Number(process.env.SMOKE_AUDIENCE ?? 60);

let passed = 0;
let failed = 0;

function ok(name: string, cond: boolean, extra = "") {
  if (cond) {
    passed++;
    console.log(`  ✓ ${name}${extra ? ` — ${extra}` : ""}`);
  } else {
    failed++;
    console.error(`  ✗ ${name}${extra ? ` — ${extra}` : ""}`);
  }
}

async function j<T = Record<string, unknown>>(
  path: string,
  init?: RequestInit,
): Promise<{ status: number; body: T; ms: number }> {
  const t0 = performance.now();
  const res = await fetch(`${API}${path}`, {
    ...init,
    headers: { "content-type": "application/json", ...(init?.headers ?? {}) },
  });
  const body = (await res.json().catch(() => ({}))) as T;
  return { status: res.status, body, ms: performance.now() - t0 };
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function main() {
  const stamp = Date.now();

  // ── 1. health ──────────────────────────────────────────────────────
  console.log("\n[1] health");
  const h = await j<{ ok: boolean }>("/health");
  ok("backend /health", h.status === 200 && h.body.ok, `${h.ms.toFixed(0)}ms`);
  const ch = await fetch(`${CHANNEL}/health`).then((r) => r.json()).catch(() => null);
  ok("channel-service /health", !!ch?.ok);

  // ── 2. chat sessions ───────────────────────────────────────────────
  console.log("\n[2] chats");
  const sess = await j<{ id: number }>("/chat/sessions", { method: "POST" });
  ok("create chat session", sess.status === 201 && sess.body.id > 0, `id ${sess.body.id}`);
  const list = await j<unknown[]>("/chat/sessions");
  ok("list chat sessions", list.status === 200 && Array.isArray(list.body));
  const msgs = await j<unknown[]>(`/chat/sessions/${sess.body.id}`);
  ok("read empty session", msgs.status === 200 && Array.isArray(msgs.body));

  // ── 3. ingest a throwaway audience ─────────────────────────────────
  console.log(`\n[3] ingest ${AUDIENCE} smoke customers`);
  const customers = Array.from({ length: AUDIENCE }, (_, i) => ({
    name: `Smoke Test ${stamp}-${i}`,
    email: `smoke-${stamp}-${i}@example.com`,
    phone: `+9190000${String(i).padStart(5, "0")}`,
    age: 30,
    city: "Smoketown",
    state: "Smoke State",
    country: "India",
  }));
  const ing = await j<{ ingested: number }>("/ingest/customers", {
    method: "POST",
    body: JSON.stringify(customers),
  });
  ok("ingest customers", ing.status === 201 && ing.body.ingested === AUDIENCE, `${ing.ms.toFixed(0)}ms`);

  // ── 4. segment preview ─────────────────────────────────────────────
  const filter = {
    op: "and",
    rules: [{ field: "city", op: "=", value: "Smoketown" }],
  };
  const prev = await j<{ audience_count: number }>("/segments/preview", {
    method: "POST",
    body: JSON.stringify({ filter }),
  });
  ok("segment preview", prev.status === 200 && prev.body.audience_count >= AUDIENCE,
    `${prev.body.audience_count} match`);

  // ── 5. create + launch a campaign ──────────────────────────────────
  console.log("\n[4] campaign create + launch");
  const camp = await j<{ id: number }>("/campaigns", {
    method: "POST",
    body: JSON.stringify({
      name: `Smoke campaign ${stamp}`,
      segment_name: `Smoke segment ${stamp}`,
      filter,
      channel: "whatsapp",
      message: "Hi {{name}}, smoke test message — please ignore.",
    }),
  });
  ok("create campaign", camp.status === 200 || camp.status === 201, `id ${camp.body.id}`);

  const launch = await j<{ launched: number }>(`/campaigns/${camp.body.id}/launch`, {
    method: "POST",
  });
  ok("launch returns fast", launch.ms < 3000, `${launch.ms.toFixed(0)}ms for ${launch.body.launched} recipients`);

  // ── 6. API responsiveness DURING the callback storm ────────────────
  console.log("\n[5] responsiveness during callback storm (20s)");
  const samples: number[] = [];
  let worst = 0;
  for (let i = 0; i < 10; i++) {
    const o = await j("/analytics/overview");
    samples.push(o.ms);
    worst = Math.max(worst, o.ms);
    const c = await j(`/campaigns/${camp.body.id}`);
    worst = Math.max(worst, c.ms);
    await sleep(2000);
  }
  const avg = samples.reduce((a, b) => a + b, 0) / samples.length;
  ok("overview avg < 1.5s under load", avg < 1500, `avg ${avg.toFixed(0)}ms`);
  ok("worst request < 4s under load", worst < 4000, `worst ${worst.toFixed(0)}ms`);

  // ── 7. funnel actually progressed ──────────────────────────────────
  console.log("\n[6] funnel progress");
  const detail = await j<{ funnel: { stage: string; n: number }[] }>(
    `/campaigns/${camp.body.id}`,
  );
  const sent = detail.body.funnel?.[0]?.n ?? 0;
  ok("events flowed back (sent > 0)", sent > 0, `${sent}/${AUDIENCE} sent so far`);

  // ── summary ────────────────────────────────────────────────────────
  console.log(`\n${passed} passed, ${failed} failed`);
  console.log(
    `note: smoke data stays in the DB as "Smoke Test ${stamp}-*" customers / "Smoke campaign ${stamp}" — harmless, re-runs reuse nothing.`,
  );
  process.exit(failed ? 1 : 0);
}

main().catch((e) => {
  console.error("smoke test crashed:", e);
  process.exit(1);
});
