import { test } from '@japa/runner'
import {
  MapLinkError,
  locationFromMapUrl,
  locationFromMapUrlField,
  mapUrlFor,
  looksLikeMapLink,
  resolveMapLink,
} from '#services/map_link'

test.group('Map links', () => {
  test('reads the place pin before the map centre', ({ assert }) => {
    const url = new URL(
      'https://www.google.com/maps/place/Kuwait+Towers/@29.3899,47.9990,17z/data=!3m1!4b1!4m6!3m5!1s0x3fcf:0x1!8m2!3d29.3896715!4d48.0028213'
    )
    assert.deepEqual(locationFromMapUrl(url), {
      latitude: 29.3896715,
      longitude: 48.0028213,
      name: 'Kuwait Towers',
    })
  })

  test('reads the map centre, query and path coordinates', ({ assert }) => {
    assert.deepInclude(
      locationFromMapUrl(new URL('https://www.google.com/maps/@29.37,47.97,15z')),
      {
        latitude: 29.37,
        longitude: 47.97,
      }
    )
    assert.deepInclude(locationFromMapUrl(new URL('https://maps.google.com/?q=29.3759,47.9774')), {
      latitude: 29.3759,
      longitude: 47.9774,
    })
    assert.deepInclude(
      locationFromMapUrl(new URL('https://www.google.com/maps/search/?api=1&query=29.1,48.05')),
      { latitude: 29.1, longitude: 48.05 }
    )
    assert.deepInclude(
      locationFromMapUrl(new URL('https://www.google.com/maps/search/29.2,+47.9')),
      { latitude: 29.2, longitude: 47.9 }
    )
    assert.isNull(locationFromMapUrl(new URL('https://www.google.com/maps/place/Somewhere')))
  })

  test('accepts plain coordinates and spots links', async ({ assert }) => {
    assert.deepEqual(await resolveMapLink(' 29.3759, 47.9774 '), {
      latitude: 29.3759,
      longitude: 47.9774,
      name: null,
    })
    assert.isTrue(looksLikeMapLink('https://maps.app.goo.gl/abc'))
    assert.isTrue(looksLikeMapLink('29.3, 47.9'))
    assert.isFalse(looksLikeMapLink('Kuwait Towers'))
  })

  test('refuses other sites and explains name-only links', async ({ assert }) => {
    await assert.rejects(() => resolveMapLink('https://example.com/maps/@29.3,47.9,10z'))
    await assert.rejects(() => resolveMapLink('https://google.com.evil.io/maps/@29.3,47.9'))
    try {
      await resolveMapLink(
        'https://maps.google.com?q=Paparazzi+Restaurant,+Kuwait+City&ftid=0x1:0x2'
      )
      assert.fail('expected an error')
    } catch (error) {
      assert.instanceOf(error, MapLinkError)
      assert.equal((error as MapLinkError).query, 'Paparazzi Restaurant, Kuwait City')
    }
  })

  test('reads a Location URL field into the link and coordinates to store', async ({ assert }) => {
    assert.deepEqual(await locationFromMapUrlField('  '), {
      mapUrl: null,
      latitude: null,
      longitude: null,
    })
    const link =
      'https://www.google.com/maps/place/X/@29.3,47.9,17z/data=!3d29.3896715!4d48.0028213'
    assert.deepEqual(await locationFromMapUrlField(link), {
      mapUrl: link,
      latitude: 29.3896715,
      longitude: 48.0028213,
    })
    assert.deepEqual(await locationFromMapUrlField('29.3759, 47.9774'), {
      mapUrl: 'https://www.google.com/maps?q=29.3759,47.9774',
      latitude: 29.3759,
      longitude: 47.9774,
    })
    await assert.rejects(
      () => locationFromMapUrlField('https://maps.google.com?q=Kuwait+Towers&ftid=0x1:0x2'),
      /drop a pin/
    )
    await assert.rejects(() => locationFromMapUrlField('https://example.com/@29.3,47.9'))
  })

  test('shows a saved link, else one built from stored coordinates', ({ assert }) => {
    assert.equal(mapUrlFor('https://maps.app.goo.gl/x', '1', '2'), 'https://maps.app.goo.gl/x')
    assert.equal(
      mapUrlFor(null, '29.3700000', '47.9700000'),
      'https://www.google.com/maps?q=29.37,47.97'
    )
    assert.isNull(mapUrlFor(null, null, null))
  })
})
