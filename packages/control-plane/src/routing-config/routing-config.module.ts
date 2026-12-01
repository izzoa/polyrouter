import { Module } from '@nestjs/common';
import { BridgeRuntimeModule } from '../bridge/bridge-runtime.module';
import { DatabaseModule } from '../database/database.module';
import { PricingModule } from '../pricing/pricing.module';
import { SemanticModule } from '../semantic/semantic.module';
import { ROUTING_CONFIG, loadRoutingConfig } from '../proxy/routing.config';
import {
  CALIBRATION_RAILS,
  CALIBRATION_CONFIG,
  loadCalibrationConfig,
  railsOf,
  type CalibrationRails,
} from '../calibration/calibration.config';
import { AutoLayersController, CalibrationController } from './auto-layers.controller';
import { AutoLayersService } from './auto-layers.service';
import { RoutingConfigService } from './routing-config.service';
import { RulesController } from './rules.controller';
import { TiersController } from './tiers.controller';

/** Routing configuration (#9): the explicit-routing data the proxy (#10) reads
 * — tier CRUD, the ordered ≤5-model entry chain, and header rules. CRUD only,
 * tenant-scoped; no routing execution. Also owns the per-tenant auto-layer
 * preference (#20), which the proxy reads at request time; `ROUTING_CONFIG`
 * supplies the boot capability the preference is masked against. */
@Module({
  // `BridgeRuntimeModule`: the turn total a tier's per-attempt deadline is read and bounded with
  // (add-bridge-fallback). `PricingModule`: the batch price a tier's one-hour cache lifetime is
  // gated on, resolved as a submission resolves it (add-bridge-cache-policy).
  imports: [DatabaseModule, SemanticModule, BridgeRuntimeModule, PricingModule],
  controllers: [TiersController, RulesController, AutoLayersController, CalibrationController],
  providers: [
    RoutingConfigService,
    AutoLayersService,
    { provide: ROUTING_CONFIG, useFactory: loadRoutingConfig },
    {
      provide: CALIBRATION_RAILS,
      useFactory: (): CalibrationRails => railsOf(loadCalibrationConfig()),
    },
    // The read surface reports evidence against the SAME acting floor the
    // calibrator uses (add-per-agent-calibration) — a second copy of that
    // number is how a display starts contradicting the sweep.
    { provide: CALIBRATION_CONFIG, useFactory: loadCalibrationConfig },
  ],
})
export class RoutingConfigModule {}
