/** A brief template is one prompt; its `##` headings are the sections (backend: `sections_from_prompt`).
 *  The editor shows titles and extra instructions. The text under each heading is kept, never shown or lost. */
export interface TemplateSection { title: string; instruction: string }
export interface TemplateParts { notes: string; sections: TemplateSection[] }

const HEADING = /^ {0,3}#{1,6}[ \t]+(\S.*)$/gm;

export function parsePrompt(prompt: string): TemplateParts {
  const found = [...prompt.matchAll(HEADING)];
  if (!found.length) return { notes: prompt.trim(), sections: [] };
  return {
    notes: prompt.slice(0, found[0].index).trim(),
    sections: found.map((match, i) => ({
      title: match[1].trim(),
      instruction: prompt.slice(match.index + match[0].length, found[i + 1]?.index).trim(),
    })),
  };
}

export function buildPrompt({ notes, sections }: TemplateParts): string {
  return [notes.trim(), ...sections.filter((s) => s.title.trim()).map((s) => `## ${s.title.trim()}\n${s.instruction}`.trim())]
    .filter(Boolean).join("\n\n");
}
