import { createIdmDownloadTool, createIdmStatusTool } from './lib/tools.js';
import { normalizeConfig } from './lib/idm.js';
import { createShellDownloadGuard } from './lib/guard.js';

/** Stable Loader identity. */
export const name = 'dsh-idm';

/** The tools registry is required; the plugin registers idm_download and idm_status. */
export const inject = ['tools'];

/**
 * Register the IDM tools on Windows. The plugin is a no-op on other platforms because
 * Internet Download Manager only exists on Windows.
 * @param {import('@deepseek-ai/cordis').Context} ctx
 * @param {unknown} config
 */
export function apply(ctx, config) {
  const options = normalizeConfig(config);
  if (process.platform !== 'win32') return;
  ctx.effect(() => ctx.tools.register(createIdmDownloadTool(options)), 'dsh-idm: idm_download');
  ctx.effect(() => ctx.tools.register(createIdmStatusTool(options)), 'dsh-idm: idm_status');
  if (options.guardShellDownloads) {
    ctx.on('tools/pre-execute', createShellDownloadGuard(options));
  }
}

export { createIdmDownloadTool, createIdmStatusTool } from './lib/tools.js';
export { IdmError } from './lib/errors.js';
export { createShellDownloadGuard, inspectShellDownload, refusalReason } from './lib/guard.js';
export * from './lib/idm.js';
