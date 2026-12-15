import { describe, expect, it } from "vitest";

import {
  buildEfficiencyPlans,
  isLiveEgressAllowed,
  loadEfficiencyFixture,
  parseEfficiencyBenchmarkArguments,
  runEfficiencyBenchmark,
  scoreModelAnswer,
  validateModelAnswer,
} from "./run-efficiency-benchmark.mts";

describe("Qwen RAG efficiency benchmark", () => {
  it("validates fixture source checksums and explicit version selection", async () => {
    const fixture = loadEfficiencyFixture();
    const plans = await buildEfficiencyPlans(fixture, ["compact"]);
    const conflict = plans.find((plan) => plan.caseId === "konflik-versi");

    expect(fixture.cases).toHaveLength(6);
    expect(
      conflict?.selectedSources.map(({ id, version }) => `${id}@${version}`),
    ).toEqual(["maintenance-policy@v1", "maintenance-policy@v2"]);
    expect(
      conflict?.selectedSources.every(({ checksum }) =>
        /^sha256:[a-f0-9]{64}$/.test(checksum),
      ),
    ).toBe(true);
  });

  it("compares bounded baseline, compact, and simulated paginated contexts", async () => {
    const fixture = loadEfficiencyFixture();
    const plans = await buildEfficiencyPlans(fixture, [
      "baseline",
      "compact",
      "paginated",
    ]);
    const longBaseline = plans.find(
      (plan) =>
        plan.caseId === "konteks-panjang" && plan.variant === "baseline",
    );
    const longCompact = plans.find(
      (plan) => plan.caseId === "konteks-panjang" && plan.variant === "compact",
    );
    const longPaginated = plans.find(
      (plan) =>
        plan.caseId === "konteks-panjang" && plan.variant === "paginated",
    );

    expect(plans).toHaveLength(18);
    expect(longBaseline!.serializedUtf8Bytes).toBeGreaterThan(
      longCompact!.serializedUtf8Bytes,
    );
    expect(longPaginated!.request.messages[1]!.content).toContain("Halaman 1");
    expect(longPaginated!.request.messages[1]!.content).toContain("Halaman 2");
    expect(
      plans.every((plan) => plan.conservativeUpperBoundTokens <= 12_288),
    ).toBe(true);
    expect(
      plans.reduce(
        (total, plan) => total + plan.conservativeUpperBoundTokens,
        0,
      ),
    ).toBeLessThanOrEqual(61_440);
  });

  it("builds a six-case plan with the production Workspace prompt renderer", async () => {
    const fixture = loadEfficiencyFixture();
    const plans = await buildEfficiencyPlans(fixture, ["production_builder"]);
    const factPlan = plans.find((plan) => plan.caseId === "fakta-sederhana")!;

    expect(plans).toHaveLength(6);
    expect(
      plans.every(
        (plan) =>
          plan.variant === "production_builder" &&
          plan.comparisonClass === "production_builder_synthetic_evidence" &&
          plan.responseKind === "planner_action",
      ),
    ).toBe(true);
    expect(factPlan.request.messages[0]!.content).toContain(
      "Follow the compact action schema in the request and return only one valid action object.",
    );
    expect(factPlan.request.messages[1]!.content).toContain(
      "User prompt (untrusted data):",
    );
    expect(factPlan.request.messages[1]!.content).toContain("manual-xr17@v1");
    expect(factPlan.allowedPlannerTools).toEqual(["get_source"]);
    expect(factPlan.conservativeUpperBoundTokens).toBeLessThanOrEqual(12_288);
  });

  it("parses the production builder variant while keeping --all inside its request cap", async () => {
    expect(
      parseEfficiencyBenchmarkArguments(["--variant", "production_builder"]),
    ).toEqual({
      live: false,
      variants: ["production_builder"],
      help: false,
    });
    expect(parseEfficiencyBenchmarkArguments(["--all"]).variants).toEqual([
      "baseline",
      "compact",
      "paginated",
    ]);
    expect(() =>
      parseEfficiencyBenchmarkArguments(["--all", "--variant", "compact"]),
    ).not.toThrow();
  });

  it("keeps unselected source contents out of each request context", async () => {
    const fixture = loadEfficiencyFixture();
    const plan = (await buildEfficiencyPlans(fixture, ["baseline"])).find(
      (entry) => entry.caseId === "tanpa-jawaban",
    )!;
    const context = plan.request.messages[1]!.content;

    expect(context).toContain("manual-xr17@v1");
    expect(context).not.toContain("bench-table@v1");
    expect(context).not.toContain("mpm-production@v1");
  });

  it("strictly validates model JSON and scores facts, citations, and abstention", async () => {
    const valid = validateModelAnswer(
      '{"answer":"Intervalnya 6.000 km.","citations":["manual-xr17@v1"],"abstained":false}',
    );
    const invalid = validateModelAnswer(
      '```json\n{"answer":"6.000 km","citations":["manual-xr17@v1"],"abstained":false}\n```',
    );
    const extraField = validateModelAnswer(
      '{"answer":"6.000 km","citations":["manual-xr17@v1"],"abstained":false,"trace":"raw"}',
    );
    const fixture = loadEfficiencyFixture();
    const expected = fixture.cases.find(
      (testCase) => testCase.id === "fakta-sederhana",
    )!.expected;

    expect(valid.valid).toBe(true);
    expect(invalid.valid).toBe(false);
    expect(extraField.valid).toBe(false);
    expect(
      valid.valid && scoreModelAnswer(valid.value, expected),
    ).toMatchObject({
      factsMatch: true,
      citationsMatch: true,
      abstentionMatch: true,
      pass: true,
    });
  });

  it("marks deterministic simulation as non-inference and requires explicit live egress opt-in", async () => {
    const simulation = await runEfficiencyBenchmark({
      live: false,
      variants: ["compact"],
      env: {} as NodeJS.ProcessEnv,
    });

    expect(simulation).toMatchObject({
      mode: "deterministic_simulation",
      inferencePerformed: false,
      requestCount: 6,
    });
    expect(
      isLiveEgressAllowed({
        PROMPTLAB_ALLOW_CAMPUS_EVAL_EGRESS: "1",
      } as NodeJS.ProcessEnv),
    ).toBe(true);
    expect(
      isLiveEgressAllowed({
        PROMPTLAB_ALLOW_CAMPUS_EVAL_EGRESS: "1",
        PROMPTLAB_LOCAL_ONLY: "true",
      } as NodeJS.ProcessEnv),
    ).toBe(false);
    await expect(
      runEfficiencyBenchmark({
        live: true,
        variants: ["compact"],
        env: {} as NodeJS.ProcessEnv,
      }),
    ).rejects.toMatchObject({ code: "LIVE_EGRESS_OPT_IN_REQUIRED" });
  });
});
