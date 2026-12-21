/** A brief template is one prompt; its `##` headings are the sections (backend: `sections_from_prompt`).
 *  The editor shows titles and extra instructions. The text under each heading is kept, never shown or lost. */
export interface TemplateSection { title: string; instruction: string }
export interface TemplateParts { notes: string; sections: TemplateSection[] }

/** Exactly the backend's `^\s{0,3}#{1,6}\s+(.+)$`: its `\s` crosses lines and only `\n` ends one. */
const HEADING = /(?:^|\n)\s{0,3}#{1,6}\s+([^\n]+)/g;

/** Drops surrounding blank lines only: an indented first line stays indented, or `#` code would become a heading. */
const trimBlank = (text: string) => text.replace(/^(?:[^\S\n]*\n)+/, "").trimEnd();

export function parsePrompt(prompt: string): TemplateParts {
  const found = [...prompt.matchAll(HEADING)];
  if (!found.length) return { notes: trimBlank(prompt), sections: [] };
  return {
    notes: trimBlank(prompt.slice(0, found[0].index)),
    sections: found.map((match, i) => ({
      title: match[1].trim(),
      instruction: trimBlank(prompt.slice(match.index + match[0].length, found[i + 1]?.index)),
    })),
  };
}

export function buildPrompt({ notes, sections }: TemplateParts): string {
  return [trimBlank(notes), ...sections.filter((s) => s.title.trim()).map((s) => `## ${s.title.trim()}\n${trimBlank(s.instruction)}`.trimEnd())]
    .filter(Boolean).join("\n\n");
}
