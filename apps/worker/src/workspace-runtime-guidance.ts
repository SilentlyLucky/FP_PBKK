import { readFileSync } from "node:fs";

const coreGuidanceUrl = new URL(
  "../runtime-guidance/AGENTS.md",
  import.meta.url,
);
const catalogUrl = new URL("../runtime-guidance/SKILL.md", import.meta.url);
const ragSkillUrl = new URL(
  "../runtime-guidance/skills/rag/SKILL.md",
  import.meta.url,
);
const toolsSkillUrl = new URL(
  "../runtime-guidance/skills/tools/SKILL.md",
  import.meta.url,
);
const rewriteSkillUrl = new URL(
  "../runtime-guidance/skills/rewrite/SKILL.md",
  import.meta.url,
);
const apiRewriteSkillUrl = new URL(
  "../runtime-guidance/skills/api-rewrite/SKILL.md",
  import.meta.url,
);
const compareSkillUrl = new URL(
  "../runtime-guidance/skills/compare/SKILL.md",
  import.meta.url,
);
const apiOptimizerGuidanceUrl = new URL(
  "../runtime-guidance/API_OPTIMIZER.md",
  import.meta.url,
);

export interface WorkspaceOptimizerGuidanceConditions {
  hasSelectedSources: boolean;
  compareTask: boolean;
  provider?: string;
  stage?: "decision" | "rewrite" | "review";
}

export interface WorkspaceOptimizerSystemConditions extends WorkspaceOptimizerGuidanceConditions {
  stage: "decision" | "rewrite" | "review";
}

export function workspaceChatNeedsCompareSkill(prompt: string): boolean {
  return /\b(?:compare|comparison|versus|vs\.?|contrast|differences?)\b|(?:bandingkan|perbandingan|dibandingkan|perbedaan|bedakan|mana\s+yang\s+lebih\s+(?:cocok|baik|bagus|tepat))/iu.test(
    prompt.normalize("NFKC"),
  );
}

/** Loads only fixed application resources for the Qwen optimizer prompt. */
export function loadWorkspaceOptimizerGuidance(
  conditions: WorkspaceOptimizerGuidanceConditions,
): string {
  const apiProvider =
    Boolean(conditions.provider) && conditions.provider !== "campus_gateway";
  const resources = apiProvider
    ? [readFileSync(apiOptimizerGuidanceUrl, "utf8").trim()]
    : [
        readFileSync(coreGuidanceUrl, "utf8").trim(),
        readFileSync(catalogUrl, "utf8").trim(),
      ];
  // Stage skills keep stage-only detail out of the always-loaded core.
  if (conditions.stage === "decision") {
    resources.push(readFileSync(toolsSkillUrl, "utf8").trim());
  } else if (conditions.stage === "rewrite" || conditions.stage === "review") {
    resources.push(
      readFileSync(
        apiProvider ? apiRewriteSkillUrl : rewriteSkillUrl,
        "utf8",
      ).trim(),
    );
  }
  if (conditions.hasSelectedSources) {
    resources.push(readFileSync(ragSkillUrl, "utf8").trim());
  }
  if (conditions.compareTask) {
    resources.push(readFileSync(compareSkillUrl, "utf8").trim());
  }
  return resources.join("\n\n");
}

export function buildWorkspaceOptimizerSystemMessage(
  conditions: WorkspaceOptimizerSystemConditions,
): string {
  const stageInstruction =
    conditions.stage === "decision"
      ? "This is the planner stage. Decide whether to search, rewrite, keep the prompt unchanged, or ask one clarification. Do not solve the user's task. Follow the compact action schema in the request and return only one valid action object."
      : conditions.stage === "rewrite"
        ? "This is the editor stage. Return only the complete replacement prompt as plain text; do not answer the user's task or return a decision object."
        : "This is the verifier stage. Compare the original prompt with the optimizer candidate and follow the strict review schema in the request. Do not answer the user's task.";
  return `${loadWorkspaceOptimizerGuidance(conditions)}\n\n${stageInstruction}`;
}
