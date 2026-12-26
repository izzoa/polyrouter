/** The client-settings recipes for the batch bridge (add-batch-bridge, design D20 and
 * *Client-settings recipes*): the ONE source the dashboard's Agents page renders and the docs
 * (`docs/batch-bridge.md`) mirror verbatim, so the two can never describe different settings.
 * Browser-safe (root entry), pure data and two small pure helpers.
 *
 * A bridged request can wait minutes to hours for a batch result, so a client has to be set up
 * to keep waiting. Every recipe points the client at polyrouter with a `poly_…` agent key,
 * names the bridged tier key as the model, and expects the agent to be marked bridge-ready.
 * The values below are drafts until the live probes (tasks 17.1–17.2) confirm them; the docs
 * ship only probe-verified values, and the probe outcomes land here first.
 *
 * Copy follows the dashboard voice (sentence case, curly apostrophes, no exclamation marks)
 * because the Agents page shows these strings as written. */
import { HARNESS_TYPES, type HarnessType } from './harness';

/** The request header that declares how long a client will hold one attempt, in seconds. A
 * declared hold below the 60 s reap floor makes the bridge answer with the short retryable
 * hold even where the client's User-Agent gives nothing away. */
const BRIDGE_HOLD_HEADER = 'x-polyrouter-bridge-hold';

/** One recipe per client the bridge has been worked out for. The `claude_code` harness opens
 * on the Claude Code recipe; because Claude Code is a client an agent of any harness may run,
 * the panel offers that recipe to every agent. */
export const BRIDGE_RECIPE_IDS = [
  'claude_code',
  'openai_sdk',
  'anthropic_sdk',
  'langchain',
  'vercel_ai_sdk',
] as const;
export type BridgeRecipeId = (typeof BRIDGE_RECIPE_IDS)[number];

/** Where a setting lives: an environment variable, a request header, or an SDK option. */
export type BridgeSettingKind = 'env' | 'header' | 'option';

/** One setting as data. `name` and `value` are the literal text a person types; `note` says
 * why in one sentence. */
export interface BridgeSetting {
  kind: BridgeSettingKind;
  name: string;
  value: string;
  note: string;
}

/** Settings that go together. A recipe with two ways to the same end (hold a stream, or retry
 * the short hold) lists each as its own group; `title` is null for a recipe with just one. */
export interface BridgeRecipeGroup {
  title: string | null;
  settings: readonly BridgeSetting[];
}

export interface BridgeRecipe {
  id: BridgeRecipeId;
  label: string;
  /** The oldest client version the recipe works with, or null where it has no such floor. */
  minVersion: string | null;
  /** One sentence on what the client does with the bridge. */
  summary: string;
  groups: readonly BridgeRecipeGroup[];
  /** Settings to leave alone, each with the reason, written as a sentence. Never a setting
   * the recipe itself applies. */
  avoid: readonly string[];
  /** Further facts about the client, one sentence each. */
  notes: readonly string[];
}

const env = (name: string, value: string, note: string): BridgeSetting => ({
  kind: 'env',
  name,
  value,
  note,
});
const header = (value: string, note: string): BridgeSetting => ({
  kind: 'header',
  name: BRIDGE_HOLD_HEADER,
  value,
  note,
});
const option = (name: string, value: string, note: string): BridgeSetting => ({
  kind: 'option',
  name,
  value,
  note,
});

/** How many retries cover how long: each retry on the short hold spends about a minute (a
 * 50 s hold plus the `Retry-After`), so this many reach about eight hours. */
const MANY_RETRIES = '500';

export const BRIDGE_RECIPES: Readonly<Record<BridgeRecipeId, BridgeRecipe>> = {
  claude_code: {
    id: 'claude_code',
    label: 'Claude Code',
    minVersion: '2.1.311',
    summary: 'Best for unattended agents. Claude Code retries the short hold by itself.',
    groups: [
      {
        title: null,
        settings: [
          env('ANTHROPIC_BASE_URL', '<polyrouter origin>', 'Points the client at polyrouter.'),
          env('ANTHROPIC_AUTH_TOKEN', '<agent key>', 'This agent’s poly_… key.'),
          env('ANTHROPIC_MODEL', '<tier key>', 'Names the bridged tier.'),
          env(
            'ANTHROPIC_DEFAULT_HAIKU_MODEL',
            '<synchronous model or tier>',
            'Keeps background calls off the bridge, so they never wait on a batch.',
          ),
          env('CLAUDE_CODE_RETRY_WATCHDOG', '1', 'Keeps retrying through a long wait.'),
          env(
            'CLAUDE_CODE_RETRY_WATCHDOG_MAX_WAIT_MS',
            '90000000',
            'About 25 hours, longer than the 24-hour batch window.',
          ),
          env(
            'CLAUDE_CODE_DISABLE_NONSTREAMING_FALLBACK',
            '1',
            'Stops it falling back to a call that is not streamed.',
          ),
          env(
            'CLAUDE_CODE_MAX_OUTPUT_TOKENS',
            '8192',
            'A modest cap shrinks the amount reserved for each turn.',
          ),
          env(
            'ANTHROPIC_CUSTOM_HEADERS',
            `'${BRIDGE_HOLD_HEADER}: 50'`,
            'Makes the 50-second hold explicit even when the User-Agent is rewritten.',
          ),
        ],
      },
    ],
    avoid: [
      'Don’t set API_TIMEOUT_MS=0. It fails every request before 2.1.305, and a 50-second hold doesn’t need it.',
      'Don’t set a fallback model, and keep prompt caching on.',
    ],
    notes: [
      'Needs Claude Code 2.1.311 or later, the first version that follows x-should-retry.',
      'To keep a five-minute cache setting (FORCE_PROMPT_CACHING_5M or CLAUDE_CODE_PROMPT_CACHE_TTL=5m) on a tier set to 1h, add x-polyrouter-cache-ttl: keep on its own line of ANTHROPIC_CUSTOM_HEADERS. That variable is one value, so keep the hold line that is already there.',
    ],
  },
  openai_sdk: {
    id: 'openai_sdk',
    label: 'OpenAI SDK',
    minVersion: null,
    summary: 'Python and Node. Stream the call and let the SDK retry.',
    groups: [
      {
        title: null,
        settings: [
          option(
            'stream',
            'True',
            'A held stream sends keepalive comments, so the connection stays up.',
          ),
          option(
            'max_retries',
            MANY_RETRIES,
            'Each retry covers about a minute, so this reaches about eight hours.',
          ),
          option('timeout', '120', 'Keep it at 60 seconds or more.'),
        ],
      },
    ],
    avoid: [],
    notes: [
      'Without streaming, every attempt is a 50-second hold that ends in a 429, so max_retries sets how long it waits.',
      'An error inside a stream, such as one during a deploy, isn’t retried by the SDK. Have the agent loop send the turn again. Re-sending is free.',
    ],
  },
  anthropic_sdk: {
    id: 'anthropic_sdk',
    label: 'Anthropic SDK',
    minVersion: null,
    summary: 'Python and TypeScript. Stream the call and let the SDK retry.',
    groups: [
      {
        title: null,
        settings: [
          option(
            'stream',
            'True',
            'A held stream sends keepalive comments, so the connection stays up.',
          ),
          option(
            'max_retries',
            MANY_RETRIES,
            'Each retry covers about a minute, so this reaches about eight hours.',
          ),
        ],
      },
    ],
    avoid: [],
    notes: [
      'A call that is not streamed, with a large max_tokens, is refused by the SDK unless you set an explicit timeout.',
      'The SDK’s stream parser ignores the comments sent before the first event.',
    ],
  },
  langchain: {
    id: 'langchain',
    label: 'LangChain',
    minVersion: null,
    summary: 'Pick one: hold the stream with a longer chunk timeout, or retry the short hold.',
    groups: [
      {
        title: 'Hold the stream',
        settings: [
          env(
            'LANGCHAIN_OPENAI_STREAM_CHUNK_TIMEOUT_S',
            '86400',
            'ChatOpenAI gives up on a stream after 120 seconds without a chunk. Raise it above the longest turn.',
          ),
        ],
      },
      {
        title: 'Retry the short hold',
        settings: [
          header('50', 'Send it through default_headers.'),
          option('max_retries', MANY_RETRIES, 'It then loops on the 429 until the result arrives.'),
        ],
      },
    ],
    avoid: [],
    notes: ['ChatAnthropic follows the Anthropic SDK recipe.'],
  },
  vercel_ai_sdk: {
    id: 'vercel_ai_sdk',
    label: 'Vercel AI SDK',
    minVersion: null,
    summary: 'Retry the short hold with a high retry count.',
    groups: [
      {
        title: null,
        settings: [
          option(
            'maxRetries',
            MANY_RETRIES,
            'Each retry covers about a minute, so this reaches about eight hours.',
          ),
          header('50', 'Optional. Makes the short hold explicit.'),
        ],
      },
    ],
    avoid: ['Don’t set timeout.chunk below the keepalive interval.'],
    notes: ['Whether the SDK follows Retry-After on a 429 is still being checked.'],
  },
};

/** The two ways a client can meet the bridge, which every client has to meet one of. */
export interface BridgeClientContract {
  title: string;
  intro: string;
  paths: readonly { id: 'short_hold' | 'held_stream'; title: string; text: string }[];
}

export const BRIDGE_CLIENT_CONTRACT: BridgeClientContract = {
  title: 'What every bridged client has to do',
  intro:
    'A bridged request can take minutes to hours, so the client has to keep waiting instead of giving up. It can do that in one of two ways.',
  paths: [
    {
      id: 'short_hold',
      title: 'Retry a short hold',
      text: 'polyrouter holds each attempt for at most 50 seconds, then answers 429 with Retry-After and x-should-retry: true. The client retries for as long as a turn can take, and every retry attaches to the same paid job.',
    },
    {
      id: 'held_stream',
      title: 'Hold a stream',
      text: 'polyrouter sends only comment keepalives on a stream until the result arrives. The client keeps the stream open and doesn’t time out while it waits.',
    },
  ],
};

/** Codex speaks `/v1/responses`, which polyrouter serves but never through the bridge: a tier
 * reserved for batch is refused there. Said in the panel for every agent. */
export const BRIDGE_CODEX_NOTE =
  'Codex cannot use the bridge. polyrouter serves /v1/responses, but not through the bridge: a tier reserved for batch answers 400 batch_reserved_tier there.';

/** What the bridge records about a provider whose batch API takes text only (add-batch-bridge,
 * design D20 and the P5 probe): the Routing page's confirm dialog states it before a tier is
 * bridged. It lives beside the recipes so the live probe (task 17.3) edits ONE file: a probe
 * that finds tool calls working or broken changes `toolCalls` and `toolCallsText` here, and the
 * dialog follows. Today OpenRouter is the only such provider. */
export interface BridgeTextOnlyProvider {
  label: string;
  /** What a request carrying an image gets: it is not sent to this provider's entry, and starts
   * on the next entry that takes images where the tier has one (add-bridge-fallback). */
  imageText: string;
  /** What the probe has established about tool calls through this provider's batch API. */
  toolCalls: 'unverified' | 'verified' | 'broken';
  toolCallsText: string;
}

/** The base-URL hosts that reach such a provider, keyed to its entry below. The dashboard reads
 * a provider row's base URL, not a server flag, so it needs the host. `bridge-recipes.test.ts`
 * pins each host to the server's own provider-family rule (`deriveProviderFamily`), so a family
 * the server remaps cannot leave this list stating a limit for the wrong provider. */
export const BRIDGE_TEXT_ONLY_HOSTS: Readonly<Record<string, 'openrouter'>> = {
  'openrouter.ai': 'openrouter',
};

export const BRIDGE_TEXT_ONLY_PROVIDERS: Readonly<Record<'openrouter', BridgeTextOnlyProvider>> = {
  openrouter: {
    label: 'OpenRouter',
    imageText:
      'OpenRouter’s batch API takes text only, so a request that carries an image isn’t sent to it. It starts on the next entry that takes images, or is refused if none does.',
    toolCalls: 'unverified',
    toolCallsText:
      'Tool calls through OpenRouter’s batch API aren’t verified yet. Try one with your agent before you rely on it.',
  },
};

/** What the bridge states about a provider whose batch API can refuse a cancel
 * (fix-openrouter-batch-visibility-lag, design D10): an organization can have batch cancellation
 * turned off, so a deadline cannot cut an attempt there. A sibling of the text-only table, not an
 * overload of it: it answers a different question (whose DEADLINE cancel can be refused), and the
 * two tables may name different hosts as the probes learn more. Static per provider family; the
 * dashboard cannot know an organization's setting, so it never states more than "can". */
export interface BridgeCancelLimitedProvider {
  label: string;
  /** The dialog's sentence: what a refused deadline cancel means for the turn and the bill. */
  cancelText: string;
}

/** The base-URL hosts that reach such a provider, keyed to its entry below, pinned to the server's
 * own provider-family rule in `bridge-recipes.test.ts` like `BRIDGE_TEXT_ONLY_HOSTS`. */
export const BRIDGE_CANCEL_LIMITED_HOSTS: Readonly<Record<string, 'openrouter'>> = {
  'openrouter.ai': 'openrouter',
};

export const BRIDGE_CANCEL_LIMITED_PROVIDERS: Readonly<
  Record<'openrouter', BridgeCancelLimitedProvider>
> = {
  openrouter: {
    label: 'OpenRouter',
    cancelText:
      'OpenRouter lets an organization turn batch cancellation off. Where it is off, the deadline cancel is refused, the attempt keeps running to OpenRouter’s own end and is charged for what it completes, and the next entry is tried only if it then fails.',
  },
};

/** What a harness opens on: one of the recipes, or the client contract for a harness no
 * recipe covers. */
export const BRIDGE_CONTRACT_KEY = 'contract';
export type BridgeRecipeKey = BridgeRecipeId | typeof BRIDGE_CONTRACT_KEY;

/** Every harness type, mapped to its recipe or to the client contract. Typed as a full
 * record over `HarnessType`, so a harness added later fails to compile until it is placed
 * here, and none can be left to open on an empty panel. */
export const HARNESS_BRIDGE_RECIPE: Readonly<Record<HarnessType, BridgeRecipeKey>> = {
  openai_sdk: 'openai_sdk',
  anthropic_sdk: 'anthropic_sdk',
  claude_code: 'claude_code',
  vercel_ai_sdk: 'vercel_ai_sdk',
  langchain: 'langchain',
  openclaw: BRIDGE_CONTRACT_KEY,
  hermes: BRIDGE_CONTRACT_KEY,
  curl: BRIDGE_CONTRACT_KEY,
};

/** The key a harness opens on. A harness the table does not know (a newer server's) opens on
 * the contract, never on nothing. */
export function bridgeRecipeKeyFor(harness: string): BridgeRecipeKey {
  return (HARNESS_TYPES as readonly string[]).includes(harness)
    ? HARNESS_BRIDGE_RECIPE[harness as HarnessType]
    : BRIDGE_CONTRACT_KEY;
}

/** The literal text of a setting, as written in the dashboard and the docs: `NAME=value` for
 * an environment variable or an option, `name: value` for a header. The docs' mirror check
 * looks for exactly this string. */
export function bridgeSettingText(setting: BridgeSetting): string {
  return setting.kind === 'header'
    ? `${setting.name}: ${setting.value}`
    : `${setting.name}=${setting.value}`;
}

/** Every setting a recipe applies, across its groups. */
export function bridgeRecipeSettings(recipe: BridgeRecipe): readonly BridgeSetting[] {
  return recipe.groups.flatMap((g) => g.settings);
}
