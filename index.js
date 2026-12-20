import {
  createIdmDownloadTool,
  createIdmListTool,
  createIdmProgressTool,
  createIdmStatusTool,
} from './lib/tools.js';
import { normalizeConfig } from './lib/idm.js';
import { createShellDownloadGuard } from './lib/guard.js';

/** Stable Loader identity. */
export const name = 'dsh-idm';

/** The tools registry is required; the plugin registers its IDM tools there. */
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
  ctx.effect(() => ctx.tools.register(createIdmListTool()), 'dsh-idm: idm_list');
  ctx.effect(() => ctx.tools.register(createIdmProgressTool()), 'dsh-idm: idm_progress');
  if (options.guardShellDownloads) {
    ctx.on('tools/pre-execute', createShellDownloadGuard(options));
  }
}

export { createIdmDownloadTool, createIdmListTool, createIdmProgressTool, createIdmStatusTool } from './lib/tools.js';
export { IdmError } from './lib/errors.js';
export { createShellDownloadGuard, inspectShellDownload, refusalReason } from './lib/guard.js';
export * from './lib/idm.js';
export * from './lib/tasks.js';
