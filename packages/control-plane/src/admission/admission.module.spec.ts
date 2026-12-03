/**
 * Module-graph guards for the batch admission module (add-batch-admission-limits, task 8.7,
 * design D16).
 *
 * The same reason `batch.module.spec.ts` exists: a Nest wiring mistake is invisible to every test
 * that builds its own module. The e2e harness provides the gate's three tokens by hand, so a
 * module that forgot to export one, or that grew a controller or a maintenance import, would pass
 * every suite and fail only at boot. Metadata reads catch it in milliseconds.
 */
import 'reflect-metadata';
import { REDIS_CLIENT } from '@polyrouter/shared/server';
import { DatabaseModule } from '../database/database.module';
import { DatabaseMaintenanceModule } from '../database/maintenance.module';
import { ObservabilityModule } from '../observability/observability.module';
import { ProxyMetrics } from '../observability/proxy-metrics';
import { RedisModule } from '../redis/redis.module';
import { BATCH_ADMISSION_RUNTIME, loadAdmissionRuntime } from './admission.config';
import { AdmissionModule } from './admission.module';
import { BATCH_ADMISSION_FAMILY_OF, admissionFamilyOfHost } from './admission.family';
import { BatchAdmission } from './batch-admission.service';

const exportsOf = (m: unknown): unknown[] =>
  (Reflect.getMetadata('exports', m as object) as unknown[] | undefined) ?? [];
const importsOf = (m: unknown): unknown[] =>
  (Reflect.getMetadata('imports', m as object) as unknown[] | undefined) ?? [];
const providersOf = (m: unknown): unknown[] =>
  (Reflect.getMetadata('providers', m as object) as unknown[] | undefined) ?? [];
const providerTokens = (m: unknown): unknown[] =>
  providersOf(m).map((p) =>
    typeof p === 'object' && p !== null && 'provide' in p ? (p as { provide: unknown }).provide : p,
  );
const providerEntry = (m: unknown, token: unknown): Record<string, unknown> =>
  providersOf(m).find(
    (p) => typeof p === 'object' && p !== null && (p as { provide?: unknown }).provide === token,
  ) as Record<string, unknown>;

describe('the batch admission module (add-batch-admission-limits task 8.7)', () => {
  it('is controller-free, so a request-handling module may import it', () => {
    expect(Reflect.getMetadata('controllers', AdmissionModule) ?? []).toEqual([]);
  });

  it('imports the shared Redis client and the metrics registry, and nothing else', () => {
    expect(importsOf(AdmissionModule)).toEqual([RedisModule, ObservabilityModule]);
  });

  it('imports no maintenance module, directly or through anything it imports', () => {
    // The half of the persistence port that reads other owners' rows belongs to the poller, which
    // hands the heal what it read as plain arguments (task 9.4). A request-handling module
    // imports THIS module, and Nest exports are resolvable by every importer, so the maintenance
    // token reachable from here would be reachable from the request path.
    expect(importsOf(AdmissionModule)).not.toContain(DatabaseMaintenanceModule);
    expect(importsOf(AdmissionModule)).not.toContain(DatabaseModule);
    const seen = new Set<unknown>();
    const visit = (m: unknown): void => {
      const cls = typeof m === 'function' ? m : (m as { module: unknown }).module;
      if (seen.has(cls)) return;
      seen.add(cls);
      for (const i of importsOf(cls)) visit(i);
    };
    visit(AdmissionModule);
    expect(seen.has(DatabaseMaintenanceModule)).toBe(false);
  });

  it('exports the service and the runtime token, which are what BatchModule and the poller inject', () => {
    expect(exportsOf(AdmissionModule)).toEqual([BatchAdmission, BATCH_ADMISSION_RUNTIME]);
  });

  it('provides the runtime from the boot-validated loader, the family rule and the service', () => {
    expect(providerTokens(AdmissionModule)).toEqual([
      BATCH_ADMISSION_RUNTIME,
      BATCH_ADMISSION_FAMILY_OF,
      BatchAdmission,
    ]);
    // A factory, so a malformed BATCH_ADMISSION_* value fails when Nest builds the module, before
    // any port binds.
    expect(providerEntry(AdmissionModule, BATCH_ADMISSION_RUNTIME)['useFactory']).toBe(
      loadAdmissionRuntime,
    );
    // The production rule is the host map; the e2e harness substitutes its own.
    expect(providerEntry(AdmissionModule, BATCH_ADMISSION_FAMILY_OF)['useValue']).toBe(
      admissionFamilyOfHost,
    );
  });

  it('can resolve every token the service injects, from itself or from what it imports', () => {
    // `BatchAdmission`'s constructor is the authority on what has to be reachable.
    const injected = (
      (Reflect.getMetadata('self:paramtypes', BatchAdmission) as
        { index: number; param: unknown }[] | undefined) ?? []
    ).map((p) => p.param);
    expect(injected).toEqual(
      expect.arrayContaining([REDIS_CLIENT, BATCH_ADMISSION_RUNTIME, BATCH_ADMISSION_FAMILY_OF]),
    );
    const reachable = new Set<unknown>([
      ...providerTokens(AdmissionModule),
      ...importsOf(AdmissionModule).flatMap(exportsOf),
    ]);
    for (const token of injected) expect(reachable.has(token)).toBe(true);
    // The metrics registry is injected by class, not by token.
    const paramTypes =
      (Reflect.getMetadata('design:paramtypes', BatchAdmission) as unknown[]) ?? [];
    expect(paramTypes).toContain(ProxyMetrics);
    expect(reachable.has(ProxyMetrics)).toBe(true);
  });

  it('marks the two optional arguments optional, so a surface assembled without them builds the service anyway', () => {
    // The family rule defaults to the host map and the metrics registry may be absent (the unit
    // specs and the hand-wired harness build the service with neither).
    const optional =
      (Reflect.getMetadata('optional:paramtypes', BatchAdmission) as number[] | undefined) ?? [];
    expect(optional).toEqual(expect.arrayContaining([2, 3]));
    expect(optional).not.toContain(0);
    expect(optional).not.toContain(1);
  });
});
