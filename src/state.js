// ─────────────────────────────────────────────
//  Initial state
// ─────────────────────────────────────────────

export function buildInitialState() {
	return {
		playerState:         'stopped',
		volume:              50,
		muted:               false,
		position:            0,
		duration:            0,
		remaining:           0,

		// Playing — numeric playlist_id and track_id (0-based)
		playingPlaylistId:   '',
		playingPlaylistName: '',
		playingTrackId:      '',
		playingTrackTitle:   '',
		playingTrackArtist:  '',

		// Focus — numeric playlist_id and track_id (0-based)
		focusPlaylistId:     '',
		focusPlaylistName:   '',
		focusTrackId:        '',
		focusTrackIndex:     0,
		focusTrackTitle:     '',
		focusTrackArtist:    '',

		// Next track
		nextTrackTitle:      '',
		nextTrackArtist:     '',

		// Shuffle / Repeat / Auto-jump
		shuffle:             false,
		repeat:              false,
		autoJump:            false,
	}
}
