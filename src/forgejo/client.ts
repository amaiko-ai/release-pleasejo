// Copyright 2026 Amaiko
// Licensed under the Apache License, Version 2.0

import {Errors} from '../scm-types';

export interface ForgejoClientOptions {
  /** Instance base URL, e.g. https://forgejo.example.com (no trailing /api/v1). */
  host: string;
  owner: string;
  repo: string;
  /** Forgejo access token. Sent as `Authorization: token <token>`. */
  token: string;
  /** Override the API prefix. Forgejo and Gitea both use /api/v1. */
  apiPath?: string;
  fetchImpl?: typeof fetch;
  /** Retries for 5xx and 429. Default 3. */
  maxRetries?: number;
}

export interface ForgejoResponse<T> {
  data: T;
  status: number;
  headers: Headers;
}

/**
 * Raised for a 404 on an endpoint where "absent" is a normal answer.
 *
 * Callers translate this into release-please's FileNotFoundError, which the
 * upstream codebase catches by type in 15 separate places -- more than any
 * other error. Getting this mapping wrong does not throw; it makes
 * release-please believe a file exists when it does not, or skip a package it
 * should have released. It is the single highest-value piece of error parity
 * in this package.
 */
export class ForgejoNotFoundError extends Error {
  constructor(readonly path: string) {
    super(`not found: ${path}`);
    this.name = 'ForgejoNotFoundError';
  }
}

/**
 * Minimal Forgejo/Gitea REST client.
 *
 * Deliberately dependency-free: Node >=22 ships global fetch, and adding an
 * HTTP stack to a package whose whole selling point is "no GitHub SDK" would be
 * a poor trade.
 */
export class ForgejoClient {
  readonly host: string;
  readonly owner: string;
  readonly repo: string;
  private readonly token: string;
  private readonly apiPath: string;
  private readonly fetchImpl: typeof fetch;
  private readonly maxRetries: number;

  constructor(options: ForgejoClientOptions) {
    this.host = options.host.replace(/\/+$/, '');
    this.owner = options.owner;
    this.repo = options.repo;
    this.token = options.token;
    this.apiPath = options.apiPath ?? '/api/v1';
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch;
    this.maxRetries = options.maxRetries ?? 3;
  }

  /** Absolute URL for a path relative to the repo, e.g. `/contents/README.md`. */
  repoUrl(path: string): string {
    return `${this.host}${this.apiPath}/repos/${encodeURIComponent(
      this.owner
    )}/${encodeURIComponent(this.repo)}${path}`;
  }

  async request<T>(
    method: string,
    url: string,
    body?: unknown,
    options: {allow404?: boolean} = {}
  ): Promise<ForgejoResponse<T>> {
    const headers: Record<string, string> = {
      Authorization: `token ${this.token}`,
      Accept: 'application/json',
    };
    if (body !== undefined) headers['Content-Type'] = 'application/json';

    let lastError: unknown;
    for (let attempt = 0; attempt <= this.maxRetries; attempt++) {
      let res: Response;
      try {
        res = await this.fetchImpl(url, {
          method,
          headers,
          body: body === undefined ? undefined : JSON.stringify(body),
        });
      } catch (e) {
        // Network-level failure. Retry, then give up as an API error rather
        // than letting a raw TypeError escape into release-please.
        lastError = e;
        if (attempt < this.maxRetries) {
          await sleep(backoffMs(attempt));
          continue;
        }
        throw new Errors.GitHubAPIError(
          {status: 0, message: String(e)} as never,
          `${method} ${url} failed: ${String(e)}`
        );
      }

      if (res.status === 404 && options.allow404) {
        throw new ForgejoNotFoundError(url);
      }
      if (res.status === 401 || res.status === 403) {
        // A bare 401 from the container registry is an auth CHALLENGE rather
        // than a denial, but the REST API has no such handshake -- here it is
        // a genuine credential problem, so fail loudly rather than retrying.
        throw new Errors.AuthError({
          status: res.status,
          message: await safeText(res),
        } as never);
      }
      if (res.status === 429 || res.status >= 500) {
        lastError = new Error(`HTTP ${res.status}`);
        if (attempt < this.maxRetries) {
          await sleep(retryAfterMs(res) ?? backoffMs(attempt));
          continue;
        }
      }
      if (!res.ok) {
        throw new Errors.GitHubAPIError(
          {status: res.status, message: await safeText(res)} as never,
          `${method} ${url} -> ${res.status}`
        );
      }

      const text = await res.text();
      const data = (text.length ? JSON.parse(text) : undefined) as T;
      return {data, status: res.status, headers: res.headers};
    }
    throw new Errors.GitHubAPIError(
      {status: 0, message: String(lastError)} as never,
      `${method} ${url} exhausted ${this.maxRetries} retries`
    );
  }

  /**
   * Page through a list endpoint.
   *
   * DO NOT assume the server honours `limit`. Forgejo clamps page size to
   * MAX_RESPONSE_ITEMS (default 50) regardless of what is asked for, so a
   * caller requesting limit=100 and stopping when it receives fewer than 100
   * items would silently read exactly one page and call it the whole list.
   * Termination is therefore based on an EMPTY page, or on the returned batch
   * being shorter than what the server actually gave us last time.
   */
  async *paginate<T>(
    url: string,
    params: Record<string, string | number | undefined> = {},
    maxResults?: number
  ): AsyncGenerator<T, void, void> {
    let page = 1;
    let yielded = 0;
    let observedPageSize: number | undefined;

    while (true) {
      const qs = new URLSearchParams();
      for (const [k, v] of Object.entries(params)) {
        if (v !== undefined) qs.set(k, String(v));
      }
      qs.set('page', String(page));
      if (!qs.has('limit')) qs.set('limit', '50');

      const {data} = await this.request<T[]>('GET', `${url}?${qs.toString()}`);
      const batch = Array.isArray(data) ? data : [];
      if (batch.length === 0) return;

      // First full page tells us the server's real clamp.
      observedPageSize ??= batch.length;

      for (const item of batch) {
        yield item;
        if (maxResults !== undefined && ++yielded >= maxResults) return;
      }

      if (batch.length < observedPageSize) return;
      page++;
    }
  }
}

function backoffMs(attempt: number): number {
  return Math.min(1000 * 2 ** attempt, 8000);
}

function retryAfterMs(res: Response): number | undefined {
  const h = res.headers.get('retry-after');
  if (!h) return undefined;
  const secs = Number(h);
  return Number.isFinite(secs) ? secs * 1000 : undefined;
}

async function safeText(res: Response): Promise<string> {
  try {
    return (await res.text()).slice(0, 500);
  } catch {
    return '<unreadable body>';
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms));
}
