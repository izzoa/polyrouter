import { isClientVersion, registerConfig, z } from '@polyrouter/shared';

const versionOverride = z
  .string()
  .refine(isClientVersion, 'must be three decimal parts of one to four digits each')
  .optional();

const clientVersionsConfigSchema = z.object({
  CHATGPT_CATALOG_CLIENT_VERSION: versionOverride,
  CLAUDE_CODE_CLIENT_VERSION: versionOverride,
  CLIENT_VERSION_RESOLUTION_ENABLED: z
    .enum(['true', 'false'])
    .default('true')
    .transform((value) => value === 'true'),
});

registerConfig('client-versions', clientVersionsConfigSchema);

export type ClientVersionsConfig = z.infer<typeof clientVersionsConfigSchema>;
