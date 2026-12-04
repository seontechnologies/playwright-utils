import type { Page, Request, Response } from '@playwright/test'
import type { NetworkCallResult } from './types'
import { NetworkInterceptError, NetworkTimeoutError } from './types'
import { matchesRequest } from './utils/matches-request'

type ObservedBody<T> = Pick<
  NetworkCallResult<unknown, T>,
  'responseJson' | 'responseBodyUnavailable'
>

function declaresJson(response: Response): boolean {
  const type = (response.headers()['content-type'] || '')
    .split(';')[0]
    ?.trim()
    .toLowerCase()
  return type === 'application/json' || type?.endsWith('+json') === true
}

/** Drops credentials, query and fragment so warnings never print tokens. */
function describeUrl(url: string): string {
  try {
    const { origin, pathname } = new URL(url)
    return origin === 'null' ? url.split(/[?#]/)[0]! : origin + pathname
  } catch {
    return url.split(/[?#]/)[0]!
  }
}

/**
 * The browser can discard a body before it is read, for example after the page
 * navigates away. Each engine reports this with its own protocol message, so the
 * reported body size decides whether a body existed. WebKit also fails to read
 * genuinely empty bodies, which are not reported as unavailable.
 */
async function unreadableBody(request: Request): Promise<ObservedBody<never>> {
  const sizes = await request.sizes().catch(() => null)
  return sizes?.responseBodySize === 0
    ? { responseJson: null }
    : { responseJson: null, responseBodyUnavailable: true }
}

async function readObservedBody<T>(
  request: Request,
  response: Response,
  status: number
): Promise<ObservedBody<T>> {
  const method = request.method()
  // Playwright does not expose the body of a 3xx response.
  if (
    method === 'HEAD' ||
    status < 200 ||
    status === 204 ||
    status === 205 ||
    (status >= 300 && status < 400)
  ) {
    return { responseJson: null }
  }

  let body: string
  try {
    body = await response.text()
  } catch {
    return unreadableBody(request)
  }

  if (!body.length) return { responseJson: null }

  try {
    return { responseJson: JSON.parse(body) as T }
  } catch {
    if (declaresJson(response)) {
      console.warn(
        `Invalid JSON response body for ${method} ${describeUrl(request.url())} (HTTP ${status}); responseJson is null`
      )
    }
    return { responseJson: null }
  }
}

export async function observeNetworkCall<
  TRequest = unknown,
  TResponse = unknown
>(
  page: Page,
  method?: string,
  url?: string,
  timeout?: number
): Promise<NetworkCallResult<TRequest, TResponse>> {
  try {
    const request = await page.waitForRequest(
      (req) => matchesRequest(req, method, url),
      { timeout }
    )

    const response = await request.response()
    if (!response) {
      throw new NetworkInterceptError(
        'No response received for the request',
        'observe',
        url,
        method
      )
    }

    let requestJson: TRequest | null = null
    try {
      requestJson = request.postDataJSON() as TRequest | null
    } catch {
      // Request has no post data or is not JSON
    }
    const status = response.status()
    const body = await readObservedBody<TResponse>(request, response, status)

    return {
      request,
      response,
      ...body,
      status,
      requestJson
    }
  } catch (error) {
    // Handle timeout errors specifically
    if (error instanceof Error && error.message.includes('Timeout')) {
      throw new NetworkTimeoutError(
        'Request timeout while observing network call',
        'observe',
        timeout || 30000,
        url,
        method
      )
    }

    // Re-throw our custom errors
    if (error instanceof NetworkInterceptError) {
      throw error
    }

    // Wrap other errors
    throw new NetworkInterceptError(
      `Failed to observe network call: ${error instanceof Error ? error.message : 'Unknown error'}`,
      'observe',
      url,
      method
    )
  }
}
