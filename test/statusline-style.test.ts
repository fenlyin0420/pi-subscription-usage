import assert from "node:assert/strict";
import test from "node:test";
import {
	formatUsageStatusline,
	usageStatuslineTone,
	type UsageStatuslineStyle,
} from "../src/status.ts";
import type { UsageReport } from "../src/types.ts";

const nowMs = Date.parse("2026-10-31T14:45:00Z");
const HOUR = 3_600;
const DAY = 86_400;

/** A 5h and a 1w window, resets far enough out to always render countdowns. */
function report(used5h: number, used1w: number): UsageReport {
	return {
		providerId: "openai-codex",
		providerName: "OpenAI Codex",
		capturedAt: nowMs,
		source: "test",
		semantics: { kind: "consumer-subscription", label: "test" },
		buckets: [
			{
				id: "primary",
				label: "5h",
				unit: "percent",
				used: used5h,
				remaining: 100 - used5h,
				limit: 100,
				windowMinutes: 300,
				resetsAt: nowMs / 1_000 + 2 * HOUR + 13 * 60,
			},
			{
				id: "secondary",
				label: "1w",
				unit: "percent",
				used: used1w,
				remaining: 100 - used1w,
				limit: 100,
				windowMinutes: 10_080,
				resetsAt: nowMs / 1_000 + 4 * DAY + 21 * HOUR,
			},
		],
		metrics: [],
	};
}

test("without style hooks the statusline stays plain", () => {
	assert.equal(
		formatUsageStatusline(report(40, 70), undefined, "remaining", nowMs),
		"5h 60% ↻ 2h13m · 1w 30% ↻ 4d21h",
	);
});

test("style hooks colorize every segment and keep the plain text readable", () => {
	const seen: { labels: string[]; percents: [string, number][]; countdowns: string[] } = {
		labels: [],
		percents: [],
		countdowns: [],
	};
	const style: UsageStatuslineStyle = {
		label: (text) => {
			seen.labels.push(text);
			return `[muted]${text}[/]`;
		},
		percent: (text, remainingPercent) => {
			seen.percents.push([text, remainingPercent]);
			return `[tone]${text}[/]`;
		},
		countdown: (text) => {
			seen.countdowns.push(text);
			return `[dim]${text}[/]`;
		},
		separator: (text) => `[sep]${text}[/]`,
	};
	const line = formatUsageStatusline(report(40, 70), undefined, "remaining", nowMs, style);
	assert.equal(
		line,
		"[muted]5h[/] [tone]60%[/] [dim]↻ 2h13m[/][sep] · [/][muted]1w[/] [tone]30%[/] [dim]↻ 4d21h[/]",
	);
	assert.deepEqual(seen.labels, ["5h", "1w"]);
	assert.deepEqual(seen.percents, [
		["60%", 60],
		["30%", 30],
	]);
	assert.deepEqual(seen.countdowns, ["↻ 2h13m", "↻ 4d21h"]);
	// The escape codes never hide the numbers from a plain-text consumer.
	assert.match(line.replace(/\[[^\]]+\]/gu, ""), /^5h 60% ↻ 2h13m · 1w 30% ↻ 4d21h$/u);
});

test("a partial style only decorates the segments it covers", () => {
	const line = formatUsageStatusline(report(40, 70), undefined, "remaining", nowMs, {
		percent: (text) => `(${text})`,
	});
	assert.equal(line, "5h (60%) ↻ 2h13m · 1w (30%) ↻ 4d21h");
});

test("the footer color follows remaining quota in either display mode", () => {
	const tones: [string | undefined, string | undefined][] = [];
	const style: UsageStatuslineStyle = {
		percent: (text, remainingPercent) => {
			tones.push([text, usageStatuslineTone(remainingPercent)]);
			return text;
		},
	};
	// 5h window is nearly used up while the 1w window is healthy.
	formatUsageStatusline(report(95, 10), undefined, "used", nowMs, style);
	assert.deepEqual(tones, [
		["95%", "error"],
		["10%", "success"],
	]);
	formatUsageStatusline(report(95, 10), undefined, "remaining", nowMs, style);
	assert.deepEqual(tones.slice(2), [
		["5%", "error"],
		["90%", "success"],
	]);
});

test("tone thresholds round first so color and number always agree", () => {
	assert.equal(usageStatuslineTone(100), "success");
	assert.equal(usageStatuslineTone(50), "success");
	assert.equal(usageStatuslineTone(49.6), "success");
	assert.equal(usageStatuslineTone(49.4), "warning");
	assert.equal(usageStatuslineTone(20), "warning");
	assert.equal(usageStatuslineTone(19.6), "warning");
	assert.equal(usageStatuslineTone(19.4), "error");
	assert.equal(usageStatuslineTone(0), "error");
});
