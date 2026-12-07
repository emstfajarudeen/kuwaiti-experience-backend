/**
 * Reads a location from a pasted Google Maps link (full or short `maps.app.goo.gl`) or from
 * plain "latitude, longitude" text. Only Google hosts are ever requested, so a pasted link
 * can't make the server fetch anything else.
 */

export type MapLinkLocation = { latitude: number; longitude: number; name: string | null }

const NUMBER = String.raw`(-?\d{1,3}(?:\.\d+)?)`
const PAIR = new RegExp(String.raw`^\s*${NUMBER}\s*,\s*${NUMBER}\s*$`)

const GOOGLE_HOST =
  /^(?:maps\.app\.goo\.gl|goo\.gl|g\.co|(?:www\.|maps\.|consent\.)?google\.(?:com|[a-z]{2,3}|com?\.[a-z]{2}))$/i
const SHORT_HOST = /^(?:maps\.app\.goo\.gl|goo\.gl|g\.co)$/i

function valid(latitude: number, longitude: number) {
  return (
    Number.isFinite(latitude) &&
    Number.isFinite(longitude) &&
    Math.abs(latitude) <= 90 &&
    Math.abs(longitude) <= 180 &&
    !(latitude === 0 && longitude === 0)
  )
}

function pair(text: string | null | undefined) {
  const match = text?.match(PAIR)
  if (!match) return null
  const latitude = Number(match[1])
  const longitude = Number(match[2])
  return valid(latitude, longitude) ? { latitude, longitude } : null
}

/** The place name in a `/maps/place/<name>/...` link, if it is a name and not coordinates. */
function placeName(path: string) {
  const match = path.match(/\/maps\/place\/([^/]+)/)
  if (!match) return null
  const name = decodeURIComponent(match[1].replace(/\+/g, ' ')).trim()
  return name && !pair(name) ? name.slice(0, 300) : null
}

/** Coordinates written in a Google Maps URL, or null when it has none. */
export function locationFromMapUrl(url: URL): MapLinkLocation | null {
  let href = url.href
  try {
    href = decodeURIComponent(url.href)
  } catch {}
  const name = placeName(url.pathname)

  // `!3d<lat>!4d<lng>` is the place itself; `@<lat>,<lng>` is only where the map was centred.
  const place = href.match(/!3d(-?\d+(?:\.\d+)?)!4d(-?\d+(?:\.\d+)?)/)
  if (place && valid(Number(place[1]), Number(place[2])))
    return { latitude: Number(place[1]), longitude: Number(place[2]), name }

  for (const key of ['q', 'query', 'll', 'destination', 'daddr', 'center', 'sll']) {
    const found = pair(url.searchParams.get(key)?.replace(/^loc:/, ''))
    if (found) return { ...found, name }
  }

  const inPath = url.pathname.match(/\/(?:place|search|dir)\/([^/]+)/g) ?? []
  for (const segment of inPath) {
    const found = pair(decodeURIComponent(segment.split('/').pop() ?? '').replace(/\+/g, ' '))
    if (found) return { ...found, name: null }
  }

  const centre = href.match(/@(-?\d+(?:\.\d+)?),(-?\d+(?:\.\d+)?)/)
  if (centre && valid(Number(centre[1]), Number(centre[2])))
    return { latitude: Number(centre[1]), longitude: Number(centre[2]), name }

  return null
}

export class MapLinkError extends Error {
  /** The place name and address the link carried, when it had no coordinates to read. */
  constructor(
    message: string,
    readonly query: string | null = null
  ) {
    super(message)
  }
}

/** The searched-for text in a name-only link such as `maps.google.com?q=Place,+Street`. */
function placeQuery(url: URL) {
  const text = (url.searchParams.get('q') ?? url.searchParams.get('query') ?? '').trim()
  return text && !pair(text) ? text.slice(0, 160) : null
}

/** True when the text is a link or a coordinate pair rather than an address to search for. */
export function looksLikeMapLink(text: string) {
  return /^https?:\/\//i.test(text.trim()) || pair(text) !== null
}

export async function resolveMapLink(text: string): Promise<MapLinkLocation> {
  const trimmed = text.trim()
  const coordinates = pair(trimmed)
  if (coordinates) return { ...coordinates, name: null }

  let url: URL
  try {
    url = new URL(trimmed)
  } catch {
    throw new MapLinkError('Paste a Google Maps link or coordinates like 29.3759, 47.9774.')
  }

  // Short links redirect to the full map URL; follow a few hops, staying on Google.
  for (let hop = 0; hop < 5; hop++) {
    if (!/^https?:$/.test(url.protocol) || !GOOGLE_HOST.test(url.hostname))
      throw new MapLinkError('Only Google Maps links are supported.')
    // Google's cookie consent page carries the real map URL in `continue`.
    if (/^consent\.google\./i.test(url.hostname) && url.searchParams.get('continue')) {
      url = new URL(url.searchParams.get('continue')!)
      continue
    }
    const location = locationFromMapUrl(url)
    if (location) return location
    // iPhone share links lead to a name-only search; Google doesn't put coordinates in it.
    const query = placeQuery(url)
    if (query)
      throw new MapLinkError(
        'This link only has the place name, not its exact spot. Pick the right match below or click the place on the map.',
        query
      )
    if (!SHORT_HOST.test(url.hostname)) break

    let response: Response
    try {
      response = await fetch(url, {
        redirect: 'manual',
        headers: { 'User-Agent': 'Mozilla/5.0 (compatible; TheKuwaitiExperienceCMS/1.0)' },
        signal: AbortSignal.timeout(8000),
      })
    } catch {
      throw new MapLinkError('Could not open this link right now. Try again shortly.')
    }
    const next = response.headers.get('location')
    if (!next) break
    url = new URL(next, url)
  }

  throw new MapLinkError(
    'Could not find a location in this link. In Google Maps, open the place, tap Share and copy the link.'
  )
}

export type SavedMapLocation = {
  mapUrl: string | null
  latitude: number | null
  longitude: number | null
}

/** The link to show for a stored location: the saved link, else one built from the coordinates. */
export function mapUrlFor(
  mapUrl: string | null | undefined,
  latitude: unknown,
  longitude: unknown
): string | null {
  if (mapUrl) return mapUrl
  if (latitude === null || latitude === undefined || longitude === null || longitude === undefined)
    return null
  return `https://www.google.com/maps?q=${Number(latitude)},${Number(longitude)}`
}

/**
 * Reads a form's Location URL into the link to store and its coordinates. Empty clears the
 * location. Plain "lat, lng" text is stored as a Google Maps link to those coordinates.
 */
export async function locationFromMapUrlField(text: unknown): Promise<SavedMapLocation> {
  const trimmed = typeof text === 'string' ? text.trim() : ''
  if (!trimmed) return { mapUrl: null, latitude: null, longitude: null }
  if (trimmed.length > 500) throw new MapLinkError('Location URL must be 500 characters or fewer.')
  let location: MapLinkLocation
  try {
    location = await resolveMapLink(trimmed)
  } catch (error) {
    // The general message points at a map picker; these forms have none.
    if (error instanceof MapLinkError && error.query)
      throw new MapLinkError(
        'This link only has the place name, not its exact spot. In Google Maps, drop a pin on the place and share that link, or paste its coordinates like 29.3759, 47.9774.',
        error.query
      )
    throw error
  }
  const isLink = /^https?:\/\//i.test(trimmed)
  return {
    mapUrl: isLink ? trimmed : mapUrlFor(null, location.latitude, location.longitude),
    latitude: location.latitude,
    longitude: location.longitude,
  }
}
