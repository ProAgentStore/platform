/**
 * #1741 — MEASUREMENT pass: what the foreground wait costs per completed turn, and how long a finished turn waits to be noticed.
 *
 * Nothing here changes a timing, a setting or a billing rule. It replays the SHIPPED schedule (`awaitEngineIdle`, `idlePollDelayMs`) against a
 * synthetic engine on a fake clock, so every number is an exact, repeatable count — not an observation of production traffic and not a Cloudflare
 * bill. The numbers are written up in `docs/foreground-poll-measurement-2026-12.md`; this file is what keeps that document honest.
 *
 * What is OBSERVED here (a count from running the shipped loop): captures, relay/DB requests, detection latency, bounded-timeout behaviour.
 * What is ASSUMED (and named so): a capture takes zero time, a durable step adds no latency, and the turn lengths below are a synthetic spread,
 * not a sample of real runs. What is an ESTIMATE: anything the issue or the module header states as arithmetic (the 52-capture / ~156-request figure).
 *
 * The two "unattended" schedules are HYPOTHETICAL candidates the issue names for comparison. They exist only in this test file and are not wired
 * anywhere; choosing defaults needs real turn-length data this pass does not have.
 */
import { describe, expect, it } from "vitest";
import { IDLE_SETTLE_MS, IDLE_WAIT_MAX_MS, SUBREQUESTS_PER_IDLE_POLL, awaitEngineIdle, idlePollDelayMs, idlePollsForTurn, shouldTouchActivity, type IdlePollSnapshot } from "./coding-idle-poll.js";
import { ACTIVITY_TOUCH_MS } from "./coding-store.js";

type Schedule = (waitedMs: number) => number;
interface Policy {
	name: string;
	delay: Schedule;
}
/** The shipped schedule. */
const BASELINE: Policy = { name: "shipped 2s/5s/10s", delay: idlePollDelayMs };
/** HYPOTHETICAL (#1741): first check ~10s, then 20s, then 30s. */
const UNATTENDED_A: Policy = { name: "candidate A 10s/20s/30s", delay: (w) => (w < 60_000 ? 10_000 : w < 180_000 ? 20_000 : 30_000) };
/** HYPOTHETICAL (#1741): first check ~10s, then 30s, then 60s for long turns. */
const UNATTENDED_B: Policy = { name: "candidate B 10s/30s/60s", delay: (w) => (w < 10_000 ? 10_000 : w < 120_000 ? 30_000 : 60_000) };

interface Measured {
	captures: number;
	/** Relay DO fetch + session-status read + cancel-flag read per capture, plus the throttled activity touch. */
	requests: number;
	/** Wall clock at which the turn's end was observed, minus when the engine went idle. Null when the wait gave up first. */
	latencyMs: number | null;
	gaveUp: boolean;
}

/** One turn of `busyMs` against `policy`, on a fake clock: the shipped loop shape (settle, capture, then sleep+capture until idle or the bound). */
function measure(policy: Policy, busyMs: number): Measured {
	let clock = 0;
	let captures = 0;
	let touches = 0;
	let lastTouch = -Infinity;
	let observedAt: number | null = null;
	// Mirrors awaitEngineIdle exactly, with the policy's delay in place of the shipped one.
	const settle = IDLE_SETTLE_MS;
	clock += settle;
	const capture = () => {
		captures++;
		if (shouldTouchActivity(lastTouch === -Infinity ? 0 : lastTouch, clock) || lastTouch === -Infinity) {
			touches++;
			lastTouch = clock;
		}
		return clock >= busyMs;
	};
	let idle = capture();
	for (let waited = 0; waited < IDLE_WAIT_MAX_MS && !idle; ) {
		const d = policy.delay(waited);
		clock += d;
		waited += d;
		idle = capture();
	}
	if (idle) observedAt = clock;
	return { captures, requests: captures * SUBREQUESTS_PER_IDLE_POLL + touches, latencyMs: observedAt === null ? null : Math.max(0, observedAt - busyMs), gaveUp: !idle };
}

const p = (sorted: number[], q: number) => sorted[Math.min(sorted.length - 1, Math.ceil(q * sorted.length) - 1)];
/** p50/p95/max detection latency over every integer-second turn length from 1s to 480s (a uniform sweep, not a claim about real turn lengths). */
function sweep(policy: Policy) {
	const lat: number[] = [];
	let captures = 0;
	let requests = 0;
	let n = 0;
	for (let s = 1; s <= 480; s++) {
		const m = measure(policy, s * 1000);
		if (m.latencyMs !== null) lat.push(m.latencyMs);
		captures += m.captures;
		requests += m.requests;
		n++;
	}
	lat.sort((a, b) => a - b);
	return { p50: p(lat, 0.5), p95: p(lat, 0.95), max: lat[lat.length - 1], meanCaptures: captures / n, meanRequests: requests / n };
}

describe("the measurement harness replays the shipped schedule, not a model of it (#1741)", () => {
	it("gives the same capture count as idlePollsForTurn and the same stop as awaitEngineIdle, for every whole-second turn", async () => {
		for (const s of [1, 20, 29, 30, 31, 90, 120, 121, 300, 479, 480]) {
			const m = measure(BASELINE, s * 1000);
			expect(m.captures).toBe(idlePollsForTurn(s * 1000 - IDLE_SETTLE_MS));
			let clock = 0;
			let calls = 0;
			const snap = await awaitEngineIdle<IdlePollSnapshot>({
				sleep: async (ms) => {
					clock += ms;
				},
				capture: async () => {
					calls++;
					return { runState: clock >= s * 1000 ? "idle" : "thinking", alive: true };
				},
			});
			expect(calls).toBe(m.captures);
			expect(snap.runState === "idle").toBe(!m.gaveUp);
		}
	});
});

describe("observed counts for the shipped schedule vs the issue's estimate", () => {
	it("a five-minute turn: 52 captures observed, matching the issue's ~52; 162 requests observed against its ~156 (the estimate leaves out the heartbeat)", () => {
		const m = measure(BASELINE, 300_000);
		expect(m).toMatchObject({ captures: 52, requests: 162, gaveUp: false });
		expect(m.captures).toBe(52); // the issue's capture estimate holds
		const touches = m.requests - m.captures * SUBREQUESTS_PER_IDLE_POLL;
		expect(touches).toBe(6); // 52 x 3 = 156 is the issue's figure; the throttled activity touch adds one at the start and one a minute after
		expect(m.requests).toBe(156 + touches);
	});

	it("an engine that never goes idle is bounded: the wait gives up at the same 480s window and reports it", () => {
		const m = measure(BASELINE, 10 * 60_000);
		expect(m.gaveUp).toBe(true);
		expect(m.latencyMs).toBeNull();
	});

	it("per-length table for the shipped schedule is stable", () => {
		const rows = [20, 45, 90, 180, 300, 480].map((s) => [s, measure(BASELINE, s * 1000)] as const);
		expect(rows.map(([s, m]) => `${s}s:${m.captures}c/${m.requests}r/${m.latencyMs}ms`)).toMatchInlineSnapshot(`
			[
			  "20s:11c/34r/1500ms",
			  "45s:19c/58r/1500ms",
			  "90s:28c/86r/1500ms",
			  "180s:40c/124r/1500ms",
			  "300s:52c/162r/1500ms",
			  "480s:70c/219r/1500ms",
			]
		`);
	});
});

describe("hypothetical unattended schedules, compared on the same fake clock (not adopted, not wired)", () => {
	it("trade fewer captures for later detection; the table is what the document reports", () => {
		const rows = [BASELINE, UNATTENDED_A, UNATTENDED_B].map((pol) => {
			const s = sweep(pol);
			const five = measure(pol, 300_000);
			return `${pol.name}: 300s=${five.captures}c/${five.requests}r mean=${s.meanCaptures.toFixed(1)}c/${s.meanRequests.toFixed(1)}r latency p50=${s.p50}ms p95=${s.p95}ms max=${s.max}ms`;
		});
		expect(rows).toMatchInlineSnapshot(`
			[
			  "shipped 2s/5s/10s: 300s=52c/162r mean=44.6c/138.4r latency p50=3500ms p95=9500ms max=9500ms",
			  "candidate A 10s/20s/30s: 300s=17c/57r mean=14.7c/49.0r latency p50=11500ms p95=27500ms max=29500ms",
			  "candidate B 10s/30s/60s: 300s=9c/33r mean=8.0c/29.2r latency p50=23500ms p95=55500ms max=59500ms",
			]
		`);
	});

	it("ordering holds: fewer captures and later detection as the schedule slows (observed over the whole sweep)", () => {
		const [base, a, b] = [BASELINE, UNATTENDED_A, UNATTENDED_B].map(sweep);
		expect(base.meanCaptures).toBeGreaterThan(a.meanCaptures);
		expect(a.meanCaptures).toBeGreaterThan(b.meanCaptures);
		expect(base.p95).toBeLessThan(a.p95);
		expect(a.p95).toBeLessThan(b.p95);
	});

	it("the heartbeat stays throttled to once a minute under every schedule (no extra writes)", () => {
		for (const pol of [BASELINE, UNATTENDED_A, UNATTENDED_B]) {
			const m = measure(pol, 300_000);
			const touches = m.requests - m.captures * SUBREQUESTS_PER_IDLE_POLL;
			expect(touches).toBeLessThanOrEqual(Math.ceil(300_000 / ACTIVITY_TOUCH_MS) + 1);
		}
	});
});
