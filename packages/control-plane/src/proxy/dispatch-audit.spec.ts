/**
 * Dispatch audit (add-responses-endpoint 2.2). A two-way comparison on a wire protocol
 * compiles unchanged when a third protocol joins the union and silently routes it to the
 * other arm, so protocol dispatch is an exhaustive `switch` (`assertNever`) instead. This
 * scans both packages' sources for the comparison forms; the sites that are legitimately
 * two-way (a reasoning control's source tag, an effort family, a provider protocol, a
 * single-wire check) are listed below, line for line.
 */
import { readdirSync, readFileSync } from 'node:fs';
import { join, relative, sep } from 'node:path';

const PACKAGES = join(__dirname, '..', '..', '..');
const ROOTS = ['control-plane/src', 'data-plane/src', 'shared/src'];

// The two literals whose comparison reads as "one wire, else the other". `\b` is the closing
// quote, so the provider literals (`openai_responses`, `openai_compatible`) do not match.
const LITERAL = `['"](?:anthropic|openai)['"]`;
const FORMS = new RegExp(
  `(?:===|!==)\\s*${LITERAL}|${LITERAL}\\s*(?:===|!==)|\\?\\s*${LITERAL}\\s*:\\s*${LITERAL}`,
  'g',
);

/** The source line of every match (for a multi-line ternary, the line it starts on). */
function findDispatches(source: string): string[] {
  return [...source.matchAll(FORMS)].map((match) => {
    const start = source.lastIndexOf('\n', match.index) + 1;
    const end = source.indexOf('\n', match.index);
    return source.slice(start, end === -1 ? source.length : end).trim();
  });
}

const ALLOWED: Readonly<Record<string, readonly string[]>> = {
  // A header picks the listing's wire; nothing protocol-typed is being tested.
  'control-plane/src/proxy/models.controller.ts': [
    "req.headers['anthropic-version'] !== undefined ? 'anthropic' : 'openai';",
  ],
  // The `n>1` rule is a Chat Completions field: one wire, no other arm.
  'control-plane/src/proxy/proxy.service.ts': [
    "if (protocol === 'openai' && typeof wireBody === 'object' && wireBody !== null) {",
  ],
  // Provider protocol → effort family.
  'control-plane/src/providers/reasoning-levels.ts': [
    "return protocol === 'anthropic_compatible' ? 'anthropic' : 'openai';",
  ],
  // The source tag of a reasoning control or output config, not the client's wire.
  'data-plane/src/proxy/translate/anthropic.ts': [
    "...(ir.reasoning?.protocol === 'anthropic' ? { thinking: ir.reasoning.thinking } : {}),",
    "...(ir.outputConfig?.protocol === 'anthropic' ? { output_config: ir.outputConfig.value } : {}),",
  ],
  'data-plane/src/proxy/translate/openai.ts': [
    "...(ir.reasoning?.protocol === 'openai' ? { reasoning_effort: ir.reasoning.effort } : {}),",
  ],
  'data-plane/src/proxy/translate/responses.ts': [
    "ir.reasoning?.protocol === 'openai' && typeof ir.reasoning.effort === 'string'",
  ],
  'data-plane/src/routing/structural/features.ts': ["ir.reasoning.protocol === 'openai'"],
  // Thinking metadata field selection. These checks only observe controls on the given wire.
  'shared/src/thinking-trace.ts': [
    "if (wire === 'anthropic') {",
    "const anthropic = wire === 'anthropic';",
    "const direct = wire === 'openai' ? request['reasoning_effort'] : undefined;",
  ],
  // Effort families (two by definition).
  'data-plane/src/proxy/translate/effort.ts': [
    "if (ir.reasoning?.protocol === 'openai' && isUsableEffort(ir.reasoning.effort)) {",
    "if (options.fitSameFamily !== true || targetFamily !== 'openai') {",
    "source.family === 'openai' ? ['reasoning'] : ['outputConfig'];",
    "if (targetFamily === 'anthropic') {",
  ],
  // Adapter family → provider construction.
  'data-plane/src/providers/factory.ts': [
    "if (family === 'anthropic' && config.protocol === 'anthropic_compatible') {",
    "if (family === 'openai' && config.protocol === 'openai_compatible') {",
  ],
};

function sources(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return sources(path);
    return /\.tsx?$/.test(entry.name) && !/\.(spec|test|d)\.tsx?$/.test(entry.name) ? [path] : [];
  });
}

describe('protocol dispatch audit', () => {
  it('finds no two-way protocol comparison outside the allow-list', () => {
    const found: Record<string, string[]> = {};
    for (const file of ROOTS.flatMap((root) => sources(join(PACKAGES, root)))) {
      const lines = findDispatches(readFileSync(file, 'utf8'));
      if (lines.length > 0) found[relative(PACKAGES, file).split(sep).join('/')] = lines;
    }
    expect(found).toEqual(ALLOWED);
  });

  it.each([
    "return protocol === 'openai' ? a : b;",
    "if ('anthropic' !== client.protocol) return;",
    "const name = isMessages\n  ? 'anthropic'\n  : 'openai';",
  ])('recognises %j', (source) => {
    expect(findDispatches(source)).not.toHaveLength(0);
  });
});
