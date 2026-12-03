import { Module } from '@nestjs/common';
import { ObservabilityModule } from '../observability/observability.module';
import { RedisModule } from '../redis/redis.module';
import { BATCH_ADMISSION_RUNTIME, loadAdmissionRuntime } from './admission.config';
import { BATCH_ADMISSION_FAMILY_OF, admissionFamilyOfHost } from './admission.family';
import { BatchAdmission } from './batch-admission.service';

/**
 * The batch admission gate (add-batch-admission-limits, Phase B, design D16): its resolved
 * configuration, the rule that maps a provider row to its family, and the counter that holds them.
 *
 * It is CONTROLLER-FREE and imports no maintenance module, so a request-handling module may import
 * it (`BatchModule` does, in task 9.2): the half of the persistence port that reads other owners'
 * rows lives with the poller, which hands the heal what it read as plain arguments. It imports only
 * `RedisModule` (the shared client the gate's dedicated connection is duplicated from) and
 * `ObservabilityModule` (the registry the admission series are published on), neither of which
 * imports back, so it adds no cycle. The shape follows `BridgeRuntimeModule`: both `BatchModule`
 * and `BatchPollerModule` import this one, so the singleton is provided once.
 *
 * `BATCH_ADMISSION_RUNTIME` is a factory, so a malformed `BATCH_ADMISSION_*` value fails when Nest
 * builds this module, before any port binds, like every other boot-validated knob.
 */
@Module({
  imports: [RedisModule, ObservabilityModule],
  providers: [
    { provide: BATCH_ADMISSION_RUNTIME, useFactory: loadAdmissionRuntime },
    { provide: BATCH_ADMISSION_FAMILY_OF, useValue: admissionFamilyOfHost },
    BatchAdmission,
  ],
  exports: [BatchAdmission, BATCH_ADMISSION_RUNTIME],
})
export class AdmissionModule {}
