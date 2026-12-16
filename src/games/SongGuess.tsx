import { useEffect, useRef, useState } from 'react'
import type { Song, SongContent } from '../content/types'
import type { GameProps } from '../components/DayPage'
import { useGameState } from '../lib/progress'
import { api, apiConfigured } from '../lib/api'
import { fuzzyMatch } from '../lib/celebrate'
import { Loading } from '../components/AiGate'
import { useToast } from '../components/Toast'
import Icon from '../components/Icon'

const STAGES = [1, 2, 4, 8, 16]

type SongResult = { stage: number; correct: boolean; guesses: string[] }
type State = { idx: number; stage: number; guesses: string[]; results: SongResult[] }
type Resolved = { url: string; artwork?: string }

type ItunesHit = { trackName?: string; artistName?: string; previewUrl?: string; artworkUrl100?: string }
const simple = (s = '') => s.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^a-z0-9]+/g, '')

/** Aus mehreren iTunes-Treffern den richtigen wählen (Interpret + Titel müssen passen). */
function pick(results: ItunesHit[], song: Song): ItunesHit | undefined {
  const withPreview = results.filter((r) => r.previewUrl)
  const artist = simple(song.artist), title = simple(song.title)
  const artistOk = (r: ItunesHit) => simple(r.artistName).includes(artist) || artist.includes(simple(r.artistName))
  const titleOk = (r: ItunesHit) => simple(r.trackName).includes(title) || title.includes(simple(r.trackName))
  return withPreview.find((r) => artistOk(r) && titleOk(r)) ?? withPreview.find(artistOk) ?? withPreview[0]
}

/** iTunes direkt aus dem Browser fragen (eigene IP → kein Rate-Limit wie bei Cloudflare) */
async function fromItunes(term: string, song: Song): Promise<Resolved> {
  const r = await fetch(`https://itunes.apple.com/search?media=music&entity=song&limit=15&country=CH&term=${encodeURIComponent(term)}`)
  const j = (await r.json()) as { results?: ItunesHit[] }
  const hit = pick(j.results ?? [], song)
  if (!hit?.previewUrl) throw new Error('not found')
  return { url: hit.previewUrl, artwork: hit.artworkUrl100?.replace('100x100', '400x400') }
}

/** Letzte Reserve, wenn keine feste Quelle klappt: live suchen, zuerst direkt bei iTunes, sonst über den Worker. */
async function resolve(song: Song): Promise<Resolved> {
  if (song.src) return { url: song.src }
  const term = song.search ?? `${song.artist} ${song.title}`
  try {
    return await fromItunes(term, song)
  } catch (e) {
    if (!apiConfigured()) throw e
    const q = new URLSearchParams({ term, artist: song.artist, title: song.title })
    return api<Resolved>(`/song?${q}`)
  }
}

export default function SongGuess({ day, content, solved, onSolved }: GameProps<SongContent>) {
  const [state, setState] = useGameState<State>(day, { idx: 0, stage: 0, guesses: [], results: [] })
  const [res, setRes] = useState<Resolved | null>(null)
  const [loadErr, setLoadErr] = useState(false)
  // welche feste Quelle gerade probiert wird (gilt nur für den aktuellen Song)
  const [src, setSrc] = useState({ song: 0, i: 0 })
  const [retry, setRetry] = useState(0)
  const [playing, setPlaying] = useState(false)
  const [progress, setProgress] = useState(0)
  const [input, setInput] = useState('')
  const audio = useRef<HTMLAudioElement>(null)
  const raf = useRef(0)
  const [toast, showToast] = useToast()

  const finished = state.idx >= content.songs.length
  const song = content.songs[Math.min(state.idx, content.songs.length - 1)]
  const result = state.results[state.idx]
  const total = state.results.reduce((s, r) => s + (r.correct ? (STAGES.length - r.stage) * 100 : 0), 0)

  // Feste Quellen der Reihe nach (eigene Kopie beim Worker, dann Apple-Link); erst danach live suchen
  const sources = song.sources ?? []
  const srcIdx = src.song === state.idx ? src.i : 0
  useEffect(() => {
    if (finished) return
    let alive = true
    setRes(null)
    setLoadErr(false)
    if (srcIdx < sources.length) {
      setRes({ url: sources[srcIdx], artwork: song.artwork })
    } else {
      resolve(song)
        .then((r) => alive && setRes({ ...r, artwork: song.artwork ?? r.artwork }))
        .catch(() => alive && setLoadErr(true))
    }
    return () => { alive = false }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [state.idx, finished, song, srcIdx, retry])

  /** Aktuelle Quelle lädt nicht → nächste probieren */
  const nextSource = () => {
    setPlaying(false)
    setProgress(0)
    if (srcIdx < sources.length) setSrc({ song: state.idx, i: srcIdx + 1 })
    else setLoadErr(true)
  }
  const tryAgain = () => {
    setSrc({ song: state.idx, i: 0 })
    setRetry((r) => r + 1)
  }

  useEffect(() => () => cancelAnimationFrame(raf.current), [])

  const play = (seconds: number) => {
    const a = audio.current
    if (!a) return
    cancelAnimationFrame(raf.current)
    a.currentTime = 0
    a.play().then(() => {
      setPlaying(true)
      const tick = () => {
        setProgress(a.currentTime)
        if (a.currentTime >= seconds) {
          a.pause()
          setPlaying(false)
          setProgress(0)
          return
        }
        raf.current = requestAnimationFrame(tick)
      }
      raf.current = requestAnimationFrame(tick)
    }).catch((err: unknown) => {
      // NotAllowedError = Browser hat Autoplay blockiert (nochmal tippen hilft); alles andere: Quelle kaputt
      if (err instanceof DOMException && err.name === 'NotAllowedError') return
      nextSource()
    })
  }

  const finishSong = (correct: boolean, guesses: string[]) => {
    const results = [...state.results]
    results[state.idx] = { stage: state.stage, correct, guesses }
    setState({ ...state, results, guesses })
  }

  const guess = () => {
    const g = input.trim()
    if (!g) return
    setInput('')
    const guesses = [...state.guesses, g]
    const ok = [song.title, ...(song.alt ?? [])].some((a) => fuzzyMatch(g, a))
    if (ok) {
      showToast('Richtig!')
      finishSong(true, guesses)
    } else {
      showToast('Leider nicht')
      skip(guesses)
    }
  }

  const skip = (guesses = [...state.guesses, '(übersprungen)']) => {
    if (state.stage + 1 >= STAGES.length) return finishSong(false, guesses)
    setState({ ...state, stage: state.stage + 1, guesses })
  }

  const nextSong = () => {
    audio.current?.pause()
    const idx = state.idx + 1
    setState({ ...state, idx, stage: 0, guesses: [] })
    if (idx >= content.songs.length && !solved) {
      onSolved(state.results.reduce((s, r) => s + (r.correct ? (STAGES.length - r.stage) * 100 : 0), 0))
    }
  }

  if (finished) {
    return (
      <div className="center">
        <div className="tag">Endstand</div>
        <div className="big-date">{total} Punkte</div>
        {content.songs.map((s, i) => (
          <p key={i}>
            <Icon name={state.results[i]?.correct ? 'check' : 'x'} /> <b>{s.title}</b> – {s.artist}
            {state.results[i]?.correct && <span className="muted"> (nach {STAGES[state.results[i].stage]}s)</span>}
          </p>
        ))}
      </div>
    )
  }

  const seconds = STAGES[result ? STAGES.length - 1 : state.stage]

  return (
    <div>
      <div className="row" style={{ justifyContent: 'space-between' }}>
        <span className="tag">Song {state.idx + 1}/{content.songs.length}</span>
        <span className="score-pill"><Icon name="star" /> {total}</span>
      </div>

      {res && <audio key={res.url} ref={audio} src={res.url} preload="auto" onError={nextSource} />}

      <div className="player" style={{ marginTop: 16 }}>
        <div className={`cover ${playing ? 'playing' : ''}`} style={{ background: 'var(--pink)' }}>
          {result && res?.artwork ? <img src={res.artwork} alt="" /> : <Icon name="music" size="45%" />}
        </div>

        {/* Fortschrittsbalken mit Stufen */}
        <div style={{ position: 'relative', height: 18, border: 'var(--outline)', borderRadius: 9, background: 'var(--white)', overflow: 'hidden', margin: '10px 0' }}>
          <div style={{ position: 'absolute', inset: 0, width: `${(seconds / 16) * 100}%`, background: '#ffe9a8' }} />
          <div style={{ position: 'absolute', inset: 0, width: `${(progress / 16) * 100}%`, background: 'var(--green)' }} />
          {STAGES.map((s) => (
            <div key={s} style={{ position: 'absolute', top: 0, bottom: 0, left: `${(s / 16) * 100}%`, borderLeft: '2px solid var(--ink)' }} />
          ))}
        </div>

        {loadErr ? (
          <div className="bubble">
            Der Song lädt gerade nicht.{' '}
            <button className="btn white small" onClick={tryAgain}>Nochmal versuchen <Icon name="refresh" /></button>
          </div>
        ) : !res ? (
          <Loading text="Song wird geladen" />
        ) : (
          <button className="play-btn" onClick={() => play(result ? 30 : seconds)} disabled={playing}>
            <Icon name={playing ? 'pause' : 'play'} size="44%" />
          </button>
        )}
        <p className="muted">{result ? 'Ganzer Schnipsel' : `${seconds} Sekunde${seconds > 1 ? 'n' : ''}`}</p>
      </div>

      {state.guesses.length > 0 && (
        <div style={{ margin: '8px 0' }}>
          {state.guesses.map((g, i) => (
            <div key={i} className="muted"><Icon name="x" /> {g}</div>
          ))}
        </div>
      )}

      {result ? (
        <div className="center">
          <p style={{ fontSize: 20, fontWeight: 700 }}>
            {result.correct ? 'Richtig!' : 'Leider nicht.'} Es war <b>{song.title}</b> von {song.artist}
          </p>
          <button className="btn green" onClick={nextSong}>{state.idx + 1 >= content.songs.length ? 'Endstand' : 'Nächster Song →'}</button>
        </div>
      ) : (
        <>
          <div className="row" style={{ flexWrap: 'nowrap' }}>
            <input
              className="text"
              value={input}
              placeholder="Songtitel…"
              onChange={(e) => setInput(e.target.value)}
              onKeyDown={(e) => e.key === 'Enter' && guess()}
            />
            <button className="btn" onClick={guess} disabled={!input.trim()}>Raten</button>
          </div>
          <div className="center" style={{ marginTop: 10 }}>
            <button className="btn white small" onClick={() => skip()}>
              {state.stage + 1 >= STAGES.length ? <>Aufgeben <Icon name="flag" /></> : <>Skip (+{STAGES[state.stage + 1] - STAGES[state.stage]}s) <Icon name="skip" /></>}
            </button>
          </div>
        </>
      )}
      {toast}
    </div>
  )
}
