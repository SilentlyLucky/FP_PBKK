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
}

export interface WorkspaceOptimizerSystemConditions extends WorkspaceOptimizerGuidanceConditions {
  stage: "decision" | "rewrite";
}

export function workspaceChatNeedsCompareSkill(prompt: string): boolean {
  return /\b(?:compare|comparison|versus|vs\.?|contrast|differences?)\b|(?:bandingkan|perbandingan|dibandingkan|perbedaan|bedakan)/iu.test(
    prompt.normalize("NFKC"),
  );
}

/** Loads only fixed application resources for the Qwen optimizer prompt. */
export function loadWorkspaceOptimizerGuidance(
  conditions: WorkspaceOptimizerGuidanceConditions,
): string {
  const resources =
    conditions.provider && conditions.provider !== "campus_gateway"
      ? [readFileSync(apiOptimizerGuidanceUrl, "utf8").trim()]
      : [
          readFileSync(coreGuidanceUrl, "utf8").trim(),
          readFileSync(catalogUrl, "utf8").trim(),
        ];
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
      ? "Follow the compact action schema in the request. Return only one valid action object."
      : "This is the rewrite stage. Return only the complete replacement prompt as plain text; do not answer the user's task or return a decision object.";
  return `${loadWorkspaceOptimizerGuidance(conditions)}\n\n${stageInstruction}`;
}
