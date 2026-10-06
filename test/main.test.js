import assert from 'node:assert/strict'
import { test } from 'node:test'

import { InstanceStatus } from '@companion-module/base'

import AimpRemote from '../src/main.js'
import { startMockWsServer } from './mock-ws-server.js'

function createMockContext() {
	const state = {
		statuses: [],
		actions: null,
		feedbacks: null,
		presets: null,
		variables: {},
	}

	const context = {
		id: 'test-instance',
		label: 'AIMP Test',
		_isInstanceContext: true,
		setActionDefinitions: (actions) => {
			state.actions = actions
		},
		setFeedbackDefinitions: (feedbacks) => {
			state.feedbacks = feedbacks
		},
		setPresetDefinitions: (structure, presets) => {
			state.presets = { structure, presets }
		},
		setVariableDefinitions: () => {},
		setVariableValues: (values) => Object.assign(state.variables, values),
		checkFeedbacks: () => {},
		checkAllFeedbacks: () => {},
		checkFeedbacksById: () => {},
		getVariableValue: () => undefined,
		saveConfig: () => {},
		updateStatus: (status) => state.statuses.push(status),
		subscribeActions: () => {},
		unsubscribeActions: () => {},
		unsubscribeFeedbacks: () => {},
		oscSend: () => {},
		recordAction: () => {},
	}

	return { context, state }
}

async function waitFor(predicate, timeout = 2000) {
	const start = Date.now()
	while (Date.now() - start < timeout) {
		if (predicate()) return
		await new Promise((resolve) => setTimeout(resolve, 10))
	}
	throw new Error('waitFor timed out')
}

test('boots over WebSocket, preloads tracks and drives actions', async (t) => {
	const received = []
	const server = await startMockWsServer(
		(command, connection) => {
			received.push(command)
			switch (command.action) {
				case 'playlists/get':
					connection.send({
						action: 'playlists/get',
						playlists: [{ id: 0, aimp_id: 'pl1', name: 'Main', track_count: 1 }],
					})
					break
				case 'playlists/tracks/get':
					connection.send({
						action: 'playlists/tracks/get',
						playlist_id: command.playlist_id,
						total: 1,
						tracks: [{ id: 0, file_path: 'C:/music/a.mp3', title: 'Song A', artist: 'Artist' }],
					})
					break
				case 'player/play':
					connection.send({ action: 'player/play', state: 'playing' })
					break
				default:
					connection.send({ action: command.action })
			}
		},
		(connection) => {
			connection.send({ event: 'connected', state: 'stopped', volume: 33, position: 1, duration: 10 })
		},
	)
	t.after(() => server.close())

	const { context, state } = createMockContext()
	const instance = new AimpRemote(context)
	t.after(() => instance.destroy())

	await instance.init({ host: '127.0.0.1', port: server.port })
	await waitFor(() => instance.playlistChoices.length === 1)
	await waitFor(() => (instance.tracksCache.pl1 ?? []).length === 1)

	assert.ok(state.statuses.includes(InstanceStatus.Ok))
	assert.equal(state.variables.player_state, 'stopped')
	assert.equal(state.variables.volume_pct, 33)
	assert.equal(instance.playlistChoices[0].label, 'Main')
	assert.ok(state.actions.playlist_play)

	// Play/Pause toggle goes out as player/play while stopped.
	await state.actions.play_pause.callback({ options: {} })
	assert.ok(received.some((command) => command.action === 'player/play'))

	// The browse action resolves a file path back to a playlist track index.
	await state.actions.track_action_browse.callback({
		options: { playlistId: 'pl1', trackId: 'C:/music/a.mp3', action: 'play' },
	})
	const trackPlay = received.filter((command) => command.action === 'playlists/track/play')
	assert.deepEqual(trackPlay, [{ action: 'playlists/track/play', playlist_id: 0, track_id: 0 }])
})

test('retries track loading after a failed request', async (t) => {
	let failNextTrackRequest = true
	const server = await startMockWsServer((command, connection) => {
		if (command.action === 'playlists/get') {
			connection.send({
				action: 'playlists/get',
				playlists: [{ id: 0, aimp_id: 'pl1', name: 'Main', track_count: 1 }],
			})
		} else if (command.action === 'playlists/tracks/get') {
			if (failNextTrackRequest) {
				failNextTrackRequest = false
				connection.send({ action: 'playlists/tracks/get', error: { code: 'INTERNAL' } })
			} else {
				connection.send({
					action: 'playlists/tracks/get',
					total: 1,
					tracks: [{ id: 0, file_path: 'C:/b.mp3', title: 'B' }],
				})
			}
		}
	})
	t.after(() => server.close())

	const { context } = createMockContext()
	const instance = new AimpRemote(context)
	t.after(() => instance.destroy())

	await instance.init({ host: '127.0.0.1', port: server.port })
	await waitFor(() => instance.tracksError.pl1 === true)

	// The failed load must not poison the cache with a sentinel.
	assert.equal(instance.tracksCache.pl1, undefined)
	assert.equal(instance._trackChoicesFor('pl1')[0].id, '__error__')

	await instance._ensureTracksLoaded('pl1')
	assert.equal((instance.tracksCache.pl1 ?? []).length, 1)
	assert.equal(instance.tracksError.pl1, undefined)
})

test('destroy tears the connection down', async (t) => {
	const server = await startMockWsServer()
	t.after(() => server.close())

	const { context } = createMockContext()
	const instance = new AimpRemote(context)
	await instance.init({ host: '127.0.0.1', port: server.port })
	await waitFor(() => instance._ws?.isOpen === true)

	await instance.destroy()
	assert.equal(instance._destroyed, true)
	assert.equal(instance._ws, null)
})
