import type { MemoryPromptLayer } from "./types.js";

// An immutable ID prefix allows old records and storage schemas to stay unchanged.
export const replacementId = (id?: string | null) => !!id?.startsWith("mp-r-");

export function validStrategy(text: string) {
  return text.trim().length > 0 && text.length <= 2000 &&
    !/[<>\x00-\x08\x0b\x0c\x0e-\x1f]|^\s*#|ignore (all |the )?(previous|above|prior)|system prompt|output format|tool[_ -]?(call|list|access)|write files?|sandbox|token limit|json schema|override (the )?(rules|instructions)/im.test(text);
}

// Replace only focus guidance. File, evidence, privacy and output rules stay in place.
export function replaceFocus(base: string, layer: MemoryPromptLayer, strategy: string) {
  if (!validStrategy(strategy)) return base;
  const sections: Record<MemoryPromptLayer, RegExp[]> = {
    l1: [/^1\. Quality over quantity:.*$/m, /^1\. Aimed at collaboration:\n   - [^\n]+/m],
    l2: [/^Analyse the new memory\.[^\n]+\nExtract the chain[^\n]+/m,
      /^Analyse the new work memories\.[\s\S]*?(?=\n\nNote: project facts)/m],
    l3: [/^Follow the principle of "narrative coherence"[^\n]+/m,
      /^Distil from the L2 scenes[\s\S]*?(?=\n\nProject facts, task status)/m]
  };
  for (const pattern of sections[layer]) {
    if (pattern.test(base)) return base.replace(pattern, () => "Custom focus: " + strategy);
  }
  return base;
}
