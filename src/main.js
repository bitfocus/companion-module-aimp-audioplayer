import { InstanceBase, InstanceStatus } from '@companion-module/base'

import { buildInitialState } from './state.js'
import { getConfigFields } from './config.js'
import { registerVariables, updateVariables } from './variables.js'
import { registerFeedbacks, allFeedbackIds } from './feedbacks.js'
import { buildActions } from './actions.js'
import { updatePresets } from './presets.js'
import { AimpWsClient } from './ws-client.js'

/** Maximum number of tracks fetched from a playlist for the dropdowns */
const TRACKS_LIMIT = 1000
/**
 * How often the playlist list and track counts are refreshed. The WS protocol
 * sends no events when the playlist inventory changes, so it is refreshed on a
 * timer instead (this is NOT polling the player state — that arrives as push
 * events).
 */
const INVENTORY_REFRESH_MS = 30000

/** Numeric field from a push event, otherwise the fallback (the server may send a string). */
function asNumber(value, fallback) {
	return typeof value === 'number' && Number.isFinite(value) ? value : fallback
}

export const UpgradeScripts = []

export default class AimpRemote extends InstanceBase {
	constructor(internal) {
		super(internal)
		this.state = buildInitialState()

		// Dropdown choices: id = aimp_id (GUID), label = playlist name
		this.playlistChoices = []
		// aimp_id → { index, name, aimpId } mapping used to translate commands
		this.playlistsMap = {}
		// Track cache: key = playlist aimp_id, value = [{ id: track id, label }]
		// (track id = file_path, plus a "|n" suffix for repeat occurrences of the same file)
		this.tracksCache = {}
		// Actual track count per playlist (from the server reply), used to detect changes
		this.tracksTotal = {}
		// Playlists whose tracks failed to load (the cache stays empty, so a retry is allowed)
		this.tracksError = {}
		// track id → track index mapping used to translate commands
		this.tracksMap = {}
		// In-flight track loads: key = aimp_id → Promise
		this._tracksInflight = new Map()

		this._ws = null
		this._inventoryTimer = null
		this._destroyed = false
	}

	// ── Config ───────────────────────────────────

	getConfigFields() {
		return getConfigFields()
	}

	async init(config) {
		this.config = config
		this._destroyed = false
		this.updateStatus(InstanceStatus.Connecting)
		registerVariables(this)
		registerFeedbacks(this)
		this.setActionDefinitions(buildActions(this))
		updatePresets(this)
		this._connect()
	}

	async configUpdated(config) {
		this.config = config
		this._destroyed = false
		this._teardown()
		this._resetCaches()
		this.updateStatus(InstanceStatus.Connecting)
		this._connect()
	}

	async destroy() {
		this._destroyed = true
		this._teardown()
	}

	// ── Connection lifecycle ─────────────────────

	_connect() {
		const client = new AimpWsClient({
			host: this.config?.host,
			port: this.config?.port,
			log: (level, message) => this.log(level, message),
		})
		this._ws = client

		client.on('open', () => {
			if (this._destroyed) return
			this.updateStatus(InstanceStatus.Ok)
			this._onConnected().catch((err) => {
				this.log('error', `Failed to initialise after connect: ${err.message}`)
			})
		})

		client.on('close', () => {
			if (this._destroyed) return
			// ConnectionFailure (not Disconnected), so the operator sees the real cause
			this.updateStatus(InstanceStatus.ConnectionFailure)
			this._stopInventoryTimer()
		})

		client.on('message', (msg) => {
			if (this._destroyed) return
			this._onMessage(msg)
		})

		client.connect()
	}

	_teardown() {
		this._stopInventoryTimer()
		if (this._ws) {
			this._ws.close()
			this._ws = null
		}
	}

	_resetCaches() {
		this.tracksCache = {}
		this.tracksTotal = {}
		this.tracksError = {}
		this.tracksMap = {}
		this._tracksInflight.clear()
		this.playlistChoices = []
		this.playlistsMap = {}
		this.state = buildInitialState()
	}

	async _onConnected() {
		await this._refreshPlaylists()
		if (this._destroyed) return
		this.setActionDefinitions(buildActions(this))
		updatePresets(this)
		this._startInventoryTimer()
	}

	_startInventoryTimer() {
		this._stopInventoryTimer()
		this._inventoryTimer = setInterval(() => {
			if (this._destroyed) return
			this._refreshPlaylists().catch((err) => {
				this.log('warn', `Playlist inventory refresh failed: ${err.message}`)
			})
		}, INVENTORY_REFRESH_MS)
	}

	_stopInventoryTimer() {
		if (this._inventoryTimer) {
			clearInterval(this._inventoryTimer)
			this._inventoryTimer = null
		}
	}

	// ── Incoming messages ────────────────────────

	_onMessage(msg) {
		if (!msg || typeof msg !== 'object') return

		if (msg.error) {
			const code = typeof msg.error === 'object' ? (msg.error.code ?? JSON.stringify(msg.error)) : String(msg.error)
			this.log('warn', `AIMP error${msg.action ? ` for "${msg.action}"` : ''}: ${code}`)
		}

		// Lightweight progress event: position/duration only. No feedback depends on
		// them, so only the variables are refreshed on every progress tick.
		if (msg.event === 'position') {
			this.state.position = asNumber(msg.position, this.state.position)
			this.state.duration = asNumber(msg.duration, this.state.duration)
			updateVariables(this)
			return
		}

		// Every other event carries the full player status:
		// connected / status / player_state_changed / track_changed /
		// playback_ended / property_changed / focus_changed.
		if (typeof msg.event === 'string') {
			this._applyStatus(msg)
		}
	}

	/** Apply a full player status payload (the plugin's GetPlayerStatus format). */
	_applyStatus(status) {
		this.state.playerState = status.state ?? this.state.playerState
		this.state.volume = asNumber(status.volume, this.state.volume)
		this.state.muted = status.muted !== undefined ? status.muted : this.state.muted
		this.state.position = asNumber(status.position, this.state.position)
		this.state.duration = asNumber(status.duration, this.state.duration)

		this.state.shuffle = status.shuffle !== undefined ? !!status.shuffle : this.state.shuffle
		this.state.repeat = status.repeat !== undefined ? !!status.repeat : this.state.repeat
		this.state.autoJump = status.auto_jump !== undefined ? !!status.auto_jump : this.state.autoJump

		// Playing track
		const pp = status.playing_playlist
		const pt = status.playing_track
		this.state.playingPlaylistId = pp != null ? String(pp.aimp_id ?? pp.id) : ''
		this.state.playingPlaylistName = pp != null ? (pp.name ?? '') : ''
		this.state.playingTrackId = pt != null ? pt.file_path || String(pt.id) : ''
		this.state.playingTrackTitle = this.state.playerState === 'stopped' ? 'STOPPED' : (pt?.title ?? '')
		this.state.playingTrackArtist = this.state.playerState === 'stopped' ? '' : (pt?.artist ?? '')

		// Next track
		const nt = status.next_track
		this.state.nextTrackTitle = this.state.playerState === 'stopped' ? 'STOPPED' : (nt?.title ?? '')
		this.state.nextTrackArtist = this.state.playerState === 'stopped' ? '' : (nt?.artist ?? '')

		// Focus state
		const fp = status.focus_playlist
		if (fp != null) {
			const newFocusPlId = String(fp.aimp_id ?? fp.id)
			this.state.focusPlaylistId = newFocusPlId
			this.state.focusPlaylistName = fp.name ?? this.state.focusPlaylistName
			if (newFocusPlId && !this.tracksCache[newFocusPlId]) {
				this._ensureTracksLoaded(newFocusPlId)
					.then((loaded) => {
						if (this._destroyed || !loaded) return
						this.setActionDefinitions(buildActions(this))
					})
					.catch((err) => {
						this.log('warn', `Failed to load tracks for playlist ${newFocusPlId}: ${err.message}`)
					})
			}
		}
		if (status.focus_track != null) {
			const ft = status.focus_track
			const ftId = ft.file_path || String(ft.id)
			this.state.focusTrackId = ftId
			this.state.focusTrackTitle = ft.title ?? ''
			this.state.focusTrackArtist = ft.artist ?? ''
			this.state.focusTrackIndex = this._trackIndexById(this.state.focusPlaylistId, ftId)
		}

		updateVariables(this)
		this.checkFeedbacks(...allFeedbackIds())
	}

	// ── Playlist ID helpers ─────────────────────

	/** aimp_id → current numeric index used by commands */
	_playlistIndex(aimpId) {
		return this.playlistsMap[aimpId]?.index
	}

	/** aimp_id → playlist name */
	_playlistNameById(aimpId) {
		return this.playlistsMap[aimpId]?.name ?? String(aimpId ?? '')
	}

	/** track id (see tracksCache) → current numeric index used by commands */
	_trackIndex(aimpPlaylistId, trackId) {
		const map = this.tracksMap[String(aimpPlaylistId)]
		if (!map) return undefined
		return map[trackId]
	}

	/** Rebuild playlistChoices and playlistsMap from a raw playlists/get array */
	_updatePlaylistsFromApi(list) {
		this.playlistChoices = list.map((pl) => ({
			id: String(pl.aimp_id),
			label: pl.name,
		}))
		this.playlistsMap = {}
		for (const pl of list) {
			this.playlistsMap[String(pl.aimp_id)] = {
				index: pl.id,
				name: pl.name,
				aimpId: String(pl.aimp_id),
			}
		}
	}

	/** 0-based index of a track in the cache, looked up by its API id */
	_trackIndexById(aimpPlaylistId, trackId) {
		const tracks = this.tracksCache[String(aimpPlaylistId)]
		if (!tracks) return 0
		const idx = tracks.findIndex((t) => t.id === String(trackId))
		return idx >= 0 ? idx : 0
	}

	/** Track choices for a playlist (synchronous, served from the cache) */
	_trackChoicesFor(aimpId) {
		const key = String(aimpId)
		const cached = this.tracksCache[key]
		if (cached && cached.length > 0) return cached
		if (cached) return [{ id: '__empty__', label: '(empty playlist)' }]
		if (this.tracksError[key]) return [{ id: '__error__', label: '(failed to load — reopen to retry)' }]
		return [{ id: '__loading__', label: '(loading…)' }]
	}

	// ── Data loading (WS commands) ───────────────

	/** Send a command to the AIMP WS server (resolves with the reply, or null). */
	async _send(action, params) {
		if (!this._ws) {
			this.log('warn', `Cannot send "${action}": not connected to AIMP`)
			return null
		}
		return await this._ws.send(action, params)
	}

	/** Refresh the playlist list and reload any tracks that changed. */
	async _refreshPlaylists() {
		const res = await this._ws?.send('playlists/get')
		if (this._destroyed) return

		const list = Array.isArray(res?.playlists) ? res.playlists : null
		if (!list) {
			this.log('warn', 'Failed to load playlists from AIMP')
			return
		}

		// Names are part of the key, so renaming a playlist in AIMP refreshes the
		// dropdown labels and the playlist preset names.
		const newKey = JSON.stringify(list.map((p) => [String(p.aimp_id), p.name]))
		let changed = newKey !== this.state._playlistsKey
		this._updatePlaylistsFromApi(list)
		this.state._playlistsKey = newKey

		if (changed) {
			const newSet = new Set(list.map((p) => String(p.aimp_id)))
			for (const oldId of Object.keys(this.tracksCache)) {
				if (!newSet.has(oldId)) {
					delete this.tracksCache[oldId]
					delete this.tracksTotal[oldId]
					delete this.tracksError[oldId]
					delete this.tracksMap[oldId]
				}
			}
			registerFeedbacks(this)
		}

		// Load tracks for new playlists and for those whose track count changed.
		const toLoad = list.filter((p) => {
			const key = String(p.aimp_id)
			if (!this.tracksCache[key] && !this._tracksInflight.has(key)) return true
			const known = this.tracksTotal[key]
			return known !== undefined && typeof p.track_count === 'number' && known !== p.track_count
		})
		if (toLoad.length > 0) {
			const results = await Promise.all(toLoad.map((p) => this._loadTracks(String(p.aimp_id))))
			if (results.some(Boolean)) changed = true
		}

		if (this._destroyed || !changed) return
		this.setActionDefinitions(buildActions(this))
		updatePresets(this)
	}

	/**
	 * Load a playlist's tracks unless they are already cached. Playlists missing
	 * from playlistsMap are skipped: the first status push (and the action
	 * subscriptions) arrive before the playlists/get reply, and the inventory
	 * refresh loads every playlist right after it.
	 */
	async _ensureTracksLoaded(aimpId) {
		const key = String(aimpId)
		if (this.tracksCache[key] || !this.playlistsMap[key]) return false
		return await this._loadTracks(key)
	}

	/** Load with de-duplication of concurrent requests for the same playlist. */
	async _loadTracks(aimpId) {
		const key = String(aimpId)
		const inflight = this._tracksInflight.get(key)
		if (inflight) return await inflight

		const promise = this._fetchTracks(key)
		this._tracksInflight.set(key, promise)
		try {
			return await promise
		} finally {
			if (this._tracksInflight.get(key) === promise) this._tracksInflight.delete(key)
		}
	}

	async _fetchTracks(key) {
		const idx = this._playlistIndex(key)
		if (idx == null) {
			this.log('warn', `_fetchTracks: unknown playlist aimp_id=${key}`)
			return false
		}

		const res = await this._ws?.send('playlists/tracks/get', {
			playlist_id: idx,
			limit: TRACKS_LIMIT,
			offset: 0,
		})
		if (this._destroyed) return false

		const list = Array.isArray(res?.tracks) ? res.tracks : null
		if (!list) {
			// M2: never store a sentinel in the cache, or the real list would never be requested again.
			this.tracksError[key] = true
			this.log('warn', `Failed to load tracks for playlist "${this._playlistNameById(key)}"`)
			return false
		}
		delete this.tracksError[key]

		// The same file can appear more than once in a playlist, so repeat occurrences
		// get a "|n" suffix ("|" is not allowed in Windows paths) to keep ids unique.
		const newTracks = []
		const newMap = {}
		const occurrences = {}
		list.forEach((t, i) => {
			const fp = t.file_path || String(t.id ?? i)
			occurrences[fp] = (occurrences[fp] ?? 0) + 1
			const id = occurrences[fp] === 1 ? fp : `${fp}|${occurrences[fp]}`
			newTracks.push({
				id,
				label: `${i + 1}. ${[t.artist, t.title].filter(Boolean).join(' – ') || t.file_path || '?'}`,
			})
			newMap[id] = t.id ?? i
		})
		this.tracksMap[key] = newMap
		this.tracksTotal[key] = typeof res.total === 'number' ? res.total : list.length

		const oldTracks = this.tracksCache[key]
		const changed =
			!oldTracks ||
			oldTracks.length !== newTracks.length ||
			newTracks.some((t, i) => t.id !== oldTracks[i].id || t.label !== oldTracks[i].label)

		if (changed) {
			this.tracksCache[key] = newTracks
			this.log('info', `Tracks updated for playlist ${this._playlistNameById(key)}: ${newTracks.length}`)
		}
		return changed
	}
}
