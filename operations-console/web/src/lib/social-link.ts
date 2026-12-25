const LOOPBACK = 'http://127.0.0.1:8787/';

export function validSocialLink(value: string): boolean {
  // Reject URL parser normalization, extra query parameters, and empty or invisible keys.
  if (value.length > 2048 ||
      !/^http:\/\/127\.0\.0\.1:8787\/\?key=(?:[A-Za-z0-9._~-]|%[0-9A-Fa-f]{2})+$/.test(value)) return false;
  const key = new URL(value).searchParams.get('key');
  return Boolean(key && /^[\x21-\x7e]+$/.test(key));
}

export function socialStorageKey(accountId: string): string {
  return 'coachmate.social-link.v1.' + encodeURIComponent(accountId);
}

/** 构造麦田内嵌视图地址：校验通过后追加 embed=1，非法链接返回 null */
export function buildSocialEmbedUrl(link: string): string | null {
  return validSocialLink(link) ? `${link}&embed=1` : null;
}

export function probeSocialService(signal: AbortSignal): Promise<boolean> {
  return fetch(LOOPBACK, {
    mode: 'cors', credentials: 'omit', referrerPolicy: 'no-referrer',
    cache: 'no-store', redirect: 'error', signal
  // An allowed CORS response can require a key and still prove the service is reachable.
  }).then((response) => response.ok || response.status === 401, () => false);
}
