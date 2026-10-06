// ─────────────────────────────────────────────
//  AIMP WebSocket client
//
//  Transport-level wrapper around the WebSocket server exposed by the
//  "AIMP HTTP Remote Control" plugin (Server mode → WebSocket).
//
//  Protocol: the client sends a text JSON frame `{ "action": "...", ... }`.
//  Replies echo `action` back to the sender, while unsolicited push events
//  carry an `event` field and are broadcast to every connected client.
// ─────────────────────────────────────────────

import { EventEmitter } from 'node:events'
import WebSocket from 'ws'

const CONNECT_TIMEOUT_MS = 8000
const REQUEST_TIMEOUT_MS = 5000
const BACKOFF_INITIAL_MS = 1000
const BACKOFF_MAX_MS = 30000

export class AimpWsClient extends EventEmitter {
	constructor({ host, port, log } = {}) {
		super()
		this.host = host || '127.0.0.1'
		this.port = Number(port) || 19122
		this._log = typeof log === 'function' ? log : () => {}

		this._ws = null
		this._stopped = false
		this._open = false
		this._backoff = BACKOFF_INITIAL_MS
		this._reconnectTimer = null
		this._connectTimer = null
		/** @type {Map<string, Array<{ resolve: (value: unknown) => void, timer: NodeJS.Timeout }>>} */
		this._pending = new Map()
	}

	get url() {
		return `ws://${this.host}:${this.port}/`
	}

	get isOpen() {
		return this._open
	}

	/** Start connecting; keeps reconnecting with backoff until close() is called. */
	connect() {
		if (this._stopped || this._ws || this._reconnectTimer) return
		this._openSocket()
	}

	/** Stop reconnecting and tear the socket down for good. */
	close() {
		this._stopped = true
		clearTimeout(this._reconnectTimer)
		clearTimeout(this._connectTimer)
		this._reconnectTimer = null
		this._connectTimer = null

		const ws = this._ws
		this._ws = null
		this._open = false
		if (ws) {
			ws.removeAllListeners()
			try {
				ws.terminate()
			} catch {
				// socket already gone
			}
		}
		this._settlePending()
	}

	/**
	 * Send one command to AIMP.
	 *
	 * Resolves with the echoed reply object, or `null` when the client is not
	 * connected or AIMP does not answer within the request timeout.
	 */
	send(action, params = {}) {
		if (!this.isOpen || !this._ws) {
			this._log('warn', `Cannot send "${action}": not connected to AIMP`)
			return Promise.resolve(null)
		}
		const ws = this._ws

		return new Promise((resolve) => {
			const entry = {
				resolve,
				timer: setTimeout(() => {
					this._removePending(action, entry)
					this._log('warn', `No reply to "${action}" within ${REQUEST_TIMEOUT_MS} ms`)
					resolve(null)
				}, REQUEST_TIMEOUT_MS),
			}

			const queue = this._pending.get(action)
			if (queue) queue.push(entry)
			else this._pending.set(action, [entry])

			try {
				ws.send(JSON.stringify({ action, ...params }))
			} catch (err) {
				this._removePending(action, entry)
				this._log('warn', `Failed to send "${action}": ${err.message}`)
				resolve(null)
			}
		})
	}

	// ── Internals ──────────────────────────────

	_openSocket() {
		const url = this.url
		let ws
		try {
			ws = new WebSocket(url)
		} catch (err) {
			this._log('error', `Invalid WebSocket URL ${url}: ${err.message}`)
			this._scheduleReconnect()
			return
		}

		this._ws = ws
		this._log('debug', `Connecting to ${url}`)

		// A peer that accepts TCP but never finishes the WS handshake would leave
		// us in CONNECTING for the OS-level TCP timeout, so cap it ourselves.
		this._connectTimer = setTimeout(() => {
			if (this._ws === ws && !this._open) {
				this._log('warn', `WebSocket connection to ${url} timed out after ${CONNECT_TIMEOUT_MS} ms`)
				this._drop(ws)
			}
		}, CONNECT_TIMEOUT_MS)

		ws.on('open', () => {
			if (this._ws !== ws) return
			this._open = true
			clearTimeout(this._connectTimer)
			this._connectTimer = null
			this._backoff = BACKOFF_INITIAL_MS
			this._log('debug', `WebSocket connected to ${url}`)
			this.emit('open')
		})

		ws.on('message', (data) => {
			if (this._ws !== ws) return
			this._handleMessage(data)
		})

		ws.on('error', (err) => {
			if (this._ws !== ws) return
			this._log('warn', `WebSocket error: ${err.message}`)
			this._drop(ws)
		})

		ws.on('close', (code, reason) => {
			if (this._ws !== ws) return
			const text = reason && reason.length ? ` ${reason.toString()}` : ''
			this._log('debug', `WebSocket closed (${code}${text})`)
			this._drop(ws)
		})
	}

	_drop(ws) {
		if (this._ws !== ws) return
		this._ws = null
		this._open = false
		clearTimeout(this._connectTimer)
		this._connectTimer = null
		try {
			ws.terminate()
		} catch {
			// socket already gone
		}
		this._settlePending()
		this.emit('close')
		this._scheduleReconnect()
	}

	_scheduleReconnect() {
		if (this._stopped || this._reconnectTimer) return
		const delay = this._backoff
		this._backoff = Math.min(this._backoff * 2, BACKOFF_MAX_MS)
		this._log('debug', `Reconnecting to AIMP in ${delay} ms`)
		this._reconnectTimer = setTimeout(() => {
			this._reconnectTimer = null
			if (!this._stopped) this._openSocket()
		}, delay)
	}

	_handleMessage(data) {
		let msg
		try {
			msg = JSON.parse(typeof data === 'string' ? data : data.toString('utf8'))
		} catch {
			this._log('warn', 'Ignoring malformed WebSocket message from AIMP')
			return
		}

		// A reply to a command always carries `action`; the `player/status`
		// reply additionally carries `event: "status"`, which the consumer
		// handles as a state update.
		if (msg && typeof msg === 'object' && typeof msg.action === 'string') {
			this._resolvePending(msg.action, msg)
		}
		this.emit('message', msg)
	}

	_resolvePending(action, msg) {
		const queue = this._pending.get(action)
		if (!queue || queue.length === 0) return
		const entry = queue.shift()
		if (queue.length === 0) this._pending.delete(action)
		clearTimeout(entry.timer)
		entry.resolve(msg)
	}

	_removePending(action, entry) {
		const queue = this._pending.get(action)
		if (!queue) return
		const index = queue.indexOf(entry)
		if (index >= 0) queue.splice(index, 1)
		if (queue.length === 0) this._pending.delete(action)
	}

	/** Resolve every in-flight request with `null` (disconnect / teardown). */
	_settlePending() {
		for (const queue of this._pending.values()) {
			for (const entry of queue) {
				clearTimeout(entry.timer)
				entry.resolve(null)
			}
		}
		this._pending.clear()
	}
}
