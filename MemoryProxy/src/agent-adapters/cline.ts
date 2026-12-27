import { defaultAdapter } from "./default.js";
import type { AgentAdapter } from "./types.js";

// Keep the original model request intact. Exclude IDE context from memory input.
export const clineAdapter: AgentAdapter = {
  ...defaultAdapter,
  agentKind: "cline",
  extractUserText(content) {
    const text = defaultAdapter.extractUserText(content)
      ?.replace(/<environment_details>[\s\S]*?<\/environment_details>/gi, "").trim();
    if (!text) return null;
    return (text.match(/^<task>([\s\S]*)<\/task>$/i)?.[1] ?? text).trim() || null;
  },
};
