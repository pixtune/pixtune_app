/**
 * Cliente de API PixTune
 * Conecta o frontend ao backend real via HTTP.
 * Nenhum dado mockado - tudo vem do servidor.
 */

// A origem da API não inclui /api (as rotas já o adicionam). Normalizamos
// também valores antigos com barra final ou sufixo /api para evitar /api/api.
//
// O padrão é a mesma origem da página. Em produção o Cloudflare Pages faz
// proxy de /api para o Render, então o cookie de sessão é first-party e
// funciona em navegadores com proteção contra cookies de terceiros (Brave).
const DEFAULT_API_URL =
  typeof window !== 'undefined' ? window.location.origin : 'http://localhost:3001'

/**
 * Em produção a API precisa ser acessada pela mesma origem da página para que
 * o cookie HttpOnly seja first-party. Se `VITE_API_URL` ainda apontar para o
 * Render (ou qualquer outro domínio), ignoramos o valor e usamos /api no
 * próprio domínio. Isso evita que uma variável antiga no Cloudflare Pages
 * reintroduza o bug do Brave/Safari.
 */
function resolveApiUrl(): string {
  const configured = (process.env.NEXT_PUBLIC_API_URL || '').trim()
  if (!configured) return DEFAULT_API_URL

  try {
    const resolved = new URL(configured, DEFAULT_API_URL)
    if (resolved.origin === new URL(DEFAULT_API_URL).origin) {
      return resolved.toString().replace(/\/+$/, '')
    }
  } catch {
    // Valor inválido: usa same-origin.
  }

  console.warn(
    '[PixTune] VITE_API_URL aponta para outra origem e foi ignorada. ' +
      'Use o proxy same-origin de /api (functions/api/[[path]].js).'
  )
  return DEFAULT_API_URL
}

const API_URL = resolveApiUrl().replace(/\/+$/, '').replace(/\/api$/, '')

/** URL base da API, exposta para diagnósticos e integrações. */
export const API_BASE_URL = API_URL

export interface ApiError extends Error {
  status?: number
  code?: string
  details?: unknown
  kind?: 'network' | 'http'
}

/** True quando a requisição nem chegou a receber uma resposta HTTP. */
export function isNetworkError(error: unknown): boolean {
  return error instanceof Error && (error as ApiError).kind === 'network'
}

/** True quando a API respondeu 401 (sessão ausente/expirada). */
export function isUnauthorized(error: unknown): boolean {
  return error instanceof Error && (error as ApiError).status === 401
}

/**
 * Navegadores embutidos (WebView de Instagram/WhatsApp/TikTok e afins) são a
 * causa nº 1 de "clicar em Entrar e nada acontecer" no celular: eles bloqueiam
 * a navegação para fora do app e/ou não enviam cookies first-party do OAuth.
 */
export function isEmbeddedWebView(): boolean {
  if (typeof navigator === 'undefined') return false
  const ua = navigator.userAgent || ''
  if (/\bwv\b|WebView/i.test(ua)) return true
  return /Instagram|FBAN|FBAV|TikTok|Musical\.ly|Snapchat|Twitter|LinkedInApp/i.test(ua)
}

/**
 * Navega para a autorização do Spotify mantendo o clique como gesto: abre a
 * aba de forma síncrona (antes do await) e redireciona a janela atual quando
 * a resposta chega. Se o navegador continuar nesta página (popup bloqueado ou
 * WebView embutido), cai para `window.location` e avisa via `onBlocked`.
 */
export function navigateToSpotifyStart(
  url: string,
  onBlocked?: () => void
): void {
  const opened = window.open(url, '_blank', 'noopener')
  if (opened) {
    // A aba abriu: devolve o foco ao login quando o usuário voltar.
    try {
      opened.opener = null
    } catch {
      // sem suporte
    }
    return
  }
  window.location.href = url
  window.setTimeout(() => onBlocked?.(), 1200)
}

async function request<T = unknown>(
  path: string,
  options: RequestInit = {}
): Promise<{ success: boolean; data?: T; error?: { code: string; message: string; details?: unknown } }> {
  const url = `${API_URL}${path}`
  const headers: Record<string, string> = {}
  if (options.headers) {
    new Headers(options.headers).forEach((value, key) => {
      headers[key] = value
    })
  }
  if (options.body !== undefined && options.body !== null) {
    headers['Content-Type'] = headers['Content-Type'] || 'application/json'
  }

  // Adicionar token de autenticação se disponível. O servidor tenta o Bearer
  // e, se ele estiver inválido, ainda aceita o cookie HttpOnly válido.
  const token = typeof localStorage !== 'undefined' ? localStorage.getItem('pixtune_token') : null
  if (token) {
    headers['Authorization'] = `Bearer ${token}`
  }

  // Sem timeout, uma API hibernando no Render (plano free) podia deixar a
  // interface em "carregando" para sempre. 20s é suficiente para um cold start.
  const controller =
    !options.signal && typeof AbortController !== 'undefined' ? new AbortController() : null
  const timeoutId = controller
    ? globalThis.setTimeout(() => controller.abort(), 20_000)
    : undefined

  let res: Response
  try {
    res = await fetch(url, {
      // Necessário para o cookie HttpOnly do OAuth do Spotify.
      credentials: 'include',
      ...options,
      headers,
      ...(controller ? { signal: controller.signal } : {}),
    })
  } catch {
    const error: ApiError = new Error(
      controller?.signal.aborted
        ? 'A API demorou demais para responder. Tente novamente.'
        : 'Falha de rede ao falar com a API.'
    )
    error.kind = 'network'
    throw error
  } finally {
    if (timeoutId !== undefined) globalThis.clearTimeout(timeoutId)
  }

  let body: any
  try {
    body = await res.json()
  } catch {
    body = {}
  }

  // A API usa status HTTP corretos, mas se algum endpoint antigo devolver
  // 200 com success:false, o cliente não pode tratar como sucesso silencioso.
  if (!res.ok || body?.success === false) {
    const error: ApiError = new Error(
      body?.error?.message ||
        (res.ok ? 'A API não concluiu a operação.' : `Request failed: ${res.status}`)
    )
    error.status = res.status
    error.kind = 'http'
    error.code = body?.error?.code
    error.details = body?.error?.details
    throw error
  }

  return body as { success: boolean; data?: T; error?: { code: string; message: string; details?: unknown } }
}

// ============================================================
// Auth — apenas Entrar com Spotify
// ============================================================

export interface SpotifyUser {
  id: string
  spotifyId: string
  name?: string | null
  email?: string | null
  avatarUrl?: string | null
}

export const apiAuth = {
  /** Inicia o fluxo OAuth do Spotify e retorna a URL de autorização. */
  connectUrl: () =>
    request<{ url: string; redirectUri: string }>('/api/auth/spotify/connect-url', {
      method: 'POST',
    }),

  /** Recupera o usuário da sessão atual (cookie HttpOnly ou Authorization Bearer). */
  me: () => request<{ user: SpotifyUser }>('/api/auth/me'),

  /** Encerra a sessão. */
  logout: () => request('/api/auth/logout', { method: 'POST' }),

  /** Login no modo de teste / demonstração (acesso imediato sem OAuth). */
  demoLogin: () =>
    request<{ user: SpotifyUser; token: string }>('/api/auth/demo', {
      method: 'POST',
    }),
}

/** Redireciona o navegador para a tela de autorização do Spotify. */
export function spotifyLogin() {
  apiAuth.connectUrl()
    .then((res) => {
      if (res.success && res.data?.url) {
        window.location.href = res.data.url
      } else {
        console.error(res.error?.message || 'Não foi possível iniciar a conexão com o Spotify.')
      }
    })
    .catch((error) => {
      console.error(isNetworkError(error) ? 'Falha de rede ao iniciar o Spotify.' : error)
    })
}

// ============================================================
// Donations
// ============================================================

export interface DonationQueueItem {
  id: string
  title: string
  artist?: string
  provider: string
  providerId?: string
  sourceUrl?: string
  artworkUrl?: string
  status: string
}

export interface DonationEvent {
  id: string
  livepixEventId: string
  donorName: string
  donorMessage?: string
  amountCents: number
  currency: string
  status: string
  matchedRuleId?: string
  matchedRuleName?: string
  matchedRuleAction?: string
  errorMessage?: string
  processedAt?: string
  isDemo: boolean
  createdAt: string
  queueItem?: DonationQueueItem | null
}

export interface LivePixConfig {
  clientId: string
  /** Em branco mantém o secret já salvo (o servidor nunca o devolve). */
  clientSecret?: string
  webhookUrl?: string
  webhookSecret?: string
}

export interface LivePixAccount {
  id: string
  username: string
  displayName?: string
}

export interface LivePixWebhookStatus {
  /** URL atualmente registrada (ou a esperada, quando ainda não registrada). */
  url: string | null
  /** URL que o PixTune espera que o LivePix chame. */
  expectedUrl: string | null
  /** ID do webhook no LivePix, quando conhecido. */
  id: string | null
  registered: boolean
  matchesExpected: boolean
  syncedAt: string | null
  lastError: string | null
  /** Caminho relativo com o token exclusivo do streamer. */
  path: string
}

export interface LivePixRemoteWebhook {
  id: string
  url: string
  /** True quando este é o webhook atual do PixTune. */
  current: boolean
}

export interface LivePixWebhookSyncResult extends LivePixWebhookStatus {
  created: boolean
  removed: number
  errors: string[]
}

export interface LivePixWebhookRemoveResult extends LivePixWebhookStatus {
  removed: number
  error: string | null
}

export interface LivePixConfigStatus {
  configured: boolean
  connected: boolean
  account: LivePixAccount | null
  lastVerifiedAt: string | null
  clientId: string
  hasSecret: boolean
  provider?: string
  webhookUrl?: string
  webhookToken?: string
  webhookPath?: string
  webhook?: LivePixWebhookStatus
}

export interface LivePixActionResult {
  configured: boolean
  connected: boolean
  account: LivePixAccount | null
  lastVerifiedAt: string | null
  webhookToken?: string
  webhookPath?: string
  remoteWebhooksRemoved?: number
  warning?: string | null
  webhook?: LivePixWebhookStatus
  webhookWarning?: string | null
}

export const apiDonations = {
  list: () => request<{ events: DonationEvent[]; total: number }>('/api/donations'),

  config: () => request<LivePixConfigStatus>('/api/donations/config'),

  saveConfig: (config: LivePixConfig) =>
    request<LivePixActionResult>('/api/donations/config', {
      method: 'POST',
      body: JSON.stringify(config),
    }),

  /** Revalida as credenciais agora, consultando a API do LivePix. */
  verifyConfig: () =>
    request<LivePixActionResult>('/api/donations/config/verify', { method: 'POST' }),

  /** Apaga credenciais/tokens e tenta remover o webhook no LivePix. */
  disconnectConfig: () =>
    request<LivePixActionResult>('/api/donations/config/disconnect', { method: 'POST' }),

  /** Registra ou repara o webhook oficial do LivePix (idempotente). */
  syncWebhook: () =>
    request<LivePixWebhookSyncResult>('/api/donations/config/webhook/sync', { method: 'POST' }),

  /** Remove do LivePix os webhooks desta instalação. */
  removeWebhook: () =>
    request<LivePixWebhookRemoveResult>('/api/donations/config/webhook', { method: 'DELETE' }),

  /** Lista os webhooks remotos para diagnóstico. */
  listWebhooks: () =>
    request<{ webhooks: LivePixRemoteWebhook[] }>('/api/donations/config/webhooks'),
}

// ============================================================
// Queue
// ============================================================

export interface QueueItem {
  id: string
  title: string
  artist?: string
  album?: string
  artworkUrl?: string
  durationMs?: number
  sourceUrl?: string
  provider: string
  providerId?: string
  position: number
  addedBy: 'streamer' | 'donation' | 'demo' | 'playlist'
  donationEventId?: string
  /** Valor da doação que define a prioridade. Itens manuais valem 0. */
  amountCents: number
  donorName?: string | null
  status: 'pending' | 'playing' | 'played' | 'skipped' | 'failed' | 'paused'
  playedAt?: string
  createdAt: string
}

export const apiQueue = {
  list: () => request<{ items: QueueItem[]; total: number }>('/api/queue'),

  add: (data: {
    title: string
    artist?: string
    album?: string
    artworkUrl?: string
    durationMs?: number
    sourceUrl?: string
    provider?: string
    providerId?: string
    position?: number
  }) =>
    request<QueueItem>('/api/queue', {
      method: 'POST',
      body: JSON.stringify(data),
    }),

  remove: (id: string) => request(`/api/queue/${id}`, { method: 'DELETE' }),

  reorder: (fromIndex: number, toIndex: number) =>
    request('/api/queue/reorder', {
      method: 'PATCH',
      body: JSON.stringify({ fromIndex, toIndex }),
    }),

  clear: () => request('/api/queue', { method: 'DELETE' }),

  shuffle: () => request('/api/queue/shuffle', { method: 'POST' }),

  next: () => request<{ track: QueueItem | null }>('/api/queue/next', { method: 'POST' }),

  previous: () => request<{ track: QueueItem | null }>('/api/queue/previous', { method: 'POST' }),

  attachLink: (id: string, url: string) =>
    request<QueueItem>(`/api/queue/${id}/link`, {
      method: 'PATCH',
      body: JSON.stringify({ url }),
    }),
}

// ============================================================
// Music
// ============================================================

export interface MusicTrack {
  id: string
  title: string
  artist?: string
  album?: string
  artworkUrl?: string
  durationMs?: number
  sourceUrl?: string
  provider: string
  providerId?: string
  amountCents?: number
  donorName?: string | null
  status?: 'pending' | 'playing' | 'played' | 'skipped' | 'failed' | 'paused'
}

export interface PlaybackStatus {
  isPlaying: boolean
  currentTrack: MusicTrack | null
  volume: number
  positionMs: number
  durationMs: number
  autoPlay: boolean
  hasPending: boolean
  pendingCount: number
}

export const apiMusic = {
  catalog: () => request<{ tracks: MusicTrack[]; total: number }>('/api/music/catalog'),

  status: () => request<PlaybackStatus>('/api/music/status'),

  play: (data?: { trackId?: string }) =>
    request<{ isPlaying: boolean; track?: MusicTrack | null; reason?: string }>('/api/music/play', {
      method: 'POST',
      body: JSON.stringify(data || {}),
    }),

  pause: () => request<{ isPlaying: boolean }>('/api/music/pause', { method: 'POST' }),

  next: () => request<{ skipped: boolean; track?: MusicTrack | null }>('/api/music/next-track', {
    method: 'POST',
  }),

  ended: (trackId?: string) =>
    request<{ track?: MusicTrack | null }>('/api/music/ended', {
      method: 'POST',
      body: JSON.stringify(trackId ? { trackId } : {}),
    }),

  duration: (trackId: string, durationMs: number) =>
    request<{ trackId: string; durationMs: number }>('/api/music/duration', {
      method: 'POST',
      body: JSON.stringify({ trackId, durationMs }),
    }),

  volume: (volume: number) =>
    request<{ volume: number }>('/api/music/volume', {
      method: 'POST',
      body: JSON.stringify({ volume }),
    }),
}

// ============================================================
// Rules
// ============================================================

export interface DonationRule {
  id: string
  name: string
  description?: string
  minAmount: number
  maxAmount?: number
  keywords: string[]
  action: string
  actionData: Record<string, unknown>
  cooldownMs: number
  maxPerHour: number
  isActive: boolean
  priority: number
  createdAt: string
  updatedAt: string
}

export const apiRules = {
  list: () => request<{ rules: DonationRule[]; total: number }>('/api/rules'),

  create: (data: {
    name: string
    description?: string
    minAmount: number
    maxAmount?: number
    keywords: string[]
    action: string
    actionData: Record<string, unknown>
    cooldownMs: number
    maxPerHour: number
    isActive: boolean
    priority: number
  }) =>
    request<DonationRule>('/api/rules', {
      method: 'POST',
      body: JSON.stringify(data),
    }),

  update: (id: string, data: Partial<DonationRule>) =>
    request<DonationRule>(`/api/rules/${id}`, {
      method: 'PATCH',
      body: JSON.stringify(data),
    }),

  remove: (id: string) => request(`/api/rules/${id}`, { method: 'DELETE' }),

  toggle: (id: string) =>
    request(`/api/rules/${id}/toggle`, { method: 'PATCH' }),
}

// ============================================================
// Settings
// ============================================================

export interface UserSettings {
  livepixConnected: boolean
  musicProvider: string
  musicConnected: boolean
  autoPlay: boolean
  defaultVolume: number
  crossfade: boolean
  theme: 'dark' | 'light' | 'system'
  compactMode: boolean
  songRequestEnabled: boolean
  songRequestMinAmount: number
  songRequestAction: 'add_to_queue' | 'play_next' | 'ignore'
  spotifyConfigured: boolean
}

export const apiSettings = {
  get: () => request<UserSettings>('/api/settings'),

  update: (data: Partial<UserSettings>) =>
    request<UserSettings>('/api/settings', {
      method: 'PATCH',
      body: JSON.stringify(data),
    }),
}

// ============================================================
// Spotify (OAuth + Web Playback SDK)
// ============================================================

export interface SpotifyProfile {
  id: string
  displayName: string
  email?: string
  imageUrl?: string
  product: string
  country?: string
}

export interface SpotifyStatus {
  configured: boolean
  redirectUri: string
  connected: boolean
  profile: SpotifyProfile | null
  premium: boolean
  /** 'unknown' quando o Spotify não retorna o produto (ex.: Development Mode). */
  plan?: 'premium' | 'free' | 'unknown'
  connectedAt: string | null
  scopes: string[]
}

export interface SpotifyTrack {
  id: string
  uri: string
  title: string
  artist: string
  album?: string
  artworkUrl?: string
  durationMs: number
  sourceUrl: string
  isPlayable: boolean
}

export interface SpotifyPlaylist {
  id: string
  name: string
  description?: string
  imageUrl?: string
  trackCount: number
  owner?: string
  public?: boolean
  collaborative?: boolean
}

export const apiSpotify = {
  status: () => request<SpotifyStatus>('/api/spotify/status'),

  connectUrl: () =>
    request<{ url: string; redirectUri: string }>('/api/spotify/connect-url', {
      method: 'POST',
    }),

  token: (force = false) =>
    request<{ accessToken: string; expiresAt: string | null }>(
      // `force=1` na query é o contrato que o backend sempre leu. O corpo
      // continua sendo enviado para compatibilidade com versões antigas da API.
      `/api/spotify/token${force ? '?force=1' : ''}`,
      {
        method: 'POST',
        body: JSON.stringify({ force }),
      }
    ),

  refresh: () =>
    request<{ profile: SpotifyProfile }>('/api/spotify/refresh', { method: 'POST' }),

  disconnect: () => request('/api/spotify/disconnect', { method: 'POST' }),

  playlists: () =>
    request<{ playlists: SpotifyPlaylist[]; total: number }>('/api/spotify/playlists'),

  importPlaylist: (playlistId: string) =>
    request<{ imported: number; skipped: number; total: number; playlistId: string }>(
      `/api/spotify/playlists/${encodeURIComponent(playlistId)}/import`,
      { method: 'POST' }
    ),

  search: (query: string) =>
    request<{ tracks: SpotifyTrack[]; total: number }>(
      `/api/spotify/search?q=${encodeURIComponent(query)}`
    ),

  resolve: (url: string) =>
    request<SpotifyTrack>('/api/spotify/resolve', {
      method: 'POST',
      body: JSON.stringify({ url }),
    }),
}

