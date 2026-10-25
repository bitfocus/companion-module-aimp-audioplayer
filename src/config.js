// ─────────────────────────────────────────────
//  Config fields
// ─────────────────────────────────────────────

import { Regex } from '@companion-module/base'

export function getConfigFields() {
	return [
		{
			type: 'static-text',
			id: 'info',
			label: 'Information',
			width: 12,
			value:
				'This module talks to the AIMP HTTP Remote Control plugin over WebSocket. In AIMP open ' +
				'Settings → Plugins → AIMP HTTP Remote Control and set Server mode to "WebSocket" (HTTP mode ' +
				'is not supported by this module). The host and port below must match the plugin settings ' +
				'(default port: 19122). Player state is pushed by AIMP, so no polling interval is needed.',
		},
		{
			type: 'textinput',
			id: 'host',
			label: 'AIMP Host',
			default: '127.0.0.1',
			regex: Regex.HOSTNAME,
			width: 6,
		},
		{
			type: 'number',
			id: 'port',
			label: 'WebSocket Port',
			default: 19122,
			min: 1,
			max: 65535,
			width: 3,
		},
	]
}
