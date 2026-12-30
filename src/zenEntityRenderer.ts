/* +++
ET.TypeScriptFile('🍃-e191320a149ba6cf7b84',
  tag_=[],
  created=Time('2026-08-15 11:09:48 +0800')
)
+++ */

import { resolveZefCli, runZef } from './slidesConverter';

const cache = new Map<string, Promise<Record<string, unknown> | null>>();

/** Convert JSON-style literals to their Python/Zef spelling without touching quoted text. */
function normaliseJsonLiteralsForZen(source: string): string {
    let result = '';
    let quote = '';
    let escaped = false;

    for (let index = 0; index < source.length; index += 1) {
        const character = source[index];
        if (quote) {
            result += character;
            if (escaped) escaped = false;
            else if (character === '\\') escaped = true;
            else if (character === quote) quote = '';
            continue;
        }
        if (character === "'" || character === '"') {
            quote = character;
            result += character;
            continue;
        }
        const remaining = source.slice(index);
        if (/^true\b/.test(remaining)) {
            result += 'True';
            index += 3;
        } else if (/^false\b/.test(remaining)) {
            result += 'False';
            index += 4;
        } else if (/^null\b/.test(remaining)) {
            result += 'None';
            index += 3;
        } else {
            result += character;
        }
    }
    return result;
}

/** A fixed program that parses the source as a Zen literal. The source is only data in it, and is never evaluated. */
export function zenParseProgram(source: string): string {
    // parse_zen does not know Graph, so the program itself builds the graph from the parsed content.
    const content = /^Graph\s*\(([\s\S]*)\)$/.exec(source.trim())?.[1];
    const data = Buffer.from(normaliseJsonLiteralsForZen(content ?? source), 'utf8').toString('base64');
    const parsed = `parse_zen(__import__('base64').b64decode('${data}').decode('utf-8'))`;
    return `${content === undefined ? parsed : `Graph(${parsed})`} | to_json_like | to_json | collect`;
}

async function parse(source: string): Promise<Record<string, unknown> | null> {
    try {
        const executable = await resolveZefCli();
        if (!executable) return null;
        const { stdout, exitCode } = await runZef(executable, ['eval', '--quiet', '-'], process.env, 10_000, zenParseProgram(source));
        const value = exitCode === 0 ? JSON.parse(stdout) as unknown : null;
        return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null;
    } catch {
        return null;
    }
}

/** The JSON-shaped value of a Zen entity or Graph literal, for the component dispatcher; null for anything else. */
export function parseZenEntityToJson(source: string): Promise<Record<string, unknown> | null> {
    const literal = source.trim();
    if (!literal.startsWith('ET.') && !/^Graph\s*\(/.test(literal)) return Promise.resolve(null);

    const parsed = cache.get(literal) ?? parse(literal);
    cache.set(literal, parsed);
    return parsed;
}
