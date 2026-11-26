import { InProcessBridgeWakeBus, type BridgeWakeEvent } from './bridge-wake.bus';

describe('InProcessBridgeWakeBus (add-batch-bridge D12)', () => {
  it('delivers an event only to the listeners of that job', () => {
    const bus = new InProcessBridgeWakeBus();
    const a: BridgeWakeEvent[] = [];
    const b: BridgeWakeEvent[] = [];
    bus.subscribe('job-a', (e) => a.push(e));
    bus.subscribe('job-b', (e) => b.push(e));
    bus.publish({ jobId: 'job-a', kind: 'finished' });
    bus.publish({ jobId: 'job-c', kind: 'discarded' }); // nobody waits: a no-op
    expect(a).toEqual([{ jobId: 'job-a', kind: 'finished' }]);
    expect(b).toEqual([]);
  });

  it('carries both event kinds to every listener of the job', () => {
    const bus = new InProcessBridgeWakeBus();
    const kinds: string[] = [];
    bus.subscribe('j', (e) => kinds.push(`1:${e.kind}`));
    bus.subscribe('j', (e) => kinds.push(`2:${e.kind}`));
    bus.publish({ jobId: 'j', kind: 'finished' });
    bus.publish({ jobId: 'j', kind: 'discarded' });
    expect(kinds).toEqual(['1:finished', '2:finished', '1:discarded', '2:discarded']);
  });

  it('unsubscribe stops delivery and leaves no empty entry behind', () => {
    const bus = new InProcessBridgeWakeBus();
    const seen: string[] = [];
    const off = bus.subscribe('j', (e) => seen.push(e.kind));
    expect(bus.subscribedJobs).toBe(1);
    off();
    off(); // idempotent
    bus.publish({ jobId: 'j', kind: 'finished' });
    expect(seen).toEqual([]);
    expect(bus.subscribedJobs).toBe(0);
  });

  it('the same function subscribed twice is two independent subscriptions', () => {
    const bus = new InProcessBridgeWakeBus();
    let calls = 0;
    const listener = (): void => {
      calls += 1;
    };
    const first = bus.subscribe('j', listener);
    bus.subscribe('j', listener);
    first();
    bus.publish({ jobId: 'j', kind: 'finished' });
    expect(calls).toBe(1);
  });

  it('a listener that throws neither reaches the publisher nor starves the others', () => {
    const bus = new InProcessBridgeWakeBus();
    const seen: string[] = [];
    bus.subscribe('j', () => {
      throw new Error('boom');
    });
    bus.subscribe('j', (e) => seen.push(e.kind));
    expect(() => bus.publish({ jobId: 'j', kind: 'finished' })).not.toThrow();
    expect(seen).toEqual(['finished']);
  });

  it('a listener that unsubscribes itself while being called does not disturb the rest', () => {
    const bus = new InProcessBridgeWakeBus();
    const seen: string[] = [];
    const off = bus.subscribe('j', () => {
      seen.push('self');
      off();
    });
    bus.subscribe('j', () => seen.push('other'));
    bus.publish({ jobId: 'j', kind: 'finished' });
    bus.publish({ jobId: 'j', kind: 'finished' });
    expect(seen).toEqual(['self', 'other', 'other']);
  });
});
