import { CLAUDE_CODE_PROJECT_SETTINGS_FILE, CLAUDE_CODE_SETTINGS_FILE } from '@polyrouter/shared';
import { Show, type JSX } from 'solid-js';
import { hashForPage } from '../state/route';
import { useApp } from '../state/context';
import type { Harness } from '../types';
import { BridgeRecipeFor } from './BridgeRecipes';
import { Icon } from './Icon';

/** Where a Claude Code agent's snippet goes, and where its key must never go (add-bridge-dashboard
 * D14, D15). Said once, here, so the key-reveal modal and onboarding step 1 cannot drift. */
function ClaudeCodeCaption(): JSX.Element {
  return (
    <p class="t-caption connect-caption" data-testid="connect-caption">
      Save this as <span class="mono">{CLAUDE_CODE_SETTINGS_FILE}</span>, merged into any{' '}
      <span class="mono">env</span> block already there. Never put the key in a project’s own{' '}
      <span class="mono">{CLAUDE_CODE_PROJECT_SETTINGS_FILE}</span>.
    </p>
  );
}

/**
 * A new agent's connection snippet, and under it what to do next with the batch bridge
 * (add-bridge-dashboard D15; dashboard-core "The connect-agent flow offers the harness's bridge
 * recipe"): the snippet with a control that copies it and nothing else, for a Claude Code agent a
 * line saying where the snippet is saved, and a collapsed disclosure holding the one recipe for
 * the agent's own harness.
 *
 * The disclosure only informs. Bridge-ready is the owner's attestation that the client is set
 * up, and a client that has just been given a key is not set up yet, so it never turns the switch
 * on: it writes nothing, to the agent or to browser storage. Its link opens the Agents page in a
 * NEW tab (the precedent of the subscription picker's links), because the key above is shown
 * once and following a link in this tab would destroy it. A native `<details>`, so it works from
 * the keyboard and with a screen reader as it is, and its open state lives in the element, which
 * goes with the key when the surface closes.
 */
export function ConnectSnippet(props: { snippet: string; harness: Harness }): JSX.Element {
  const app = useApp();
  return (
    <>
      <div style="display:flex;justify-content:flex-end">
        <button
          type="button"
          class="link-accent t-label"
          data-testid="connect-snippet-copy"
          onClick={() => app.copy(props.snippet, 'Snippet copied')}
        >
          Copy snippet
        </button>
      </div>
      <div class="snippet-box" data-testid="connect-snippet">
        {props.snippet}
      </div>
      <Show when={props.harness === 'claude_code'}>
        <ClaudeCodeCaption />
      </Show>
      <details class="br-connect" data-testid="bridge-connect">
        <summary class="t-label">Use this agent with the batch bridge</summary>
        <div class="br-connect-body">
          <BridgeRecipeFor harness={props.harness} />
          <p class="t-caption br-lead">
            Once the client is set up, mark this agent bridge-ready on the Agents page.
          </p>
          <a
            class="btn-ghost"
            style="align-self:flex-start;text-decoration:none"
            href={hashForPage('agents')}
            target="_blank"
            rel="noopener"
            data-testid="bridge-connect-link"
          >
            Open the Agents page <Icon name="externalLink" size={12} />
            <span class="sr-only"> (opens in a new tab)</span>
          </a>
        </div>
      </details>
    </>
  );
}
