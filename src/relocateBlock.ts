/** The fence names of blocks that can run, and the language each one means. */
export const RUNNABLE: Record<string, string> = {
    python: 'python', py: 'python',
    rust: 'rust', rs: 'rust',
    javascript: 'javascript', js: 'javascript',
    typescript: 'typescript', ts: 'typescript',
    svelte: 'svelte',
};

/** For use inside a regular expression with the flag i. */
export const RUNNABLE_FENCE = Object.keys(RUNNABLE).join('|');

/**
 * Find a block again in a document that may have changed while the block ran:
 * same number and same code; else the only block with this code and language; else null.
 * Whitespace is ignored, because the preview shows code of an indented fence without its indentation.
 */
export function relocateBlock<B extends { blockId: number; code: string; language: string }>(
    blocks: B[], blockId: number, code: string, language: string
): B | null {
    const key = (code: string, language: string) =>
        `${RUNNABLE[language.toLowerCase()]} ${code.replace(/\s+/g, ' ').trim()}`;
    const same = blocks.filter(block => key(block.code, block.language) === key(code, language));
    return same.find(block => block.blockId === blockId) ?? (same.length === 1 ? same[0] : null);
}
