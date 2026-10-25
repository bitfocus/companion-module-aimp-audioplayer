import assert from 'node:assert/strict'
import { test } from 'node:test'

import { InstanceStatus } from '@companion-module/base'

import AimpRemote from '../src/main.js'
import { trackOptionId } from '../src/actions.js'
import { startMockWsServer } from './mock-ws-server.js'

function createMockContext() {
	const state = {
		statuses: [],
		actions: null,
		feedbacks: null,
		presets: null,
		variables: {},
		checkFeedbacksCalls: 0,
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
		checkFeedbacks: () => {
			state.checkFeedbacksCalls++
		},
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
		options: { playlistId: 'pl1', [trackOptionId('pl1')]: 'C:/music/a.mp3', action: 'play' },
	})
	const trackPlay = received.filter((command) => command.action === 'playlists/track/play')
	assert.deepEqual(trackPlay, [{ action: 'playlists/track/play', playlist_id: 0, track_id: 0 }])
})

test('per-playlist track dropdowns, repeated files and push events', async (t) => {
	const received = []
	const server = await startMockWsServer(
		(command, connection) => {
			received.push(command)
			if (command.action === 'playlists/get') {
				connection.send({
					action: 'playlists/get',
					playlists: [
						{ id: 0, aimp_id: 'pl1', name: 'Main', track_count: 2 },
						{ id: 1, aimp_id: 'pl2', name: 'Jingles', track_count: 1 },
					],
				})
			} else if (command.action === 'playlists/tracks/get') {
				const tracks =
					command.playlist_id === 0
						? [
								{ id: 0, file_path: 'C:/a.mp3', title: 'A' },
								{ id: 1, file_path: 'C:/a.mp3', title: 'A' },
							]
						: [{ id: 0, file_path: 'C:/j.mp3', title: 'J' }]
				connection.send({ action: 'playlists/tracks/get', total: tracks.length, tracks })
			} else {
				connection.send({ action: command.action })
			}
		},
		(connection) => {
			// Arrives before the playlists/get reply, while pl1 is still unknown.
			connection.send({ event: 'connected', state: 'stopped', focus_playlist: { aimp_id: 'pl1', name: 'Main' } })
		},
	)
	t.after(() => server.close())

	const { context, state } = createMockContext()
	const instance = new AimpRemote(context)
	const logs = []
	instance.log = (level, message) => logs.push({ level, message })
	t.after(() => instance.destroy())

	await instance.init({ host: '127.0.0.1', port: server.port })
	await waitFor(() => instance.tracksCache.pl1 && instance.tracksCache.pl2)
	await waitFor(() => state.presets?.presets.track_browse.steps[0].down[0].options[trackOptionId('pl1')])

	assert.deepEqual(
		logs.filter(({ message }) => message.includes('unknown playlist')),
		[],
	)

	// A file that appears twice keeps two distinct, playable entries.
	assert.deepEqual(
		instance.tracksCache.pl1.map((track) => track.id),
		['C:/a.mp3', 'C:/a.mp3|2'],
	)

	// Each playlist has its own track dropdown, shown only while it is selected.
	const options = state.actions.track_action_browse.options
	assert.equal(options.find((option) => option.id === 'playlistId').disableAutoExpression, true)
	const pl1Tracks = options.find((option) => option.id === trackOptionId('pl1'))
	const pl2Tracks = options.find((option) => option.id === trackOptionId('pl2'))
	assert.deepEqual(
		pl1Tracks.choices.map((choice) => choice.id),
		['C:/a.mp3', 'C:/a.mp3|2'],
	)
	assert.deepEqual(
		pl2Tracks.choices.map((choice) => choice.id),
		['C:/j.mp3'],
	)
	assert.equal(pl1Tracks.isVisibleExpression, '$(options:playlistId) == "pl1"')

	await state.actions.track_action_browse.callback({
		options: { playlistId: 'pl1', [trackOptionId('pl1')]: 'C:/a.mp3|2', action: 'play' },
	})
	assert.deepEqual(
		received.filter((command) => command.action === 'playlists/track/play'),
		[{ action: 'playlists/track/play', playlist_id: 0, track_id: 1 }],
	)

	// Presets may only reference this module's own feedbacks.
	for (const preset of Object.values(state.presets.presets)) {
		for (const feedback of preset.feedbacks) {
			assert.equal(feedback.type, undefined, `${preset.name}: ${feedback.feedbackId}`)
			assert.ok(state.feedbacks[feedback.feedbackId], `${preset.name}: ${feedback.feedbackId}`)
		}
	}

	// Progress ticks refresh the variables without re-checking feedbacks.
	const checksBefore = state.checkFeedbacksCalls
	for (const connection of server.connections) connection.send({ event: 'position', position: 5, duration: 10 })
	await waitFor(() => state.variables.position === '5.0')
	assert.equal(state.checkFeedbacksCalls, checksBefore)
})

test('renaming a playlist refreshes dropdown labels and preset names', async (t) => {
	let name = 'Main'
	const server = await startMockWsServer((command, connection) => {
		if (command.action === 'playlists/get') {
			connection.send({ action: 'playlists/get', playlists: [{ id: 0, aimp_id: 'pl1', name, track_count: 0 }] })
		} else if (command.action === 'playlists/tracks/get') {
			connection.send({ action: 'playlists/tracks/get', total: 0, tracks: [] })
		}
	})
	t.after(() => server.close())

	const { context, state } = createMockContext()
	const instance = new AimpRemote(context)
	t.after(() => instance.destroy())

	await instance.init({ host: '127.0.0.1', port: server.port })
	await waitFor(() => state.presets?.presets.playlist_0?.name === 'Play Main')

	name = 'Renamed'
	await instance._refreshPlaylists()

	assert.equal(instance.playlistChoices[0].label, 'Renamed')
	assert.equal(state.actions.playlist_play.options[0].choices[0].label, 'Renamed')
	assert.equal(state.feedbacks.playing_playlist_is.options[0].choices[0].label, 'Renamed')
	assert.equal(state.presets.presets.playlist_0.name, 'Play Renamed')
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
