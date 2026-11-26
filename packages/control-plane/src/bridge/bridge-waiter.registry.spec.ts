import type { StreamDrainRegistry } from '../proxy/stream-drain.registry';
import { BridgeWaiterRegistry } from './bridge-waiter.registry';

/** The registry reads only `maxHeld` from the runtime. */
const registry = (maxHeld: number): BridgeWaiterRegistry => new BridgeWaiterRegistry({ maxHeld });

describe('BridgeWaiterRegistry (add-batch-bridge D8, D11)', () => {
  describe('the held cap', () => {
    it('refuses a registration past BRIDGE_MAX_HELD, whatever the waiter wants', () => {
      const r = registry(2);
      const a = r.register();
      const b = r.register();
      expect(a).not.toBeNull();
      expect(b).not.toBeNull();
      // The third waiter is over the cap. The registry says only that: a new claim is answered
      // `bridge_capacity` and a re-attach `batch_pending` by the caller.
      expect(r.register()).toBeNull();
      expect(r.held).toBe(2);
    });

    it('counts bound and unbound waiters alike, and frees a slot on deregister', () => {
      const r = registry(2);
      const a = r.register()!;
      r.bind(a, 'job-1');
      r.register();
      expect(r.register()).toBeNull();
      r.deregister(a);
      expect(r.held).toBe(1);
      expect(r.register()).not.toBeNull();
    });

    it('gives each waiter its own id', () => {
      const r = registry(5);
      const ids = [r.register(), r.register(), r.register()];
      expect(new Set(ids).size).toBe(3);
    });
  });

  describe('binding', () => {
    it('a claimer bound before the commit is a live waiter from its insert, provisionally, until confirmed', () => {
      const r = registry(4);
      const w = r.register()!;
      expect(r.hasLiveWaiter('job-1')).toBe(false);
      expect(r.bind(w, 'job-1', { provisional: true })).toBe(true);
      expect(r.hasLiveWaiter('job-1')).toBe(true);
      expect(r.jobOf(w)).toBe('job-1');
      expect(r.isProvisional(w)).toBe(true);
      r.confirm(w);
      expect(r.isProvisional(w)).toBe(false);
      expect(r.hasLiveWaiter('job-1')).toBe(true);
    });

    it('a failed commit unbinds the provisional binding, so the job has no live waiter', () => {
      const r = registry(4);
      const w = r.register()!;
      r.bind(w, 'job-1', { provisional: true });
      r.unbind(w);
      expect(r.hasLiveWaiter('job-1')).toBe(false);
      expect(r.jobOf(w)).toBeNull();
      expect(r.isProvisional(w)).toBe(false);
    });

    it('a re-attaching waiter is live from its binding', () => {
      const r = registry(4);
      const w = r.register()!;
      expect(r.bind(w, 'job-9')).toBe(true);
      expect(r.hasLiveWaiter('job-9')).toBe(true);
      expect(r.isProvisional(w)).toBe(false);
    });

    it('refuses a second binding of a waiter that was ever bound, and binds nothing', () => {
      const r = registry(4);
      // While still bound.
      const still = r.register()!;
      expect(r.bind(still, 'job-a')).toBe(true);
      expect(r.bind(still, 'job-b')).toBe(false);
      expect(r.hasLiveWaiter('job-b')).toBe(false);
      expect(r.jobOf(still)).toBe('job-a');

      // After unbind (a released claim or a vanished row).
      const unbound = r.register()!;
      r.bind(unbound, 'job-c');
      r.unbind(unbound);
      expect(r.bind(unbound, 'job-d')).toBe(false);
      expect(r.hasLiveWaiter('job-d')).toBe(false);
      expect(r.jobOf(unbound)).toBeNull();

      // After a failed commit undid a provisional binding: the claimer claims nothing again.
      const undone = r.register()!;
      r.bind(undone, 'job-e', { provisional: true });
      r.unbind(undone);
      expect(r.bind(undone, 'job-f', { provisional: true })).toBe(false);
      expect(r.hasLiveWaiter('job-f')).toBe(false);
    });

    it('a waiter never bound (a lost claim insert) binds once', () => {
      const r = registry(4);
      const w = r.register()!;
      expect(r.jobOf(w)).toBeNull();
      expect(r.bind(w, 'job-1')).toBe(true);
      expect(r.bind(w, 'job-2')).toBe(false);
    });

    it('an unknown or deregistered waiter binds nothing', () => {
      const r = registry(4);
      expect(r.bind(999, 'job-1')).toBe(false);
      const w = r.register()!;
      r.deregister(w);
      expect(r.bind(w, 'job-1')).toBe(false);
      expect(r.hasLiveWaiter('job-1')).toBe(false);
    });

    it('several waiters on one job: it has a live waiter until the last one goes', () => {
      const r = registry(4);
      const a = r.register()!;
      const b = r.register()!;
      r.bind(a, 'job-1');
      r.bind(b, 'job-1');
      r.deregister(a);
      expect(r.hasLiveWaiter('job-1')).toBe(true);
      r.unbind(b);
      expect(r.hasLiveWaiter('job-1')).toBe(false);
    });

    it('deregister drops the binding, and is idempotent', () => {
      const r = registry(4);
      const w = r.register()!;
      r.bind(w, 'job-1');
      r.deregister(w);
      r.deregister(w);
      expect(r.hasLiveWaiter('job-1')).toBe(false);
      expect(r.held).toBe(0);
    });

    it('unbind and confirm of an unknown waiter are no-ops', () => {
      const r = registry(1);
      expect(() => {
        r.unbind(42);
        r.confirm(42);
      }).not.toThrow();
    });
  });

  describe('release handles', () => {
    it('releaseAll signals every registered waiter that has a handle, and deregisters none', () => {
      const r = registry(5);
      const seen: string[] = [];
      const a = r.register({ onRelease: (reason) => seen.push(`a:${reason}`) })!;
      r.register(); // no handle: nothing to signal
      r.register({ onRelease: (reason) => seen.push(`c:${reason}`) });
      expect(r.releaseAll('drain')).toBe(2);
      expect(seen.sort()).toEqual(['a:drain', 'c:drain']);
      expect(r.held).toBe(3);
      r.deregister(a);
      expect(r.releaseAll('drain')).toBe(1);
    });

    it('a handle that throws does not stop the others', () => {
      const r = registry(3);
      const seen: string[] = [];
      r.register({
        onRelease: () => {
          throw new Error('boom');
        },
      });
      r.register({ onRelease: () => seen.push('ok') });
      expect(() => r.releaseAll('drain')).not.toThrow();
      expect(seen).toEqual(['ok']);
    });
  });

  describe('the drain start (add-batch-bridge task 10.1, design D14)', () => {
    /** A drain registry that only records its listeners and lets the test fire them. */
    const drainOf = (): { drain: StreamDrainRegistry; fire: () => void; listeners: number } => {
      const listeners: Array<() => void> = [];
      const drain = {
        onDrainStart: (l: () => void) => {
          listeners.push(l);
          return () => undefined;
        },
      } as unknown as StreamDrainRegistry;
      return {
        drain,
        fire: () => listeners.forEach((l) => l()),
        get listeners() {
          return listeners.length;
        },
      };
    };

    it('registers one listener at module init, and releases every waiter when the drain starts', () => {
      const d = drainOf();
      const r = new BridgeWaiterRegistry({ maxHeld: 5 }, d.drain);
      expect(d.listeners).toBe(0);
      r.onModuleInit();
      expect(d.listeners).toBe(1);
      const seen: string[] = [];
      r.register({ onRelease: (reason) => seen.push(reason) });
      r.register({ onRelease: (reason) => seen.push(reason) });
      d.fire();
      expect(seen).toEqual(['drain', 'drain']);
    });

    it('releases a waiter that registered after the listener, and none that already left', () => {
      const d = drainOf();
      const r = new BridgeWaiterRegistry({ maxHeld: 5 }, d.drain);
      r.onModuleInit();
      const seen: string[] = [];
      const delivering = r.register({ onRelease: () => seen.push('delivering') })!;
      r.register({ onRelease: () => seen.push('waiting') });
      // A delivering waiter deregisters before its first result byte (design D13).
      r.deregister(delivering);
      d.fire();
      expect(seen).toEqual(['waiting']);
    });

    it('a registry with no drain registry has no listener and no error', () => {
      const r = new BridgeWaiterRegistry({ maxHeld: 5 });
      expect(() => r.onModuleInit()).not.toThrow();
    });
  });
});
