/**
 * Homebridge plugin entry point. Homebridge loads this module (package "main")
 * and calls the default export with its API. The CLI is a separate entry point
 * (bin: homebridge-events-mcp, dist/cli.js) and is not affected by this file.
 */
import type { API } from 'homebridge';
import { register } from './platform.js';

export { HomebridgeEventsPlatform, PLATFORM_ALIAS, PLUGIN_NAME, validatePlatformConfig, register } from './platform.js';

export default function (api: API): void {
  register(api);
}
