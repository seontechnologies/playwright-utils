import { expect, type Page } from '@playwright/test'
import { createServer, type Server } from 'node:http'
import { test } from '../../../src/intercept-network-call/fixtures'

let server: Server
let origin: string

test.beforeAll(async () => {
  server = createServer((request, response) => {
    request.resume()
    const path = new URL(request.url!, 'http://localhost').pathname
    if (path === '/invalid-json') {
      response.writeHead(422, { 'Content-Type': 'application/json' })
      response.end('{"private": SENSITIVE_BODY}')
    } else if (path === '/json' || path === '/read-failure') {
      response.writeHead(202, { 'Content-Type': 'application/json' })
      response.end('{"ok":true}')
    } else if (path === '/invalid-problem') {
      response.writeHead(400, {
        'Content-Type': 'Application/Problem+JSON; charset=utf-8'
      })
      response.end('{invalid}')
    } else if (path === '/empty' || path === '/no-content') {
      response.writeHead(path === '/empty' ? 200 : 204, {
        'Content-Type': 'application/json'
      })
      response.end()
    } else if (path === '/plain' || path === '/plain-json') {
      response.writeHead(200, { 'Content-Type': 'text/plain' })
      response.end(path === '/plain' ? 'plain text' : '{"ok":true}')
    } else if (path === '/redirect') {
      response.writeHead(302, {
        Location: '/next',
        'Content-Type': 'application/json'
      })
      response.end()
    } else {
      response.writeHead(200, { 'Content-Type': 'text/html' })
      response.end('<!doctype html><title>Observer test</title>')
    }
  })
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  const address = server.address()
  if (!address || typeof address === 'string')
    throw new Error('No test server address')
  origin = `http://127.0.0.1:${address.port}`
})

test.afterAll(async () => {
  if (!server) return
  await new Promise<void>((resolve, reject) => {
    server.close((error) => (error ? reject(error) : resolve()))
    server.closeAllConnections()
  })
})

test.beforeEach(async ({ page }) => {
  await page.goto(origin)
})

function fetchResponse(page: Page, path: string, method = 'GET') {
  return page.evaluate(
    async ({ path, method }) => {
      const response = await fetch(path, {
        method,
        ...(method === 'POST'
          ? {
              headers: { 'Content-Type': 'application/json' },
              body: '{"action":"save"}'
            }
          : {})
      })
      await response.text()
    },
    { path, method }
  )
}

function captureWarnings() {
  const warnings: string[] = []
  const original = console.warn
  console.warn = (...args: unknown[]) => {
    warnings.push(args.map(String).join(' '))
  }
  return { warnings, restore: () => (console.warn = original) }
}

test('warns about invalid JSON without printing the body or query', async ({
  page,
  interceptNetworkCall
}) => {
  const { warnings, restore } = captureWarnings()
  try {
    const observed = interceptNetworkCall({ url: '**/invalid-json*' })
    await fetchResponse(page, '/invalid-json?token=SENSITIVE_QUERY', 'POST')
    const result = await observed

    expect(result).toMatchObject({
      status: 422,
      responseJson: null,
      requestJson: { action: 'save' }
    })
    expect(result).not.toHaveProperty('responseBodyUnavailable')
    expect(warnings).toEqual([
      `Invalid JSON response body for POST ${origin}/invalid-json (HTTP 422); responseJson is null`
    ])
  } finally {
    restore()
  }
})

test('warns about malformed structured-suffix JSON', async ({
  page,
  interceptNetworkCall
}) => {
  const { warnings, restore } = captureWarnings()
  try {
    const observed = interceptNetworkCall({ url: '**/invalid-problem' })
    await fetchResponse(page, '/invalid-problem')
    expect(await observed).toMatchObject({ status: 400, responseJson: null })
    expect(warnings).toHaveLength(1)
    expect(warnings[0]).toContain('Invalid JSON response body for GET')
  } finally {
    restore()
  }
})

test('flags a body the browser discarded on navigation and keeps status and request data', async ({
  page,
  browserName,
  interceptNetworkCall
}) => {
  test.skip(
    browserName === 'firefox',
    'Firefox keeps the response body after navigation'
  )
  const target = origin + '/json'
  const navigated = page.waitForURL(origin + '/next')
  let browserError: unknown
  page.on('response', (response) => {
    if (response.url() !== target) return
    const body = response.body.bind(response)
    response.body = async () => {
      // Defer the actual Playwright body retrieval until the browser changes documents.
      await navigated
      try {
        return await body()
      } catch (error) {
        browserError = error
        throw error
      }
    }
  })

  const { warnings, restore } = captureWarnings()
  try {
    const observed = interceptNetworkCall({ method: 'POST', url: '**/json' })
    await fetchResponse(page, '/json', 'POST')
    await page.goto(origin + '/next')
    const result = await observed

    // Each engine words the protocol error differently; Playwright adds this hint for all of them.
    expect(browserError).toBeInstanceOf(Error)
    expect((browserError as Error).message).toContain(
      'Response body is not available for a response that was navigated away from'
    )
    expect(result).toMatchObject({
      status: 202,
      requestJson: { action: 'save' },
      responseJson: null,
      responseBodyUnavailable: true
    })
    expect(result.request?.url()).toBe(target)
    expect(result.response?.url()).toBe(target)
    expect(warnings).toEqual([])
  } finally {
    restore()
  }
})

test('flags an unexpected body read failure without reporting it as invalid JSON', async ({
  page,
  interceptNetworkCall
}) => {
  page.on('response', (response) => {
    if (response.url() === origin + '/read-failure') {
      response.body = async () => {
        throw new Error('Unexpected transport failure')
      }
    }
  })
  const { warnings, restore } = captureWarnings()
  try {
    const observed = interceptNetworkCall({ url: '**/read-failure' })
    await fetchResponse(page, '/read-failure')
    expect(await observed).toMatchObject({
      status: 202,
      responseJson: null,
      responseBodyUnavailable: true
    })
    expect(warnings).toEqual([])
  } finally {
    restore()
  }
})

for (const [path, method, status, responseJson] of [
  ['/json', 'GET', 202, { ok: true }],
  ['/json', 'HEAD', 202, null],
  ['/no-content', 'GET', 204, null],
  ['/empty', 'GET', 200, null],
  ['/plain', 'GET', 200, null],
  ['/plain-json', 'GET', 200, { ok: true }],
  ['/redirect', 'GET', 302, null]
] as const) {
  test(`keeps existing result fields for ${method} ${path}`, async ({
    page,
    interceptNetworkCall
  }) => {
    const observed = interceptNetworkCall({ url: `**${path}`, method })
    await fetchResponse(page, path, method)
    const result = await observed
    expect(result).toMatchObject({ status, responseJson, requestJson: null })
    expect(result).not.toHaveProperty('responseBodyUnavailable')
  })
}
