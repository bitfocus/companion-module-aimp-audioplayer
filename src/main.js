import { InstanceBase, InstanceStatus } from '@companion-module/base'
import WebSocket from 'ws'

import { buildInitialState } from './state.js'
import { getConfigFields } from './config.js'
import { registerVariables, updateVariables } from './variables.js'
import { registerFeedbacks, allFeedbackIds } from './feedbacks.js'
import { buildActions } from './actions.js'
import { updatePresets } from './presets.js'

export default class AimpRemote extends InstanceBase {
	constructor(internal) {
		super(internal)
		this.state = buildInitialState()

		// Choices для dropdown-ов: id = aimp_id (GUID), label = имя
		this.playlistChoices = []
		// Маппинг aimp_id → { index (numeric id), name, aimpId }
		this.playlistsMap = {}
		// Кэш треков: ключ = aimp_id плейлиста, id трека = file_path
		this.tracksCache = {} // { [aimpId]: [{id: file_path, label}] }
		// Маппинг file_path → числовой id трека для WS-команд
		this.tracksMap = {} // { [aimpId]: {[file_path]: numeric_id} }

		this._ws = null
		this._reconnectTimer = null
		this._destroying = false
		this._intentionalClose = false
		this._connectionOk = false
		this._everConnected = false
		this._browseActivePlaylist = null
		this._lastPlaylistCount = undefined
		this._lastAimpIds = ''
	}

	// ── Config ───────────────────────────────────

	getConfigFields() {
		return getConfigFields()
	}

	async init(config) {
		this.config = config
		this.updateStatus(InstanceStatus.Connecting)
		registerVariables(this)
		registerFeedbacks(this)
		this.setActionDefinitions(buildActions(this))
		updatePresets(this)
		this._connect()
	}

	async configUpdated(config) {
		this.config = config
		this._disconnect()
		this.tracksCache = {}
		this.tracksMap = {}
		this.playlistChoices = []
		this.playlistsMap = {}
		this._everConnected = false
		this._lastPlaylistCount = undefined
		this._lastAimpIds = ''
		this._connect()
	}

	async destroy() {
		this._destroying = true
		this._disconnect()
	}

	// ── WebSocket connection ──────────────────────

	get _wsUrl() {
		return `ws://${this.config?.host ?? '127.0.0.1'}:${this.config?.port ?? 19122}/`
	}

	_connect() {
		if (this._destroying) return
		this._clearReconnectTimer()

		const url = this._wsUrl
		this.log('info', `Connecting to ${url}`)
		if (!this._everConnected) {
			this.updateStatus(InstanceStatus.Connecting)
		}

		let ws
		try {
			ws = new WebSocket(url)
		} catch (err) {
			this.log('error', `WebSocket create error: ${err.message}`)
			this._scheduleReconnect()
			return
		}

		this._ws = ws

		ws.on('open', () => {
			this.log('info', 'WebSocket connected')
			// сервер сам пришлёт event=connected со снапшотом
		})

		ws.on('message', (data) => {
			this._onMessage(data.toString())
		})

		ws.on('close', (code) => {
			if (this._intentionalClose) {
				this._intentionalClose = false
				return
			}
			this.log('info', `WebSocket closed (code=${code})`)
			this._ws = null
			if (this._connectionOk) {
				this._connectionOk = false
				this.state.playerState = 'unknown'
				updateVariables(this)
			}
			this.updateStatus(InstanceStatus.ConnectionFailure)
			this._scheduleReconnect()
		})

		ws.on('error', (err) => {
			// error всегда предшествует close — только логируем
			this.log('warn', `WebSocket error: ${err.message}`)
		})
	}

	_disconnect() {
		this._clearReconnectTimer()
		if (this._ws) {
			this._intentionalClose = true
			const ws = this._ws
			this._ws = null
			try {
				ws.close()
			} catch (_) {
				this._intentionalClose = false
			}
		}
		this._connectionOk = false
	}

	_scheduleReconnect() {
		if (this._destroying) return
		const delay = this.config?.reconnectDelay ?? 3000
		this.log('info', `Reconnecting in ${delay} ms…`)
		this._reconnectTimer = setTimeout(() => {
			this._reconnectTimer = null
			this._connect()
		}, delay)
	}

	_clearReconnectTimer() {
		if (this._reconnectTimer) {
			clearTimeout(this._reconnectTimer)
			this._reconnectTimer = null
		}
	}

	// ── Send ─────────────────────────────────────

	_send(action, extra = {}) {
		if (!this._ws || this._ws.readyState !== WebSocket.OPEN) {
			this.log('warn', `_send: WS not open, dropping action="${action}"`)
			return false
		}
		const msg = JSON.stringify({ action, ...extra })
		this.log('debug', `→ WS ${msg}`)
		this._ws.send(msg)
		return true
	}

	// ── Message handler ───────────────────────────

	_onMessage(raw) {
		let msg
		try {
			msg = JSON.parse(raw)
		} catch {
			this.log('warn', `WS bad JSON: ${raw}`)
			return
		}

		this.log('debug', `← WS event=${msg.event ?? ''} action=${msg.action ?? ''}`)

		if (msg.event) {
			this._applySnapshot(msg)
			return
		}
		if (msg.action) {
			this._onCommandResponse(msg)
		}
	}

	// Список событий которые меняют только позицию — фидбэки не нужны
	static POSITION_ONLY_EVENTS = new Set(['position'])

	_applySnapshot(msg) {
		const wasDisconnected = !this._connectionOk
		if (wasDisconnected) {
			this._connectionOk = true
			this._everConnected = true
			this.updateStatus(InstanceStatus.Ok)
			this.log('info', 'Connection established, snapshot received')
		}

		const s = this.state

		if (msg.state !== undefined) s.playerState = msg.state
		if (msg.volume !== undefined) s.volume = msg.volume
		if (msg.muted !== undefined) s.muted = !!msg.muted
		if (msg.shuffle !== undefined) s.shuffle = !!msg.shuffle
		if (msg.repeat !== undefined) s.repeat = !!msg.repeat
		if (msg.auto_jump !== undefined) s.autoJump = !!msg.auto_jump

		// position/duration/remaining — только из dedicated события, иначе скачки
		if (msg.event === 'position' || msg.event === 'connected' || msg.event === 'status') {
			if (msg.position !== undefined) s.position = msg.position
			if (msg.duration !== undefined) s.duration = msg.duration
			if (msg.remaining !== undefined) s.remaining = msg.remaining
		}

		// Playing playlist / track — aimp_id + file_path как стабильные ключи
		const pp = msg.playing_playlist
		const pt = msg.playing_track
		if (pp !== undefined) {
			s.playingPlaylistId = pp != null ? String(pp.aimp_id ?? pp.id) : ''
			s.playingPlaylistName = pp != null ? (pp.name ?? '') : ''
		}
		if (pt !== undefined) {
			const stopped = s.playerState === 'stopped'
			s.playingTrackId = pt != null ? pt.file_path || String(pt.id) : ''
			s.playingTrackTitle = stopped ? 'STOPPED' : (pt?.title ?? '')
			s.playingTrackArtist = stopped ? '' : (pt?.artist ?? '')
		}

		// Next track
		const nt = msg.next_track
		if (nt !== undefined) {
			const stopped = s.playerState === 'stopped'
			s.nextTrackTitle = stopped ? 'STOPPED' : (nt?.title ?? '')
			s.nextTrackArtist = stopped ? '' : (nt?.artist ?? '')
		}

		// Focus playlist / track
		const fp = msg.focus_playlist
		const ft = msg.focus_track
		if (fp !== undefined) {
			if (fp != null) {
				const newFocusPlId = String(fp.aimp_id ?? fp.id)
				if (newFocusPlId !== s.focusPlaylistId) {
					s.focusPlaylistId = newFocusPlId
					s.focusPlaylistName = fp.name ?? ''
					if (newFocusPlId) this._ensureTracksLoaded(newFocusPlId)
				} else {
					s.focusPlaylistName = fp.name ?? s.focusPlaylistName
				}
			} else {
				s.focusPlaylistId = ''
				s.focusPlaylistName = ''
			}
		}
		if (ft !== undefined) {
			if (ft != null) {
				const ftId = ft.file_path || String(ft.id)
				s.focusTrackId = ftId
				s.focusTrackTitle = ft.title ?? ''
				s.focusTrackArtist = ft.artist ?? ''
				s.focusTrackIndex = this._trackIndexById(s.focusPlaylistId, ftId)
			} else {
				s.focusTrackId = ''
				s.focusTrackTitle = ''
				s.focusTrackArtist = ''
				s.focusTrackIndex = 0
			}
		}

		// Запрашиваем список плейлистов при подключении или изменении их количества
		if (wasDisconnected) {
			this._requestPlaylists()
		} else if (msg.playlist_count !== undefined && msg.playlist_count !== this._lastPlaylistCount) {
			this._lastPlaylistCount = msg.playlist_count
			this._requestPlaylists()
		}

		updateVariables(this)
		if (!AimpRemote.POSITION_ONLY_EVENTS.has(msg.event)) {
			this.checkFeedbacks(...allFeedbackIds())
		}
	}

	_onCommandResponse(msg) {
		if (msg.error) {
			this.log('warn', `WS error: action=${msg.action} code=${msg.error?.code ?? '?'}`)
		}

		// playlists/get — обновляем список плейлистов
		if (msg.action === 'playlists/get' && Array.isArray(msg.playlists)) {
			const list = msg.playlists
			const newAimpIds = list.map((p) => String(p.aimp_id)).join(',')

			if (newAimpIds !== this._lastAimpIds) {
				const oldSet = new Set(this._lastAimpIds.split(',').filter(Boolean))
				const newSet = new Set(list.map((p) => String(p.aimp_id)))
				for (const oldId of oldSet) {
					if (!newSet.has(oldId)) {
						delete this.tracksCache[oldId]
						delete this.tracksMap[oldId]
					}
				}
				this._lastAimpIds = newAimpIds
				this._updatePlaylistsFromApi(list)
				registerFeedbacks(this)
				this.setActionDefinitions(buildActions(this))
				updatePresets(this)
			} else {
				// Только обновляем числовые индексы
				this._updatePlaylistsFromApi(list)
			}

			// Загружаем треки для плейлистов без кэша
			for (const pl of list) {
				const key = String(pl.aimp_id)
				if (!this.tracksCache[key]) this._requestTracks(pl.id, key)
			}
		}

		// playlists/tracks/get — обновляем кэш треков
		if (msg.action === 'playlists/tracks/get' && Array.isArray(msg.tracks)) {
			const numericId = msg.playlist_id ?? msg.tracks[0]?.playlist_id
			// Ищем aimp_id по числовому id
			const entry = Object.entries(this.playlistsMap).find(([, v]) => v.index === numericId)
			const aimpId = entry?.[0]
			if (aimpId) {
				const changed = this._updateTracksCache(aimpId, msg.tracks)
				if (changed) this.setActionDefinitions(buildActions(this))
			}
		}
	}

	// ── Playlist / Track helpers ──────────────────

	_requestPlaylists() {
		this._send('playlists/get')
	}

	_requestTracks(numericPlaylistId, aimpId, limit = 500, offset = 0) {
		this._send('playlists/tracks/get', { playlist_id: numericPlaylistId, limit, offset })
	}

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
		this.log('info', `Playlists updated: ${this.playlistChoices.length} playlists`)
	}

	_updateTracksCache(aimpId, list) {
		const key = String(aimpId)
		const newTracks = list.map((t, i) => ({
			id: t.file_path || String(t.id ?? i),
			label: `${i + 1}. ${[t.artist, t.title].filter(Boolean).join(' – ') || t.file_path || '?'}`,
		}))
		const newMap = {}
		for (const t of list) {
			const fp = t.file_path || String(t.id)
			newMap[fp] = t.id
		}

		const oldTracks = this.tracksCache[key]
		let changed = !oldTracks || oldTracks.length !== newTracks.length
		if (!changed) {
			for (let i = 0; i < newTracks.length; i++) {
				if (newTracks[i].id !== oldTracks[i].id || newTracks[i].label !== oldTracks[i].label) {
					changed = true
					break
				}
			}
		}

		this.tracksMap[key] = newMap
		if (changed) {
			this.tracksCache[key] = newTracks
			this.log('info', `Tracks updated for playlist ${this._playlistNameById(key)}: ${newTracks.length} tracks`)
		}
		return changed
	}

	_ensureTracksLoaded(aimpId) {
		const key = String(aimpId)
		if (this.tracksCache[key]) return
		const idx = this._playlistIndex(key)
		if (idx != null) this._requestTracks(idx, key)
	}

	_trackChoicesFor(aimpId) {
		const cached = this.tracksCache[String(aimpId)]
		if (cached && cached.length > 0) return cached
		return [{ id: '__loading__', label: '(loading\u2026)' }]
	}

	_playlistIndex(aimpId) {
		return this.playlistsMap[aimpId]?.index
	}

	_playlistNameById(aimpId) {
		return this.playlistsMap[aimpId]?.name ?? String(aimpId ?? '')
	}

	_trackIndex(aimpPlaylistId, filePath) {
		return this.tracksMap[String(aimpPlaylistId)]?.[filePath]
	}

	_trackIndexById(aimpPlaylistId, trackId) {
		const tracks = this.tracksCache[String(aimpPlaylistId)]
		if (!tracks) return 0
		const idx = tracks.findIndex((t) => t.id === String(trackId))
		return idx >= 0 ? idx : 0
	}
}
