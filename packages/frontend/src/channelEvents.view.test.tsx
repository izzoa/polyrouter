/**
 * The channel dialog's event subscriptions (add-bridge-fallback task 9.2): the dashboard mirrors
 * the server's event list, so a channel can subscribe to every event the server emits.
 */
import { render } from 'solid-js/web';
import { afterEach, describe, expect, it } from 'vitest';
import { App } from './App';
import { EVENT_TYPES } from './data/api';
import { createAppStore } from './state/appState';
import { AppProvider } from './state/context';
import { DEFAULT_SESSION, FakeApiClient } from './test/fakeClient';

const flush = async (): Promise<void> => {
  for (let i = 0; i < 8; i++) await new Promise((r) => setTimeout(r, 0));
};

afterEach(() => {
  document.body.innerHTML = '';
});

describe('the channel dialog offers every event', () => {
  it('offers the batch-bridged failure as a subscription and saves it', async () => {
    expect(EVENT_TYPES).toContain('bridge_failed');
    globalThis.history.replaceState(null, '', '/#/settings');
    const fake = new FakeApiClient({ session: DEFAULT_SESSION });
    const store = createAppStore(fake);
    const host = document.createElement('div');
    document.body.appendChild(host);
    render(
      () => (
        <AppProvider store={store}>
          <App live={false} />
        </AppProvider>
      ),
      host,
    );
    await flush();
    store.openModal('channel');
    await flush();
    const labels = [...document.querySelectorAll<HTMLLabelElement>('.modal-card label')];
    const bridged = labels.find((l) => l.textContent?.trim() === 'Batch-bridged request failed');
    expect(bridged).toBeDefined();
    bridged!.querySelector<HTMLInputElement>('input[type="checkbox"]')!.click();
    store.setState('cf', {
      name: 'ops',
      kind: 'apprise',
      appriseUrls: 'ntfy://homelab/polyrouter',
    });
    await flush();
    document.querySelector<HTMLButtonElement>('.modal-card .btn-primary')!.click();
    await flush();
    const saved = fake.callLog.find((c) => c.method === 'createChannel');
    expect((saved?.args[0] as { eventsSubscribed: string[] }).eventsSubscribed).toContain(
      'bridge_failed',
    );
  });
});
