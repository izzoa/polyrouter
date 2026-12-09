import { createSignal } from 'solid-js';
import { render } from 'solid-js/web';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Segmented } from './Segmented';

const OPTIONS = [
  { id: 'requests' as const, label: 'requests' },
  { id: 'model' as const, label: 'by model' },
];

function mount(group?: string) {
  const host = document.createElement('div');
  document.body.appendChild(host);
  const onChange = vi.fn();
  const [value, setValue] = createSignal<'requests' | 'model'>('requests');
  const dispose = render(
    () => (
      <Segmented
        options={OPTIONS}
        value={value()}
        onChange={(v) => {
          onChange(v);
          setValue(v);
        }}
        {...(group === undefined ? {} : { group })}
      />
    ),
    host,
  );
  return {
    host,
    onChange,
    track: host.querySelector('.seg-track') as HTMLElement,
    buttons: (): HTMLButtonElement[] => [...host.querySelectorAll('button')],
    dispose: () => {
      dispose();
      host.remove();
    },
  };
}

afterEach(() => {
  document.body.innerHTML = '';
});

describe('<Segmented> group name (add-model-stack-chart D4, task 3.3)', () => {
  it('names the track as a group when given a group name, its options still aria-pressed', () => {
    const m = mount('Chart view');
    expect(m.track.getAttribute('role')).toBe('group');
    expect(m.track.getAttribute('aria-label')).toBe('Chart view');
    expect(m.host.querySelector('[role="group"][aria-label="Chart view"]')).toBe(m.track);
    expect(m.buttons().map((b) => [b.textContent, b.getAttribute('aria-pressed')])).toEqual([
      ['requests', 'true'],
      ['by model', 'false'],
    ]);
    m.buttons()[1]?.click();
    expect(m.onChange).toHaveBeenCalledWith('model');
    expect(m.buttons().map((b) => b.getAttribute('aria-pressed'))).toEqual(['false', 'true']);
    // The name stays on the track, which is not re-created by the selection.
    expect(m.host.querySelector('.seg-track')).toBe(m.track);
    expect(m.track.getAttribute('aria-label')).toBe('Chart view');
    m.dispose();
  });

  it('renders an unnamed caller exactly as before: no role, no label', () => {
    const m = mount();
    expect(m.track.hasAttribute('role')).toBe(false);
    expect(m.track.hasAttribute('aria-label')).toBe(false);
    expect(m.track.outerHTML).toBe(
      '<div class="seg-track" style="background:var(--panel)">' +
        '<button type="button" class="rs-seg" data-label="requests" aria-pressed="true">requests</button>' +
        '<button type="button" class="rs-seg" data-label="by model" aria-pressed="false">by model</button>' +
        '</div>',
    );
    m.dispose();
  });

  it('keeps a caller’s own wrapping group working beside an unnamed track', () => {
    const host = document.createElement('div');
    const dispose = render(
      () => (
        <div role="group" aria-label="Origin">
          <Segmented options={OPTIONS} value="requests" onChange={() => {}} />
        </div>
      ),
      host,
    );
    expect(host.querySelectorAll('[role="group"]')).toHaveLength(1);
    expect(host.querySelector('.seg-track')?.hasAttribute('role')).toBe(false);
    dispose();
  });
});
