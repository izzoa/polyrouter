import { NotificationService } from './notification.service';
import type { NotifyQueue } from './notify.queue';
import { dedupId, windowMs, type NotificationEvent } from './notification.types';

const EVENT: NotificationEvent = { type: 'test', scope: { ownerUserId: 'u1' }, fields: {} };

describe('the bridge_failed window (add-bridge-fallback D12)', () => {
  const failed = (agentId: string, tier: string, turnId: string): NotificationEvent => ({
    type: 'bridge_failed',
    scope: { ownerUserId: 'u1', agentId, lifecycleId: tier },
    fields: { turnId },
  });

  it('is one hour, keyed by the agent and the tier, so three turns of one hour announce once', () => {
    expect(windowMs('bridge_failed')).toBe(3_600_000);
    // The queue drops a repeat of one dedup id inside the window: three turns share it.
    const ids = ['turn-1', 'turn-2', 'turn-3'].map((id) => dedupId(failed('a', 'night', id)));
    expect(new Set(ids).size).toBe(1);
    expect(dedupId(failed('b', 'night', 'turn-4'))).not.toBe(ids[0]);
    expect(dedupId(failed('a', 'day', 'turn-5'))).not.toBe(ids[0]);
  });
});

describe('NotificationService.emit', () => {
  it('enqueues the fan-out and resolves', async () => {
    const enqueueFanout = jest.fn().mockResolvedValue(undefined);
    const svc = new NotificationService({ enqueueFanout } as unknown as NotifyQueue);
    await svc.emit(EVENT);
    expect(enqueueFanout).toHaveBeenCalledWith(EVENT);
  });

  it('never throws when the queue rejects (Redis down)', async () => {
    const queue = {
      enqueueFanout: jest.fn().mockRejectedValue(new Error('redis blackholed')),
    } as unknown as NotifyQueue;
    const svc = new NotificationService(queue);
    await expect(svc.emit(EVENT)).resolves.toBeUndefined();
  });
});
