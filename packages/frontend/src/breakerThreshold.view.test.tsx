/**
 * The Settings breaker card (add-breaker-threshold-setting; dashboard-config "An admin sets
 * the breaker threshold on the Settings page").
 */
import { render } from 'solid-js/web';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { App } from './App';
import { createAppStore } from './state/appState';
import { AppProvider } from './state/context';
import { DEFAULT_SESSION, FakeApiClient } from './test/fakeClient';
import { labelText } from './test/labelText';

let dispose: (() => void) | undefined;
afterEach(() => {
  dispose?.();
  dispose = undefined;
  document.body.innerHTML = '';
  location.hash = '';
});

const flush = (): Promise<void> => new Promise((r) => setTimeout(r, 0));

async function openSettings(fake: FakeApiClient): Promise<HTMLElement> {
  const host = document.createElement('div');
  document.body.append(host);
  const store = createAppStore(fake);
  dispose = render(
    () => (
      <AppProvider store={store}>
        <App live={false} />
      </AppProvider>
    ),
    host,
  );
  await flush();
  [...host.querySelectorAll<HTMLElement>('.nav-item span')]
    .find((el) => el.textContent === 'Settings')
    ?.click();
  await flush();
  return host;
}

const card = (host: HTMLElement) => host.querySelector<HTMLElement>('.rs-breaker')!;
const input = (host: HTMLElement) => card(host).querySelector<HTMLInputElement>('input')!;
const button = (host: HTMLElement, label: string) =>
  [...card(host).querySelectorAll('button')].find((b) => labelText(b) === label);
const effective = (host: HTMLElement) =>
  card(host).querySelector('.rs-breaker-effective')?.textContent;
const type = (host: HTMLElement, value: string): void => {
  const field = input(host);
  field.value = value;
  field.dispatchEvent(new InputEvent('input', { bubbles: true }));
};

describe('breaker threshold card', () => {
  it('saves a value from the setting and then resets it', async () => {
    const fake = new FakeApiClient();
    const save = vi.spyOn(fake, 'adminSetBreaker');
    const host = await openSettings(fake);
    expect(effective(host)).toBe('Opens after 5 · default');
    expect(input(host).value).toBe('5');
    expect(button(host, 'Reset')).toBeUndefined();

    type(host, '3');
    button(host, 'Save')!.click();
    await flush();
    expect(save).toHaveBeenLastCalledWith(3);
    expect(effective(host)).toBe('Opens after 3 · saved setting');
    expect(input(host).value).toBe('3');

    button(host, 'Reset')!.click();
    await flush();
    expect(save).toHaveBeenLastCalledWith(null);
    expect(effective(host)).toBe('Opens after 5 · default');
    expect(input(host).value).toBe('5');
    expect(button(host, 'Reset')).toBeUndefined();
  });

  it('names the variable when the value comes from the environment', async () => {
    const host = await openSettings(
      new FakeApiClient({ breaker: { threshold: 4, source: 'env' } }),
    );
    expect(effective(host)).toBe('Opens after 4 · from PROXY_BREAKER_THRESHOLD');
  });

  it('refuses values outside 1 to 100 without calling the API', async () => {
    const fake = new FakeApiClient();
    const host = await openSettings(fake);
    for (const bad of ['', '0', '101', '2.5', 'abc', '-1']) {
      type(host, bad);
      button(host, 'Save')!.click();
      await flush();
      expect(input(host).getAttribute('aria-invalid'), bad).toBe('true');
      expect(card(host).textContent).toContain('Enter a whole number from 1 to 100.');
    }
    expect(fake.calls).not.toContain('adminSetBreaker');
    type(host, '100');
    expect(input(host).getAttribute('aria-invalid')).toBeNull();
  });

  it('keeps the draft and says why when a save fails', async () => {
    const fake = new FakeApiClient();
    vi.spyOn(fake, 'adminSetBreaker').mockRejectedValueOnce(new Error('store unavailable'));
    const host = await openSettings(fake);
    type(host, '7');
    button(host, 'Save')!.click();
    await flush();
    expect(card(host).querySelector('[role="alert"]')?.textContent).toContain('store unavailable');
    expect(input(host).value).toBe('7');
    expect(effective(host)).toBe('Opens after 5 · default');
  });

  it('offers Retry after a failed read', async () => {
    const fake = new FakeApiClient();
    vi.spyOn(fake, 'adminGetBreaker').mockRejectedValueOnce(new Error('settings unavailable'));
    const host = await openSettings(fake);
    expect(card(host).querySelector('[role="alert"]')?.textContent).toContain(
      'settings unavailable',
    );
    expect(card(host).querySelector('input')).toBeNull();
    button(host, 'Retry')!.click();
    await flush();
    expect(input(host).value).toBe('5');
  });

  it.each([
    ['a member', { ...DEFAULT_SESSION, role: null }],
    ['cloud mode', { ...DEFAULT_SESSION, mode: 'cloud' as const }],
  ])('shows no control to %s and never calls the API', async (_name, session) => {
    const fake = new FakeApiClient({ session });
    const host = await openSettings(fake);
    expect(host.querySelector('.rs-breaker')).toBeNull();
    expect(fake.calls).not.toContain('adminGetBreaker');
  });
});
