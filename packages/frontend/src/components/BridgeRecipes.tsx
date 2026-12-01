import { For, Show, type JSX } from 'solid-js';
import {
  BRIDGE_CLIENT_CONTRACT,
  BRIDGE_CODEX_NOTE,
  BRIDGE_CONTRACT_KEY,
  BRIDGE_RECIPES,
  BRIDGE_RECIPE_IDS,
  bridgeRecipeKeyFor,
  bridgeSettingText,
  type BridgeRecipe,
  type BridgeRecipeKey,
} from '@polyrouter/shared';

/** The sections the panel lists, in order: the agent's own harness first (its recipe, or the
 * client contract where no recipe covers the harness), then every other recipe, then the
 * contract. A harness the table does not know opens on the contract, never on nothing. */
export function recipeOrder(harness: string): BridgeRecipeKey[] {
  const first = bridgeRecipeKeyFor(harness);
  const all: BridgeRecipeKey[] = [...BRIDGE_RECIPE_IDS, BRIDGE_CONTRACT_KEY];
  return [first, ...all.filter((k) => k !== first)];
}

/** One recipe: the sentence on what the client does, its settings (each the literal text a
 * person types, with the reason beneath), what to leave alone, and any further facts. The
 * settings come from `@polyrouter/shared`, the one source the docs mirror. */
function Recipe(props: { recipe: BridgeRecipe }): JSX.Element {
  return (
    <div class="br-body">
      <p class="t-dense br-lead">{props.recipe.summary}</p>
      <For each={props.recipe.groups}>
        {(group) => (
          <div class="br-group">
            <Show when={group.title}>
              <div class="t-label br-group-title">{group.title}</div>
            </Show>
            <ul class="br-settings">
              <For each={group.settings}>
                {(s) => (
                  <li>
                    <span class="mono t-dense br-code">{bridgeSettingText(s)}</span>
                    <span class="t-caption br-note">{s.note}</span>
                  </li>
                )}
              </For>
            </ul>
          </div>
        )}
      </For>
      <Show when={props.recipe.avoid.length > 0}>
        <div class="br-group">
          <div class="t-label br-group-title">Leave alone</div>
          <ul class="br-list t-caption">
            <For each={props.recipe.avoid}>{(line) => <li>{line}</li>}</For>
          </ul>
        </div>
      </Show>
      <Show when={props.recipe.notes.length > 0}>
        <ul class="br-list t-caption">
          <For each={props.recipe.notes}>{(line) => <li>{line}</li>}</For>
        </ul>
      </Show>
    </div>
  );
}

/** The client contract: what every bridged client has to do, whichever way it does it. */
function Contract(): JSX.Element {
  return (
    <div class="br-body">
      <p class="t-dense br-lead">{BRIDGE_CLIENT_CONTRACT.intro}</p>
      <For each={BRIDGE_CLIENT_CONTRACT.paths}>
        {(path) => (
          <div class="br-group">
            <div class="t-label br-group-title">{path.title}</div>
            <p class="t-caption br-lead">{path.text}</p>
          </div>
        )}
      </For>
    </div>
  );
}

/**
 * The client recipes for the batch bridge, opened in place under an agent's row
 * (add-batch-bridge, dashboard-core "Agents are managed from the dashboard").
 *
 * The agent's own recipe is the first section and open; the others follow, each a native
 * disclosure so the panel stays short and works with the keyboard and a screen reader as is.
 * A harness no recipe covers opens on the client contract, so the panel is never empty, and
 * every agent's panel says that Codex cannot use the bridge.
 */
export function BridgeRecipes(props: {
  id: string;
  agentName: string;
  harness: string;
}): JSX.Element {
  const order = (): BridgeRecipeKey[] => recipeOrder(props.harness);
  return (
    <section
      id={props.id}
      class="br-panel"
      aria-label={`Client recipes for ${props.agentName}`}
      data-testid="bridge-recipes"
    >
      <For each={order()}>
        {(key, i) => (
          <details class="br-section" open={i() === 0} data-recipe={key}>
            <summary class="t-label">
              {key === BRIDGE_CONTRACT_KEY
                ? BRIDGE_CLIENT_CONTRACT.title
                : BRIDGE_RECIPES[key].label}
            </summary>
            {key === BRIDGE_CONTRACT_KEY ? <Contract /> : <Recipe recipe={BRIDGE_RECIPES[key]} />}
          </details>
        )}
      </For>
      <p class="t-caption br-codex">{BRIDGE_CODEX_NOTE}</p>
    </section>
  );
}

/**
 * One recipe, an agent's own, with no list around it (add-bridge-dashboard D15): what the
 * connect-agent flow shows under a new agent's snippet. It is `recipeOrder(harness)[0]`, so a
 * `claude_code` agent reads the Claude Code recipe, an `openai_sdk` agent the OpenAI SDK recipe
 * and a harness no recipe covers the client contract. It carries no sentence the recipe does not
 * already carry (the Codex note belongs to the panel on the Agents page, which is unchanged).
 */
export function BridgeRecipeFor(props: { harness: string }): JSX.Element {
  const key = (): BridgeRecipeKey => recipeOrder(props.harness)[0] ?? BRIDGE_CONTRACT_KEY;
  return (
    <div data-testid="bridge-recipe-single" data-recipe={key()}>
      <Show when={bridgeRecipeOf(key())} fallback={<Contract />} keyed>
        {(recipe) => <Recipe recipe={recipe} />}
      </Show>
    </div>
  );
}

/** The recipe a key names, or null for the client contract's key. */
function bridgeRecipeOf(key: BridgeRecipeKey): BridgeRecipe | null {
  return key === BRIDGE_CONTRACT_KEY ? null : BRIDGE_RECIPES[key];
}
