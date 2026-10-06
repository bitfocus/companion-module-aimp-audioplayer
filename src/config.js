// ─────────────────────────────────────────────
//  Config fields
// ─────────────────────────────────────────────

export function getConfigFields() {
	return [
		{
			type: 'static-text',
			id: 'info',
			label: 'Information',
			width: 12,
			value:
				'Specify the AIMP host and WebSocket port (default 19122). The port can be changed in the AIMP WebSocket plugin settings.',
		},
		{
			type: 'textinput',
			id: 'host',
			label: 'AIMP Host',
			default: '127.0.0.1',
			width: 6,
		},
		{
			type: 'number',
			id: 'port',
			label: 'Port',
			default: 19122,
			min: 1,
			max: 65535,
			width: 3,
		},
		{
			type: 'number',
			id: 'reconnectDelay',
			label: 'Reconnect delay (ms)',
			default: 3000,
			min: 500,
			max: 30000,
			width: 3,
		},
	]
}
