import { useRef, useState } from 'react'
import { Input } from 'antd'

type Props = {
  /** The area's link endpoint, e.g. /admin/rentals/address-link. */
  linkUrl: string
  /** Called with the location the link points at. */
  onLocation: (latitude: number, longitude: number, label: string) => void
}

/**
 * For forms with only a map pin: paste a Google Maps link (or "lat, lng") to set the pin.
 * Forms with an address field get the same through the address search instead.
 */
export default function MapLinkInput({ linkUrl, onLocation }: Props) {
  const [value, setValue] = useState('')
  const [loading, setLoading] = useState(false)
  const [message, setMessage] = useState<{ error: boolean; text: string } | null>(null)
  // Only the latest paste counts: a slow earlier link can't overwrite a newer pin or message.
  const latest = useRef(0)

  async function read(link: string) {
    const trimmed = link.trim()
    if (!trimmed) return
    const request = ++latest.current
    setLoading(true)
    setMessage(null)
    try {
      const response = await fetch(`${linkUrl}?url=${encodeURIComponent(trimmed)}`, {
        credentials: 'same-origin',
        headers: { Accept: 'application/json' },
      })
      const data = (await response.json()) as {
        result?: { latitude: number; longitude: number; label: string }
        error?: string
        query?: string | null
      }
      if (request !== latest.current) return
      if (!response.ok || !data.result) {
        // Name-only links (iPhone shares) have no coordinates; the admin clicks the map instead.
        throw new Error(
          data.query
            ? `This link only has the place name ("${data.query}"), not its exact spot. Click the place on the map instead.`
            : data.error || 'Could not read this link.'
        )
      }
      onLocation(data.result.latitude, data.result.longitude, data.result.label)
      setValue('')
      setMessage({ error: false, text: `Pin set from the link: ${data.result.label}` })
    } catch (cause) {
      if (request !== latest.current) return
      setMessage({
        error: true,
        text: cause instanceof Error ? cause.message : 'Could not read this link.',
      })
    } finally {
      if (request === latest.current) setLoading(false)
    }
  }

  return (
    <div className="tw:mb-3 tw:mt-2">
      <Input.Search
        aria-label="Google Maps link"
        placeholder="Paste a Google Maps link or coordinates like 29.3759, 47.9774"
        enterButton="Use link"
        value={value}
        loading={loading}
        onChange={(event) => setValue(event.target.value)}
        onPaste={(event) => {
          const pasted = event.clipboardData.getData('text')
          if (!pasted.trim()) return
          event.preventDefault()
          setValue(pasted.trim())
          void read(pasted)
        }}
        onSearch={(text) => void read(text)}
      />
      {message && (
        <p
          role={message.error ? 'alert' : 'status'}
          className={`tw:mt-2 tw:text-[12px] ${message.error ? 'tw:font-semibold tw:text-red-700' : 'tw:text-brand-muted'}`}
        >
          {message.text}
        </p>
      )}
    </div>
  )
}
