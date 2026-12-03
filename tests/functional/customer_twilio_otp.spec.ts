import { test } from '@japa/runner'
import testUtils from '@adonisjs/core/services/test_utils'
import limiter from '@adonisjs/limiter/services/main'
import { Secret } from '@adonisjs/core/helpers'
import env from '#start/env'
import logger from '@adonisjs/core/services/logger'
import { setTestSmsSender } from '../../app/services/customer_sms_service.js'

const base = '/api/v2/customer'
const phone = '+96590000888'
type Call = { url: string; form: URLSearchParams; auth: string | null }

test.group('Phone OTP through Twilio Verify', (group) => {
  const realFetch = globalThis.fetch
  let calls: Call[] = []
  let approvedCode = '4321'
  let twilioDown = false
  let twilioRefusal: Record<string, unknown> | null = null

  group.each.setup(async () => {
    await limiter.clear()
    setTestSmsSender()
    calls = []
    twilioDown = false
    twilioRefusal = null
    env.set('TWILIO_ACCOUNT_SID', 'ACtest')
    env.set('TWILIO_AUTH_TOKEN', new Secret('test-token'))
    env.set('TWILIO_VERIFY_SERVICE_SID', 'VAtest')
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input)
      if (!url.startsWith('https://verify.twilio.com/')) return realFetch(input, init)
      const form = new URLSearchParams(String(init?.body))
      calls.push({ url, form, auth: new Headers(init?.headers).get('authorization') })
      if (twilioDown) return Response.json({ code: 20500 }, { status: 500 })
      if (twilioRefusal) return Response.json(twilioRefusal, { status: 403 })
      if (url.endsWith('/Verifications'))
        return Response.json({ status: 'pending' }, { status: 201 })
      return Response.json({
        status: form.get('Code') === approvedCode ? 'approved' : 'pending',
      })
    }) as typeof fetch
    return testUtils.db().withGlobalTransaction()
  })
  group.each.teardown(() => {
    globalThis.fetch = realFetch
    env.set('TWILIO_ACCOUNT_SID', '')
    env.set('TWILIO_VERIFY_SERVICE_SID', '')
  })

  test('Twilio sends and checks the code', async ({ client, assert }) => {
    const sent = await client.post(`${base}/auth/otp`).json({ phone_e164: phone })
    sent.assertStatus(202)
    assert.lengthOf(calls, 1)
    assert.equal(calls[0].url, 'https://verify.twilio.com/v2/Services/VAtest/Verifications')
    assert.equal(calls[0].form.get('To'), phone)
    assert.equal(calls[0].form.get('Channel'), 'sms')
    assert.equal(calls[0].auth, `Basic ${Buffer.from('ACtest:test-token').toString('base64')}`)

    const id = sent.body().data.id
    const wrong = await client.post(`${base}/auth/otp/${id}/verify`).json({ code: '1111' })
    wrong.assertStatus(422)
    assert.equal(wrong.body().error.code, 'INVALID_OTP')
    assert.equal(calls[1].url, 'https://verify.twilio.com/v2/Services/VAtest/VerificationCheck')
    assert.equal(calls[1].form.get('Code'), '1111')

    const right = await client.post(`${base}/auth/otp/${id}/verify`).json({ code: approvedCode })
    right.assertStatus(200)
    assert.equal(right.body().data.next_action, 'create_account')
    assert.match(right.body().data.verification_token, /^cv_/)
  })

  test('a Twilio outage returns 503 OTP_DELIVERY_FAILED', async ({ client, assert }) => {
    twilioDown = true
    const failed = await client.post(`${base}/auth/otp`).json({ phone_e164: phone })
    failed.assertStatus(503)
    assert.equal(failed.body().error.code, 'OTP_DELIVERY_FAILED')
  })

  test('a Twilio refusal logs its code and reason, never the full phone or links', async ({
    client,
    assert,
  }) => {
    twilioRefusal = {
      code: 21608,
      message:
        'To send messages to unverified numbers, you must have an approved Primary Compliance Profile. Go to https://console.twilio.com/account/ACsecret/profile to create it.',
    }
    const logged: Array<{ data: Record<string, unknown>; message: string }> = []
    const realWarn = logger.warn
    logger.warn = ((data: Record<string, unknown>, message: string) => {
      logged.push({ data, message })
    }) as typeof logger.warn
    try {
      const failed = await client.post(`${base}/auth/otp`).json({ phone_e164: phone })
      failed.assertStatus(503)
      assert.equal(failed.body().error.code, 'OTP_DELIVERY_FAILED')
    } finally {
      logger.warn = realWarn
    }
    const entry = logged.find((log) => log.message === 'Twilio Verify request failed')
    assert.exists(entry)
    assert.include(entry!.data, {
      twilioAction: 'send',
      httpStatus: 403,
      twilioCode: 21608,
      phone: '***0888',
    })
    assert.include(String(entry!.data.twilioReason), 'Primary Compliance Profile')
    assert.include(String(entry!.data.twilioReason), '[link]')
    assert.notInclude(JSON.stringify(entry!.data), 'ACsecret')
    assert.notInclude(JSON.stringify(entry!.data), phone)
  })
})
